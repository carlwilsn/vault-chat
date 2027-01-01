// The Windows check's replay runs in parts (preview/tools/parts.mjs): together they are the whole list, and the verdict
// is red when a part or a scenario is missing, or when a scenario fails only on Windows.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-expect-error a plain script, no types
import { inPart, judge, parsePart, runKey } from "../../preview/tools/parts.mjs";

const LIST = Array.from({ length: 23 }, (_, i) => `${i % 4 ? "desktop" : "phone"} s${i}`);
type Run = { surface: string; id: string; ok: boolean; problems: string[] };
type File = { part: number; parts: number; listed: string[]; results: Run[] };
/** One system's parts, `bad` the runs that fail. */
const files = (parts: number, bad: string[] = []): File[] =>
  Array.from({ length: parts }, (_, n) => ({
    part: n + 1,
    parts,
    listed: LIST,
    results: LIST.filter((_, i) => inPart(i, parsePart(`${n + 1}/${parts}`))).map((k) => {
      const [surface, id] = k.split(" ");
      return { surface, id, ok: !bad.includes(k), problems: bad.includes(k) ? ["planted"] : [] };
    }),
  }));

test("the parts are the whole list, each run once", () => {
  const ran = files(5).flatMap((f) => f.results.map(runKey));
  assert.deepEqual([...ran].sort(), [...LIST].sort());
  assert.throws(() => parsePart("6/5"));
  assert.equal(judge(files(5), files(5)).red, false);
});

test("a part left out is red, on either system", () => {
  for (let n = 0; n < 5; n++) {
    const v = judge(files(5).filter((_, i) => i !== n), files(5));
    assert.equal(v.red, true);
    assert.ok(v.missing.includes(`Windows: part ${n + 1} of 5 has no results`), v.missing.join("; "));
    assert.equal(judge(files(5), files(5).filter((_, i) => i !== n)).red, true);
  }
  assert.equal(judge([], files(5)).red, true);
  assert.equal(judge(files(5), []).red, true);
  assert.equal(judge([], []).red, true);
});

test("a listed scenario that ran in no part is red, by its name", () => {
  const without = (fs: File[]) => fs.map((f) => ({ ...f, results: f.results.filter((r) => r.id !== "s7") }));
  const v = judge(without(files(5)), without(files(5)));
  assert.equal(v.red, true);
  assert.ok(v.missing.includes("Windows: desktop s7 ran in no part"));
});

test("a scenario only one system lists is red, once", () => {
  const less = files(5).map((f) => ({ ...f, listed: LIST.filter((k) => k !== "desktop s7"), results: f.results.filter((r) => r.id !== "s7") }));
  const v = judge(less, files(5));
  assert.equal(v.red, true);
  assert.deepEqual(v.missing, ["Windows: desktop s7 ran only on Linux"]);
});

test("failing only on Windows is red; failing on both, or only on Linux, is not", () => {
  const v = judge(files(5, ["desktop s9"]), files(5));
  assert.equal(v.red, true);
  assert.deepEqual(v.windowsOnly.map(runKey), ["desktop s9"]);
  const both = judge(files(5, ["desktop s9"]), files(5, ["desktop s9"]));
  assert.equal(both.red, false);
  assert.deepEqual(both.both.map(runKey), ["desktop s9"]);
  assert.equal(judge(files(5), files(5, ["desktop s9"])).red, false);
});

test("the workflow runs every part on both systems, and leaves to the ship exactly what starts a ship", () => {
  const check = readFileSync(".github/workflows/windows-check.yml", "utf8");
  const parts = [...check.matchAll(/part: \[(.*)\]/g)].map((m) => m[1].split(", "));
  assert.equal(parts.length, 2);
  for (const p of parts) assert.deepEqual(p, p.map((_, i) => `${i + 1}/${p.length}`));
  const ship = readFileSync(".github/workflows/ship.yml", "utf8");
  const block = /\n    paths:\n((?:      .*\n)+)/.exec(ship)![1];
  const globs = [...block.matchAll(/^ +- "(.+)"$/gm)].map((m) => m[1]);
  assert.ok(globs.length);
  const re = (g: string) => g.replace(/\./g, "\\.").replace(/\*\*|\*/g, (m) => (m === "**" ? ".*" : "[^/]*"));
  assert.equal(/SHIP_PATHS: (.*)/.exec(check)![1], `^(${globs.map(re).join("|")})$`);
});
