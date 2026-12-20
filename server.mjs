import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgyUsageIndex, DEFAULT_AGY_DIR, DEFAULT_CACHE_DIR } from "./scanner.mjs";
import { computeQuotaReport } from "./quota.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_PATH = path.join(HERE, "ui.html");

export function parseArgs(argv) {
  const out = {
    port: 3439,
    host: "127.0.0.1",
    agyDir: DEFAULT_AGY_DIR,
    cacheDir: DEFAULT_CACHE_DIR,
    cli: false,
    range: "7d",
    bot: "all",
    noLocalSync: false,
    title: "",
    sourceLabel: "",
    defaultRange: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port" && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a === "--host" && argv[i + 1]) out.host = argv[++i];
    else if (a === "--dir" && argv[i + 1]) out.agyDir = argv[++i];
    else if (a === "--cache-dir" && argv[i + 1]) out.cacheDir = argv[++i];
    else if (a === "--cli") out.cli = true;
    else if (a === "--range" && argv[i + 1]) out.range = argv[++i];
    else if (a === "--bot" && argv[i + 1]) out.bot = argv[++i];
    else if (a === "--no-local-sync") out.noLocalSync = true;
    else if (a === "--title" && argv[i + 1]) out.title = argv[++i];
    else if (a === "--source-label" && argv[i + 1]) out.sourceLabel = argv[++i];
    else if (a === "--default-range" && argv[i + 1]) out.defaultRange = argv[++i];
  }
  return out;
}

export const fmtNum = (n) => {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
};

export function printCliReport(data, opts = {}) {
  const label = opts.label || "agy-usage";
  const range = opts.range || data.range;
  const maxDayCost = Math.max(...data.series.map((d) => d.cost), 0.0001);

  console.log(
    `[${label}] Range: ${range}${opts.bot && opts.bot !== "all" ? ` | Bot: ${opts.bot}` : ""} | Calls: ${data.kpi.calls} (main ${data.kpi.mainCalls} / sub ${data.kpi.subagentCalls}) | Cost: ~$${data.kpi.cost.toFixed(2)} (5h window: ~$${data.kpi.win5hCost.toFixed(2)})`
  );
  console.log(
    `Tokens: in ${fmtNum(data.kpi.inTok)} | out ${fmtNum(data.kpi.outTok)} (think ${fmtNum(data.kpi.thinkingTok)}) | cacheRead ${fmtNum(data.kpi.cacheRead)} (${(data.kpi.cacheHitRate * 100).toFixed(1)}% hit)`
  );
  console.log(
    `Perf: avg TTFT ${data.kpi.avgTtftSec}s | avg speed ${data.kpi.avgTokPerSec} tok/s | peak ctx ${fmtNum(data.kpi.peakContext)}`
  );
  if (data.botBreakdown?.length) {
    console.log("\nBots:");
    const totCost = data.botBreakdown.reduce((a, b) => a + b.cost, 0) || 1;
    for (const b of data.botBreakdown) {
      const pct = ((b.cost / totCost) * 100).toFixed(1).padStart(5);
      console.log(
        `  ${b.bot.padEnd(14)} calls=${String(b.calls).padStart(5)}  in+out=${fmtNum(b.inTok + b.outTok).padStart(7)}  cache=${fmtNum(b.cacheRead).padStart(8)}  5h=$${b.win5hCost.toFixed(2).padStart(6)}  cost=$${b.cost.toFixed(2).padStart(7)} (${pct}%)`
      );
    }
  }
  console.log("\nDaily:");
  for (const d of data.series) {
    const barLen = Math.max(0, Math.round((d.cost / maxDayCost) * 18));
    const bar = "#".repeat(barLen).padEnd(18);
    console.log(
      `  ${d.key}  calls=${String(d.calls).padStart(5)}  in=${fmtNum(d.inTok).padStart(7)}  out=${fmtNum(d.outTok).padStart(7)}  cache=${fmtNum(d.cacheRead).padStart(8)}  cost=$${d.cost.toFixed(2).padStart(7)}  |${bar}|`
    );
  }
  console.log("\nModels:");
  for (const m of data.models) {
    const mLabel = m.periodLabel ? `${m.model} [${m.periodLabel}]` : m.model;
    console.log(
      `  ${mLabel.padEnd(48)} calls=${String(m.calls).padStart(5)}  in+out=${fmtNum(m.inTok + m.outTok).padStart(7)}  cache=${fmtNum(m.cacheRead).padStart(8)}  cost=$${m.cost.toFixed(2).padStart(7)}`
    );
  }
  if (data.kpi.unpricedModels?.length) {
    console.log(`\nUnpriced models: ${data.kpi.unpricedModels.join(", ")} (edit pricing.json to include)`);
  }
  if (data.pricingSchedules?.length && data.pricingSchedules.some((s) => s.calls > 0)) {
    console.log("\nScheduled Pricing Breakdown:");
    for (const s of data.pricingSchedules) {
      if (!s.calls) continue;
      const fromTxt = s.from ? `from ${s.from}` : "before schedule";
      console.log(
        `  ${s.model} · ${s.periodLabel.padEnd(18)} (${fromTxt}): calls=${String(s.calls).padStart(4)}  in+out=${fmtNum(s.inTok + s.outTok).padStart(7)}  cache=${fmtNum(s.cacheRead).padStart(8)}  cost=$${s.cost.toFixed(2)}`
      );
    }
  }
}

export function startUsageServer(opts = {}) {
  const port = opts.port ?? 3439;
  const host = opts.host || "127.0.0.1";
  const index = opts.index || new AgyUsageIndex({ agyDir: opts.agyDir || DEFAULT_AGY_DIR, cacheDir: opts.cacheDir || DEFAULT_CACHE_DIR });
  const ownsIndex = !opts.index;
  const noLocalSync = !!opts.noLocalSync;
  const customSync = typeof opts.syncFn === "function" ? opts.syncFn : null;
  const meta = {
    title: opts.title || "",
    sourceLabel: opts.sourceLabel || "",
    defaultRange: opts.defaultRange || "",
    defaultBot: opts.defaultBot || "all",
    exportPrefix: opts.exportPrefix || "",
  };

  if (!noLocalSync && !customSync) {
    const initSync = index.sync();
    console.log(
      `[agy-usage] initial sync: ${initSync.totalFiles} DBs (${initSync.rescanned} updated, ${initSync.errors} err) in ${initSync.ms}ms`
    );
  }

  let lastAutoSyncMs = Date.now();
  let syncInFlight = null;
  async function ensureFresh(force = false) {
    if (customSync) {
      if (!force) return null;
      if (!syncInFlight) {
        syncInFlight = Promise.resolve()
          .then(() => customSync(index, { force: true }))
          .finally(() => {
            syncInFlight = null;
            lastAutoSyncMs = Date.now();
          });
      }
      return syncInFlight;
    }
    if (noLocalSync) return null;
    const now = Date.now();
    if (force || now - lastAutoSyncMs > 5000) {
      lastAutoSyncMs = now;
      return index.sync();
    }
    return null;
  }

  function sendJson(res, obj, code = 200) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(body);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", `http://${host}:${port}`);
      if (req.method === "GET" && (u.pathname === "/" || u.pathname === "/index.html")) {
        let html = fs.readFileSync(UI_PATH, "utf8");
        if (meta.title || meta.sourceLabel || meta.defaultRange || meta.defaultBot !== "all") {
          const inject = `<script>window.__AGY_META__=${JSON.stringify(meta)};</script>`;
          html = html.replace("</head>", `${inject}\n</head>`);
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && u.pathname === "/api/overview") {
        const sync = await ensureFresh(u.searchParams.get("refresh") === "1");
        const data = index.getOverview({
          range: u.searchParams.get("range") || meta.defaultRange || "7d",
          bucket: u.searchParams.get("bucket") || undefined,
          model: u.searchParams.get("model") || "all",
          role: u.searchParams.get("role") || "all",
          bot: u.searchParams.get("bot") || "all",
        });
        sendJson(res, { ...data, sync, meta });
        return;
      }

      if (req.method === "GET" && u.pathname === "/api/health") {
        sendJson(res, { ok: true, pid: process.pid, port, title: meta.title || "agy-usage" });
        return;
      }

      if (req.method === "GET" && u.pathname === "/api/quota") {
        const sync = await ensureFresh(u.searchParams.get("refresh") === "1");
        try {
          const report = computeQuotaReport(index, {
            group: u.searchParams.get("group") || "all",
            period: u.searchParams.get("period") || "",
            resetsIn: u.searchParams.get("resetsIn") || u.searchParams.get("resets_in") || "",
            since: u.searchParams.get("since") || "",
            until: u.searchParams.get("until") || "",
            leftPct: u.searchParams.get("left"),
            usedPct: u.searchParams.get("used"),
            top: u.searchParams.get("top") || "5",
          });
          sendJson(res, { ...report, sync });
        } catch (qErr) {
          sendJson(res, { error: String(qErr?.message || qErr) }, 400);
        }
        return;
      }

      if (req.method === "GET" && u.pathname === "/api/session") {
        const rootId = u.searchParams.get("id") || "";
        sendJson(res, index.getSessionDetail(rootId));
        return;
      }

      if (req.method === "GET" && u.pathname.startsWith("/api/session/")) {
        const rootId = decodeURIComponent(u.pathname.slice("/api/session/".length));
        sendJson(res, index.getSessionDetail(rootId));
        return;
      }

      if (req.method === "POST" && u.pathname === "/api/refresh") {
        const sync = await ensureFresh(true);
        sendJson(res, { ok: true, sync });
        return;
      }

      if (req.method === "GET" && u.pathname === "/api/export.csv") {
        await ensureFresh(false);
        const csv = index.exportCsv({
          range: u.searchParams.get("range") || "all",
          model: u.searchParams.get("model") || "all",
          role: u.searchParams.get("role") || "all",
          bot: u.searchParams.get("bot") || "all",
        });
        const prefix = meta.exportPrefix || "agy-usage";
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${prefix}-${new Date().toISOString().slice(0, 10)}.csv"`,
        });
        res.end("\ufeff" + csv);
        return;
      }

      sendJson(res, { error: "Not found" }, 404);
    } catch (err) {
      sendJson(res, { error: String(err?.message || err) }, 500);
    }
  });

  server.listen(port, host, () => {
    console.log(`[${meta.title || "agy-usage"}] dashboard ready at http://${host}:${port}`);
  });

  const cleanup = () => {
    server.close();
    if (ownsIndex) {
      try { index.close(); } catch {}
    }
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  return { server, index };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const args = parseArgs(process.argv);
  if (args.cli) {
    const index = new AgyUsageIndex({ agyDir: args.agyDir, cacheDir: args.cacheDir });
    if (!args.noLocalSync) {
      const syncInfo = index.sync();
      console.log(
        `[agy-usage] sync: ${syncInfo.totalFiles} DBs (${syncInfo.rescanned} updated, ${syncInfo.errors} err) in ${syncInfo.ms}ms`
      );
    }
    const data = index.getOverview({ range: args.range, bucket: "day", bot: args.bot });
    printCliReport(data, { label: args.title || "agy-usage", range: args.range, bot: args.bot });
    index.close();
    process.exit(0);
  } else {
    startUsageServer(args);
  }
}
