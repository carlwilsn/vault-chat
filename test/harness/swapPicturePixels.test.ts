// The OK switch's picture of the screen (src/coreSwap.ts, drawn by src/screenCapture.ts) is pixel for pixel the screen
// at a fractional scale (12-10: on Carl's laptop at 125 %/150 % everything moved by about a pixel while it showed).
// Two causes, both checked here: the picture was laid out at the rounded viewport (innerWidth 1229 for a real 1229.33),
// and it was laid out in CSS pixels and scaled up after, so every edge snapped to a different device pixel than on the
// screen. Now: the exact viewport, and a picture at the screen's own ratio is laid out zoomed to its device pixels (as
// Chromium applies the ratio). In the preview at 150 % (1229x689 CSS) the picture differed from the screen in 60,988
// pixels before, 457 after (the card's own pixels, as the new screen does).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";

const G = globalThis as any;
const { document, window } = parseHTML(`<!doctype html><html><head></head><body><div id="root"><p>hello</p></div></body></html>`);
G.document = document;
G.window = G;
G.innerWidth = 1229;
G.innerHeight = 689;
G.devicePixelRatio = 1.5;
// The real viewport at 150 %: 1844 x 1034 device pixels (visualViewport is unrounded; innerWidth rounds).
G.visualViewport = { width: 1229.3333740234375, height: 689.3333129882812, scale: 1 };
G.getComputedStyle = () => ({ fontSize: "13px", backgroundColor: "rgb(30, 30, 30)", width: "10px", height: "10px", display: "block", getPropertyValue: () => "" });
G.XMLSerializer ??= class {
  serializeToString(n: { outerHTML: string }) {
    return n.outerHTML;
  }
};
if (!(document as any).styleSheets) Object.defineProperty(document, "styleSheets", { value: [] });
for (const k of ["Node", "Element", "HTMLElement", "HTMLCanvasElement", "HTMLImageElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLVideoElement", "HTMLIFrameElement"]) G[k] ??= (window as any)[k] ?? class {};

const C = await import("../../src/screenCapture.ts");

test("the picture's viewport is the screen's exact one, on the device pixel grid", () => {
  const v = C.viewportSize();
  assert.equal(Math.round(v.width * 1.5), 1844);
  assert.equal(Math.round(v.height * 1.5), 1034);
  assert.ok(Math.abs(v.width - 1229.333) < 0.01, `width ${v.width}, not the rounded 1229`);
  const r = C.targetRect("window");
  assert.ok(typeof r !== "string" && Math.abs(r.height - 689.333) < 0.01);
  // Sized at the screen's ratio: exactly the screen's device pixels, not 1845 x 1035 stretched back over 1844 x 1034.
  assert.deepEqual(C.fitSize(v.width, v.height, 1.5, 4096), { width: 1844, height: 1034, scale: 1.5 });
});

test("at the screen's own ratio the picture is laid out zoomed to its device pixels, never scaled after layout", async () => {
  const { svg } = await C.windowSvg({ scale: 1.5 });
  assert.match(svg, /^<svg [^>]*width="1844" height="1034" viewBox="0 0 1844 1034"/);
  assert.match(svg, /zoom: ?1\.5/);
});

test("a smaller picture (the Screen tool's) is still scaled after layout, so its text wraps as on the screen", async () => {
  const { svg } = await C.windowSvg({ scale: 0.8 });
  assert.match(svg, /^<svg [^>]*width="983" height="551" viewBox="0 0 1229\.33\d* 689\.33\d*"/);
  assert.doesNotMatch(svg, /zoom/);
});

test("the swap draws its picture at the screen's exact pixels", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../../src/coreSwap.ts", import.meta.url), "utf8");
  assert.match(src, /viewportSize\(\)\.width \* \(window\.devicePixelRatio/);
});
