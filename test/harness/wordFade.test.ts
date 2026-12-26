// The pace a streaming reply's words come in at (src/wordFade.ts pace): one after another, a new flush after the words
// still waiting, and never far behind what has come.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pace, GAP, LAG, type Birth } from "../../src/wordFade.ts";

const words = (from: number, n: number) => Array.from({ length: n }, (_, i) => (from + i) * 5);
const inOrder = (b: Birth[]) => b.every((x, i) => !i || (x.at > b[i - 1]!.at && x.t >= b[i - 1]!.t));

test("a few words come at an even pace, a paragraph within the lag", () => {
  assert.deepEqual(pace([], words(0, 3), 1000).map((b) => b.t), [1000, 1000 + GAP, 1000 + 2 * GAP]);
  const p = pace([], words(0, 400), 1000);
  assert.ok(inOrder(p));
  assert.ok(p[399]!.t - 1000 <= LAG);
});

test("a flush queues after the words still waiting, which are never put off", () => {
  const a = pace([], words(0, 20), 1000);
  const b = pace(a, words(20, 5), 1010);
  assert.ok(inOrder(b));
  assert.equal(b.length, 25);
  a.forEach((x, i) => assert.ok(b[i]!.t <= x.t + 1e-6));
  assert.ok(b[20]!.t > b[19]!.t);
});

test("bursts without end: no word starts later than the lag after it came", () => {
  let births: Birth[] = [];
  for (let k = 0; k < 200; k++) {
    const now = 1000 + k * 40;
    births = pace(births, words(k * 15, 15), now);
    assert.ok(inOrder(births));
    assert.ok(births[births.length - 1]!.t <= now + LAG + 1);
  }
});

test("after a pause the next word starts at once", () => {
  const b = pace(pace([], words(0, 3), 1000), words(3, 1), 5000);
  assert.equal(b[3]!.t, 5000);
});
