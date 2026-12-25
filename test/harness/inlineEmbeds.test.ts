// One live copy of a page file in the feed (src/inlineEmbeds.ts).
import { test } from "node:test";
import assert from "node:assert/strict";

// The feeds' widths, as the browser tells them.
let resized: (e: { target: unknown }[]) => void = () => {};
(globalThis as any).ResizeObserver = class { constructor(f: typeof resized) { resized = f; } observe() {} unobserve() {} };
const { isNewestEmbed, newestEmbed, registerEmbed, subscribeEmbeds } = await import("../../src/inlineEmbeds.ts");

(globalThis as any).Node = { DOCUMENT_POSITION_FOLLOWING: 4 };
// Elements numbered by their place in the feed.
const el = (pos: number, connected = true, feed: unknown = null) => ({ pos, isConnected: connected, closest: () => feed, compareDocumentPosition(o: { pos: number }) { return o.pos > pos ? 4 : 2; } }) as unknown as HTMLElement;

test("the last embed of a file in the feed is the live one; others are older", () => {
  const a = el(1), b = el(5), c = el(3);
  const un = [registerEmbed("v/x.html", a), registerEmbed("v/x.html", b), registerEmbed("v/x.html", c)];
  assert.equal(newestEmbed("v/x.html", a), b);
  assert.equal(isNewestEmbed("v/x.html", b), true);
  assert.equal(isNewestEmbed("v/x.html", a), false);
  assert.equal(isNewestEmbed("v/x.html", c), false);
  un[1]!(); // the newest goes away: the next newest takes over
  assert.equal(isNewestEmbed("v/x.html", c), true);
  assert.equal(isNewestEmbed("v/x.html", a), false);
  un[0]!(); un[2]!();
  assert.equal(newestEmbed("v/x.html", a), null);
});

test("another file, a Windows-style path of the same file, and an unregistered element", () => {
  const a = el(1), b = el(2);
  const un = [registerEmbed("v\\x.html", a), registerEmbed("v/y.html", b)];
  assert.equal(isNewestEmbed("v/x.html", a), true);
  assert.equal(isNewestEmbed("v/y.html", b), true);
  assert.equal(isNewestEmbed("v/x.html", null), true);
  const c = el(9);
  un.push(registerEmbed("v/x.html", c));
  assert.equal(isNewestEmbed("v/x.html", a), false);
  un.forEach((f) => f());
});

test("the same chat in a tile and in the closed panel: the tile's page is live, the panel's once it is open or the tile is gone", () => {
  const tile = { clientWidth: 700 }, panel = { clientWidth: 0 };
  const shown = el(1, true, tile), hidden = el(9, true, panel);
  const un = [registerEmbed("v/k.html", shown), registerEmbed("v/k.html", hidden)];
  assert.deepEqual([isNewestEmbed("v/k.html", shown), isNewestEmbed("v/k.html", hidden)], [true, false]);
  let told = 0;
  un.push(subscribeEmbeds(() => told++));
  panel.clientWidth = 400;
  resized([{ target: panel }]);
  resized([{ target: panel }]);
  assert.equal(told, 1);
  assert.deepEqual([isNewestEmbed("v/k.html", shown), isNewestEmbed("v/k.html", hidden)], [true, true]);
  panel.clientWidth = 0;
  resized([{ target: panel }]);
  assert.equal(isNewestEmbed("v/k.html", hidden), false);
  un[0]!();
  assert.equal(isNewestEmbed("v/k.html", hidden), true, "closing the panel does not stop a page that is only there");
  un.forEach((f) => f());
});
