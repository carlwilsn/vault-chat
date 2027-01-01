// The silent record of gestures over pictures (src/gestureLog.ts): what the webview sent, on what, and whether it was taken.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseHTML } from "linkedom";
import { PAGE_SNAP_BRIDGE } from "../../src/pageSnap.ts";
import { onVlog } from "../../src/debugLog.ts";
import { APP_SHIPPED } from "../../src/voiceShip.ts";
import { installGestureLog } from "../../src/gestureLog.ts";

const { window, document } = parseHTML('<html><body><div data-el="stage"><img></div><p>text</p></body></html>') as any;
const view = Object.assign(new EventTarget(), { scale: 1 });
Object.defineProperty(window, "visualViewport", { value: view });
const lines: any[] = [];
after(onVlog((tag, d) => void (APP_SHIPPED.test(tag) && /gesture/.test(tag) && lines.push(d))));
after(installGestureLog(window));
const wheel = (on: string, o: object) => document.querySelector(on).dispatchEvent(Object.assign(new window.Event("wheel", { bubbles: true, cancelable: true }), { ctrlKey: false, deltaX: 0, deltaY: 0, ...o }));
const quiet = () => new Promise((r) => setTimeout(r, 450));

test("a pinch over a picture that is taken, a scroll over it that is not: one line each; a scroll elsewhere: none", async () => {
  const take = (e: Event) => e.preventDefault();
  document.querySelector("img").addEventListener("wheel", take);
  for (const dy of [-1.5, -2, -3]) wheel("img", { ctrlKey: true, deltaY: dy });
  await quiet();
  document.querySelector("img").removeEventListener("wheel", take);
  wheel("img", { deltaY: 40 });
  wheel("p", { deltaY: 40 });
  await quiet();
  wheel("p", { deltaY: 40 });
  await quiet();
  assert.deepEqual(lines.map(({ kind, on, n, first, dy, taken }) => ({ kind, on, n, first, dy, taken })), [
    { kind: "wheel+ctrl", on: "img in stage", n: 3, first: [-1.5, -2, -3], dy: -6, taken: true },
    { kind: "wheel", on: "img in stage", n: 1, first: [40], dy: 40, taken: false },
  ]);
  // The webview zooming by itself, with no wheel told.
  view.dispatchEvent(new Event("resize"));
  view.scale = 1.4;
  view.dispatchEvent(new Event("resize"));
  await quiet();
  assert.equal(lines.length, 3);
  assert.equal(lines[2].kind, "view");
  assert.equal(lines[2].view[0], 1.4);
});

test("a wheel with Ctrl never zooms the whole app: kept by the page's first script and in every page of ours in a frame", async () => {
  const html = fs.readFileSync("index.html", "utf8");
  const first = [...html.slice(0, html.indexOf("<style>")).matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).find((x) => x.includes("wheel"))!;
  for (const js of [first, PAGE_SNAP_BRIDGE.replace(/^<script>|<\/script>$/g, "")]) {
    const on: [string, (e: any) => void, any][] = [];
    try {
      new Function("addEventListener", "parent", js)((t: string, f: any, o: any) => on.push([t, f, o]), {});
    } catch { /* the bridge's other parts need a document */ }
    const [, f, o] = on.find(([t]) => t === "wheel")!;
    assert.equal(o.passive, false);
    for (const ctrlKey of [true, false]) {
      let kept = false;
      f({ ctrlKey, defaultPrevented: false, preventDefault: () => (kept = true) });
      assert.equal(kept, ctrlKey);
    }
  }
});
