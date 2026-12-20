#!/usr/bin/env node
/**
 * agy-usage 配额周期消耗速查模块 & CLI 脚本 (quota.mjs)
 *
 * 按 Antigravity「Usage」面板显示的重置倒计时 / 周期边界，精确统计指定配额窗口内的
 * 调用次数、Token、Cache 命中率、API 等价花费（USD）、Top 会话，并在提供 --left 时
 * 按线性比例估算当前 100% 满配额池的等效美元容量。
 *
 * 同时作为 server.mjs `/api/quota` 接口的单一真值模块（导出 computeQuotaReport 等函数）。
 *
 * 常用示例：
 *   node quota.mjs                                                 # 速查 Gemini / Claude&GPT 近 5h 与近 7d
 *   node quota.mjs --resets-in "3d 5h" --left 24 --group gemini    # 对照周配额倒计时 (自动推断 7d 窗口)
 *   node quota.mjs --resets-in "48m"   --left 87 --group gemini    # 对照 5h 配额倒计时 (自动推断 5h 窗口)
 *   node quota.mjs --resets-in "6d 6h" --left 92 --group cg        # Claude & GPT 周配额 (cg = claude-gpt)
 *   node quota.mjs --since "2026-12-16 23:20" --until "2026-12-23 23:20" --group gemini
 *   node quota.mjs --resets-in "3d 5h" --left 24 --top 5 --json    # 输出 JSON（便于脚本/Agent 消费）
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgyUsageIndex,
  DEFAULT_AGY_DIR,
  DEFAULT_CACHE_DIR,
  DEFAULT_PRICING_FILE,
  loadPricing,
  calcCallCost,
} from "./scanner.mjs";

export const FIVE_H_SEC = 5 * 3600;
export const WEEK_SEC = 7 * 86400;

export function parseDurationSec(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return 0;
  let total = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(w|d|h|m|s|周|天|小时|时|分钟|分|秒)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    matched = true;
    const val = Number(m[1]);
    const u = m[2];
    if (u === "w" || u === "周") total += val * 7 * 86400;
    else if (u === "d" || u === "天") total += val * 86400;
    else if (u === "h" || u === "小时" || u === "时") total += val * 3600;
    else if (u === "m" || u === "分钟" || u === "分") total += val * 60;
    else if (u === "s" || u === "秒") total += val;
  }
  if (!matched) {
    throw new Error(`无法解析时长 "${raw}"，示例: "3d 5h"、"48m"、"5h"、"7d"、"1w"`);
  }
  return Math.round(total);
}

export function parseTimestampSec(raw) {
  const s = String(raw || "").trim();
  if (!s) return 0;
  if (/^\d{10}$/.test(s)) return Number(s);
  if (/^\d{13}$/.test(s)) return Math.floor(Number(s) / 1000);
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) {
    throw new Error(`无法解析时间 "${raw}"，示例: "2026-12-16 23:00" 或 ISO-8601`);
  }
  return Math.floor(ms / 1000);
}

export function normalizeGroup(raw) {
  const s = String(raw || "all").trim().toLowerCase();
  if (!s || s === "all") return "all";
  if (s === "gemini" || s === "gem" || s === "g") return "gemini";
  if (s === "claude-gpt" || s === "claude_gpt" || s === "cg" || s === "claude" || s === "gpt" || s === "openai") {
    return "claude-gpt";
  }
  if (s === "other") return "other";
  throw new Error(`未知模型组 "${raw}"，可选: all | gemini | claude-gpt (cg) | other`);
}

export function classifyModelGroup(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("gemini")) return "gemini";
  if (m.includes("claude") || m.includes("gpt") || /^o[134](?:-|$)/.test(m) || m.includes("openai")) {
    return "claude-gpt";
  }
  return "other";
}

export function groupTitle(g) {
  if (g === "gemini") return "Gemini Models";
  if (g === "claude-gpt") return "Claude & GPT Models";
  if (g === "other") return "Other Models";
  return "All Models";
}

export function parsePeriodSec(period) {
  if (!period) return 0;
  const p = String(period).trim().toLowerCase();
  if (!p || p === "auto") return 0;
  if (p === "5h") return FIVE_H_SEC;
  if (p === "week" || p === "weekly" || p === "7d" || p === "1w") return WEEK_SEC;
  return parseDurationSec(p);
}

function fmtNum(n) {
  if (!n) return "0";
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(Math.round(n));
}

function fmtUsd(n) {
  const v = Number(n || 0);
  if (v === 0) return "$0";
  if (v >= 1000) return "$" + v.toLocaleString("en-US", { maximumFractionDigits: 1 });
  return "$" + (v >= 100 ? v.toFixed(1) : v >= 1 ? v.toFixed(2) : v.toFixed(3));
}

function fmtLocalTime(sec) {
  const d = new Date(sec * 1000);
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtDurationShort(sec) {
  const s = Math.max(0, Math.round(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m || !parts.length) parts.push(`${m}m`);
  return parts.join(" ");
}

function makeBar(usedPct, width = 18) {
  const clamped = Math.max(0, Math.min(100, usedPct));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

export function queryQuotaWindow(index, pricing, { startSec, endSec, group = "all", top = 5 }) {
  const rows = index.db
    .prepare(
      `SELECT conv_id, ts, model, in_tok, out_tok, cache_read, cache_write, thinking_tok,
              root_id, is_subagent
       FROM calls
       WHERE ts >= ? AND ts <= ?
       ORDER BY ts ASC`
    )
    .all(startSec, endSec);

  const convRows = index.db.prepare("SELECT conv_id, title, workspace FROM conversations").all();
  const convMap = new Map(convRows.map((c) => [c.conv_id, c]));

  const summary = {
    calls: 0,
    mainCalls: 0,
    subCalls: 0,
    inTok: 0,
    outTok: 0,
    cacheRead: 0,
    thinkingTok: 0,
    cost: 0,
    mainCost: 0,
    subCost: 0,
    unpricedModels: new Set(),
  };
  const models = new Map();
  const roots = new Map();
  const byGroup = new Map();

  for (const r of rows) {
    const g = classifyModelGroup(r.model);
    if (group !== "all" && g !== group) continue;
    const { cost, priced } = calcCallCost(r, pricing);

    summary.calls++;
    summary.inTok += r.in_tok;
    summary.outTok += r.out_tok;
    summary.cacheRead += r.cache_read;
    summary.thinkingTok += r.thinking_tok;
    summary.cost += cost;
    if (r.is_subagent) {
      summary.subCalls++;
      summary.subCost += cost;
    } else {
      summary.mainCalls++;
      summary.mainCost += cost;
    }
    if (!priced && r.in_tok + r.out_tok + r.cache_read > 0) summary.unpricedModels.add(r.model);

    const gb = byGroup.get(g) || { group: g, calls: 0, inTok: 0, outTok: 0, cacheRead: 0, cost: 0 };
    gb.calls++;
    gb.inTok += r.in_tok;
    gb.outTok += r.out_tok;
    gb.cacheRead += r.cache_read;
    gb.cost += cost;
    byGroup.set(g, gb);

    const mb = models.get(r.model) || { model: r.model, calls: 0, inTok: 0, outTok: 0, cacheRead: 0, cost: 0 };
    mb.calls++;
    mb.inTok += r.in_tok;
    mb.outTok += r.out_tok;
    mb.cacheRead += r.cache_read;
    mb.cost += cost;
    models.set(r.model, mb);

    const rid = r.root_id || r.conv_id;
    const meta = convMap.get(rid) || convMap.get(r.conv_id);
    const rb = roots.get(rid) || {
      rootId: rid,
      title: meta?.title || rid.slice(0, 8),
      calls: 0,
      cost: 0,
      subCost: 0,
      inOut: 0,
    };
    rb.calls++;
    rb.cost += cost;
    if (r.is_subagent) rb.subCost += cost;
    rb.inOut += r.in_tok + r.out_tok;
    roots.set(rid, rb);
  }

  const cacheHitRate =
    summary.inTok + summary.cacheRead > 0 ? summary.cacheRead / (summary.inTok + summary.cacheRead) : 0;

  return {
    startSec,
    endSec,
    group,
    summary: {
      ...summary,
      cost: +summary.cost.toFixed(4),
      mainCost: +summary.mainCost.toFixed(4),
      subCost: +summary.subCost.toFixed(4),
      cacheHitRate: +cacheHitRate.toFixed(4),
      unpricedModels: [...summary.unpricedModels],
    },
    groups: [...byGroup.values()]
      .sort((a, b) => b.cost - a.cost)
      .map((g) => ({ ...g, cost: +g.cost.toFixed(4) })),
    models: [...models.values()]
      .sort((a, b) => b.cost - a.cost)
      .map((m) => ({ ...m, cost: +m.cost.toFixed(4) })),
    topSessions: [...roots.values()]
      .sort((a, b) => b.cost - a.cost)
      .slice(0, top)
      .map((s) => ({ ...s, cost: +s.cost.toFixed(4), subCost: +s.subCost.toFixed(4) })),
  };
}

/**
 * 统一计算配额周期报告（CLI 与 HTTP /api/quota 共用）
 */
export function computeQuotaReport(index, opts = {}) {
  const pricing = loadPricing(opts.pricingFile || index.pricingFile || DEFAULT_PRICING_FILE);
  const nowSec = opts.nowSec || Math.floor(Date.now() / 1000);
  const group = normalizeGroup(opts.group || "all");
  const period = String(opts.period || "").trim();
  const windowSec = opts.windowSec || parsePeriodSec(period);
  const resetsIn = String(opts.resetsIn || "").trim();
  const since = String(opts.since || "").trim();
  const until = String(opts.until || "").trim();
  const top = Math.max(0, Math.min(50, Number.isFinite(Number(opts.top)) ? Number(opts.top) : 5));

  const parsePct = (v, label) => {
    if (v === null || v === undefined || String(v).trim() === "") return null;
    const n = Number(String(v).replace(/%$/, "").trim());
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      throw new Error(`${label} 必须在 0~100 之间，收到: ${v}`);
    }
    return n;
  };
  const leftPct = parsePct(opts.leftPct, "left");
  const usedPctInput = parsePct(opts.usedPct, "used");

  const hasExplicitWindow = Boolean(resetsIn || since || until || windowSec);
  if (hasExplicitWindow) {
    let startSec;
    let endSec;
    let windowLabel = period && period !== "auto" ? period : "";

    if (since || until) {
      endSec = until ? parseTimestampSec(until) : nowSec;
      startSec = since ? parseTimestampSec(since) : endSec - (windowSec || WEEK_SEC);
      if (startSec > endSec) {
        throw new Error("窗口起点时间不能晚于终点时间");
      }
      if (!windowLabel) windowLabel = fmtDurationShort(endSec - startSec);
    } else if (resetsIn) {
      const remSec = parseDurationSec(resetsIn);
      const winSec = windowSec || (remSec <= FIVE_H_SEC ? FIVE_H_SEC : WEEK_SEC);
      if (!windowLabel) {
        windowLabel = winSec === FIVE_H_SEC ? "5h 周期" : winSec === WEEK_SEC ? "周配额周期 (7d)" : fmtDurationShort(winSec);
      }
      endSec = nowSec + remSec;
      startSec = endSec - winSec;
    } else {
      endSec = nowSec;
      startSec = nowSec - windowSec;
      windowLabel = `近 ${fmtDurationShort(windowSec)}`;
    }

    const res = queryQuotaWindow(index, pricing, { startSec, endSec, group, top });
    const usedPct =
      usedPctInput !== null
        ? +usedPctInput.toFixed(2)
        : leftPct !== null
        ? +(100 - leftPct).toFixed(2)
        : null;
    const estFullCost =
      usedPct !== null && usedPct > 0 && res.summary.cost > 0
        ? +(res.summary.cost / (usedPct / 100)).toFixed(2)
        : null;
    const estLeftCost =
      estFullCost !== null && usedPct !== null
        ? +(estFullCost * ((100 - usedPct) / 100)).toFixed(2)
        : null;
    const estFullCalls =
      usedPct !== null && usedPct > 0 && res.summary.calls > 0
        ? Math.round(res.summary.calls / (usedPct / 100))
        : null;

    return {
      mode: "single",
      nowSec,
      windowLabel,
      usedPct,
      leftPct: usedPct !== null ? +(100 - usedPct).toFixed(2) : null,
      estFullCost,
      estLeftCost,
      estFullCalls,
      ...res,
    };
  }

  // Default quick overview: Gemini & Claude/GPT across rolling 5h & 7d
  const targetGroups = group === "all" ? ["gemini", "claude-gpt"] : [group];
  const slotsDef = [
    { key: "5h", label: "近 5 小时 (5h)", sec: FIVE_H_SEC },
    { key: "7d", label: "近 7 天 (Weekly)", sec: WEEK_SEC },
  ];
  const slots = [];
  for (const g of targetGroups) {
    for (const s of slotsDef) {
      const res = queryQuotaWindow(index, pricing, {
        startSec: nowSec - s.sec,
        endSec: nowSec,
        group: g,
        top,
      });
      slots.push({ group: g, period: s.key, label: s.label, ...res });
    }
  }
  return { mode: "overview", nowSec, slots };
}

function parseCliArgs(argv) {
  const out = {
    group: "all",
    period: "",
    resetsIn: "",
    since: "",
    until: "",
    leftPct: null,
    usedPct: null,
    top: 5,
    noSync: false,
    json: false,
    help: false,
    agyDir: DEFAULT_AGY_DIR,
    cacheDir: DEFAULT_CACHE_DIR,
    pricingFile: DEFAULT_PRICING_FILE,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--group" && argv[i + 1]) out.group = argv[++i];
    else if ((a === "--period" || a === "--window") && argv[i + 1]) out.period = argv[++i];
    else if ((a === "--resets-in" || a === "--reset") && argv[i + 1]) out.resetsIn = argv[++i];
    else if ((a === "--since" || a === "--from") && argv[i + 1]) out.since = argv[++i];
    else if ((a === "--until" || a === "--to") && argv[i + 1]) out.until = argv[++i];
    else if (a === "--left" && argv[i + 1]) out.leftPct = argv[++i];
    else if (a === "--used" && argv[i + 1]) out.usedPct = argv[++i];
    else if (a === "--top" && argv[i + 1]) out.top = Number(argv[++i]);
    else if (a === "--dir" && argv[i + 1]) out.agyDir = argv[++i];
    else if (a === "--cache-dir" && argv[i + 1]) out.cacheDir = argv[++i];
    else if (a === "--no-sync") out.noSync = true;
    else if (a === "--json") out.json = true;
    else if (a === "-h" || a === "--help") out.help = true;
    else throw new Error(`未知参数: ${a}（用 --help 查看用法）`);
  }
  return out;
}

function printHelp() {
  console.log(`
agy-usage 配额周期消耗速查 (quota.mjs)

用法:
  node quota.mjs                                                 # 速查 Gemini & Claude/GPT 近 5h 与近 7d 消耗
  node quota.mjs --resets-in "3d 5h" --left 24 --group gemini    # 周配额周期（自动按 7d 窗口反推起点）
  node quota.mjs --resets-in "48m"   --left 87 --group gemini    # 5h 配额周期（自动按 5h 窗口反推起点）
  node quota.mjs --resets-in "6d 6h" --left 92 --group cg        # Claude & GPT 周配额周期
  node quota.mjs --since "2026-12-16 23:20" --until "2026-12-23 23:20" --group gemini

参数:
  --group <g>         模型组: all | gemini | claude-gpt (简写 cg) | other   (默认 all)
  --period <p>        周期长度: 5h | week (7d) | 任意时长如 24h, 3d, 1w
  --resets-in <dur>   距离重置还有多久，如 "3d 5h" / "48m" / "6d 6h"
  --since <time>      手动指定窗口起点 (本地时间 "YYYY-MM-DD HH:mm" 或 ISO / Unix 秒)
  --until <time>      手动指定窗口终点 (默认当前时间)
  --left <pct>        Antigravity 面板显示的剩余百分比 (如 24)，用于反推 100% 满池容量
  --used <pct>        已用百分比 (与 --left 二选一)
  --top <n>           显示消耗最高的 Top N 根会话 (默认 5，设 0 隐藏)
  --no-sync           跳过增量重扫，直接读本地 cache/index.sqlite
  --dir <path>        自定义 Antigravity 数据目录
  --cache-dir <path>  自定义缓存目录
  --json              以 JSON 格式输出（便于 Agent / 脚本直接消费）
`.trim());
}

function printSingleReport(res, nowSec, windowLabel) {
  const { startSec, endSec, summary, models, topSessions, groups } = res;
  const label = windowLabel ? `${groupTitle(res.group)} · ${windowLabel}` : groupTitle(res.group);
  const effectiveEnd = Math.min(endSec, nowSec);

  console.log(`\n=== ${label} ===`);
  console.log(
    `周期窗口: ${fmtLocalTime(startSec)}  →  ${fmtLocalTime(endSec)}` +
      (endSec > nowSec ? `  (距重置 ${fmtDurationShort(endSec - nowSec)})` : "")
  );
  console.log(
    `已统计至: ${fmtLocalTime(effectiveEnd)} · 调用 ${summary.calls.toLocaleString()} 次 (主 ${summary.mainCalls} / 子 ${summary.subCalls})`
  );
  console.log(
    `等效花费: ${fmtUsd(summary.cost)} (主 ${fmtUsd(summary.mainCost)} / 子 ${fmtUsd(summary.subCost)})`
  );
  console.log(
    `Tokens  : In ${fmtNum(summary.inTok)} · Out ${fmtNum(summary.outTok)} (思考 ${fmtNum(summary.thinkingTok)}) · Cache ${fmtNum(summary.cacheRead)} (${(summary.cacheHitRate * 100).toFixed(1)}% 命中)`
  );

  if (res.usedPct !== null && res.usedPct !== undefined) {
    console.log(`配额进度: [${makeBar(res.usedPct)}] 已用 ${res.usedPct}% · 剩余 ${res.leftPct}%`);
    if (res.estFullCost !== null) {
      console.log(
        `线性估算: 100% 满池 ≈ ${fmtUsd(res.estFullCost)} (~${res.estFullCalls.toLocaleString()} 次调用) · 剩余约 ${fmtUsd(res.estLeftCost)}  [线性估算仅供参考]`
      );
    }
  }

  if (res.group === "all" && groups.length > 1) {
    console.log("\n按模型池拆分:");
    for (const g of groups) {
      const pct = summary.cost > 0 ? ((g.cost / summary.cost) * 100).toFixed(1).padStart(5) : "  0.0";
      console.log(
        `  ${groupTitle(g.group).padEnd(20)} calls=${String(g.calls).padStart(5)}  in+out=${fmtNum(g.inTok + g.outTok).padStart(7)}  cost=${fmtUsd(g.cost).padStart(8)} (${pct}%)`
      );
    }
  }

  if (models.length) {
    console.log("\n模型明细:");
    for (const m of models) {
      const pct = summary.cost > 0 ? ((m.cost / summary.cost) * 100).toFixed(1).padStart(5) : "  0.0";
      console.log(
        `  ${m.model.padEnd(32)} calls=${String(m.calls).padStart(5)}  in+out=${fmtNum(m.inTok + m.outTok).padStart(7)}  cost=${fmtUsd(m.cost).padStart(8)} (${pct}%)`
      );
    }
  } else {
    console.log("\n(该周期窗口内无匹配调用记录)");
  }

  if (topSessions.length) {
    console.log(`\nTop ${topSessions.length} 根会话:`);
    for (const s of topSessions) {
      const title = s.title.length > 42 ? s.title.slice(0, 41) + "…" : s.title;
      const subTxt = s.subCost > 0 ? ` (子 ${((s.subCost / Math.max(s.cost, 1e-6)) * 100).toFixed(0)}%)` : "";
      console.log(
        `  ${fmtUsd(s.cost).padStart(8)}  calls=${String(s.calls).padStart(4)}  ${title}${subTxt}`
      );
    }
  }

  if (summary.unpricedModels.length) {
    console.log(`\n未定价模型: ${summary.unpricedModels.join(", ")} (请在 pricing.json 中补充)`);
  }
}

function main() {
  const args = parseCliArgs(process.argv);
  if (args.help) {
    printHelp();
    return;
  }

  const index = new AgyUsageIndex({
    agyDir: args.agyDir,
    cacheDir: args.cacheDir,
    pricingFile: args.pricingFile,
  });
  let syncInfo = null;
  if (!args.noSync) {
    syncInfo = index.sync();
  }
  const report = computeQuotaReport(index, args);
  index.close();

  if (args.json) {
    console.log(JSON.stringify({ sync: syncInfo, ...report }, null, 2));
    return;
  }

  if (syncInfo) {
    console.log(`[quota] 增量同步 ${syncInfo.rescanned}/${syncInfo.totalFiles} 库 (${syncInfo.ms}ms)`);
  }
  if (report.mode === "single") {
    printSingleReport(report, report.nowSec, report.windowLabel);
  } else {
    console.log(`[quota] 快照时间: ${fmtLocalTime(report.nowSec)}（提示：加 --resets-in "3d 5h" --left 24 --group gemini 可反推满池配额）`);
    for (const item of report.slots) {
      printSingleReport(item, report.nowSec, item.label);
    }
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`[quota] 错误: ${err?.message || err}`);
    process.exit(1);
  }
}
