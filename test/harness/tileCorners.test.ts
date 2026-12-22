// Every place two dividers meet is a corner that drags both (Carl 12-22: "it works for some but not all for me to click
// on an intersection"). Over every arrangement the spots allow, with the side panels open and closed and the lines
// apart, nearly lined up and lined up: the meeting points are found from the dividers on screen (and the panels'
// edges), not from the code's own list, and each is pressed and dragged.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-tilecorners-");
installFakeTauri(vault);
const G = globalThis as any;
G.React = React;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body><div id=app></div></body></html>");
const et = new EventTarget();
G.window = G;
G.addEventListener = et.addEventListener.bind(et);
G.removeEventListener = et.removeEventListener.bind(et);
G.dispatchEvent = et.dispatchEvent.bind(et);
G.innerWidth = 1600;
G.innerHeight = 800;
G.document = document;
(document as any).defaultView ??= lw;
G.getComputedStyle ??= () => ({ getPropertyValue: () => "" });
G.MutationObserver ??= class { observe() {} disconnect() {} };
G.ResizeObserver = class { observe() {} disconnect() {} };
G.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} };
G.requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame = (t: any) => clearTimeout(t);
G.CSS ??= { escape: (s: string) => s };
const PointerEv = class extends (lw as any).Event {
  clientX: number; clientY: number; pointerId = 1; button = 0;
  constructor(t: string, x: number, y: number) { super(t, { bubbles: true, cancelable: true }); this.clientX = x; this.clientY = y; }
};
// The element holding the pointer gets the moves, as in a browser.
let held: any = null;
(lw as any).Element.prototype.setPointerCapture = function () { held = this; };
// Files 200 px, the tiles 1000 x 800 from x 200, the docked chat 400 px.
const W = 1000, H = 800, L = 200;
const rect = (left: number, width: number) => ({ left, top: 0, right: left + width, bottom: H, width, height: H, x: left, y: 0 });
(lw as any).Element.prototype.getBoundingClientRect = function () {
  const v = this.getAttribute?.("data-v");
  if (v) { const [l, w] = v.split(","); return rect(+l, +w); }
  return this.getAttribute?.("data-el") === "chat-dock" ? rect(L + W, 400) : rect(L, W);
};
document.body.insertAdjacentHTML("beforeend", `<div class="split-view"><div class="split-view-container"><div class="split-view-view" data-v="0,200"></div><div class="split-view-view" data-v="200,1000"></div><div class="split-view-view" data-v="1200,400"><div data-el="chat-dock"></div></div></div></div>`);

const { useStore } = await import("../../src/store.ts");
const { useTiles, HALF_SPLIT, SPOTS, normSplit } = await import("../../src/tiles.ts");
const lo = await import("../../src/layoutOps.ts");
const { TileArea } = await import("../../src/TileArea.tsx");
let columns: number[] | null = null;
lo.registerOuterResize((s) => void (columns = s));
after(() => fs.rmSync(vault, { recursive: true, force: true }));

type Name = keyof typeof SPOTS;
const LAYOUTS: Name[][] = [
  ["left", "right"],
  ["top", "bottom"],
  ["left", "top-right", "bottom-right"],
  ["top-left", "bottom-left", "right"],
  ["top", "bottom-left", "bottom-right"],
  ["top-left", "top-right", "bottom"],
  ["top-left", "top-right", "bottom-left", "bottom-right"],
  ["left-third", "middle-third", "right-third"],
  ["top-left-third", "bottom-left-third", "middle-third", "right-third"],
  ["left-third", "top-middle-third", "bottom-middle-third", "right-third"],
  ["left-third", "middle-third", "top-right-third", "bottom-right-third"],
];
const SPLITS: Record<string, object> = {
  middle: {},
  "sides apart": { left: 0.3, right: 0.6, x: 0.45, xb: 0.45, c0: 0.4, c1: 0.6, c2: 0.35 },
  "sides 10 px apart": { left: 0.5, right: 0.5125 },
  "sides 4 px apart": { left: 0.5, right: 0.505 },
  "rows apart": { x: 0.4, xb: 0.65, left: 0.55, right: 0.55 },
  "rows 10 px apart": { x: 0.5, xb: 0.51 },
};
const pct = (s: string) => parseFloat(s) / 100;
type Line = { name: string; axis: "x" | "y"; at: number; from: number; to: number };
/** The lines on screen, in px of the tile area. */
function lines(files: boolean, chat: boolean): Line[] {
  const out: Line[] = [...document.querySelectorAll('[data-el="tile-divider"]')].map((e: any) => {
    const st = e.style, name = e.getAttribute("data-line");
    return st.height
      ? { name, axis: "x", at: pct(st.left) * W, from: pct(st.top) * H, to: (pct(st.top) + pct(st.height)) * H }
      : { name, axis: "y", at: pct(st.top) * H, from: pct(st.left) * W, to: (pct(st.left) + pct(st.width)) * W };
  });
  if (files) out.push({ name: "files", axis: "x", at: 0, from: 0, to: H });
  if (chat) out.push({ name: "chat", axis: "x", at: W, from: 0, to: H });
  return out;
}
/** The corner handle a press at (x, y) of the area lands on: its 14 px square, less what its clip takes off. */
function handleAt(x: number, y: number): any {
  return [...document.querySelectorAll('[data-el="tile-divider-joint"]')].reverse().find((e: any) => {
    const st = e.style;
    const cx = st.left.endsWith("%") ? pct(st.left) * W : parseFloat(st.left) - L;
    const cy = st.top.endsWith("%") ? pct(st.top) * H : parseFloat(st.top);
    const cut = (/inset\(([^)]*)\)/.exec(e.getAttribute("style") ?? "")?.[1] ?? "0 0 0 0").split(" ").map(parseFloat) as [number, number, number, number];
    return x >= cx - 7 + cut[3] && x <= cx + 7 - cut[1] && y >= cy - 7 + cut[0] && y <= cy + 7 - cut[2];
  });
}
/** Where a line is now, from the store (a panel's edge: from the columns asked for), px of the area. */
function lineNow(name: string): number {
  if (name === "files") return (columns?.[0] ?? L) - L;
  if (name === "chat") return W + 400 - (columns?.[2] ?? 400);
  const s = useTiles.getState();
  return (normSplit(s.slots, s.split) as any)[name] * (/^(x|xb|t1|t2)$/.test(name) ? W : H);
}

const root = createRoot(document.getElementById("app")!);
after(() => root.unmount());
let shown = 0;
async function show(names: Name[], split: object, files: boolean, chat: boolean) {
  columns = null;
  useStore.setState({ vaultPath: vault, leftCollapsed: !files, rightCollapsed: !chat, popoutOpen: false, showChatsPanel: false });
  const slots = names.map((n) => ({ id: n, rect: { ...SPOTS[n] }, content: null }));
  useTiles.setState({ slots, split: normSplit(slots, { ...HALF_SPLIT, ...split }) });
  flushSync(() => root.render(createElement(TileArea, { key: ++shown } as any)));
  // Effects (the area measured) run a little after the first paint.
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 2));
}

for (const names of LAYOUTS)
  test(`${names.join(" | ")}: every meeting point of two dividers drags both`, async () => {
    const bad: string[] = [];
    let points = 0;
    for (const [splitName, split] of Object.entries(SPLITS))
      for (const [files, chat] of [[false, false], [true, false], [false, true], [true, true]] as const) {
        await show(names, split, files, chat);
        const all = lines(files, chat);
        const meets = all.filter((l) => l.axis === "x").flatMap((v) => all.filter((l) => l.axis === "y" && l.at >= v.from - 0.5 && l.at <= v.to + 0.5 && v.at >= l.from - 0.5 && v.at <= l.to + 0.5).map((y) => ({ v, y })));
        for (const [i, { v, y }] of meets.entries()) {
          points++;
          const what = `${splitName}${files ? ", files" : ""}${chat ? ", chat" : ""}: ${v.name} x ${y.name}`;
          if (i) await show(names, split, files, chat); // each drag from the same start
          const j = handleAt(v.at, y.at);
          if (!j) { bad.push(`${what}: no corner`); continue; }
          assert.match(j.className, /cursor-move/);
          // Inward, 40 px each way: inside every tile's minimum.
          const tx = v.at + (v.at > W / 2 ? -40 : 40), ty = y.at + (y.at > H / 2 ? -40 : 40);
          j.dispatchEvent(new PointerEv("pointerdown", L + v.at, y.at));
          assert.equal((document.body as any).style.cursor, "move");
          held.dispatchEvent(new PointerEv("pointermove", L + (v.at + tx) / 2, (y.at + ty) / 2));
          await new Promise((r) => setTimeout(r, 2)); // drawn mid-drag: the corners may change
          held.dispatchEvent(new PointerEv("pointermove", L + tx, ty));
          held.dispatchEvent(new PointerEv("pointerup", L + tx, ty));
          if (Math.abs(lineNow(v.name) - tx) > 1) bad.push(`${what}: ${v.name} did not follow`);
          if (Math.abs(lineNow(y.name) - ty) > 1) bad.push(`${what}: ${y.name} did not follow`);
        }
      }
    // Side by side only: nothing meets.
    assert.equal(points > 0, names.some((n) => SPOTS[n].h === 1), "meeting points found");
    assert.deepEqual(bad, []);
  });
