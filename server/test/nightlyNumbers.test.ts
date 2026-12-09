import { expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { nightlyNumbers } from "../boxOffers";

it("box:perf numbers: the newest nightly numbers without their per-ship rows, and each night's line newest first", () => {
  const dir = mkdtempSync(join(tmpdir(), "vc-numbers-"));
  expect(nightlyNumbers(dir)).toMatch(/No nightly numbers yet/);
  writeFileSync(join(dir, "latest.json"), JSON.stringify({ line: "blue 30%", blue: { total_pct: 30, per_ship: [{ ship: "x" }] }, tokens_per_ask_median: 400000, bench: "26/26 passed" }));
  writeFileSync(join(dir, "2026-12-08.result"), "blue 25%\nbench: skipped\n");
  writeFileSync(join(dir, "2026-12-09.result"), "blue 30%\nbench: 26/26 passed\n");
  const n = nightlyNumbers(dir) as { latest: Record<string, unknown>; nights: string[] };
  expect(n.latest.blue).toEqual({ total_pct: 30 });
  expect(n.latest.tokens_per_ask_median).toBe(400000);
  expect(n.nights).toEqual(["2026-12-09: blue 30% | bench: 26/26 passed", "2026-12-08: blue 25% | bench: skipped"]);
});
