// Claude Code runs this for its status line and passes in your plan's usage.
// It saves the numbers for Home Base and prints a short status line.
const fs = require("fs"), path = require("path");
let input = "";
process.stdin.on("data", d => input += d);
process.stdin.on("end", () => {
  let j = {}; try { j = JSON.parse(input); } catch {}
  const r = j.rate_limits || {};
  const file = path.join(__dirname, "data", "usage.json");
  if (r.five_hour || r.seven_day) {
    let u = {}; try { u = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    for (const k of ["five_hour", "seven_day"]) if (r[k]) u[k] = { used_percentage: r[k].used_percentage, resets_at: r[k].resets_at ? r[k].resets_at * 1000 : null };
    u.updated = Date.now(); u.source = "statusline";
    try { fs.writeFileSync(file, JSON.stringify(u, null, 2)); } catch {}
  }
  const pct = v => (typeof v === "number" ? Math.round(v) + "%" : "–");
  const model = j.model?.display_name || "Claude";
  process.stdout.write(r.five_hour || r.seven_day ? `${model} | 5h ${pct(r.five_hour?.used_percentage)} · week ${pct(r.seven_day?.used_percentage)}` : model);
});
