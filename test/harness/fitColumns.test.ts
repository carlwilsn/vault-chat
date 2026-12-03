// A window resize (Windows Snap to half and back, maximize / restore) puts the side columns back at the widths Carl
// gave them, shrunk only as far as the window needs (src/layoutOps.ts fitColumns; browser end to end:
// server/test/windowSnap.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

installFakeTauri(makeTempVault("vc-fitcols-"));
const { fitColumns } = await import("../../src/layoutOps.ts");

const lim = { leftMin: 160, leftMax: 480, chatMin: 300, tilesMin: 200 };

test("room enough: the chosen widths, the tiles the rest", () => {
  assert.deepEqual(fitColumns(1536, { left: 174, chat: 587 }, lim), [174, 775, 587]);
});

test("a half window: the side columns give up only what the tiles' minimum needs, each above its own minimum", () => {
  const [l, t, c] = fitColumns(768, { left: 174, chat: 587 }, { ...lim, leftMin: 120, leftMax: 256 });
  assert.equal(l + t + c, 768);
  assert.equal(t, 200);
  assert.ok(l >= 120 && c >= 300, `${l} ${c}`);
  assert.ok(c > 300, "the chat keeps what it can");
});

test("too narrow for every minimum: the minimums (the strip scrolls), hidden columns stay 0", () => {
  assert.deepEqual(fitColumns(500, { left: 174, chat: 440 }, lim), [160, 40, 300]);
  assert.deepEqual(fitColumns(1000, { left: 0, chat: 440 }, lim), [0, 560, 440]);
  assert.deepEqual(fitColumns(1000, { left: 300, chat: 0 }, lim), [300, 700, 0]);
});
