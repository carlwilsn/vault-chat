// windows-check.yml's verdict: a scenario that fails on Windows (Edge) but passes on Linux (Chromium) is a Windows
// bug and fails the check; failing on both is the harness's own rot, listed but not blocking. A part with no results,
// or a listed scenario that ran in no part, fails it too, on either system (tools/parts.mjs).
//   node preview/tools/compare-scenarios.mjs <dir with Windows-scenarios-<n>/ and Linux-scenarios-<n>/>
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { judge, runKey } from "./parts.mjs";

const dir = process.argv[2];
const load = (os) =>
  (existsSync(dir) ? readdirSync(dir) : [])
    .filter((d) => d.startsWith(`${os}-scenarios-`))
    .map((d) => join(dir, d, "results.json"))
    .filter((p) => existsSync(p))
    .map((p) => JSON.parse(readFileSync(p, "utf8")));
const v = judge(load("Windows"), load("Linux"));
const passed = (rs) => `${rs.filter((r) => r.ok).length}/${rs.length}`;
const lines = [`${passed(v.win)} scenarios pass on Windows; ${passed(v.lin)} on Linux.`];
if (v.missing.length) lines.push("", "**Not checked**:", ...v.missing.map((m) => `- ${m}`));
if (v.windowsOnly.length) lines.push("", "**Fails only on Windows** (passes on Linux):", ...v.windowsOnly.map((r) => `- ${runKey(r)}: ${r.problems.join("; ").slice(0, 300)}`));
if (v.both.length) lines.push("", `Fails on both (harness rot, not blocking): ${v.both.map(runKey).join(", ")}`);
const md = `## Verdict: ${v.red ? "RED" : "green"}\n\n${lines.join("\n")}\n`;
console.log(md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
process.exit(v.red ? 1 : 0);
