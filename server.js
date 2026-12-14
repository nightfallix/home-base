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
  if (chat.engine === "codex") return runCodex(chat, prompt, res, cwd);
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
    saveChat(chat); try { notifyFinished(chat, reply, code); } catch {}
    emit({ type: "done", sessionId: chat.sessionId });
    res.end();
  });
  res.on("close", () => { /* keep running even if the tab closes; reply is saved */ });
}
// ---------- ChatGPT Codex (optional second engine) ----------
// Uses YOUR installed Codex CLI, signed in with your own ChatGPT account. Home Base never sees a password or key.
function findCodex() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  if (process.platform !== "win32") return "codex";
  const exts = [".exe", ".cmd", ".bat"];
  const dirs = String(process.env.PATH || "").split(";").map(d => d.trim().replace(/^"|"$/g, "")).filter(d => d && path.isAbsolute(d));
  dirs.push(path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "npm"), path.join(os.homedir(), ".local", "bin"));
  for (const d of dirs) for (const e of exts) { const f = path.join(d, "codex" + e); try { if (fs.statSync(f).isFile()) return f; } catch {} }
  return "";
}
function codexCommand(args) {
  const bin = findCodex();
  if (!bin) { const e = new Error("not found"); e.code = "ENOENT"; throw e; }
  if (process.platform !== "win32" || /\.exe$/i.test(bin)) return [bin, args, { shell: false }];
  if (/["%^&|<>\r\n]/.test(bin)) throw new Error("The path to the codex command has unusual characters, so Home Base won't run it: " + bin);
  const q = a => (/[\s()]/.test(a) ? `"${a}"` : a);
  return [`"${bin}"`, args.map(q), { shell: true }];
}
function codexStatus() {
  return new Promise(resolve => {
    let ver, login;
    try { ver = codexCommand(["--version"]); login = codexCommand(["login", "status"]); } catch { return resolve({ installed: false, version: "", signedIn: false, how: "" }); }
    execFile(ver[0], ver[1], { ...ver[2], timeout: 15000, windowsHide: true }, (err, out) => {
      if (err) return resolve({ installed: false, version: "", signedIn: false, how: "" });
      execFile(login[0], login[1], { ...login[2], timeout: 15000, windowsHide: true }, (e2, o2, s2) => {
        const txt = String(o2 || "") + String(s2 || "");
        resolve({ installed: true, version: String(out).trim().slice(0, 80), signedIn: !e2 && /logged in/i.test(txt), how: /chatgpt/i.test(txt) ? "ChatGPT account" : /api key/i.test(txt) ? "API key" : "" });
      });
    });
  });
}
// opens a normal terminal window on this PC so you can install Codex and sign in yourself (Windows only)
function openCodexSetup() {
  if (process.platform !== "win32") throw new Error("Open a terminal and run: npm install -g @openai/codex  then: codex login");
  const f = path.join(DATA, "codex-setup.cmd");
  fs.writeFileSync(f, "@echo off\r\ntitle Codex sign-in\r\n" + (findCodex() ? "" : "echo Installing Codex...\r\ncall npm install -g @openai/codex\r\n") + "echo A browser window will open. Choose \"Sign in with ChatGPT\".\r\ncall codex login\r\necho.\r\necho Done. You can close this window and press Check again in Home Base.\r\npause\r\n");
  spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"), ["/c", "start", "\"Codex sign-in\"", `"${f}"`], { detached: true, stdio: "ignore", windowsVerbatimArguments: true }).unref();
}
const SANDBOX = { default: "read-only", plan: "read-only", acceptEdits: "workspace-write", bypassPermissions: "danger-full-access" };
function runCodex(chat, prompt, res, cwd) {
  const args = ["exec", "--json", "--skip-git-repo-check", "--sandbox", SANDBOX[chat.mode] || "workspace-write"];
  const chatAttach = path.join(ATTACH, chat.id);
  if (fs.existsSync(chatAttach) && safeDir(chatAttach)) args.push("--add-dir", chatAttach);
  if (chat.sessionId && /^[\w-]{8,80}$/.test(chat.sessionId)) args.push("resume", chat.sessionId);
  args.push("-"); // the message itself goes in through stdin, never on the command line
  const emit = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  let child;
  try { const [bin, a, o] = codexCommand(args); child = spawn(bin, a, { ...o, cwd, env: process.env, windowsHide: true }); }
  catch (e) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    emit({ type: "error", text: e.code === "ENOENT" ? "Couldn't find Codex. Open Connections and press “Set up Codex”." : e.message }); emit({ type: "done" }); return res.end();
  }
  child.stdout.setEncoding("utf8");
  running.set(chat.id, child);
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
  const reply = { role: "claude", engine: "codex", text: "", tools: [], files: [], at: new Date().toISOString() };
  let buf = "", errText = "";
  child.stdin.end(prompt);
  child.stdout.on("data", d => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === "thread.started" && /^[\w-]{8,80}$/.test(ev.thread_id || "")) chat.sessionId = ev.thread_id;
      const it = ev.item || {};
      if (ev.type === "item.started" && it.type === "command_execution") { const t = { tool: "Run", text: String(it.command || "").slice(0, 160) }; reply.tools.push(t); emit({ type: "tool", ...t }); }
      if (ev.type === "item.completed" && it.type === "file_change") for (const ch of it.changes || []) { const f = ch.path; if (f && !reply.files.includes(f)) { reply.files.push(f); reply.tools.push({ tool: "Edit", text: f }); emit({ type: "tool", tool: "Edit", text: f }); emit({ type: "file", path: f }); } }
      if (ev.type === "item.completed" && it.type === "web_search") { const t = { tool: "WebSearch", text: String(it.query || "").slice(0, 160) }; reply.tools.push(t); emit({ type: "tool", ...t }); }
      if (ev.type === "item.completed" && it.type === "agent_message" && it.text) { reply.text += (reply.text ? "\n\n" : "") + it.text; emit({ type: "text", text: it.text }); }
      if (ev.type === "turn.failed" || ev.type === "error") emit({ type: "error", text: String(ev.error?.message || ev.message || "Codex reported an error.").slice(0, 600) });
    }
  });
  child.stderr.on("data", d => { errText += d; });
  child.on("error", e => emit({ type: "error", text: e.code === "ENOENT" ? "Couldn't find Codex. Open Connections and press “Set up Codex”." : e.message }));
  child.on("close", code => {
    running.delete(chat.id);
    if (code && !reply.text) { let msg = errText.trim().slice(-600) || `Codex stopped (code ${code}).`; if (/login|auth|sign in|401/i.test(msg)) msg = "Codex isn't signed in. Open Connections and press “Set up Codex”.\n\n" + msg; emit({ type: "error", text: msg }); }
    if (reply.text || reply.tools.length) chat.messages.push(reply);
    chat.updated = new Date().toISOString(); saveChat(chat); try { notifyFinished(chat, reply, code); } catch {}
    emit({ type: "done", sessionId: chat.sessionId }); res.end();
  });
}

// ---------- live activity: who is working right now ----------
// Reads the logs Claude Code (and Codex) already keep on this PC, so it also sees sessions started in the
// terminal or the desktop app's Code tab. It only reads model, folder, time and tool names: never your messages.
const CODEX_DIR = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
function readEnds(file, size) {
  let head = "", tail = "";
  try {
    const fd = fs.openSync(file, "r");
    try {
      const st = fs.fstatSync(fd), hb = Buffer.alloc(Math.min(8192, st.size)); fs.readSync(fd, hb, 0, hb.length, 0); head = hb.toString("utf8");
      const n = Math.min(size, st.size), tb = Buffer.alloc(n); fs.readSync(fd, tb, 0, n, st.size - n); tail = tb.toString("utf8");
    } finally { fs.closeSync(fd); }
  } catch {}
  const lines = s => s.split("\n").map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return { head: lines(head), tail: lines(tail) };
}
const family = m => (/fable/i.test(m) ? "fable" : /opus/i.test(m) ? "opus" : /sonnet/i.test(m) ? "sonnet" : /haiku/i.test(m) ? "haiku" : /gpt|codex|o\d/i.test(m) ? "codex" : "");
function projectFor(cwd) {
  if (!cwd) return { name: "", projectId: "" };
  const norm = p => path.resolve(p).toLowerCase().replace(/[\\/]+$/, "");
  const c = norm(cwd);
  for (const p of projects()) if (p.folder) { const f = norm(p.folder); if (c === f || c.startsWith(f + path.sep)) return { name: p.name, projectId: p.id }; }
  return { name: path.basename(cwd) || cwd, projectId: "" };
}
function shortDoing(name, input) {
  const f = input?.file_path || input?.notebook_path || input?.path;
  const verbs = { Read: "Reading", Edit: "Editing", MultiEdit: "Editing", Write: "Writing", Bash: "Running a command", Grep: "Searching the code", Glob: "Looking for files", WebSearch: "Searching the web", WebFetch: "Reading a web page", Task: "Handing work to a helper", Agent: "Handing work to a helper", TodoWrite: "Planning" };
  return (verbs[name] || name) + (f ? " " + path.basename(String(f)) : "");
}
let ACT_CACHE = { at: 0, data: null };
// working = a tool is still running (up to 15 min), Claude is thinking (up to 10 min), or anything written in the last 90 s
function isLive(state, age, LIVE) {
  if (state === "tool") return age < 15 * 60e3;
  if (state === "thinking") return age < 10 * 60e3;
  if (state === "done") return age < 15e3;
  return age < LIVE;
}
function activity() {
  if (Date.now() - ACT_CACHE.at < 3000 && ACT_CACHE.data) return ACT_CACHE.data;
  const now = Date.now(), WINDOW = 30 * 60e3, LIVE = 90e3, out = [];
  const consider = (file, kind) => { let st; try { st = fs.statSync(file); } catch { return; } if (now - st.mtimeMs < WINDOW) out.push({ file, kind, mtime: st.mtimeMs }); };
  const proj = path.join(CLAUDE_DIR, "projects");
  for (const d of readDirSafe(proj)) {
    if (!d.isDirectory()) continue;
    const dir = path.join(proj, d.name);
    for (const e of readDirSafe(dir)) {
      if (e.isFile() && e.name.endsWith(".jsonl")) consider(path.join(dir, e.name), "claude");
      else if (e.isDirectory()) for (const s of readDirSafe(path.join(dir, e.name, "subagents"))) if (s.isFile() && s.name.endsWith(".jsonl")) consider(path.join(dir, e.name, "subagents", s.name), "subagent");
    }
  }
  for (const back of [0, 1]) { // Codex keeps sessions in sessions/YYYY/MM/DD
    const d = new Date(now - back * 864e5), p2 = n => String(n).padStart(2, "0");
    const dir = path.join(CODEX_DIR, "sessions", String(d.getFullYear()), p2(d.getMonth() + 1), p2(d.getDate()));
    for (const e of readDirSafe(dir)) if (e.isFile() && e.name.endsWith(".jsonl")) consider(path.join(dir, e.name), "codex");
  }
  out.sort((a, b) => b.mtime - a.mtime);
  const items = [];
  for (const f of out.slice(0, 25)) {
    let { head, tail } = readEnds(f.file, 96 * 1024);
    if (f.kind !== "codex" && !tail.some(l => l.type === "assistant" || l.type === "user")) tail = readEnds(f.file, 2 * 1024 * 1024).tail; // a very long last line (big tool output)
    let state = "";
    let model = "", cwd = "", doing = "", agentType = "";
    if (f.kind === "codex") {
      for (const l of head) if (l.type === "session_meta") cwd = l.payload?.cwd || cwd;
      for (const l of tail) { if (l.type === "turn_context") { model = l.payload?.model || model; cwd = l.payload?.cwd || cwd; } const pl = l.payload || {}; if (l.type === "response_item" && pl.type === "function_call") doing = pl.name === "shell" ? "Running a command" : shortDoing(pl.name, {}); }
      model = model || "codex";
    } else {
      for (const l of [...head, ...tail]) { if (l.cwd) cwd = l.cwd; if (l.agentType) agentType = l.agentType; }
      for (const l of tail) if (l.type === "assistant" && l.message) { if (l.message.model && l.message.model !== "<synthetic>") model = l.message.model; for (const c of l.message.content || []) if (c.type === "tool_use") doing = shortDoing(c.name, c.input); else if (c.type === "text" && c.text) doing = "Writing a reply"; }
      // is it mid-turn? The last real line tells: Claude asked for a tool (tool running), or a prompt/tool result is waiting for Claude
      const last = [...tail].reverse().find(l => l.type === "assistant" || l.type === "user");
      if (last?.type === "assistant") state = (last.message?.content || []).some(c => c.type === "tool_use") ? "tool" : last.message?.stop_reason === "end_turn" ? "done" : "text";
      else if (last?.type === "user") { const c = last.message?.content; const t = typeof c === "string" ? c : (c || []).map(x => x.text || "").join(" "); state = /\[Request interrupted/.test(t) ? "done" : "thinking"; if (state === "thinking" && !(Array.isArray(c) && c.some(x => x.type === "tool_result"))) doing = "Thinking…"; }
      if (!agentType && f.kind === "subagent") { try { agentType = JSON.parse(fs.readFileSync(f.file.replace(/\.jsonl$/, ".meta.json"), "utf8")).agentType || ""; } catch {} }
    }
    if (!model && !cwd) continue;
    const p = projectFor(cwd), fam = family(model);
    items.push({ id: crypto.createHash("sha1").update(f.file).digest("hex").slice(0, 12), source: f.kind === "codex" ? "codex" : "claude", subagent: f.kind === "subagent", agentType: String(agentType).slice(0, 60),
      model: String(model).slice(0, 60), family: fam, project: p.name, projectId: p.projectId, doing: doing.slice(0, 120), live: isLive(state, now - f.mtime, LIVE), last: new Date(f.mtime).toISOString() });
  }
  // Home Base's own chats and agent jobs that are running right now always count as working
  for (const c of chats()) if (running.has(c.id) && c.engine !== "codex" && !items.some(x => x.live && x.project === (projects().find(p => p.id === c.projectId)?.name || ""))) {
    const fam = c.model || (c.agent ? family(c.agent) : "") || "";
    items.unshift({ id: "hb-" + c.id, source: "claude", subagent: false, agentType: "", model: fam || "Claude", family: family(fam), project: projects().find(p => p.id === c.projectId)?.name || "", projectId: c.projectId || "", doing: "Working in Home Base: " + String(c.title).slice(0, 80), live: true, last: c.updated });
  }
  ACT_CACHE = { at: Date.now(), data: { items, checked: new Date().toISOString(), watching: proj, found: out.length } };
  return ACT_CACHE.data;
}
// ---------- settings (name, look, notifications) ----------
const THEMES = ["auto", "light", "dark"], ACCENTS = ["#f5b800", "#2f6fdb", "#1a9a57", "#7c4ddb", "#e2557a", "#f47230", "#18181b"];
function settingsView() {
  const st = load("settings.json", {});
  return { name: st.name || "", theme: THEMES.includes(st.theme) ? st.theme : "auto", accent: ACCENTS.includes(st.accent) ? st.accent : "", notify: { pc: st.notify?.pc !== false, app: st.notify?.app !== false } };
}

// ---------- finding a program in PATH only (never the project folder) ----------
function findOnPath(name, extra = []) {
  if (process.platform !== "win32") return name;
  const dirs = String(process.env.PATH || "").split(";").map(d => d.trim().replace(/^"|"$/g, "")).filter(d => d && path.isAbsolute(d));
  for (const d of [...dirs, ...extra]) for (const e of [".exe"]) { const f = path.join(d, name + e); try { if (fs.statSync(f).isFile()) return f; } catch {} }
  return "";
}

// ---------- notifications: something finished or needs you ----------
const EVENTS = []; let EVENT_ID = 0;
function notify(type, title, text, chatId) {
  const ev = { id: ++EVENT_ID, at: new Date().toISOString(), type, title: String(title).slice(0, 120), text: String(text || "").slice(0, 240), chatId: chatId || "" };
  EVENTS.push(ev); if (EVENTS.length > 50) EVENTS.shift();
  // a Windows notification, so you see it even when Home Base isn't open. Text goes in through
  // environment variables, so nothing in it can change the PowerShell command.
  if (process.platform === "win32" && settingsView().notify.pc) {
    const script = "$ErrorActionPreference='Stop';[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]|Out-Null;[Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom,ContentType=WindowsRuntime]|Out-Null;"
      + "$x=New-Object Windows.Data.Xml.Dom.XmlDocument;$x.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text></text><text></text></binding></visual></toast>');"
      + "$t=$x.GetElementsByTagName('text');$t.Item(0).AppendChild($x.CreateTextNode($env:HB_T))|Out-Null;$t.Item(1).AppendChild($x.CreateTextNode($env:HB_B))|Out-Null;"
      + "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))";
    try { spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, HB_T: "Home Base: " + ev.title, HB_B: ev.text }, windowsHide: true, stdio: "ignore" }).on("error", () => {}); } catch {}
  }
  return ev;
}
function notifyFinished(chat, reply, code) {
  const who = chat.agent ? (chat.title.split(":")[0] || chat.agent) : chat.engine === "codex" ? "Codex" : "Claude";
  if (reply.denied?.length) return notify("needs-you", `${who} needs your OK`, `It was blocked from: ${reply.denied.join(", ")}. Open the chat to allow it.`, chat.id);
  if (code && !reply.text) return notify("error", `${who} hit a problem`, chat.title, chat.id);
  notify("done", `${who} finished`, String(reply.text || chat.title).replace(/```[\s\S]*?```/g, " ").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim().slice(0, 200), chat.id);
}

// ---------- scheduled agent jobs ----------
const REPEATS = ["daily", "weekdays", "weekly", "hourly"];
function schedules() { return load("schedules.json", []); }
function cleanSchedule(b, old = {}) {
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time || "") ? b.time : old.time || "02:00";
  return { id: old.id || id(), agent: /^[\w.-]{1,80}$/.test(b.agent || "") ? b.agent : old.agent || "", text: String(b.text ?? old.text ?? "").trim().slice(0, 2000),
    projectId: /^[0-9a-f]{12}$/.test(b.projectId || "") ? b.projectId : "", mode: MODES.includes(b.mode) ? b.mode : old.mode || "acceptEdits",
    repeat: REPEATS.includes(b.repeat) ? b.repeat : old.repeat || "daily", time, day: Number.isInteger(+b.day) && +b.day >= 0 && +b.day <= 6 ? +b.day : old.day ?? 1,
    on: b.on === undefined ? old.on ?? true : !!b.on, created: old.created || new Date().toISOString(), lastRun: old.lastRun || "", lastChat: old.lastChat || "", lastError: old.lastError || "" };
}
// the most recent moment this schedule should have started, at or before `now`
function lastSlot(s, now) {
  const [h, m] = s.time.split(":").map(Number), d = new Date(now);
  if (s.repeat === "hourly") { d.setMinutes(m, 0, 0); if (d > now) d.setHours(d.getHours() - 1); return d; }
  d.setHours(h, m, 0, 0); if (d > now) d.setDate(d.getDate() - 1);
  for (let i = 0; i < 8; i++) {
    const wd = d.getDay();
    if (s.repeat === "daily" || (s.repeat === "weekdays" && wd >= 1 && wd <= 5) || (s.repeat === "weekly" && wd === s.day)) return d;
    d.setDate(d.getDate() - 1);
  }
  return d;
}
function runSchedule(s) {
  const agent = listAgents().items.find(a => a.name === s.agent);
  if (!agent) throw new Error("That agent isn't on this PC anymore.");
  if (!s.text) throw new Error("The job has no instructions.");
  return startAgentJob(agent, s.text, s.projectId, s.mode);
}
function tickSchedules() {
  const list = schedules(); if (!list.length) return; const now = new Date(); let changed = false;
  for (const s of list) {
    if (!s.on) continue;
    const slot = lastSlot(s, now);
    // run once per slot; if the PC was asleep, catch up only within 3 hours
    if ((!s.lastRun || new Date(s.lastRun) < slot) && slot > new Date(s.created || 0) && now - slot < 3 * 3600e3) {
      s.lastRun = now.toISOString(); changed = true;
      try { const c = runSchedule(s); s.lastChat = c.id; s.lastError = ""; }
      catch (e) { s.lastError = e.message; notify("error", "A scheduled job didn't start", e.message); }
    }
  }
  if (changed) save("schedules.json", list);
}
setInterval(() => { try { tickSchedules(); } catch {} }, 30e3).unref();

// ---------- git panel ----------
function gitBin() { return findOnPath("git", [path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "cmd")]); }
function git(cwd, args, input) {
  return new Promise(resolve => {
    const bin = gitBin(); if (!bin) return resolve({ code: -1, out: "", err: "Git isn't installed on this PC. Get it from git-scm.com." });
    const child = spawn(bin, ["-c", "color.ui=false", "-c", "core.quotepath=false", ...args], { cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let out = "", err = ""; const t = setTimeout(() => stopChild(child), 90e3);
    child.stdout.on("data", d => { if (out.length < 400e3) out += d; }); child.stderr.on("data", d => { if (err.length < 20e3) err += d; });
    child.on("error", e => { clearTimeout(t); resolve({ code: -1, out, err: e.message }); });
    child.on("close", code => { clearTimeout(t); resolve({ code, out, err }); });
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}
async function gitStatus(dir) {
  const st = await git(dir, ["status", "--porcelain=v1", "-b"]);
  if (st.code) return { repo: false, error: /not a git repository/i.test(st.err) ? "" : st.err.trim().slice(0, 300) };
  const lines = st.out.split("\n").filter(Boolean), head = lines.shift() || "";
  const files = lines.map(l => ({ x: l.slice(0, 2), path: l.slice(3).replace(/^.* -> /, "").replace(/^"|"$/g, "") })).slice(0, 300);
  const log = await git(dir, ["log", "-8", "--format=%h%x09%s%x09%cr"]);
  const m = head.match(/^## (?:No commits yet on )?([^.\s]+)(?:\.\.\.(\S+))?(?: \[(.+)\])?/) || [];
  return { repo: true, branch: m[1] || "", upstream: m[2] || "", track: m[3] || "", files, log: log.code ? [] : log.out.split("\n").filter(Boolean).map(l => { const [h, s, w] = l.split("\t"); return { hash: h, subject: s, when: w }; }) };
}

// ---------- project templates ----------
const TEMPLATES = {
  roblox: { kind: "Roblox game", tools: "Roblox Studio, Rojo, Luau", files: {
    "default.project.json": JSON.stringify({ name: "Game", tree: { $className: "DataModel", ReplicatedStorage: { Shared: { $path: "src/shared" } }, ServerScriptService: { Server: { $path: "src/server" } }, StarterPlayer: { StarterPlayerScripts: { Client: { $path: "src/client" } } } } }, null, 2) + "\n",
    "src/shared/Config.luau": "--!strict\n-- Settings shared by the server and the client\nlocal Config = {\n\tGameName = \"My Game\",\n}\n\nreturn Config\n",
    "src/server/init.server.luau": "--!strict\n-- Runs on the server when the game starts\nlocal Players = game:GetService(\"Players\")\n\nPlayers.PlayerAdded:Connect(function(player)\n\tprint(player.Name .. \" joined\")\nend)\n",
    "src/client/init.client.luau": "--!strict\n-- Runs on each player's device\nprint(\"Client started\")\n",
    "README.md": "# My Roblox game\n\nSync into Roblox Studio with Rojo: `rojo serve`, then press Connect in the Rojo plugin.\n\n- `src/server`: server scripts\n- `src/client`: player scripts\n- `src/shared`: code both can use\n" } },
  website: { kind: "Website", tools: "HTML, CSS, JavaScript", files: {
    "index.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <title>My site</title>\n  <link rel=\"stylesheet\" href=\"style.css\">\n</head>\n<body>\n  <main>\n    <h1>Hello!</h1>\n    <p>This is my new website.</p>\n  </main>\n  <script src=\"script.js\"></script>\n</body>\n</html>\n",
    "style.css": "body { font-family: system-ui, sans-serif; margin: 0; background: #f6f7f9; color: #111; }\nmain { max-width: 720px; margin: 64px auto; padding: 0 20px; }\n",
    "script.js": "// Your JavaScript goes here\nconsole.log(\"Site loaded\");\n",
    "README.md": "# My website\n\nOpen `index.html` in a browser to see it.\n" } },
  bot: { kind: "Discord bot", tools: "Node.js, discord.js", files: {
    "package.json": JSON.stringify({ name: "my-bot", version: "0.1.0", private: true, type: "module", scripts: { start: "node --env-file=.env index.js" }, dependencies: { "discord.js": "^14.0.0" } }, null, 2) + "\n",
    "index.js": "import { Client, GatewayIntentBits } from \"discord.js\";\n\nconst client = new Client({ intents: [GatewayIntentBits.Guilds] });\n\nclient.once(\"ready\", () => console.log(`Logged in as ${client.user.tag}`));\n\nclient.login(process.env.DISCORD_TOKEN);\n",
    ".env.example": "# Copy this file to .env and put your bot token in it. Never share .env.\nDISCORD_TOKEN=\n",
    ".gitignore": "node_modules/\n.env\n",
    "README.md": "# My Discord bot\n\n1. `npm install`\n2. Copy `.env.example` to `.env` and add your bot token\n3. `npm start`\n" } },
};
function applyTemplate(folder, key) {
  const t = TEMPLATES[key]; if (!t) return [];
  if (!path.isAbsolute(folder) || /["%^&|<>\r\n]/.test(folder)) throw new Error("Pick a normal folder path for the new project.");
  if (!fs.existsSync(folder)) { if (!fs.existsSync(path.dirname(folder))) throw new Error("The folder above the project folder doesn't exist."); fs.mkdirSync(folder); }
  const made = [];
  for (const [rel, body] of Object.entries(t.files)) { const f = path.join(folder, rel); if (fs.existsSync(f)) continue; fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); made.push(rel); }
  return made;
}

// ---------- usage insights (from Claude Code's and Codex's own logs on this PC) ----------
const USAGE_CACHE = new Map(); // file -> { key, rows }
function usageInsights(days = 14) {
  const since = Date.now() - days * 864e5, rows = [];
  const files = [];
  const proj = path.join(CLAUDE_DIR, "projects");
  for (const d of readDirSafe(proj)) if (d.isDirectory()) {
    const dir = path.join(proj, d.name);
    for (const e of readDirSafe(dir)) {
      if (e.isFile() && e.name.endsWith(".jsonl")) files.push(path.join(dir, e.name));
      else if (e.isDirectory()) for (const s of readDirSafe(path.join(dir, e.name, "subagents"))) if (s.isFile() && s.name.endsWith(".jsonl")) files.push(path.join(dir, e.name, "subagents", s.name));
    }
  }
  for (const f of files) {
    let st; try { st = fs.statSync(f); } catch { continue; }
    if (st.mtimeMs < since || st.size > 200e6) continue;
    const key = st.mtimeMs + ":" + st.size, hit = USAGE_CACHE.get(f);
    if (hit && hit.key === key) { rows.push(...hit.rows); continue; }
    const mine = []; let cwd = "", agentType = "";
    try {
      for (const line of fs.readFileSync(f, "utf8").split("\n")) {
        if (!line.includes('"assistant"') && !line.includes('"cwd"')) continue;
        let l; try { l = JSON.parse(line); } catch { continue; }
        if (l.cwd) cwd = l.cwd; if (l.agentType) agentType = l.agentType;
        const u = l.message?.usage; if (l.type !== "assistant" || !u || !l.timestamp) continue;
        mine.push({ t: Date.parse(l.timestamp), fam: family(l.message.model || ""), cwd, sub: f.includes(path.sep + "subagents" + path.sep), agentType,
          tin: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), tcache: u.cache_read_input_tokens || 0, tout: u.output_tokens || 0 });
      }
    } catch { continue; }
    USAGE_CACHE.set(f, { key, rows: mine }); rows.push(...mine);
  }
  const dayKey = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const byDay = {}, byProject = {}, byModel = {}, projMemo = {};
  for (let i = days - 1; i >= 0; i--) byDay[dayKey(Date.now() - i * 864e5)] = {};
  for (const r of rows) {
    if (r.t < since) continue;
    const dk = dayKey(r.t), fam = r.fam || "other";
    if (!byDay[dk]) continue;
    byDay[dk][fam] = (byDay[dk][fam] || 0) + 1;
    const pn = projMemo[r.cwd] ?? (projMemo[r.cwd] = projectFor(r.cwd).name || "No project");
    const P = byProject[pn] || (byProject[pn] = { name: pn, turns: 0, out: 0 }); P.turns++; P.out += r.tout;
    const M = byModel[fam] || (byModel[fam] = { family: fam, turns: 0, out: 0, helper: 0 }); M.turns++; M.out += r.tout; if (r.sub) M.helper++;
  }
  return { days: Object.entries(byDay).map(([day, v]) => ({ day, ...v })), projects: Object.values(byProject).sort((a, b) => b.turns - a.turns).slice(0, 12), models: Object.values(byModel).sort((a, b) => b.turns - a.turns), total: rows.filter(r => r.t >= since).length };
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
      let made = [];
      if (!old && TEMPLATES[b.template]) {
        if (!v.folder) return send(res, 400, { error: "Pick a folder for the new project so I can put the starter files in it." });
        try { made = applyTemplate(path.resolve(v.folder), b.template); } catch (e) { return send(res, 400, { error: e.message }); }
        v.kind = v.kind || TEMPLATES[b.template].kind; v.tools = v.tools || TEMPLATES[b.template].tools;
      }
      if (old) Object.assign(old, v); else list.unshift({ id: id(), ...v });
      save("projects.json", list); return send(res, 200, { ...projectView(old || list[0]), made });
    }
    const pm = p.match(/^\/api\/projects\/([0-9a-f]{12})(\/notes|\/files|\/file|\/open|\/git|\/git\/commit|\/git\/push|\/git\/pull|\/git\/diff)?$/);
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
      if (pm[2].startsWith("/git")) {
        const dir = proj.folder && fs.existsSync(proj.folder) ? proj.folder : "";
        if (!dir) return send(res, 400, { error: "Link a folder to this project first." });
        if (pm[2] === "/git" && req.method === "GET") return send(res, 200, await gitStatus(dir));
        if (pm[2] === "/git" && req.method === "POST") { const r = await git(dir, ["init"]); return send(res, r.code ? 400 : 200, r.code ? { error: r.err.trim() } : await gitStatus(dir)); }
        if (pm[2] === "/git/diff" && req.method === "GET") {
          const st = await gitStatus(dir), want = String(url.searchParams.get("file") || "");
          const f = (st.files || []).find(x => x.path === want); if (!f) return send(res, 404, { error: "That file has no changes." });
          let r = await git(dir, ["diff", "HEAD", "--", f.path]); if (r.code || !r.out) r = await git(dir, ["diff", "--no-index", "--", process.platform === "win32" ? "NUL" : "/dev/null", f.path]);
          return send(res, 200, { file: f.path, diff: (r.out || "(no text changes)").slice(0, 300e3) });
        }
        if (pm[2] === "/git/commit" && req.method === "POST") {
          const b = await readBody(req); const msg = String(b.message || "").trim().slice(0, 2000); if (!msg) return send(res, 400, { error: "Write a short message about what changed." });
          let r = await git(dir, ["add", "-A"]); if (r.code) return send(res, 400, { error: r.err.trim().slice(0, 600) });
          r = await git(dir, ["commit", "-F", "-"], msg); if (r.code) return send(res, 400, { error: (r.out + r.err).trim().slice(0, 600) || "Commit failed." });
          return send(res, 200, await gitStatus(dir));
        }
        if ((pm[2] === "/git/push" || pm[2] === "/git/pull") && req.method === "POST") {
          const r = await git(dir, pm[2] === "/git/push" ? ["push"] : ["pull", "--ff-only"]);
          if (r.code) return send(res, 400, { error: (r.err || r.out).trim().slice(0, 600) || "It didn't work." });
          return send(res, 200, { ...(await gitStatus(dir)), said: (r.err + r.out).trim().slice(-400) });
        }
        return send(res, 405, { error: "not allowed" });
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
    if (p === "/api/settings" && req.method === "GET") return send(res, 200, settingsView());
    if (p === "/api/settings" && req.method === "PUT") {
      const b = await readBody(req); const st = load("settings.json", {});
      if ("name" in b) st.name = String(b.name || "").trim().slice(0, 40);
      if (THEMES.includes(b.theme)) st.theme = b.theme;
      if (b.accent === "" || ACCENTS.includes(b.accent)) st.accent = b.accent;
      if (b.notify && typeof b.notify === "object") st.notify = { pc: b.notify.pc !== false, app: b.notify.app !== false };
      save("settings.json", st); return send(res, 200, settingsView());
    }
    if (p === "/api/events" && req.method === "GET") { const since = Number(url.searchParams.get("since")) || 0; return send(res, 200, { last: EVENT_ID, items: since ? EVENTS.filter(e => e.id > since) : [] }); }
    if (p === "/api/notify/test" && req.method === "POST") return send(res, 200, notify("done", "Notifications work", "You'll see a message like this when an agent finishes or needs your OK."));
    if (p === "/api/insights" && req.method === "GET") return send(res, 200, usageInsights(Math.min(60, Math.max(7, Number(url.searchParams.get("days")) || 14))));
    if (p === "/api/templates" && req.method === "GET") return send(res, 200, Object.entries(TEMPLATES).map(([key, t]) => ({ key, kind: t.kind, files: Object.keys(t.files) })));
    if (p === "/api/schedules" && req.method === "GET") return send(res, 200, schedules());
    if (p === "/api/schedules" && req.method === "POST") {
      const b = await readBody(req); const list = schedules(); const old = b.id && list.find(x => x.id === b.id);
      const v = cleanSchedule(b, old || {}); if (!v.agent) return send(res, 400, { error: "Pick an agent." }); if (!v.text) return send(res, 400, { error: "Write what the agent should do." });
      if (old) Object.assign(old, v); else { if (list.length >= 30) return send(res, 400, { error: "That's a lot of schedules. Delete one first." }); list.push(v); }
      save("schedules.json", list); return send(res, 200, v);
    }
    const sm = p.match(/^\/api\/schedules\/([0-9a-f]{12})(\/run)?$/);
    if (sm && !sm[2] && req.method === "DELETE") { save("schedules.json", schedules().filter(x => x.id !== sm[1])); return send(res, 200, { ok: true }); }
    if (sm && sm[2] && req.method === "POST") {
      const list = schedules(), s1 = list.find(x => x.id === sm[1]); if (!s1) return send(res, 404, { error: "Schedule not found." });
      const c = runSchedule(s1); s1.lastRun = new Date().toISOString(); s1.lastChat = c.id; s1.lastError = ""; save("schedules.json", list); return send(res, 200, { chatId: c.id });
    }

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
    if (p === "/api/connections" && req.method === "GET") { const [claude, codex] = await Promise.all([claudeStatus(), codexStatus()]); const U = global.HOMEBASE_UPDATER, inf = U ? U.info() : null; return send(res, 200, { claude, codex, tailscale: { on: TS_NAMES.size > 0, names: [...TS_NAMES] }, github: { managed: !!U, repo: inf?.repo || "", auto: !!inf?.auto } }); }
    if (p === "/api/connections/codex/setup" && req.method === "POST") { openCodexSetup(); return send(res, 200, { ok: true }); }
    if (p === "/api/activity" && req.method === "GET") return send(res, 200, activity());
    // chats
    if (p === "/api/chats" && req.method === "GET") {
      const q = String(url.searchParams.get("q") || "").toLowerCase().slice(0, 100);
      const list = q ? chats().filter(c => (c.title || "").toLowerCase().includes(q) || c.messages.some(m => String(m.text || "").toLowerCase().includes(q))) : chats();
      return send(res, 200, list.map(c => ({ style: c.style || "code", id: c.id, title: c.title, engine: c.engine || "claude", updated: c.updated, cwd: c.cwd, projectId: c.projectId || "", mode: c.mode, agent: c.agent || "", busy: running.has(c.id) })));
    }
    if (p === "/api/chats" && req.method === "POST") {
      const b = await readBody(req);
      const chat = { id: id(), engine: b.engine === "codex" ? "codex" : "claude", style: b.style === "cowork" ? "cowork" : "code", title: String(b.title || "New chat").slice(0, 80), cwd: String(b.cwd || "").slice(0, 500), mode: MODES.includes(b.mode) ? b.mode : "acceptEdits", model: MODELS.includes(b.model) ? b.model : "", projectId: /^[0-9a-f]{12}$/.test(b.projectId || "") ? b.projectId : "", sessionId: "", messages: [], updated: new Date().toISOString() };
      saveChat(chat); return send(res, 200, chat);
    }
    const cm = p.match(/^\/api\/chats\/([0-9a-f]{12})(\/send|\/stop|\/attach)?$/);
    if (cm) {
      const chat = chats().find(c => c.id === cm[1]); if (!chat) return send(res, 404, { error: "no chat" });
      if (!cm[2] && req.method === "GET") return send(res, 200, { ...chat, busy: running.has(chat.id) });
      if (!cm[2] && req.method === "DELETE") { save("chats.json", chats().filter(c => c.id !== chat.id)); fs.rmSync(path.join(ATTACH, chat.id), { recursive: true, force: true }); return send(res, 200, { ok: true }); }
      if (!cm[2] && req.method === "PATCH") { const b = await readBody(req); if (MODES.includes(b.mode)) chat.mode = b.mode; if ((b.engine === "claude" || b.engine === "codex") && b.engine !== (chat.engine || "claude")) { chat.engine = b.engine; chat.sessionId = ""; } if (b.style === "code" || b.style === "cowork") { if (b.style !== chat.style) chat.sessionId = ""; chat.style = b.style; } if (MODELS.includes(b.model)) chat.model = b.model; if (typeof b.projectId === "string" && (b.projectId === "" || /^[0-9a-f]{12}$/.test(b.projectId))) { if (b.projectId !== chat.projectId) chat.sessionId = ""; chat.projectId = b.projectId; } if (typeof b.cwd === "string") chat.cwd = b.cwd.slice(0, 500); if (b.title) chat.title = String(b.title).slice(0, 80); saveChat(chat); return send(res, 200, chat); }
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
