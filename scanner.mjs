import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AGY_DIR = path.join(os.homedir(), ".gemini", "antigravity");
export const DEFAULT_CACHE_DIR = path.join(HERE, "cache");
export const DEFAULT_PRICING_FILE = path.join(HERE, "pricing.json");

// ---- Minimal zero-dependency protobuf wire helpers ----
function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
  }
  return [result, pos];
}

function iterFields(buf, cb) {
  let pos = 0;
  const len = buf.length;
  while (pos < len) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const f = Number(tag >> 3n);
    const w = Number(tag & 7n);
    if (w === 0) {
      const [v, p2] = readVarint(buf, pos);
      pos = p2;
      cb(f, 0, v);
    } else if (w === 1) {
      pos += 8;
    } else if (w === 2) {
      const [n, p2] = readVarint(buf, pos);
      pos = p2;
      const end = pos + Number(n);
      if (end > len) break;
      cb(f, 2, buf.subarray(pos, end));
      pos = end;
    } else if (w === 5) {
      pos += 4;
    } else {
      break;
    }
  }
}

function parseUsageMsg(buf) {
  const u = { inTok: 0, outTok: 0, cacheWrite: 0, cacheRead: 0, thinkingTok: 0, visibleTok: 0 };
  iterFields(buf, (f, w, v) => {
    if (w !== 0) return;
    const n = Number(v);
    if (f === 2) u.inTok = n;
    else if (f === 3) u.outTok = n;
    else if (f === 4) u.cacheWrite = n;
    else if (f === 5) u.cacheRead = n;
    else if (f === 9) u.thinkingTok = n;
    else if (f === 10) u.visibleTok = n;
  });
  return u;
}

function parseDurationSec(buf) {
  let sec = 0;
  let nanos = 0;
  iterFields(buf, (f, w, v) => {
    if (w === 0 && f === 1) sec = Number(v);
    if (w === 0 && f === 2) nanos = Number(v);
  });
  return sec + nanos / 1e9;
}

function parseGenMetadata(buf) {
  let rec = null;
  iterFields(buf, (f, w, v) => {
    if (f === 1 && w === 2) {
      rec = {
        model: "",
        displayName: "",
        modelEnum: "",
        lastStepIdx: -1,
        rootCascadeId: "",
        cascadeId: "",
        source: "",
        usage: null,
        ttftSec: 0,
        genSec: 0,
      };
      iterFields(v, (f2, w2, v2) => {
        if (f2 === 4 && w2 === 2) {
          rec.usage = parseUsageMsg(v2);
        } else if (f2 === 11 && w2 === 2) {
          rec.ttftSec = parseDurationSec(v2);
        } else if (f2 === 12 && w2 === 2) {
          rec.genSec = parseDurationSec(v2);
        } else if (f2 === 19 && w2 === 2) {
          rec.model = Buffer.from(v2).toString("utf8");
        } else if (f2 === 21 && w2 === 2) {
          rec.displayName = Buffer.from(v2).toString("utf8");
        } else if (f2 === 20 && w2 === 2) {
          let mk = "";
          let mv = "";
          iterFields(v2, (fk, wk, vk) => {
            if (fk === 1 && wk === 2) mk = Buffer.from(vk).toString("utf8");
            if (fk === 2 && wk === 2) mv = Buffer.from(vk).toString("utf8");
          });
          if (mk === "last_step_index") rec.lastStepIdx = Number(mv);
          else if (mk === "model_enum") rec.modelEnum = mv;
          else if (mk === "root_cascade_id") rec.rootCascadeId = mv;
          else if (mk === "cascade_id") rec.cascadeId = mv;
          else if (mk === "trajectory_source") rec.source = mv;
        }
      });
    }
  });
  return rec;
}

function parseStepTimestampSec(buf) {
  let created = 0;
  let completed = 0;
  iterFields(buf, (f, w, v) => {
    if ((f === 1 || f === 8) && w === 2) {
      let s = 0;
      iterFields(v, (ft, wt, vt) => {
        if (ft === 1 && wt === 0) s = Number(vt);
      });
      if (s >= 1700000000 && s <= 2100000000) {
        if (f === 1) created = s;
        if (f === 8) completed = s;
      }
    }
  });
  return completed || created;
}

// ---- Pricing ----
export function loadPricing(pricingFile = DEFAULT_PRICING_FILE) {
  try {
    return JSON.parse(fs.readFileSync(pricingFile, "utf8"));
  } catch {
    return { models: {}, prefixFallbacks: [] };
  }
}

export function normalizeModelKey(model) {
  return String(model || "")
    .trim()
    .replace(/^models\//i, "")
    .replace(/\s*\([^)]*\)\s*$/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

function parseIsoSec(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function fmtRateNum(v) {
  const n = Number(v || 0);
  if (n === 0) return "0";
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3)));
}

function applyEffectiveSchedule(baseEntry, matchedKey, tsSec) {
  if (!baseEntry) return null;
  let active = {
    matchedKey,
    input: baseEntry.input || 0,
    output: baseEntry.output || 0,
    cache_read: baseEntry.cache_read || 0,
    cache_write: baseEntry.cache_write || 0,
    periodKey: baseEntry.periodKey || "",
    periodLabel: baseEntry.periodLabel || "",
    hasSchedule: Array.isArray(baseEntry.effectiveSchedule) && baseEntry.effectiveSchedule.length > 0,
    effectiveFrom: "",
  };
  if (active.hasSchedule && Number.isFinite(tsSec) && tsSec > 0) {
    const sorted = [...baseEntry.effectiveSchedule]
      .map((s) => ({ ...s, _fromSec: parseIsoSec(s.from) }))
      .filter((s) => s._fromSec > 0)
      .sort((a, b) => a._fromSec - b._fromSec);
    for (const seg of sorted) {
      if (tsSec >= seg._fromSec) {
        active = {
          matchedKey,
          input: seg.input ?? active.input,
          output: seg.output ?? active.output,
          cache_read: seg.cache_read ?? active.cache_read,
          cache_write: seg.cache_write ?? active.cache_write,
          periodKey: seg.periodKey || active.periodKey,
          periodLabel: seg.periodLabel || active.periodLabel,
          hasSchedule: true,
          effectiveFrom: seg.from || "",
        };
      }
    }
  }
  active.rateLabel = `$${fmtRateNum(active.input)}/$${fmtRateNum(active.output)}`;
  return active;
}

export function resolveModelPrice(model, pricing, tsSec = 0) {
  if (!model) return null;
  const key = model.trim();
  if (pricing.models && pricing.models[key]) {
    return applyEffectiveSchedule(pricing.models[key], key, tsSec);
  }
  const lower = key.toLowerCase();
  const norm = normalizeModelKey(key);
  for (const [k, v] of Object.entries(pricing.models || {})) {
    const kl = k.toLowerCase();
    if (kl === lower || kl === norm) return applyEffectiveSchedule(v, k, tsSec);
  }
  for (const fb of pricing.prefixFallbacks || []) {
    const p = fb.prefix.toLowerCase();
    if (lower.startsWith(p) || norm.startsWith(p)) return applyEffectiveSchedule(fb, fb.prefix, tsSec);
  }
  return null;
}

export function calcCallCost(call, pricing) {
  const p = resolveModelPrice(call.model, pricing, call.ts);
  if (!p) {
    return {
      cost: 0,
      priced: false,
      matchedKey: "",
      periodKey: "",
      periodLabel: "",
      hasSchedule: false,
      rateLabel: "",
      unitPrice: null,
    };
  }
  const cost =
    (call.in_tok * (p.input || 0) +
      call.out_tok * (p.output || 0) +
      call.cache_read * (p.cache_read || 0) +
      call.cache_write * (p.cache_write || 0)) /
    1_000_000;
  return {
    cost,
    priced: true,
    matchedKey: p.matchedKey,
    periodKey: p.periodKey,
    periodLabel: p.periodLabel,
    hasSchedule: p.hasSchedule,
    rateLabel: p.rateLabel,
    unitPrice: {
      input: p.input,
      output: p.output,
      cache_read: p.cache_read,
      cache_write: p.cache_write,
    },
  };
}

export function getScheduledModelPeriods(pricing) {
  const out = [];
  for (const [k, v] of Object.entries(pricing.models || {})) {
    if (!Array.isArray(v.effectiveSchedule) || !v.effectiveSchedule.length) continue;
    const periods = [
      {
        value: `${k}@${v.periodKey || "base"}`,
        model: k,
        periodKey: v.periodKey || "base",
        periodLabel: v.periodLabel || `$${fmtRateNum(v.input)}/$${fmtRateNum(v.output)}`,
        input: v.input,
        output: v.output,
        cache_read: v.cache_read,
        from: null,
      },
      ...v.effectiveSchedule.map((seg) => ({
        value: `${k}@${seg.periodKey || "next"}`,
        model: k,
        periodKey: seg.periodKey || "next",
        periodLabel: seg.periodLabel || `$${fmtRateNum(seg.input)}/$${fmtRateNum(seg.output)}`,
        input: seg.input,
        output: seg.output,
        cache_read: seg.cache_read,
        from: seg.from || null,
      })),
    ];
    out.push({ model: k, periods });
  }
  return out;
}

// ---- Local SQLite incremental index ----
export class AgyUsageIndex {
  constructor(options = {}) {
    this.agyDir = options.agyDir || DEFAULT_AGY_DIR;
    this.convDir = path.join(this.agyDir, "conversations");
    this.summaryDbPath = path.join(this.agyDir, "conversation_summaries.db");
    this.cacheDir = options.cacheDir || DEFAULT_CACHE_DIR;
    this.pricingFile = options.pricingFile || DEFAULT_PRICING_FILE;
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.cacheDbPath = path.join(this.cacheDir, "index.sqlite");
    this.db = new DatabaseSync(this.cacheDbPath);
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS scanned_files (
        conv_id TEXT PRIMARY KEY,
        db_mtime INTEGER NOT NULL,
        db_size INTEGER NOT NULL,
        wal_mtime INTEGER NOT NULL,
        wal_size INTEGER NOT NULL,
        call_count INTEGER NOT NULL,
        scanned_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        conv_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace TEXT NOT NULL DEFAULT '',
        parent_id TEXT NOT NULL DEFAULT '',
        root_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        agent_name TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        last_modified TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS calls (
        conv_id TEXT NOT NULL,
        gen_idx INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        model TEXT NOT NULL,
        display_name TEXT NOT NULL,
        in_tok INTEGER NOT NULL,
        out_tok INTEGER NOT NULL,
        cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        thinking_tok INTEGER NOT NULL,
        visible_tok INTEGER NOT NULL,
        ttft_ms INTEGER NOT NULL,
        gen_ms INTEGER NOT NULL,
        root_id TEXT NOT NULL,
        is_subagent INTEGER NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (conv_id, gen_idx)
      );
      CREATE INDEX IF NOT EXISTS idx_calls_ts ON calls(ts);
      CREATE INDEX IF NOT EXISTS idx_calls_root ON calls(root_id);
      CREATE INDEX IF NOT EXISTS idx_calls_model ON calls(model);
    `);
    const callCols = new Set(this.db.prepare("PRAGMA table_info(calls)").all().map((r) => r.name));
    if (!callCols.has("bot")) {
      this.db.exec("ALTER TABLE calls ADD COLUMN bot TEXT NOT NULL DEFAULT ''");
    }
    const convCols = new Set(this.db.prepare("PRAGMA table_info(conversations)").all().map((r) => r.name));
    if (!convCols.has("bot")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN bot TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_calls_bot ON calls(bot)");
  }

  reopen() {
    try {
      this.db.close();
    } catch {}
    this.db = new DatabaseSync(this.cacheDbPath);
    this._initSchema();
  }

  _syncSummaries() {
    if (!fs.existsSync(this.summaryDbPath)) return 0;
    let sdb;
    try {
      sdb = new DatabaseSync(this.summaryDbPath, { readOnly: true });
      const rows = sdb
        .prepare(
          `SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth, agent_name, source, last_modified_time
           FROM conversation_summaries`
        )
        .all();
      const upsert = this.db.prepare(`
        INSERT INTO conversations (conv_id, title, workspace, parent_id, root_id, nesting_depth, agent_name, source, last_modified)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conv_id) DO UPDATE SET
          title = excluded.title,
          workspace = excluded.workspace,
          parent_id = excluded.parent_id,
          nesting_depth = excluded.nesting_depth,
          agent_name = excluded.agent_name,
          source = excluded.source,
          last_modified = excluded.last_modified
      `);
      this.db.exec("BEGIN");
      for (const r of rows) {
        let ws = "";
        try {
          const arr = JSON.parse(r.workspace_uris || "[]");
          if (Array.isArray(arr) && arr.length) {
            ws = decodeURIComponent(String(arr[0]).replace(/^file:\/\/\//, "").replace(/\//g, "\\"));
          }
        } catch {
          ws = String(r.workspace_uris || "");
        }
        upsert.run(
          r.conversation_id,
          r.title || "",
          ws,
          r.parent_conversation_id || "",
          r.parent_conversation_id ? "" : r.conversation_id,
          Number(r.nesting_depth || 0),
          r.agent_name || "",
          r.source || "",
          String(r.last_modified_time || "")
        );
      }
      this.db.exec("COMMIT");
      return rows.length;
    } catch {
      try { this.db.exec("ROLLBACK"); } catch {}
      return 0;
    } finally {
      try { sdb?.close(); } catch {}
    }
  }

  sync() {
    const t0 = performance.now();
    this._syncSummaries();

    if (!fs.existsSync(this.convDir)) {
      return { totalFiles: 0, rescanned: 0, removed: 0, errors: 0, ms: Math.round(performance.now() - t0) };
    }

    const dbFiles = fs.readdirSync(this.convDir).filter((f) => f.endsWith(".db"));
    const existingRows = this.db.prepare("SELECT * FROM scanned_files").all();
    const existingMap = new Map(existingRows.map((r) => [r.conv_id, r]));
    const seenIds = new Set();

    const delCalls = this.db.prepare("DELETE FROM calls WHERE conv_id = ?");
    const insCall = this.db.prepare(`
      INSERT OR REPLACE INTO calls (
        conv_id, gen_idx, ts, model, display_name,
        in_tok, out_tok, cache_read, cache_write, thinking_tok, visible_tok,
        ttft_ms, gen_ms, root_id, is_subagent, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const upsertFile = this.db.prepare(`
      INSERT OR REPLACE INTO scanned_files (conv_id, db_mtime, db_size, wal_mtime, wal_size, call_count, scanned_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const updateConvRoot = this.db.prepare(`
      UPDATE conversations SET root_id = ? WHERE conv_id = ? AND (root_id = '' OR root_id = conv_id)
    `);

    let rescanned = 0;
    let errors = 0;

    for (const file of dbFiles) {
      const convId = file.slice(0, -3);
      seenIds.add(convId);
      const full = path.join(this.convDir, file);
      const wal = full + "-wal";

      let dbStat;
      try {
        dbStat = fs.statSync(full);
      } catch {
        continue;
      }
      let walMtime = 0;
      let walSize = 0;
      try {
        const ws = fs.statSync(wal);
        walMtime = Math.floor(ws.mtimeMs);
        walSize = ws.size;
      } catch {}

      const dbMtime = Math.floor(dbStat.mtimeMs);
      const dbSize = dbStat.size;
      const prev = existingMap.get(convId);
      if (
        prev &&
        prev.db_mtime === dbMtime &&
        prev.db_size === dbSize &&
        prev.wal_mtime === walMtime &&
        prev.wal_size === walSize
      ) {
        continue;
      }

      // Need to scan this conversation DB
      let srcDb;
      try {
        srcDb = new DatabaseSync(full, { readOnly: true });
        const hasGen = srcDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'")
          .get();
        if (!hasGen) {
          upsertFile.run(convId, dbMtime, dbSize, walMtime, walSize, 0, Date.now());
          srcDb.close();
          rescanned++;
          continue;
        }
        const genRows = srcDb.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC").all();
        const stepRows = srcDb.prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL").all();
        const stepTs = new Map();
        for (const sr of stepRows) {
          const ts = parseStepTimestampSec(sr.metadata);
          if (ts) stepTs.set(sr.idx, ts);
        }
        srcDb.close();
        srcDb = null;

        const fallbackTs = Math.floor((walMtime || dbMtime) / 1000);
        let firstRootId = "";
        let inserted = 0;

        this.db.exec("BEGIN");
        delCalls.run(convId);
        for (const gr of genRows) {
          const rec = parseGenMetadata(gr.data);
          if (!rec || !rec.usage) continue;
          let ts = stepTs.get(rec.lastStepIdx) || 0;
          if (!ts && rec.lastStepIdx >= 0) {
            for (let k = rec.lastStepIdx; k >= Math.max(0, rec.lastStepIdx - 12); k--) {
              if (stepTs.has(k)) {
                ts = stepTs.get(k);
                break;
              }
            }
          }
          if (!ts) ts = fallbackTs;

          const model = rec.model || rec.displayName || rec.modelEnum || "unknown";
          const displayName = rec.displayName || model;
          const rootId = rec.rootCascadeId || convId;
          if (!firstRootId && rootId) firstRootId = rootId;
          const isSubagent = rootId && rootId !== convId ? 1 : 0;

          insCall.run(
            convId,
            gr.idx,
            ts,
            model,
            displayName,
            rec.usage.inTok,
            rec.usage.outTok,
            rec.usage.cacheRead,
            rec.usage.cacheWrite,
            rec.usage.thinkingTok,
            rec.usage.visibleTok,
            Math.round(rec.ttftSec * 1000),
            Math.round(rec.genSec * 1000),
            rootId,
            isSubagent,
            rec.source || ""
          );
          inserted++;
        }
        if (firstRootId) {
          updateConvRoot.run(firstRootId, convId);
        }
        upsertFile.run(convId, dbMtime, dbSize, walMtime, walSize, inserted, Date.now());
        this.db.exec("COMMIT");
        rescanned++;
      } catch {
        errors++;
        try { this.db.exec("ROLLBACK"); } catch {}
        try { srcDb?.close(); } catch {}
      }
    }

    // Remove deleted DBs from cache
    let removed = 0;
    for (const prevId of existingMap.keys()) {
      if (!seenIds.has(prevId)) {
        this.db.exec("BEGIN");
        delCalls.run(prevId);
        this.db.prepare("DELETE FROM scanned_files WHERE conv_id = ?").run(prevId);
        this.db.exec("COMMIT");
        removed++;
      }
    }

    return {
      totalFiles: dbFiles.length,
      rescanned,
      removed,
      errors,
      ms: Math.round(performance.now() - t0),
    };
  }

  getOverview(params = {}) {
    const pricing = loadPricing(this.pricingFile);
    const tzOffsetSec = -new Date().getTimezoneOffset() * 60;
    const nowSec = Math.floor(Date.now() / 1000);

    const range = params.range || "7d";
    let sinceSec = 0;
    if (range === "24h") sinceSec = nowSec - 24 * 3600;
    else if (range === "48h") sinceSec = nowSec - 48 * 3600;
    else if (range === "3d") sinceSec = nowSec - 3 * 86400;
    else if (range === "7d") sinceSec = nowSec - 7 * 86400;
    else if (range === "14d") sinceSec = nowSec - 14 * 86400;
    else if (range === "30d") sinceSec = nowSec - 30 * 86400;
    else if (range === "today") {
      const localDayStart = Math.floor((nowSec + tzOffsetSec) / 86400) * 86400 - tzOffsetSec;
      sinceSec = localDayStart;
    }

    const modelFilter = params.model && params.model !== "all" ? params.model : null;
    const roleFilter = params.role || "all"; // all | main | subagent
    const botFilter = params.bot && params.bot !== "all" ? params.bot : null;
    const bucket = params.bucket || (range === "24h" || range === "48h" || range === "today" ? "hour" : "day");

    let filterBaseModel = null;
    let filterPeriodKey = null;
    if (modelFilter) {
      const atIdx = modelFilter.indexOf("@");
      if (atIdx > 0) {
        filterBaseModel = modelFilter.slice(0, atIdx);
        filterPeriodKey = modelFilter.slice(atIdx + 1);
      } else {
        filterBaseModel = modelFilter;
      }
    }

    // Fetch all calls needed (including 5h prior for rolling 5h window)
    const fetchSince = sinceSec > 0 ? Math.max(0, sinceSec - 5 * 3600) : 0;
    const where = ["ts >= ?"];
    const args = [fetchSince];
    if (roleFilter === "main") where.push("is_subagent = 0");
    else if (roleFilter === "subagent") where.push("is_subagent = 1");

    const rawRows = this.db
      .prepare(
        `SELECT conv_id, gen_idx, ts, model, display_name, in_tok, out_tok, cache_read, cache_write,
                thinking_tok, visible_tok, ttft_ms, gen_ms, root_id, is_subagent, bot
         FROM calls
         WHERE ${where.join(" AND ")}
         ORDER BY ts ASC`
      )
      .all(...args);

    const convRows = this.db.prepare("SELECT * FROM conversations").all();
    const convMeta = new Map(convRows.map((c) => [c.conv_id, c]));

    const dbBotCounts = this.db
      .prepare("SELECT bot, COUNT(*) as cnt FROM calls WHERE bot != '' GROUP BY bot ORDER BY cnt DESC")
      .all();
    const bots = dbBotCounts.map((r) => r.bot);
    const botBreakdownMap = new Map(
      bots.map((b) => [
        b,
        { bot: b, calls: 0, inTok: 0, outTok: 0, cacheRead: 0, thinkingTok: 0, cost: 0, win5hCost: 0, win5hCalls: 0 },
      ])
    );

    // Available models list (across entire DB), plus virtual period options for scheduled models
    const dbModelCounts = this.db
      .prepare("SELECT model, COUNT(*) as cnt FROM calls GROUP BY model ORDER BY cnt DESC")
      .all();
    const scheduledDefs = getScheduledModelPeriods(pricing);
    const scheduledMap = new Map(scheduledDefs.map((d) => [d.model, d]));
    const allModels = [];
    const modelOptions = [];
    for (const r of dbModelCounts) {
      allModels.push(r.model);
      const sched = scheduledMap.get(r.model);
      if (sched) {
        modelOptions.push({ value: r.model, label: `${r.model}（全部时段）` });
        for (const p of sched.periods) {
          modelOptions.push({ value: p.value, label: `${r.model} · ${p.periodLabel}` });
        }
      } else {
        modelOptions.push({ value: r.model, label: r.model });
      }
    }

    // Track per-period breakdown for scheduled models (e.g., Carbon Nov promo vs Dec standard)
    const scheduleBreakdown = new Map();
    for (const def of scheduledDefs) {
      for (const p of def.periods) {
        scheduleBreakdown.set(`${def.model}@${p.periodKey}`, {
          model: def.model,
          periodKey: p.periodKey,
          periodLabel: p.periodLabel,
          from: p.from,
          input: p.input,
          output: p.output,
          cacheReadRate: p.cache_read,
          calls: 0,
          inTok: 0,
          outTok: 0,
          cacheRead: 0,
          cost: 0,
        });
      }
    }

    // Precompute cost per call
    const kpi = {
      calls: 0,
      inTok: 0,
      outTok: 0,
      cacheRead: 0,
      cacheWrite: 0,
      thinkingTok: 0,
      visibleTok: 0,
      cost: 0,
      mainCost: 0,
      subagentCost: 0,
      mainCalls: 0,
      subagentCalls: 0,
      ttftSum: 0,
      ttftCount: 0,
      genMsSum: 0,
      genOutSum: 0,
      peakContext: 0,
      unpricedModels: new Set(),
      win5hCost: 0,
      win5hInOut: 0,
      win5hCacheRead: 0,
      win5hCalls: 0,
    };

    const bucketMap = new Map();
    const modelMap = new Map();
    const displayMap = new Map();
    const rootMap = new Map();
    const heatmap = Array.from({ length: 7 }, () => Array(24).fill(0));
    const heatmapCost = Array.from({ length: 7 }, () => Array(24).fill(0));

    // Rolling 5h window hourly points
    const hourBuckets = new Map();

    const win5hCutoff = nowSec - 5 * 3600;

    for (const r of rawRows) {
      const priceInfo = calcCallCost(r, pricing);
      const { cost, priced, matchedKey, periodKey, periodLabel, hasSchedule, rateLabel } = priceInfo;
      if (filterBaseModel) {
        const matchesBase =
          r.model === filterBaseModel ||
          (matchedKey && matchedKey === filterBaseModel) ||
          normalizeModelKey(r.model) === normalizeModelKey(filterBaseModel);
        if (!matchesBase) continue;
        if (filterPeriodKey && periodKey !== filterPeriodKey) continue;
      }

      if (r.bot && botBreakdownMap.has(r.bot)) {
        const bb = botBreakdownMap.get(r.bot);
        if (r.ts >= win5hCutoff) {
          bb.win5hCost += cost;
          bb.win5hCalls += 1;
        }
        if (r.ts >= sinceSec) {
          bb.calls += 1;
          bb.inTok += r.in_tok;
          bb.outTok += r.out_tok;
          bb.cacheRead += r.cache_read;
          bb.thinkingTok += r.thinking_tok;
          bb.cost += cost;
        }
      }
      if (botFilter && r.bot !== botFilter) continue;

      const hKey = Math.floor((r.ts + tzOffsetSec) / 3600) * 3600 - tzOffsetSec;
      const hb = hourBuckets.get(hKey) || { ts: hKey, cost: 0, inOut: 0, cacheRead: 0, calls: 0 };
      hb.cost += cost;
      hb.inOut += r.in_tok + r.out_tok;
      hb.cacheRead += r.cache_read;
      hb.calls += 1;
      hourBuckets.set(hKey, hb);

      if (r.ts >= win5hCutoff) {
        kpi.win5hCost += cost;
        kpi.win5hInOut += r.in_tok + r.out_tok;
        kpi.win5hCacheRead += r.cache_read;
        kpi.win5hCalls += 1;
      }

      if (r.ts < sinceSec) continue;

      if (hasSchedule && matchedKey && periodKey) {
        const sb = scheduleBreakdown.get(`${matchedKey}@${periodKey}`);
        if (sb) {
          sb.calls++;
          sb.inTok += r.in_tok;
          sb.outTok += r.out_tok;
          sb.cacheRead += r.cache_read;
          sb.cost += cost;
        }
      }

      if (!priced && r.in_tok + r.out_tok + r.cache_read > 0) {
        kpi.unpricedModels.add(r.model);
      }

      const ctx = r.in_tok + r.cache_read;
      kpi.calls++;
      kpi.inTok += r.in_tok;
      kpi.outTok += r.out_tok;
      kpi.cacheRead += r.cache_read;
      kpi.cacheWrite += r.cache_write;
      kpi.thinkingTok += r.thinking_tok;
      kpi.visibleTok += r.visible_tok;
      kpi.cost += cost;
      if (r.is_subagent) {
        kpi.subagentCost += cost;
        kpi.subagentCalls++;
      } else {
        kpi.mainCost += cost;
        kpi.mainCalls++;
      }
      if (r.ttft_ms > 0 && r.ttft_ms < 600_000) {
        kpi.ttftSum += r.ttft_ms;
        kpi.ttftCount++;
      }
      if (r.gen_ms > 0 && r.out_tok > 0) {
        kpi.genMsSum += r.gen_ms;
        kpi.genOutSum += r.out_tok;
      }
      if (ctx > kpi.peakContext) kpi.peakContext = ctx;

      // Time series bucket
      const localDate = new Date((r.ts + tzOffsetSec) * 1000);
      const isoLocal = localDate.toISOString();
      const bKey = bucket === "hour" ? isoLocal.slice(0, 13) + ":00" : isoLocal.slice(0, 10);
      const b = bucketMap.get(bKey) || {
        key: bKey,
        ts: bucket === "hour" ? hKey : Math.floor((r.ts + tzOffsetSec) / 86400) * 86400 - tzOffsetSec,
        calls: 0,
        inTok: 0,
        outTok: 0,
        cacheRead: 0,
        thinkingTok: 0,
        cost: 0,
        ttftSum: 0,
        ttftCount: 0,
        ctxSum: 0,
        peakCtx: 0,
      };
      b.calls++;
      b.inTok += r.in_tok;
      b.outTok += r.out_tok;
      b.cacheRead += r.cache_read;
      b.thinkingTok += r.thinking_tok;
      b.cost += cost;
      if (r.ttft_ms > 0 && r.ttft_ms < 600_000) {
        b.ttftSum += r.ttft_ms;
        b.ttftCount++;
      }
      b.ctxSum += ctx;
      if (ctx > b.peakCtx) b.peakCtx = ctx;
      bucketMap.set(bKey, b);

      // Heatmap (Mon=0 .. Sun=6)
      const dow = (localDate.getUTCDay() + 6) % 7;
      const hour = localDate.getUTCHours();
      heatmap[dow][hour] += r.in_tok + r.out_tok;
      heatmapCost[dow][hour] += cost;

      // By Model (split by pricing period when model has an effectiveSchedule, e.g., Carbon Nov vs Dec)
      const canonicalModel = hasSchedule && matchedKey ? matchedKey : r.model;
      const modelGroupKey = hasSchedule && periodKey ? `${canonicalModel}@${periodKey}` : canonicalModel;
      const m = modelMap.get(modelGroupKey) || {
        model: canonicalModel,
        filterValue: modelGroupKey,
        periodKey: hasSchedule ? periodKey : "",
        periodLabel: hasSchedule ? periodLabel : "",
        rateLabel: rateLabel || "",
        priced,
        calls: 0,
        inTok: 0,
        outTok: 0,
        cacheRead: 0,
        thinkingTok: 0,
        cost: 0,
        ttftSum: 0,
        ttftCount: 0,
        genMsSum: 0,
        genOutSum: 0,
      };
      m.calls++;
      m.inTok += r.in_tok;
      m.outTok += r.out_tok;
      m.cacheRead += r.cache_read;
      m.thinkingTok += r.thinking_tok;
      m.cost += cost;
      if (r.ttft_ms > 0 && r.ttft_ms < 600_000) { m.ttftSum += r.ttft_ms; m.ttftCount++; }
      if (r.gen_ms > 0 && r.out_tok > 0) { m.genMsSum += r.gen_ms; m.genOutSum += r.out_tok; }
      modelMap.set(modelGroupKey, m);

      // By Display Name (model + effort tier, also split by pricing period when scheduled)
      const tierGroupKey = hasSchedule && periodKey ? `${r.display_name}@${periodKey}` : r.display_name;
      const dn = displayMap.get(tierGroupKey) || {
        displayName: r.display_name,
        model: canonicalModel,
        periodKey: hasSchedule ? periodKey : "",
        periodLabel: hasSchedule ? periodLabel : "",
        rateLabel: rateLabel || "",
        calls: 0,
        inTok: 0,
        outTok: 0,
        cacheRead: 0,
        cost: 0,
      };
      dn.calls++;
      dn.inTok += r.in_tok;
      dn.outTok += r.out_tok;
      dn.cacheRead += r.cache_read;
      dn.cost += cost;
      displayMap.set(tierGroupKey, dn);

      // By Root Conversation (groups main + all its subagents)
      const rootId = r.root_id || r.conv_id;
      const rootInfo = convMeta.get(rootId) || convMeta.get(r.conv_id);
      const rs = rootMap.get(rootId) || {
        rootId,
        title: rootInfo?.title || rootId.slice(0, 8),
        workspace: rootInfo?.workspace || "",
        firstTs: r.ts,
        lastTs: r.ts,
        calls: 0,
        mainCalls: 0,
        subCalls: 0,
        subConvs: new Set(),
        inTok: 0,
        outTok: 0,
        cacheRead: 0,
        thinkingTok: 0,
        cost: 0,
        mainCost: 0,
        subCost: 0,
        peakCtx: 0,
        models: new Set(),
      };
      if (r.ts < rs.firstTs) rs.firstTs = r.ts;
      if (r.ts > rs.lastTs) rs.lastTs = r.ts;
      rs.calls++;
      if (r.is_subagent) {
        rs.subCalls++;
        rs.subCost += cost;
        rs.subConvs.add(r.conv_id);
      } else {
        rs.mainCalls++;
        rs.mainCost += cost;
      }
      rs.inTok += r.in_tok;
      rs.outTok += r.out_tok;
      rs.cacheRead += r.cache_read;
      rs.thinkingTok += r.thinking_tok;
      rs.cost += cost;
      if (ctx > rs.peakCtx) rs.peakCtx = ctx;
      rs.models.add(r.model);
      rootMap.set(rootId, rs);
    }

    // Build rolling 5h series (hourly points inside range)
    const sortedHours = [...hourBuckets.values()].sort((a, b) => a.ts - b.ts);
    const rolling5h = [];
    for (let i = 0; i < sortedHours.length; i++) {
      const cur = sortedHours[i];
      if (cur.ts < sinceSec) continue;
      let sumCost = 0;
      let sumInOut = 0;
      let sumCache = 0;
      let sumCalls = 0;
      for (let j = i; j >= 0 && sortedHours[j].ts > cur.ts - 5 * 3600; j--) {
        sumCost += sortedHours[j].cost;
        sumInOut += sortedHours[j].inOut;
        sumCache += sortedHours[j].cacheRead;
        sumCalls += sortedHours[j].calls;
      }
      const label = new Date((cur.ts + tzOffsetSec) * 1000).toISOString().slice(5, 13).replace("T", " ") + "h";
      rolling5h.push({
        ts: cur.ts,
        label,
        cost5h: +sumCost.toFixed(4),
        inOut5h: sumInOut,
        cacheRead5h: sumCache,
        calls5h: sumCalls,
      });
    }

    const series = [...bucketMap.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((b) => ({
        key: b.key,
        calls: b.calls,
        inTok: b.inTok,
        outTok: b.outTok,
        cacheRead: b.cacheRead,
        thinkingTok: b.thinkingTok,
        cost: +b.cost.toFixed(4),
        cacheHitRate: b.inTok + b.cacheRead > 0 ? +(b.cacheRead / (b.inTok + b.cacheRead)).toFixed(4) : 0,
        avgTtftSec: b.ttftCount > 0 ? +(b.ttftSum / b.ttftCount / 1000).toFixed(2) : 0,
        avgCtx: b.calls > 0 ? Math.round(b.ctxSum / b.calls) : 0,
        peakCtx: b.peakCtx,
      }));

    const models = [...modelMap.values()]
      .sort((a, b) => b.cost - a.cost || b.inTok + b.outTok - (a.inTok + a.outTok))
      .map((m) => ({
        model: m.model,
        filterValue: m.filterValue,
        periodKey: m.periodKey,
        periodLabel: m.periodLabel,
        rateLabel: m.rateLabel,
        priced: m.priced,
        calls: m.calls,
        inTok: m.inTok,
        outTok: m.outTok,
        cacheRead: m.cacheRead,
        thinkingTok: m.thinkingTok,
        cost: +m.cost.toFixed(4),
        cacheHitRate: m.inTok + m.cacheRead > 0 ? +(m.cacheRead / (m.inTok + m.cacheRead)).toFixed(4) : 0,
        avgTtftSec: m.ttftCount > 0 ? +(m.ttftSum / m.ttftCount / 1000).toFixed(2) : 0,
        tokPerSec: m.genMsSum > 0 ? +(m.genOutSum / (m.genMsSum / 1000)).toFixed(1) : 0,
      }));

    const pricingSchedules = [...scheduleBreakdown.values()].map((s) => ({
      ...s,
      cost: +s.cost.toFixed(4),
    }));

    const tiers = [...displayMap.values()]
      .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
      .map((t) => ({ ...t, cost: +t.cost.toFixed(4) }));

    const sessions = [...rootMap.values()]
      .sort((a, b) => b.cost - a.cost || b.lastTs - a.lastTs)
      .map((s) => ({
        rootId: s.rootId,
        title: s.title,
        workspace: s.workspace,
        firstTs: s.firstTs,
        lastTs: s.lastTs,
        calls: s.calls,
        mainCalls: s.mainCalls,
        subCalls: s.subCalls,
        subCount: s.subConvs.size,
        inTok: s.inTok,
        outTok: s.outTok,
        cacheRead: s.cacheRead,
        thinkingTok: s.thinkingTok,
        cost: +s.cost.toFixed(4),
        mainCost: +s.mainCost.toFixed(4),
        subCost: +s.subCost.toFixed(4),
        peakCtx: s.peakCtx,
        models: [...s.models],
      }));

    const botBreakdown = [...botBreakdownMap.values()]
      .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
      .map((b) => ({
        ...b,
        cost: +b.cost.toFixed(4),
        win5hCost: +b.win5hCost.toFixed(4),
      }));

    return {
      generatedAt: new Date().toISOString(),
      range,
      bucket,
      bots,
      botBreakdown,
      allModels,
      modelOptions,
      pricingSchedules,
      kpi: {
        calls: kpi.calls,
        inTok: kpi.inTok,
        outTok: kpi.outTok,
        cacheRead: kpi.cacheRead,
        cacheWrite: kpi.cacheWrite,
        thinkingTok: kpi.thinkingTok,
        visibleTok: kpi.visibleTok,
        cost: +kpi.cost.toFixed(4),
        mainCost: +kpi.mainCost.toFixed(4),
        subagentCost: +kpi.subagentCost.toFixed(4),
        mainCalls: kpi.mainCalls,
        subagentCalls: kpi.subagentCalls,
        cacheHitRate: kpi.inTok + kpi.cacheRead > 0 ? +(kpi.cacheRead / (kpi.inTok + kpi.cacheRead)).toFixed(4) : 0,
        avgTtftSec: kpi.ttftCount > 0 ? +(kpi.ttftSum / kpi.ttftCount / 1000).toFixed(2) : 0,
        avgTokPerSec: kpi.genMsSum > 0 ? +(kpi.genOutSum / (kpi.genMsSum / 1000)).toFixed(1) : 0,
        peakContext: kpi.peakContext,
        unpricedModels: [...kpi.unpricedModels],
        win5hCost: +kpi.win5hCost.toFixed(4),
        win5hInOut: kpi.win5hInOut,
        win5hCacheRead: kpi.win5hCacheRead,
        win5hCalls: kpi.win5hCalls,
      },
      series,
      rolling5h,
      models,
      tiers,
      heatmap: { tokens: heatmap, cost: heatmapCost },
      sessions,
    };
  }

  getSessionDetail(rootId) {
    const pricing = loadPricing(this.pricingFile);
    const meta = this.db.prepare("SELECT * FROM conversations WHERE conv_id = ?").get(rootId);
    const rows = this.db
      .prepare(
        `SELECT conv_id, gen_idx, ts, model, display_name, in_tok, out_tok, cache_read, cache_write,
                thinking_tok, visible_tok, ttft_ms, gen_ms, is_subagent
         FROM calls
         WHERE root_id = ? OR conv_id = ?
         ORDER BY ts ASC, gen_idx ASC`
      )
      .all(rootId, rootId);

    const subMap = new Map();
    const calls = rows.map((r, i) => {
      const { cost, periodKey, periodLabel, hasSchedule, rateLabel } = calcCallCost(r, pricing);
      if (r.is_subagent) {
        const sc = subMap.get(r.conv_id) || { convId: r.conv_id, calls: 0, cost: 0, inTok: 0, outTok: 0, cacheRead: 0 };
        sc.calls++;
        sc.cost += cost;
        sc.inTok += r.in_tok;
        sc.outTok += r.out_tok;
        sc.cacheRead += r.cache_read;
        subMap.set(r.conv_id, sc);
      }
      return {
        seq: i + 1,
        convId: r.conv_id,
        ts: r.ts,
        model: r.model,
        displayName: r.display_name,
        periodKey: hasSchedule ? periodKey : "",
        periodLabel: hasSchedule ? periodLabel : "",
        rateLabel: rateLabel || "",
        inTok: r.in_tok,
        outTok: r.out_tok,
        cacheRead: r.cache_read,
        thinkingTok: r.thinking_tok,
        ctx: r.in_tok + r.cache_read,
        ttftSec: +(r.ttft_ms / 1000).toFixed(2),
        genSec: +(r.gen_ms / 1000).toFixed(2),
        cost: +cost.toFixed(5),
        isSubagent: !!r.is_subagent,
      };
    });

    return {
      rootId,
      title: meta?.title || rootId,
      workspace: meta?.workspace || "",
      calls,
      subagents: [...subMap.values()].sort((a, b) => b.cost - a.cost).map((s) => ({ ...s, cost: +s.cost.toFixed(4) })),
    };
  }

  exportCsv(params = {}) {
    const data = this.getOverview({ ...params, bucket: "day" });
    const header = "root_id,title,workspace,first_ts,last_ts,calls,main_calls,sub_calls,subagent_count,in_tok,out_tok,cache_read,thinking_tok,peak_ctx,cost_usd,main_cost_usd,sub_cost_usd,models";
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [header];
    for (const s of data.sessions) {
      lines.push(
        [
          s.rootId,
          esc(s.title),
          esc(s.workspace),
          new Date(s.firstTs * 1000).toISOString(),
          new Date(s.lastTs * 1000).toISOString(),
          s.calls,
          s.mainCalls,
          s.subCalls,
          s.subCount,
          s.inTok,
          s.outTok,
          s.cacheRead,
          s.thinkingTok,
          s.peakCtx,
          s.cost,
          s.mainCost,
          s.subCost,
          esc(s.models.join(";")),
        ].join(",")
      );
    }
    return lines.join("\n");
  }

  close() {
    this.db.close();
  }
}
