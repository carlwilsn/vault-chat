// windows-check.yml's verdict: a scenario that fails on Windows (Edge) but passes on Linux (Chromium) is a Windows
// bug and fails the check; failing on both is the harness's own rot, listed but not blocking. No Windows results at
// all fails too (the run never got there).
//   node preview/tools/compare-scenarios.mjs <windows results.json> <linux results.json>
import { readFileSync, existsSync, appendFileSync } from "node:fs";

const [winPath, linPath] = process.argv.slice(2);
const load = (p) => (p && existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null);
const win = load(winPath), lin = load(linPath);
const key = (r) => `${r.surface ?? "-"} ${r.id}`;
const lines = [];
let red = false;
if (!win?.length) {
  lines.push(`no Windows scenario results (${winPath})`);
  red = true;
} else {
  const linBy = new Map((lin ?? []).map((r) => [key(r), r]));
  const windowsOnly = win.filter((r) => !r.ok && linBy.get(key(r))?.ok);
  const both = win.filter((r) => !r.ok && !linBy.get(key(r))?.ok);
  const unjudged = win.filter((r) => !r.ok && !linBy.has(key(r)));
  lines.push(`${win.filter((r) => r.ok).length}/${win.length} scenarios pass on Windows; ${lin ? `${lin.filter((r) => r.ok).length}/${lin.length} on Linux` : "no Linux results"}.`);
  if (windowsOnly.length) {
    red = true;
    lines.push("", "**Fails only on Windows** (passes on Linux):");
    for (const r of windowsOnly) lines.push(`- ${key(r)}: ${r.problems.join("; ").slice(0, 300)}`);
  }
  if (both.length) {
    lines.push("", `Fails on both (harness rot, not blocking): ${both.filter((r) => !unjudged.includes(r)).map(key).join(", ")}`);
  }
}
const md = `## Verdict: ${red ? "RED" : "green"}\n\n${lines.join("\n")}\n`;
console.log(md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
process.exit(red ? 1 : 0);
