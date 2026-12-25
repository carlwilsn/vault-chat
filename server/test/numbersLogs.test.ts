// scripts/numbers read the box's rotated logs as one (logs.py). On 12-25 turns.jsonl rotated at 13:00 and "7 days" of
// tokens per ask held that afternoon's asks only. Made-up logs, the real script.
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const SCRIPT = resolve(__dirname, "../../scripts/numbers/numbers.py");
const NOW = Date.parse("2026-12-25T21:00:00Z");
const DAY = 86_400_000;
let n = 0;
const ask = (daysAgo: number, tokens: number) => {
  const t = new Date(NOW - daysAgo * DAY).toISOString();
  return JSON.stringify({ at: t, ev: "turn", conv: `c${++n}`, turn: `t${n}`, session: `cc-${n}`, mode: "user", via: "laptop", start: t, end: t, tokens: { in: tokens } });
};

it("tokens per ask cover the window across the rotated logs, count no turn twice, and say when the log is shorter", () => {
  const dir = mkdtempSync(join(tmpdir(), "vc-numbers-logs-"));
  for (const d of ["state/logs", "ships", "projects"]) mkdirSync(join(dir, d), { recursive: true });
  const log = join(dir, "state/logs/turns.jsonl");
  const run = () => {
    const out = join(dir, "out.json");
    const r = spawnSync("python3", ["-I", SCRIPT, "--now", String(NOW / 1000), "--state", join(dir, "state"), "--ships", join(dir, "ships"), "--projects", join(dir, "projects"), "--repo", join(dir, "none"), "--journal", "/dev/null", "--builds", join(dir, "builds.jsonl"), "--json", out], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    return JSON.parse(readFileSync(out, "utf8"));
  };
  const moved = ask(1, 300); // in both files: read while the log rotated
  writeFileSync(`${log}.2`, [ask(9, 9000), ask(5, 100)].join("\n") + "\n");
  writeFileSync(`${log}.1`, [ask(3, 200), moved].join("\n") + "\n");
  writeFileSync(log, [moved, ask(0.1, 5000), ask(0.05, 6000)].join("\n") + "\n");
  const all = run();
  expect(all).toMatchObject({ asks: 5, tokens_per_ask_median: 300, log_span: { short: false } });
  expect(all.log_span.days).toBeGreaterThan(6);
  expect(all.line).toContain("tokens/ask 300 (median of 5 asks, ");
  expect(all.line).not.toContain("SHORT LOG");
  rmSync(`${log}.1`);
  rmSync(`${log}.2`);
  const cut = run();
  expect(cut).toMatchObject({ asks: 3, log_span: { days: 0.9, short: true } });
  expect(cut.line).toMatch(/^SHORT LOG \(tokens\/ask and limit cover 0\.9 days/);
});
