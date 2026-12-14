// Builds a release:  dist/homebase-app-<version>.zip  (what the updater downloads)
//                    dist/HomeBase.exe                 (the Windows app, with that version built in)
// Run from the repo root:  npm install && npm run build
// Needs: Node (same major as the exe), internet to fetch the matching Windows node.exe once, and `zip` (Linux/macOS) or PowerShell (Windows).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import https from "node:https";
import * as ResEdit from "resedit";
import * as PELibrary from "pe-library";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1")), "..");
const DIST = path.join(ROOT, "dist"), STAGE = path.join(DIST, "app"), CACHE = path.join(ROOT, ".cache");
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8"));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("version.json needs a version like 1.2.3");
const win = process.platform === "win32";

// 1) the app files that make up one version
fs.rmSync(DIST, { recursive: true, force: true }); fs.mkdirSync(STAGE, { recursive: true });
for (const f of ["server.js", "usage-statusline.js", "version.json", "public"]) fs.cpSync(path.join(ROOT, f), path.join(STAGE, f), { recursive: true });
const zip = path.join(DIST, `homebase-app-${version}.zip`);
if (win) execFileSync("powershell.exe", ["-NoProfile", "-Command", `Compress-Archive -Path '${STAGE}\\*' -DestinationPath '${zip}'`]);
else execFileSync("zip", ["-qr", zip, "."], { cwd: STAGE });
console.log("app zip:", zip);

// 2) the matching Windows node.exe
const nodeVer = process.version, nodeExe = path.join(CACHE, `node-${nodeVer}-win-x64.exe`);
fs.mkdirSync(CACHE, { recursive: true });
const download = (url, file) => new Promise((res, rej) => https.get(url, r => {
  if (r.statusCode >= 300 && r.headers.location) return download(r.headers.location, file).then(res, rej);
  if (r.statusCode !== 200) return rej(new Error(url + " " + r.statusCode));
  const o = fs.createWriteStream(file); r.pipe(o); o.on("finish", () => o.close(res));
}).on("error", rej));
if (!fs.existsSync(nodeExe)) { console.log("downloading node.exe", nodeVer); await download(`https://nodejs.org/dist/${nodeVer}/win-x64/node.exe`, nodeExe + ".part"); fs.renameSync(nodeExe + ".part", nodeExe); }
// check node.exe against the official checksum list, so a bad download never ends up inside HomeBase.exe
{
  const sums = path.join(CACHE, `SHASUMS256-${nodeVer}.txt`);
  if (!fs.existsSync(sums)) await download(`https://nodejs.org/dist/${nodeVer}/SHASUMS256.txt`, sums);
  const want = (fs.readFileSync(sums, "utf8").match(/^([0-9a-f]{64})\s+win-x64\/node\.exe$/m) || [])[1];
  const got = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(nodeExe)).digest("hex");
  if (!want || got !== want) { fs.rmSync(nodeExe, { force: true }); throw new Error("node.exe checksum mismatch, refusing to build"); }
}

// 3) the single-executable blob (launcher + built-in app zip)
fs.writeFileSync(path.join(DIST, "version.txt"), version);
const seaCfg = path.join(DIST, "sea-config.json"), blob = path.join(DIST, "sea-prep.blob");
fs.writeFileSync(seaCfg, JSON.stringify({ main: path.join(ROOT, "launcher", "launcher.js"), output: blob, disableExperimentalSEAWarning: true, useCodeCache: false,
  assets: { "app.zip": zip, "version.txt": path.join(DIST, "version.txt") } }, null, 2));
execFileSync(process.execPath, ["--experimental-sea-config", seaCfg], { stdio: "inherit" });

const exeOut = path.join(DIST, "HomeBase.exe");
// 4) inject the blob into a copy of node.exe
fs.copyFileSync(nodeExe, exeOut);
execFileSync(process.execPath, [path.join(ROOT, "node_modules", "postject", "dist", "cli.js"), exeOut, "NODE_SEA_BLOB", blob,
  "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"], { stdio: "inherit" });
// 5) icon + version info, and run without a console window
const exe = PELibrary.NtExecutable.from(fs.readFileSync(exeOut), { ignoreCert: true });
const res = PELibrary.NtExecutableResource.from(exe);
const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(ROOT, "HomeBase.ico")));
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, 1, 1033, ico.icons.map(i => i.data));
const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0] || ResEdit.Resource.VersionInfo.createEmpty();
const [a, b, c] = version.split(".").map(Number);
vi.setFileVersion(a, b, c, 0, 1033); vi.setProductVersion(a, b, c, 0, 1033);
vi.setStringValues({ lang: 1033, codepage: 1200 }, { ProductName: "Home Base", FileDescription: "Home Base", CompanyName: "Home Base", OriginalFilename: "HomeBase.exe", InternalName: "HomeBase", LegalCopyright: "" });
vi.outputToResourceEntries(res.entries);
res.outputResource(exe);
fs.writeFileSync(exeOut, Buffer.from(exe.generate()));
// PE subsystem 3 (console) -> 2 (windows GUI), so no black window opens
const buf = fs.readFileSync(exeOut), pe = buf.readUInt32LE(0x3c), sub = pe + 4 + 20 + 68;
if (buf.readUInt32LE(pe) !== 0x4550) throw new Error("not a PE file");
buf.writeUInt16LE(2, sub); fs.writeFileSync(exeOut, buf);

for (const f of [seaCfg, blob, path.join(DIST, "version.txt")]) fs.rmSync(f, { force: true });
fs.rmSync(STAGE, { recursive: true, force: true });
console.log("built:", exeOut, `(v${version})`);
