// A newer version of a page he is using waits (src/pageHold.ts).
import { test } from "node:test";
import assert from "node:assert/strict";

test("a game that tells its rounds: the new version waits for the end, lets him see it, and his next press brings it", async () => {
  const { PageHold, ROUND_END_MS, LET_GO_PLAYING_MS } = await import("../../src/pageHold.ts");
  const h = new PageHold();
  assert.equal(h.wait(0), 0, "untouched: at once");
  h.use("press", 100);
  h.use("play", 101);
  assert.equal(h.wait(5_101), LET_GO_PLAYING_MS - 5_000, "a quiet moment in a round is still the round");
  h.use("move", 6_000);
  h.use("over", 7_000);
  assert.equal(h.wait(7_000), ROUND_END_MS);
  h.use("press", 7_300);
  assert.equal(h.wait(7_300), 0);
  h.use("play", 7_301);
  assert.ok(h.wait(7_302) > 0, "a new round with nothing waiting then holds again");
});

test("a page that tells nothing is in use while his keys and pointer are on it", async () => {
  const { PageHold, LET_GO_MS, pageUse } = await import("../../src/pageHold.ts");
  const h = new PageHold();
  h.use("move", 1_000);
  assert.equal(h.wait(2_000), LET_GO_MS - 1_000);
  assert.equal(h.wait(1_000 + LET_GO_MS), 0);
  assert.equal(pageUse({ vcUse: "press" }), "press");
  assert.equal(pageUse({ vcUse: 1 }), null);
  assert.equal(pageUse(null), null);
});

test("a page reports his input to the app", async () => {
  const { inlineHtmlDocument } = await import("../../src/inlineHtml.ts");
  assert.ok(inlineHtmlDocument("<p>x</p>", { css: "", live: true }).includes("data-vc-use"));
  assert.ok(inlineHtmlDocument("<p>x</p>", { css: "", live: true }).includes("vc.playing="));
});
