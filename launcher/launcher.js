// HomeBase.exe: installs Home Base, keeps versions, updates itself from GitHub releases, and runs the app.
// Everything stays on this PC. The server only listens on 127.0.0.1.
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), cp = require("child_process"), https = require("https"), http = require("http");
const { createRequire } = require("module");

const IS_SEA = (() => { try { return require("node:sea").isSea(); } catch { return false; } })();
const sea = IS_SEA ? require("node:sea") : null;
const WIN = process.platform === "win32";
const PORT = Number(process.env.PORT) || 4321;
const BASE = process.env.HOMEBASE_BASE || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "HomeBase");
const APPS = path.join(BASE, "app"), DATA = path.join(BASE, "data"), LOGS = path.join(BASE, "logs"), DL = path.join(BASE, "downloads");
const CUR = path.join(BASE, "current.txt"), CFG = path.join(BASE, "update.json"), STATE = path.join(BASE, "update-state.json");
const EXE = path.join(BASE, "HomeBase.exe");
const args = process.argv.slice(IS_SEA ? 1 : 2);
const has = f => args.includes(f);

for (const d of [BASE, APPS, DATA, LOGS, DL]) fs.mkdirSync(d, { recursive: true });
const logFile = path.join(LOGS, "homebase.log");
function log(...a) { const line = `[${new Date().toISOString()}] ${a.join(" ")}\n`; try { fs.appendFileSync(logFile, line); } catch {} }
if (IS_SEA) { console.log = (...a) => log(...a); console.error = (...a) => log("ERR", ...a); }
try { if (fs.statSync(logFile).size > 2e6) fs.renameSync(logFile, logFile + ".old"); } catch {}

const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const writeJSON = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));
const cmpVer = (a, b) => { const p = v => String(v).replace(/^v/, "").split(/[.-]/).map(n => parseInt(n, 10) || 0); const x = p(a), y = p(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const VER_RE = /^\d+\.\d+\.\d+$/;
const config = () => ({ repo: "nightfallix/home-base", auto: true, keep: 5, ...readJSON(CFG, {}) });
const installed = () => { try { return fs.readdirSync(APPS).filter(v => VER_RE.test(v) && fs.existsSync(path.join(APPS, v, "server.js"))).sort(cmpVer).reverse(); } catch { return []; } };
const current = () => { const v = (fs.existsSync(CUR) ? fs.readFileSync(CUR, "utf8").trim() : ""); return installed().includes(v) ? v : installed()[0] || ""; };
const setCurrent = v => fs.writeFileSync(CUR, v);
const embeddedVersion = () => { try { return sea ? sea.getAsset("version.txt", "utf8").trim() : JSON.parse(fs.readFileSync(path.join(__dirname, "..", "version.json"), "utf8")).version; } catch { return ""; } };

function unzip(zipFile, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const tar = WIN ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "unzip";
  const r = WIN ? cp.spawnSync(tar, ["-xf", zipFile, "-C", dest], { windowsHide: true }) : cp.spawnSync("unzip", ["-oq", zipFile, "-d", dest]);
  if (r.status !== 0) throw new Error("unzip failed: " + (r.stderr || "").toString().slice(0, 300));
  // a zip may wrap everything in one top folder
  if (!fs.existsSync(path.join(dest, "server.js"))) {
    const inner = fs.readdirSync(dest).map(n => path.join(dest, n)).find(d => fs.existsSync(path.join(d, "server.js")));
    if (inner) { for (const n of fs.readdirSync(inner)) fs.renameSync(path.join(inner, n), path.join(dest, n)); fs.rmSync(inner, { recursive: true, force: true }); }
  }
  if (!fs.existsSync(path.join(dest, "server.js"))) throw new Error("update has no server.js");
}

function extractEmbedded() {
  const v = embeddedVersion();
  if (!sea || !VER_RE.test(v)) return v;
  const dest = path.join(APPS, v);
  if (!fs.existsSync(path.join(dest, "server.js"))) {
    const tmp = path.join(DL, `embedded-${v}.zip`);
    fs.writeFileSync(tmp, Buffer.from(sea.getAsset("app.zip")));
    const work = dest + ".tmp"; fs.rmSync(work, { recursive: true, force: true });
    unzip(tmp, work); fs.renameSync(work, dest); fs.rmSync(tmp, { force: true });
    log("installed built-in version", v);
  }
  if (!fs.existsSync(CUR) || !current() || cmpVer(v, current()) > 0) setCurrent(v);
  return v;
}

function prune() {
  const keep = Math.max(2, config().keep || 5), cur = current();
  installed().slice(keep).filter(v => v !== cur).forEach(v => { try { fs.rmSync(path.join(APPS, v), { recursive: true, force: true }); log("removed old version", v); } catch {} });
}

// ---------- GitHub updates ----------
const ALLOWED = /^(api\.github\.com|github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com|codeload\.github\.com)$/;
function get(url, { json = false, file = null, hops = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== "https:" || !ALLOWED.test(u.hostname)) return reject(new Error("blocked host " + u.hostname));
    const req = https.get(u, { headers: { "User-Agent": "HomeBase-updater", Accept: json ? "application/vnd.github+json" : "application/octet-stream" }, timeout: 30000 }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 5) { res.resume(); return resolve(get(new URL(res.headers.location, u).toString(), { json, file, hops: hops + 1 })); }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error("HTTP " + res.statusCode)); }
      if (file) { const out = fs.createWriteStream(file); res.pipe(out); out.on("finish", () => out.close(() => resolve(file))); out.on("error", reject); return; }
      let b = ""; res.setEncoding("utf8"); res.on("data", d => { b += d; if (b.length > 5e6) req.destroy(); }); res.on("end", () => { try { resolve(json ? JSON.parse(b) : b); } catch (e) { reject(e); } });
    });
    req.on("timeout", () => req.destroy(new Error("timeout"))); req.on("error", reject);
  });
}
let checking = null;
async function checkForUpdate({ install = config().auto } = {}) {
  if (checking) return checking;
  checking = (async () => {
    const cfg = config(), st = readJSON(STATE, {});
    st.lastCheck = Date.now(); st.error = "";
    try {
      if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo || "")) { st.error = "No GitHub repo set yet."; return st; }
      const rel = await get(`https://api.github.com/repos/${cfg.repo}/releases/latest`, { json: true });
      const v = String(rel.tag_name || "").replace(/^v/, "");
      if (!VER_RE.test(v)) throw new Error("latest release tag isn't a version like v1.2.3");
      st.latest = v; st.notes = String(rel.body || "").slice(0, 2000);
      const newest = installed()[0] || "0.0.0";
      if (cmpVer(v, newest) <= 0) return st;
      const asset = (rel.assets || []).find(a => /^homebase-app-.*\.zip$/i.test(a.name));
      if (!asset) throw new Error("release has no homebase-app-*.zip file");
      if (!install) return st;
      const zip = path.join(DL, asset.name.replace(/[^\w.-]/g, "_"));
      await get(asset.browser_download_url, { file: zip });
      // GitHub publishes a SHA-256 for each release file; refuse the update if it's missing or the download doesn't match
      const want = String(asset.digest || "").replace(/^sha256:/i, "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(want)) { fs.rmSync(zip, { force: true }); throw new Error("GitHub didn't give a checksum for this update, so it wasn't installed"); }
      const got = require("crypto").createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
      if (got !== want) { fs.rmSync(zip, { force: true }); throw new Error("the downloaded update didn't match GitHub's checksum, so it wasn't installed"); }
      const dest = path.join(APPS, v), work = dest + ".tmp";
      fs.rmSync(work, { recursive: true, force: true }); unzip(zip, work);
      // the zip must really be the version the release says it is
      const inside = readJSON(path.join(work, "version.json"), {}).version;
      if (inside !== v) { fs.rmSync(work, { recursive: true, force: true }); fs.rmSync(zip, { force: true }); throw new Error(`the update says it's v${v} but contains v${inside || "?"}, so it wasn't installed`); }
      fs.rmSync(dest, { recursive: true, force: true }); fs.renameSync(work, dest); fs.rmSync(zip, { force: true });
      setCurrent(v); st.ready = v; log("downloaded update", v); prune();
    } catch (e) { st.error = String(e.message || e); log("update check failed:", st.error); }
    finally { writeJSON(STATE, st); }
    return st;
  })().finally(() => { checking = null; });
  return checking;
}

// ---------- restart / window / install ----------
function relaunch(extra = []) {
  const exe = IS_SEA ? process.execPath : process.execPath, a = IS_SEA ? ["--wait-port", "--background", ...extra] : [__filename, "--wait-port", "--background", ...extra];
  cp.spawn(exe, a, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  setTimeout(() => process.exit(0), 300);
}
function openWindow() {
  const url = `http://localhost:${PORT}/`;
  if (!WIN) return log("open", url);
  const edges = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean).map(p => path.join(p, "Microsoft", "Edge", "Application", "msedge.exe"));
  const edge = edges.find(f => fs.existsSync(f));
  if (edge) cp.spawn(edge, [`--app=${url}`, "--window-size=1360,880"], { detached: true, stdio: "ignore" }).unref();
  else cp.spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}
const ping = () => new Promise(r => { const q = http.get({ host: "127.0.0.1", port: PORT, path: "/manifest.webmanifest", timeout: 1500 }, s => { s.resume(); r(s.statusCode === 200); }); q.on("error", () => r(false)); q.on("timeout", () => { q.destroy(); r(false); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function ps(script) { return cp.spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { windowsHide: true, encoding: "utf8" }); }
function shortcut(lnk, target, argsStr, desc) {
  const q = s => s.replace(/'/g, "''");
  return ps(`$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${q(lnk)}');$s.TargetPath='${q(target)}';$s.Arguments='${q(argsStr)}';$s.WorkingDirectory='${q(BASE)}';$s.IconLocation='${q(target)},0';$s.Description='${q(desc)}';$s.Save()`);
}
async function install() {
  log("installing from", process.execPath);
  fs.copyFileSync(process.execPath, EXE + ".new");
  try { fs.rmSync(EXE, { force: true }); } catch {}
  fs.renameSync(EXE + ".new", EXE);
  // move data over from the old Documents\HomeBase install (copy, never delete)
  const old = path.join(os.homedir(), "Documents", "HomeBase", "data");
  if (fs.existsSync(old) && !fs.existsSync(path.join(DATA, "projects.json")) && !fs.existsSync(path.join(DATA, "tasks.json"))) {
    for (const n of fs.readdirSync(old)) { const f = path.join(old, n); if (n !== "secrets.json" && fs.statSync(f).isFile()) fs.copyFileSync(f, path.join(DATA, n)); }
    log("copied data from", old);
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const startMenu = path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs"), startup = path.join(startMenu, "Startup");
  const desktop = (ps("[Environment]::GetFolderPath('Desktop')").stdout || "").trim() || path.join(os.homedir(), "Desktop");
  // the old startup script is kept (renamed), so nothing is lost
  const oldVbs = path.join(startup, "HomeBase.vbs");
  if (fs.existsSync(oldVbs)) { fs.mkdirSync(path.join(BASE, "old-startup"), { recursive: true }); fs.renameSync(oldVbs, path.join(BASE, "old-startup", "HomeBase.vbs")); }
  shortcut(path.join(desktop, "HomeBase.lnk"), EXE, "", "Open Home Base");
  shortcut(path.join(startMenu, "HomeBase.lnk"), EXE, "", "Open Home Base");
  shortcut(path.join(startup, "HomeBase.lnk"), EXE, "--background", "Start Home Base when Windows starts");
  // stop an old Home Base server so the new one can take port 4321
  if (await ping()) {
    const r = cp.spawnSync("cmd", ["/c", `for /f "tokens=5" %p in ('netstat -ano ^| findstr /r /c:"127.0.0.1:${PORT} .*LISTENING"') do @echo %p`], { encoding: "utf8", windowsHide: true });
    for (const pid of new Set((r.stdout || "").split(/\s+/).filter(x => /^\d+$/.test(x)))) {
      const info = cp.spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", windowsHide: true }).stdout || "";
      if (/server\.js|HomeBase\.exe/i.test(info)) { cp.spawnSync("taskkill", ["/PID", pid, "/F"], { windowsHide: true }); log("stopped old Home Base", pid); }
    }
  }
  cp.spawn(EXE, ["--wait-port"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

// Claude Code status line bridge: `HomeBase.exe --statusline`
function statusline() {
  let input = ""; process.stdin.on("data", d => input += d);
  process.stdin.on("end", () => {
    let j = {}; try { j = JSON.parse(input); } catch {}
    const r = j.rate_limits || {}, file = path.join(DATA, "usage.json");
    if (r.five_hour || r.seven_day) {
      const u = readJSON(file, {});
      for (const k of ["five_hour", "seven_day"]) if (r[k]) u[k] = { used_percentage: r[k].used_percentage, resets_at: r[k].resets_at ? r[k].resets_at * 1000 : null };
      u.updated = Date.now(); u.source = "statusline"; try { writeJSON(file, u); } catch {}
    }
    const pct = v => (typeof v === "number" ? Math.round(v) + "%" : "–");
    process.stdout.write((r.five_hour || r.seven_day) ? `${j.model?.display_name || "Claude"} | 5h ${pct(r.five_hour?.used_percentage)} · week ${pct(r.seven_day?.used_percentage)}` : (j.model?.display_name || "Claude"));
  });
}

async function main() {
  if (has("--statusline")) return statusline();
  if (IS_SEA && WIN && path.resolve(process.execPath).toLowerCase() !== path.resolve(EXE).toLowerCase() && !has("--no-install")) { await install(); return setTimeout(() => process.exit(0), 300); }
  extractEmbedded();
  if (has("--wait-port")) for (let i = 0; i < 40 && await ping(); i++) await sleep(250);
  if (await ping()) { if (!has("--background")) openWindow(); return process.exit(0); }

  let ver = current(); const tried = new Set();
  // the updater API the app uses (Settings > Versions)
  global.HOMEBASE_UPDATER = {
    info: () => ({ running: ver, current: current(), versions: installed(), builtIn: embeddedVersion(), base: BASE, ...config(), state: readJSON(STATE, {}) }),
    check: () => checkForUpdate({ install: true }),
    use: v => { if (!installed().includes(v)) throw new Error("not installed"); setCurrent(v); relaunch(); },
    restart: () => relaunch(),
    setRepo: repo => { const c = readJSON(CFG, {}); c.repo = repo; writeJSON(CFG, c); },
    setAuto: on => { const c = readJSON(CFG, {}); c.auto = !!on; writeJSON(CFG, c); },
  };
  process.env.HOMEBASE_DATA = DATA; process.env.HOMEBASE_VERSION = ver;
  if (IS_SEA) process.env.HOMEBASE_EXE = process.execPath;
  while (ver) {
    try { log("starting version", ver); process.env.HOMEBASE_VERSION = ver; createRequire(path.join(APPS, ver, "server.js"))(path.join(APPS, ver, "server.js")); break; }
    catch (e) { log("version", ver, "failed to start:", e.stack || e); tried.add(ver); ver = installed().find(v => !tried.has(v)) || ""; if (ver) setCurrent(ver); }
  }
  if (!ver) { log("no working version"); process.exit(1); }
  if (!has("--background")) { for (let i = 0; i < 20 && !(await ping()); i++) await sleep(250); openWindow(); }
  // check for updates a minute after start, then every 6 hours
  setTimeout(() => checkForUpdate(), 60e3); setInterval(() => checkForUpdate(), 6 * 3600e3);
}
main().catch(e => { log("fatal", e.stack || e); process.exit(1); });
