import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.AGY_USAGE_PORT || 3439);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SERVER_PATH = path.join(HERE, "server.mjs");

async function isHealthy() {
  try {
    const res = await fetch(`${BASE_URL}/api/health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureServer() {
  if (await isHealthy()) return true;
  const child = spawn(process.execPath, [SERVER_PATH, "--port", String(PORT)], {
    cwd: HERE,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.unref();

  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (await isHealthy()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function findAppBrowser() {
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const ok = await ensureServer();
if (!ok) {
  process.exit(1);
}

const browser = findAppBrowser();
if (browser) {
  const win = spawn(
    browser,
    [
      `--app=${BASE_URL}`,
      "--window-size=1360,860",
      "--class=AGYUsage",
    ],
    { detached: true, windowsHide: false, stdio: "ignore" }
  );
  win.unref();
} else {
  const win = spawn("cmd.exe", ["/c", "start", "", BASE_URL], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  win.unref();
}
