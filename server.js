// Home Base: a private dashboard that runs only on your own computer.
// It talks to YOUR installed Claude Code (signed in with your own plan),
// reads Claude Code's local logs to show what your agents are doing,
// and keeps your tasks and projects in the data/ folder.
// No npm install needed. Start it with:  node server.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");

const PORT = Number(process.env.PORT) || 4321;
const HOST = "127.0.0.1"; // only this computer can open it
const ROOT = __dirname;
const DATA = process.env.HOMEBASE_DATA || path.join(ROOT, "data"); // HomeBase.exe keeps data outside the version folders
const VERSION = process.env.HOMEBASE_VERSION || (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version; } catch { return "dev"; } })();
const PUBLIC = path.join(ROOT, "public");
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
const TOKEN = crypto.randomBytes(24).toString("hex"); // new every start, guards the API

fs.mkdirSync(DATA, { recursive: true });

// ---------- tiny JSON file store ----------
function load(name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, name), "utf8")); }
  catch { return fallback; }
}
function save(name, value) {
  const file = path.join(DATA, name);
  fs.writeFileSync(file + ".tmp", JSON.stringify(value, null, 2));
  fs.renameSync(file + ".tmp", file);
}
const id = () => crypto.randomBytes(6).toString("hex");

// ---------- helpers ----------
function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}
function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [];
    req.on("data", c => { size += c.length; if (size > limit) { reject(new Error("too big")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch (e) { reject(e); } });
  });
}
const isLocalHost = h => /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(h || "");
// Your phone reaches Home Base through Tailscale ("tailscale serve"), which only your own devices can use.
// Those requests arrive with a *.ts.net address, so allow that too.
// Only THIS PC's own Tailscale name is accepted (found with the tailscale command at start), not every *.ts.net name.
let TS_NAMES = new Set(), TS_OWNER = "";
function findTailscaleName() {
  const { execFile } = require("child_process");
  const bins = process.platform === "win32" ? [path.join(process.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe"), "tailscale"] : ["tailscale"];
  const tryBin = i => { if (i >= bins.length) return;
    execFile(bins[i], ["status", "--json"], { timeout: 8000, windowsHide: true }, (err, out) => {
      if (err) return tryBin(i + 1);
      try {
        const st = JSON.parse(out), name = String(st.Self?.DNSName || "").replace(/\.$/, "").toLowerCase();
        if (/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(name)) { TS_NAMES = new Set([name]); TS_OWNER = String(st.User?.[String(st.Self?.UserID)]?.LoginName || "").toLowerCase(); }
      } catch {}
    }); };
  tryBin(0);
}
findTailscaleName(); setInterval(findTailscaleName, 10 * 60e3).unref();
const isAllowedHost = h => { if (isLocalHost(h)) return true; const name = String(h || "").toLowerCase().replace(/:\d+$/, ""); return TS_NAMES.has(name) || (load("settings.json", {}).allowedHosts || []).includes(name); };
// Through Tailscale, only YOU may use Home Base: "tailscale serve" tells us who is asking (it sets this header itself and
// removes any copy the sender tried to add). Requests from someone else's device, a shared machine, a tagged server or
// the public internet (Funnel) carry no login or a different one, and are refused.
const isAllowedPerson = req => {
  const name = String(req.headers.host || "").toLowerCase().replace(/:\d+$/, "");
  if (!TS_NAMES.has(name)) return true; // opened on this PC (localhost) or a host you allowed yourself in settings.json
  const who = String(req.headers["tailscale-user-login"] || "").toLowerCase();
  if (!who || req.headers["tailscale-funnel-request"]) return false;
  return !TS_OWNER || who === TS_OWNER || (load("settings.json", {}).allowedLogins || []).map(s => String(s).toLowerCase()).includes(who);
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES = ["default", "acceptEdits", "bypassPermissions", "plan"]; // read only, edit files, full access, plan
const MODELS = ["", "opus", "sonnet", "haiku"];
const ICON_RE = /^((?:blobs)\/)?[\w.-]+\.(png|svg|jpe?g|webp)$/i;
// Picks a fitting blob from the words in an agent's or project's name and description.
const AUTO_ICONS = [
  [/chief|architect|lead|boss|manager|orchestr|plann?/i, "blobs/blob-06.png"],
  [/bug|fix|debug|repair/i, "blobs/blob-14.png"],
  [/test|qa|verif|review|audit/i, "blobs/blob-09.png"],
  [/secur|safe|protect/i, "blobs/blob-11.png"],
  [/cod(e|er|ing)|program|develop|script|luau|engineer/i, "blobs/blob-13.png"],
  [/help|assist|find|search|look ?up|research|explor/i, "blobs/blob-08.png"],
  [/design|ui\b|art|model|blender|3d/i, "blobs/blob-10.png"],
  [/doc|writ|note|readme/i, "blobs/blob-07.png"],
  [/data|stat|analy|chart/i, "blobs/blob-15.png"],
  [/deploy|ship|release|upload|publish/i, "blobs/blob-19.png"],
  [/mail|message|notif/i, "blobs/blob-18.png"],
  [/schedul|calendar|time/i, "blobs/blob-12.png"],
  [/game|roblox|tycoon/i, "blobs/blob-16.png"],
];
const autoIcon = (text, fallback = "blobs/blob-01.png") => { for (const [re, icon] of AUTO_ICONS) if (re.test(text || "")) return icon; return fallback; };
const iconUrl = name => (ICON_RE.test(name || "") && fs.existsSync(path.join(PUBLIC, "icons", name)) ? "/icons/" + name : "");
function projects() {
  const list = load("projects.json", []);
  let changed = false;
  for (const p of list) if (!p.id) { p.id = id(); changed = true; }
  if (changed) save("projects.json", list);
  return list;
}
function projectView(p) { return { ...p, iconUrl: iconUrl(p.icon) || iconUrl(autoIcon(`${p.name} ${p.kind} ${p.text}`, "blobs/blob-04.png")), folderOk: !!p.folder && fs.existsSync(p.folder) }; }
// a folder path we can safely hand to the claude command line (cmd.exe on Windows)
const safeDir = d => typeof d === "string" && d.length < 500 && path.isAbsolute(d) && !/["%^&|<>\r\n]/.test(d) && fs.existsSync(d);
const extraDirs = p => String(p?.dirs || "").split(/\r?\n|;/).map(s => s.trim()).filter(safeDir).map(d => path.resolve(d)).slice(0, 8);
const inside = (root, f) => { const r = path.resolve(root), x = path.resolve(f); return x === r || x.startsWith(r + path.sep); };
const SKIP = /^(node_modules|\.git|\.svn|\.vs|\.vscode|__pycache__|Packages|DevPackages|\.cache|dist|build|obj|bin)$/i;
// newest files in a project folder (a quick "what changed lately")
function recentFiles(root, limit = 20) {
  const out = []; let seen = 0;
  (function walk(dir, depth) {
    if (depth > 5 || seen > 6000) return;
    for (const e of readDirSafe(dir)) {
      if (++seen > 6000) return;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP.test(e.name) && !e.name.startsWith(".")) walk(f, depth + 1); continue; }
      if (!e.isFile()) continue;
      try { const s = fs.statSync(f); out.push({ path: f, rel: path.relative(root, f), mtime: s.mtimeMs, size: s.size }); } catch {}
    }
  })(root, 0);
  return { files: out.sort((a, b) => b.mtime - a.mtime).slice(0, limit), total: out.length, capped: seen > 6000 };
}
const TEXT_EXT = /\.(luau?|lua|py|js|mjs|cjs|ts|tsx|jsx|json|md|txt|toml|ya?ml|html?|css|csv|xml|ini|cfg|bat|ps1|sh|rbxmx|gitignore)$/i;

// ---------- your agents and skills (read from Claude Code's config) ----------
function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) { const kv = line.match(/^([\w-]+):\s*(.*)$/); if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, ""); }
  return { meta, body: m[2].trim() };
}
function modelLabel(m = "") {
  m = String(m).toLowerCase();
  return m.includes("opus") ? "Opus" : m.includes("sonnet") ? "Sonnet" : m.includes("haiku") ? "Haiku" : m.includes("fable") ? "Fable" : m === "inherit" || !m ? "Default" : m;
}
function shortInput(name, input = {}) {
  const v = input.description || input.file_path || input.path || input.command || input.pattern || input.url || input.query || input.prompt || "";
  return String(v).replace(/\s+/g, " ").slice(0, 140);
}
function readDirSafe(d) { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } }
function listAgents() {
  // Only your agent team is shown. Which agents and their jobs come from data/agents.json.
  const cfg = load("agents.json", { order: [], agents: {} });
  const team = cfg.agents || {};
  const found = {};
  const agentDir = path.join(CLAUDE_DIR, "agents");
  for (const e of readDirSafe(agentDir)) {
    if (!e.isFile() || !e.name.endsWith(".md")) continue;
    const file = path.join(agentDir, e.name);
    try { const { meta, body } = frontmatter(fs.readFileSync(file, "utf8")); const name = meta.name || e.name.replace(/\.md$/, ""); found[name] = { meta, body, file }; } catch {}
  }
  // the chief may live as a skill; only pick skills that are named in agents.json
  for (const name of Object.keys(team)) {
    if (found[name]) continue;
    const file = path.join(CLAUDE_DIR, "skills", name, "SKILL.md");
    try { const { meta, body } = frontmatter(fs.readFileSync(file, "utf8")); found[name] = { meta, body, file }; } catch {}
  }
  const names = [...new Set([...(cfg.order || []), ...Object.keys(found)])].filter(n => found[n] || team[n]);
  const items = names.map(n => {
    const f = found[n] || { meta: {}, body: "", file: "" }, t = team[n] || {};
    const icon = iconUrl(t.icon) || iconUrl(autoIcon(`${n} ${t.title || ""} ${t.job || ""} ${f.meta.description || ""}`));
    let updated = ""; try { updated = fs.statSync(f.file).mtime.toISOString(); } catch {}
    return { id: n, name: n, title: t.title || n, role: t.role || "Subagent", job: t.job || f.meta.description || "", tasks: Array.isArray(t.tasks) ? t.tasks : [],
      description: f.meta.description || "", model: modelLabel(f.meta.model || (/opus/i.test(n) ? "opus" : /sonnet/i.test(n) ? "sonnet" : /haiku/i.test(n) ? "haiku" : "")),
      tools: f.meta.tools || f.meta["allowed-tools"] || "", body: f.body, file: f.file, missing: !f.file, icon, updated };
  });
  // each agent's latest job (a chat tagged with the agent) and whether it's working right now
  const all = chats();
  for (const a of items) {
    const c = all.find(x => x.agent === a.name);
    a.busy = !!c && running.has(c.id);
    if (c) { const last = [...c.messages].reverse().find(m => m.role === "claude"); a.lastJob = { chatId: c.id, title: c.title, updated: c.updated, projectId: c.projectId || "", result: last ? String(last.text || "").slice(0, 400) : "" }; }
  }
  return { dir: CLAUDE_DIR, items };
}

// ---------- rules (CLAUDE.md files) and skills ----------
const GLOBAL_RULES = path.join(CLAUDE_DIR, "CLAUDE.md");
function readText(f) { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } }
function rulesView() {
  return { global: { path: GLOBAL_RULES, text: readText(GLOBAL_RULES), exists: fs.existsSync(GLOBAL_RULES) },
    projects: projects().filter(p => p.folder && fs.existsSync(p.folder)).map(p => { const f = path.join(p.folder, "CLAUDE.md"); return { id: p.id, name: p.name, path: f, text: readText(f), exists: fs.existsSync(f) }; }) };
}
function saveRules(file, text) {
  if (fs.existsSync(file)) fs.copyFileSync(file, file + ".homebase-backup"); // one-step undo
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const SKILLS_DIR = path.join(CLAUDE_DIR, "skills");
const SKILL_ID = /^(synced\/)?[\w.-]+$/;
function listSkills() {
  const out = [];
  const scan = (dir, prefix) => {
    for (const e of readDirSafe(dir)) {
      if (!e.isDirectory()) continue;
      const file = path.join(dir, e.name, "SKILL.md");
      if (fs.existsSync(file)) { const { meta } = frontmatter(readText(file)); out.push({ id: prefix + e.name, name: meta.name || e.name, description: meta.description || "", synced: !!prefix, file }); }
      else if (!prefix && e.name === "synced") scan(path.join(dir, e.name), "synced/");
    }
  };
  scan(SKILLS_DIR, "");
  return out.sort((a, b) => a.synced - b.synced || a.name.localeCompare(b.name));
}

// ---------- give an agent a job (runs in the background, saved as a chat) ----------
const quietRes = { writeHead() {}, write() {}, end() {}, on() {}, headersSent: true };
function startAgentJob(agent, text, projectId, mode) {
  const busy = chats().find(c => c.agent === agent.name && running.has(c.id));
  if (busy) throw new Error(`${agent.title} is already working on a job. Wait for it to finish or stop it first.`);
  const isChief = agent.role === "Main agent";
  const model = ({ Opus: "opus", Sonnet: "sonnet", Haiku: "haiku" })[agent.model] || "";
  const prompt = isChief
    ? `Use the ${agent.name} skill for this job. Plan it, hand implementation to the sonnet-coder subagent and quick lookups to the haiku-helper subagent where that helps, check their work yourself, and finish with a short report of what was done.\n\nJob: ${text}`
    : `${text}\n\nWhen you're finished, give a short report of what you did.`;
  const chat = { id: id(), engine: "claude", agent: agent.name, agentFlag: !isChief && !agent.missing, title: `${agent.title}: ${text}`.slice(0, 80), cwd: "", mode: MODES.includes(mode) ? mode : "acceptEdits", model, projectId, sessionId: "", messages: [{ role: "you", text: prompt, at: new Date().toISOString() }], updated: new Date().toISOString() };
  saveChat(chat);
  runClaude(chat, prompt, quietRes);
  return chat;
}

// ---------- finding your claude command ----------
// On Windows, cmd.exe looks in the CURRENT folder before PATH. Chats run inside your project folder, so a
// "claude.cmd" or "claude.exe" planted in a downloaded project would run instead of the real Claude Code.
// So we look the command up ourselves, only in PATH (never the project folder), and run it by its full path.
function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  if (process.platform !== "win32") return "claude";
  const exts = [".exe", ".cmd", ".bat"];
  const dirs = String(process.env.PATH || "").split(";").map(d => d.trim().replace(/^"|"$/g, "")).filter(d => d && path.isAbsolute(d));
  dirs.push(path.join(os.homedir(), ".local", "bin"), path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "npm"));
  for (const d of dirs) for (const e of exts) { const f = path.join(d, "claude" + e); try { if (fs.statSync(f).isFile()) return f; } catch {} }
  return "";
}
// Returns [command, args, options] for spawn. A .exe runs directly (no shell at all); a .cmd/.bat needs cmd.exe.
function claudeCommand(args) {
  const bin = findClaude();
  if (!bin) { const e = new Error("not found"); e.code = "ENOENT"; throw e; }
  if (process.platform !== "win32" || /\.exe$/i.test(bin)) return [bin, args, { shell: false }];
  if (/["%^&|<>\r\n]/.test(bin)) throw new Error("The path to the claude command has unusual characters, so Home Base won't run it: " + bin);
  const q = a => (/[\s()]/.test(a) ? `"${a}"` : a); // shell:true joins args, so quote paths with spaces
  return [`"${bin}"`, args.map(q), { shell: true }];
}

// ---------- connections ----------
const { execFile } = require("child_process");
function claudeStatus() {
  return new Promise(resolve => {
    let cmd; try { cmd = claudeCommand(["--version"]); } catch (e) { cmd = null; }
    const done = (err, out) => {
      let mcp = [];
      try {
        const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude.json"), "utf8"));
        mcp = Object.entries(cfg.mcpServers || {}).map(([name, v]) => ({ name, type: v.type || (v.command ? "local" : "remote") })); // names only, never secrets
      } catch {}
      resolve({ installed: !err, version: err ? "" : String(out).trim(), mcp });
    };
    if (!cmd) return done(new Error("not found"));
    execFile(cmd[0], cmd[1], { ...cmd[2], timeout: 15000, windowsHide: true }, done);
  });
}
// ---------- usage limits ----------
// Two sources: (1) Claude Code's status line, which gets your plan's 5-hour and weekly usage
// (usage-statusline.js writes it to data/usage.json), and (2) rate-limit events seen in Home Base chats.
const toMs = t => (t ? (t < 1e12 ? t * 1000 : t) : null);
function recordRateLimit(info) {
  const u = load("usage.json", {});
  const type = info.rateLimitType || info.rate_limit_type || "five_hour";
  const pct = typeof info.utilization === "number" ? (info.utilization <= 1 ? info.utilization * 100 : info.utilization) : (u[type]?.used_percentage ?? null);
  u[type] = { used_percentage: pct, resets_at: toMs(info.resetsAt || info.resets_at) || u[type]?.resets_at || null, status: info.status };
  u.updated = Date.now(); u.source = "chat"; save("usage.json", u);
}
const SETTINGS = path.join(CLAUDE_DIR, "settings.json");
const BRIDGE = path.join(ROOT, "usage-statusline.js");
function trackingState() {
  let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(SETTINGS, "utf8")); } catch {}
  const cmd = cfg.statusLine?.command || "";
  const ours = cmd.includes("usage-statusline.js") || cmd.includes("--statusline");
  return { on: ours, otherStatusLine: !!cmd && !ours };
}
function setTracking(on) {
  let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(SETTINGS, "utf8")); } catch (e) { if (fs.existsSync(SETTINGS)) throw new Error("Couldn't read Claude Code's settings.json, so I left it alone."); }
  const st = trackingState();
  if (on) {
    if (st.otherStatusLine) throw new Error("You already have your own status line in Claude Code, so I didn't replace it.");
    if (fs.existsSync(SETTINGS)) fs.copyFileSync(SETTINGS, SETTINGS + ".homebase-backup");
    cfg.statusLine = { type: "command", command: process.env.HOMEBASE_EXE ? `"${process.env.HOMEBASE_EXE}" --statusline` : `"${process.execPath}" "${BRIDGE}"` };
  } else if (st.on) delete cfg.statusLine;
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify(cfg, null, 2));
  return trackingState();
}

// ---------- chatting with your own Claude Code ----------
const running = new Map(); // chatId -> child process
function stopChild(child) {
  if (!child) return;
  if (process.platform === "win32" && child.pid) spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  else child.kill();
}
const ATTACH = path.join(DATA, "attachments");
const COWORK = `You are helping in "Cowork" mode: everyday work, not programming. The person may not be technical.
Help with things like writing and editing documents, planning, research, summarising files, organising folders and making spreadsheets.
Answer in plain, friendly language, keep it short, and avoid code unless they ask for it. When you create or change files, say where they are.`;
function runClaude(chat, prompt, res) {
  // attachments: saved files Claude reads with its Read tool (images too)
  const att = (chat.messages[chat.messages.length - 1]?.files_in || []).filter(f => inside(ATTACH, f) && fs.existsSync(f));
  if (att.length) prompt += `\n\nI attached ${att.length > 1 ? "these files" : "this file"}. Read ${att.length > 1 ? "them" : "it"} first:\n` + att.map(f => "- " + f).join("\n");
  if (chat.style === "cowork" && !chat.sessionId) prompt = COWORK + "\n\n---\n\n" + prompt;
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", chat.mode];
  if (chat.sessionId && UUID.test(chat.sessionId)) args.push("--resume", chat.sessionId);
  if (MODELS.includes(chat.model) && chat.model) args.push("--model", chat.model);
  // an agent job runs AS that agent; the name comes from ~/.claude/agents, checked below
  if (chat.agentFlag && /^[\w.-]+$/.test(chat.agent || "")) args.push("--agent", chat.agent);
  // note: no --bare / --setting-sources, so CLAUDE.md, skills, agents and settings all load as normal
  const proj = chat.projectId ? projects().find(x => x.id === chat.projectId) : null;
  const folder = proj?.folder || chat.cwd || "";
  if (folder && !fs.existsSync(folder)) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    res.write(`data: ${JSON.stringify({ type: "error", text: `The project folder "${folder}" doesn't exist on this PC. Fix it on the Projects page.` })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "done" })}\n\n`); chat.messages.pop(); saveChat(chat); return res.end();
  }
  const cwd = folder || (chat.style === "cowork" && fs.existsSync(path.join(os.homedir(), "Documents")) ? path.join(os.homedir(), "Documents") : os.homedir());
  // let Claude also write to its own memory/knowledge folder and the project's extra folders
  const chatAttach = path.join(ATTACH, chat.id);
  for (const d of [CLAUDE_DIR, ...extraDirs(proj), chatAttach]) if (safeDir(d) && path.resolve(d) !== path.resolve(cwd)) args.push("--add-dir", d);
  let child;
  try { const [bin, a, o] = claudeCommand(args); child = spawn(bin, a, { ...o, cwd, env: process.env, windowsHide: true }); }
  catch (e) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    res.write(`data: ${JSON.stringify({ type: "error", text: e.code === "ENOENT" ? "Couldn't find the `claude` command. Install Claude Code and sign in first (see README)." : e.message })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "done" })}\n\n`); return res.end();
  }
  child.stdout.setEncoding("utf8");
  running.set(chat.id, child);
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
  const emit = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const reply = { role: "claude", text: "", tools: [], files: [], at: new Date().toISOString() };
  let buf = "", errText = "";
  child.stdin.end(prompt);
  child.stdout.on("data", d => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.session_id && UUID.test(ev.session_id)) chat.sessionId = ev.session_id;
      if (ev.type === "assistant") for (const c of ev.message?.content || []) {
        if (c.type === "text") { reply.text += (reply.text ? "\n\n" : "") + c.text; emit({ type: "text", text: c.text }); }
        if (c.type === "tool_use") {
          const t = { tool: c.name, text: shortInput(c.name, c.input) }; reply.tools.push(t); emit({ type: "tool", ...t });
          const f = c.input?.file_path || c.input?.notebook_path;
          if (f && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(c.name) && !reply.files.includes(f)) { reply.files.push(f); emit({ type: "file", path: f }); }
        }
      }
      if (ev.type === "rate_limit_event" && ev.rate_limit_info) recordRateLimit(ev.rate_limit_info);
      if (ev.type === "result") { reply.cost = ev.total_cost_usd; if (ev.is_error && !reply.text) emit({ type: "error", text: ev.result || "Claude Code reported an error." }); if (ev.permission_denials?.length) { const tools = [...new Set(ev.permission_denials.map(p => p.tool_name))]; reply.denied = tools; emit({ type: "denied", tools, mode: chat.mode }); } }
    }
  });
  child.stderr.on("data", d => { errText += d; });
  child.on("error", e => { emit({ type: "error", text: e.code === "ENOENT" ? "Couldn't find the `claude` command. Install Claude Code and sign in first (see README)." : e.message }); });
  child.on("close", code => {
    running.delete(chat.id);
    if (code && !reply.text) { const msg = errText.trim().slice(-600) || `Claude Code stopped (code ${code}).`; emit({ type: "error", text: msg }); if (chat.agent) reply.text = "Problem: " + msg; }
    if (reply.text || reply.tools.length || reply.denied) chat.messages.push(reply);
    chat.updated = new Date().toISOString();
    saveChat(chat);
    emit({ type: "done", sessionId: chat.sessionId });
    res.end();
  });
  res.on("close", () => { /* keep running even if the tab closes; reply is saved */ });
}
function chats() { return load("chats.json", []); }
function saveChat(chat) { const all = chats().filter(c => c.id !== chat.id); all.unshift(chat); save("chats.json", all.slice(0, 200)); }

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  try {
    if (!isAllowedHost(req.headers.host)) return send(res, 403, { error: "local only" });
    if (!isAllowedPerson(req)) return send(res, 403, { error: "Only the owner of this PC's Tailscale account can open Home Base." });
    const url = new URL(req.url, `http://${req.headers.host}`);
    const p = url.pathname;

    if (!p.startsWith("/api/")) {
      if (p === "/" || p === "/index.html") {
        const html = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8").replace("__TOKEN__", TOKEN);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'" });
        return res.end(html);
      }
      // installable app: manifest + a tiny service worker (it never caches /api/)
      if (p === "/manifest.webmanifest" || p === "/sw.js") {
        const f = path.join(PUBLIC, p.slice(1));
        res.writeHead(200, { "Content-Type": p === "/sw.js" ? "text/javascript; charset=utf-8" : "application/manifest+json", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
        return res.end(fs.readFileSync(f));
      }
      const im = p.match(/^\/icons\/((?:blobs\/)?[\w.-]+\.(png|svg|jpe?g|webp))$/i);
      if (im && fs.existsSync(path.join(PUBLIC, "icons", im[1]))) {
        const type = { png: "image/png", svg: "image/svg+xml", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" }[im[2].toLowerCase()];
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" });
        return res.end(fs.readFileSync(path.join(PUBLIC, "icons", im[1])));
      }
      return send(res, 404, "Not found", "text/plain");
    }
    // every API call must carry this run's token and come from this page
    if (req.headers["x-home-token"] !== TOKEN) return send(res, 401, { error: "bad token, reload the page" });
    if (req.headers.origin && !isAllowedHost(req.headers.origin.replace(/^https?:\/\//, ""))) return send(res, 403, { error: "bad origin" });

    // projects (your portfolio)
    if (p === "/api/projects" && req.method === "GET") return send(res, 200, projects().map(projectView));
    if (p === "/api/projects" && req.method === "POST") {
      const b = await readBody(req); const list = projects();
      const clean = x => ({ name: String(x.name || "").trim().slice(0, 80), kind: String(x.kind || "").slice(0, 80), status: String(x.status || "").slice(0, 40), text: String(x.text || "").slice(0, 600), tools: String(x.tools || "").slice(0, 120), folder: String(x.folder || "").trim().slice(0, 500), link: /^https:\/\//.test(x.link || "") ? String(x.link).slice(0, 300) : "", icon: ICON_RE.test(x.icon || "") ? x.icon : "", dirs: String(x.dirs || "").slice(0, 2000), notes: String(x.notes || "").slice(0, 10000) });
      const v = clean(b); if (!v.name) return send(res, 400, { error: "Give the project a name." });
      for (const k of ["dirs", "notes"]) if (typeof b[k] !== "string") delete v[k]; // keep what's saved if the form didn't send it
      const old = b.id && list.find(x => x.id === b.id);
      if (old) Object.assign(old, v); else list.unshift({ id: id(), ...v });
      save("projects.json", list); return send(res, 200, projectView(old || list[0]));
    }
    const pm = p.match(/^\/api\/projects\/([0-9a-f]{12})(\/notes|\/files|\/file|\/open)?$/);
    if (pm && !pm[2] && req.method === "DELETE") { save("projects.json", projects().filter(x => x.id !== pm[1])); return send(res, 200, { ok: true }); }
    if (pm && pm[2]) {
      const list = projects(), proj = list.find(x => x.id === pm[1]); if (!proj) return send(res, 404, { error: "no project" });
      const roots = [proj.folder, ...extraDirs(proj)].filter(d => d && fs.existsSync(d));
      if (pm[2] === "/notes" && req.method === "PUT") { const b = await readBody(req); proj.notes = String(b.notes || "").slice(0, 10000); save("projects.json", list); return send(res, 200, { ok: true }); }
      if (pm[2] === "/files") {
        if (!roots[0]) return send(res, 200, { files: [], total: 0, roots: [] });
        const all = roots.map(r => ({ root: r, ...recentFiles(r, 25) }));
        const files = all.flatMap(x => x.files).sort((a, b) => b.mtime - a.mtime).slice(0, 25);
        return send(res, 200, { files, total: all.reduce((n, x) => n + x.total, 0), roots });
      }
      if (pm[2] === "/file") {
        let f = path.resolve(url.searchParams.get("path") || "");
        try { f = fs.realpathSync(f); } catch { return send(res, 404, { error: "File not found." }); }
        if (!roots.some(r => { try { return inside(fs.realpathSync(r), f); } catch { return false; } })) return send(res, 403, { error: "That file isn't inside this project's folders." });
        let st; try { st = fs.statSync(f); } catch { return send(res, 404, { error: "File not found." }); }
        if (!st.isFile()) return send(res, 400, { error: "Not a file." });
        if (!TEXT_EXT.test(f)) return send(res, 200, { path: f, size: st.size, mtime: st.mtimeMs, text: null });
        const buf = Buffer.alloc(Math.min(st.size, 300000)); const fd = fs.openSync(f, "r"); try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
        return send(res, 200, { path: f, size: st.size, mtime: st.mtimeMs, text: buf.toString("utf8"), cut: st.size > buf.length });
      }
      if (pm[2] === "/open" && req.method === "POST") {
        const b = await readBody(req); const target = b.path ? path.resolve(String(b.path)) : roots[0];
        if (!target || !roots.some(r => inside(r, target))) return send(res, 400, { error: "No project folder to open." });
        if (process.platform !== "win32") return send(res, 400, { error: "Opening folders only works on Windows." });
        const isFile = fs.existsSync(target) && fs.statSync(target).isFile();
        spawn(path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe"), isFile ? ["/select,", target] : [target], { detached: true, stdio: "ignore" }).unref();
        return send(res, 200, { ok: true });
      }
    }

    // folder browser (for picking a project folder)
    if (p === "/api/fs") {
      const home = os.homedir();
      const q = url.searchParams.get("path") || home;
      const dir = path.resolve(q);
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith(".") && !/^(\$|AppData$|node_modules$)/.test(e.name)).map(e => e.name).sort((a, b) => a.localeCompare(b)).slice(0, 300); }
      catch { return send(res, 404, { error: "Can't open that folder." }); }
      const shortcuts = ["Documents", "Desktop", "Downloads"].map(n => path.join(home, n)).filter(d => fs.existsSync(d));
      return send(res, 200, { path: dir, parent: path.dirname(dir) !== dir ? path.dirname(dir) : null, dirs: entries, home, shortcuts });
    }

    // icon library
    if (p === "/api/icons") { let list = []; try { list = fs.readdirSync(path.join(PUBLIC, "icons", "blobs")).filter(f => ICON_RE.test(f)).map(f => "blobs/" + f); } catch {} return send(res, 200, list); }
    const ai = p.match(/^\/api\/agents\/([\w.-]+)\/icon$/);
    if (ai && req.method === "PUT") {
      const b = await readBody(req); if (!ICON_RE.test(b.icon || "")) return send(res, 400, { error: "bad icon" });
      const cfg = load("agents.json", { order: [], agents: {} }); cfg.agents = cfg.agents || {}; cfg.agents[ai[1]] = { ...(cfg.agents[ai[1]] || {}), icon: b.icon };
      save("agents.json", cfg); return send(res, 200, { ok: true });
    }

    // tasks
    if (p === "/api/tasks" && req.method === "GET") return send(res, 200, load("tasks.json", []));
    if (p === "/api/tasks" && req.method === "POST") {
      const b = await readBody(req); const title = String(b.title || "").trim().slice(0, 300);
      if (!title) return send(res, 400, { error: "title needed" });
      const all = load("tasks.json", []); const t = { id: id(), title, project: String(b.project || "").slice(0, 80), done: false, created: new Date().toISOString() };
      all.unshift(t); save("tasks.json", all); return send(res, 200, t);
    }
    const tm = p.match(/^\/api\/tasks\/([0-9a-f]{12})$/);
    if (tm) {
      const all = load("tasks.json", []); const t = all.find(x => x.id === tm[1]); if (!t) return send(res, 404, { error: "no task" });
      if (req.method === "DELETE") { save("tasks.json", all.filter(x => x !== t)); return send(res, 200, { ok: true }); }
      if (req.method === "PATCH") { const b = await readBody(req); if ("done" in b) { t.done = !!b.done; t.doneAt = t.done ? new Date().toISOString() : undefined; } if (b.title) t.title = String(b.title).slice(0, 300); if (typeof b.project === "string") t.project = b.project.slice(0, 80); save("tasks.json", all); return send(res, 200, t); }
    }

    // settings (your name)
    if (p === "/api/settings" && req.method === "GET") { const st = load("settings.json", {}); return send(res, 200, { name: st.name || "" }); }
    if (p === "/api/settings" && req.method === "PUT") { const b = await readBody(req); const st = load("settings.json", {}); st.name = String(b.name || "").trim().slice(0, 40); save("settings.json", st); return send(res, 200, { name: st.name }); }

    // usage
    // versions & updates (only when started by HomeBase.exe)
    if (p === "/api/versions" && req.method === "GET") { const U = global.HOMEBASE_UPDATER; return send(res, 200, U ? { managed: true, ...U.info() } : { managed: false, current: VERSION, versions: [VERSION] }); }
    if (p.startsWith("/api/versions/") && req.method === "POST") {
      const U = global.HOMEBASE_UPDATER; if (!U) return send(res, 400, { error: "Open Home Base with HomeBase.exe to use versions and updates." });
      const b = await readBody(req), what = p.slice(14);
      if (what === "check") return send(res, 200, await U.check());
      if (what === "use") { if (!/^\d+\.\d+\.\d+$/.test(b.version || "")) return send(res, 400, { error: "bad version" }); send(res, 200, { ok: true }); return setTimeout(() => U.use(b.version), 200); }
      if (what === "restart") { send(res, 200, { ok: true }); return setTimeout(() => U.restart(), 200); }
      if (what === "repo") { const r = String(b.repo || "").trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$|\/$/g, ""); if (r && !/^[\w.-]+\/[\w.-]+$/.test(r)) return send(res, 400, { error: "Use owner/name, like nightfallix/home-base." }); U.setRepo(r); return send(res, 200, U.info()); }
      if (what === "auto") { U.setAuto(!!b.on); return send(res, 200, U.info()); }
      return send(res, 404, { error: "not found" });
    }
    if (p === "/api/usage" && req.method === "GET") return send(res, 200, { ...load("usage.json", {}), tracking: trackingState() });
    if (p === "/api/usage/tracking" && req.method === "POST") { const b = await readBody(req); return send(res, 200, setTracking(!!b.on)); }

    // agents
    if (p === "/api/agents") return send(res, 200, listAgents());
    const aj = p.match(/^\/api\/agents\/([\w.-]+)\/(job|stop)$/);
    if (aj && req.method === "POST") {
      const agent = listAgents().items.find(a => a.name === aj[1]); if (!agent) return send(res, 404, { error: "no such agent" });
      if (aj[2] === "stop") { const c = chats().find(x => x.agent === agent.name && running.has(x.id)); if (c) stopChild(running.get(c.id)); return send(res, 200, { ok: true }); }
      const b = await readBody(req); const text = String(b.text || "").trim().slice(0, 20000);
      if (!text) return send(res, 400, { error: "Write the job first." });
      const projectId = /^[0-9a-f]{12}$/.test(b.projectId || "") ? b.projectId : "";
      try { const chat = startAgentJob(agent, text, projectId, b.mode); return send(res, 200, { chatId: chat.id }); }
      catch (e) { return send(res, 409, { error: e.message }); }
    }

    // rules (CLAUDE.md) and skills
    if (p === "/api/rules" && req.method === "GET") return send(res, 200, rulesView());
    if (p === "/api/rules" && req.method === "PUT") {
      const b = await readBody(req); const text = String(b.text ?? "").slice(0, 200000);
      let file = "";
      if (b.target === "global") file = GLOBAL_RULES;
      else { const proj = projects().find(x => x.id === b.target); if (proj?.folder && fs.existsSync(proj.folder)) file = path.join(proj.folder, "CLAUDE.md"); }
      if (!file) return send(res, 400, { error: "Unknown rules file." });
      saveRules(file, text); return send(res, 200, { ok: true, path: file });
    }
    if (p === "/api/skills") return send(res, 200, { dir: SKILLS_DIR, items: listSkills().map(({ file, ...s }) => s) });
    if (p === "/api/skill") {
      const sid = url.searchParams.get("id") || ""; if (!SKILL_ID.test(sid)) return send(res, 400, { error: "bad skill" });
      const s = listSkills().find(x => x.id === sid); if (!s) return send(res, 404, { error: "Skill not found." });
      return send(res, 200, { ...s, text: readText(s.file) });
    }

    // connections
    if (p === "/api/connections" && req.method === "GET") return send(res, 200, { claude: await claudeStatus() });
    // chats
    if (p === "/api/chats" && req.method === "GET") {
      const q = String(url.searchParams.get("q") || "").toLowerCase().slice(0, 100);
      const list = q ? chats().filter(c => (c.title || "").toLowerCase().includes(q) || c.messages.some(m => String(m.text || "").toLowerCase().includes(q))) : chats();
      return send(res, 200, list.map(c => ({ style: c.style || "code", id: c.id, title: c.title, engine: c.engine || "claude", updated: c.updated, cwd: c.cwd, projectId: c.projectId || "", mode: c.mode, agent: c.agent || "", busy: running.has(c.id) })));
    }
    if (p === "/api/chats" && req.method === "POST") {
      const b = await readBody(req);
      const chat = { id: id(), engine: "claude", style: b.style === "cowork" ? "cowork" : "code", title: String(b.title || "New chat").slice(0, 80), cwd: String(b.cwd || "").slice(0, 500), mode: MODES.includes(b.mode) ? b.mode : "acceptEdits", model: MODELS.includes(b.model) ? b.model : "", projectId: /^[0-9a-f]{12}$/.test(b.projectId || "") ? b.projectId : "", sessionId: "", messages: [], updated: new Date().toISOString() };
      saveChat(chat); return send(res, 200, chat);
    }
    const cm = p.match(/^\/api\/chats\/([0-9a-f]{12})(\/send|\/stop|\/attach)?$/);
    if (cm) {
      const chat = chats().find(c => c.id === cm[1]); if (!chat) return send(res, 404, { error: "no chat" });
      if (!cm[2] && req.method === "GET") return send(res, 200, { ...chat, busy: running.has(chat.id) });
      if (!cm[2] && req.method === "DELETE") { save("chats.json", chats().filter(c => c.id !== chat.id)); fs.rmSync(path.join(ATTACH, chat.id), { recursive: true, force: true }); return send(res, 200, { ok: true }); }
      if (!cm[2] && req.method === "PATCH") { const b = await readBody(req); if (MODES.includes(b.mode)) chat.mode = b.mode; if (b.style === "code" || b.style === "cowork") { if (b.style !== chat.style) chat.sessionId = ""; chat.style = b.style; } if (MODELS.includes(b.model)) chat.model = b.model; if (typeof b.projectId === "string" && (b.projectId === "" || /^[0-9a-f]{12}$/.test(b.projectId))) { if (b.projectId !== chat.projectId) chat.sessionId = ""; chat.projectId = b.projectId; } if (typeof b.cwd === "string") chat.cwd = b.cwd.slice(0, 500); if (b.title) chat.title = String(b.title).slice(0, 80); saveChat(chat); return send(res, 200, chat); }
      if (cm[2] === "/attach" && req.method === "POST") {
        const b = await readBody(req, 26e6); // up to ~19 MB per file (sent as base64)
        const name = String(b.name || "file").replace(/[^\w.\- ()]/g, "_").replace(/^\.+/, "").slice(-80) || "file";
        const data = Buffer.from(String(b.data || ""), "base64");
        if (!data.length) return send(res, 400, { error: "That file is empty." });
        if (data.length > 19e6) return send(res, 400, { error: "That file is too big (max 19 MB)." });
        const dir = path.join(ATTACH, chat.id); fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, Date.now().toString(36) + "-" + name);
        fs.writeFileSync(file, data);
        return send(res, 200, { path: file, name, size: data.length });
      }
      if (cm[2] === "/stop") { stopChild(running.get(chat.id)); return send(res, 200, { ok: true }); }
      if (cm[2] === "/send" && req.method === "POST") {
        if (running.has(chat.id)) return send(res, 409, { error: "Claude is still answering in this chat" });
        const b = await readBody(req); let text = String(b.text || "").trim().slice(0, 20000);
        const filesIn = (Array.isArray(b.files) ? b.files : []).map(String).filter(f => inside(path.join(ATTACH, chat.id), path.resolve(f)) && fs.existsSync(f)).slice(0, 10);
        if (!text && !filesIn.length) return send(res, 400, { error: "empty message" });
        if (!chat.messages.length && chat.title === "New chat") chat.title = text.slice(0, 60);
        if (!text) text = "Have a look at the attached file" + (filesIn.length > 1 ? "s." : ".");
        chat.messages.push({ role: "you", text, at: new Date().toISOString(), ...(filesIn.length ? { files_in: filesIn } : {}) });
        return runClaude(chat, text, res);
      }
    }
    send(res, 404, { error: "unknown" });
  } catch (e) { if (!res.headersSent) send(res, 500, { error: e.message }); else res.end(); }
});

server.on("error", e => { if (e.code === "EADDRINUSE") { console.log("Home Base is already running at http://localhost:" + PORT); process.exit(0); } throw e; });
server.listen(PORT, HOST, () => {
  console.log(`\n  Home Base is running:  http://localhost:${PORT}\n  Only this computer can open it. Press Ctrl+C to stop.\n`);
});
