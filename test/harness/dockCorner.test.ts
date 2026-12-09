// The docked chat's edge (Ctrl+Shift+B) crossing a tile line is a corner like the tiles' own (Carl 12-09): the same
// 14 px grab with the move cursor, and dragging it moves that line and the chat's width (box:workspace resize {chat},
// what the chat's sash does) at once. Not there with the chat closed.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-dockcorner-");
installFakeTauri(vault);
(globalThis as any).React = React;
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body><div id=app></div></body></html>");
const et = new EventTarget();
G.window = G;
G.addEventListener = et.addEventListener.bind(et);
G.removeEventListener = et.removeEventListener.bind(et);
G.dispatchEvent = et.dispatchEvent.bind(et);
G.innerWidth = 1400;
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
const ElementPointerEvent = class extends (lw as any).Event {
  clientX: number; clientY: number; pointerId = 1; button = 0;
  constructor(t: string, o: any = {}) { super(t, { bubbles: true, cancelable: true }); this.clientX = o.clientX ?? 0; this.clientY = o.clientY ?? 0; }
};
(lw as any).Element.prototype.setPointerCapture = () => {};
// The tile area: 1000 x 800 at the origin; the docked chat: the 400 px right of it.
(lw as any).Element.prototype.getBoundingClientRect = function () {
  const chat = this.getAttribute?.("data-el") === "chat-dock";
  const w = this.getAttribute?.("data-w");
  if (w) return { left: 0, top: 0, right: +w, bottom: 800, width: +w, height: 800, x: 0, y: 0 };
  return chat ? { left: 1000, top: 0, right: 1400, bottom: 800, width: 400, height: 800, x: 1000, y: 0 } : { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0 };
};
// The outer columns as Allotment lays them out (what resizeColumns measures): files 0, tiles 1000, chat 400.
document.body.insertAdjacentHTML("beforeend", '<div class="split-view"><div class="split-view-container"><div class="split-view-view" data-w="0"></div><div class="split-view-view" data-w="1000"></div><div class="split-view-view" data-w="400"><div data-el="chat-dock"></div></div></div></div>');

const { useStore } = await import("../../src/store.ts");
const { useTiles, HALF_SPLIT } = await import("../../src/tiles.ts");
const lo = await import("../../src/layoutOps.ts");
const { TileArea } = await import("../../src/TileArea.tsx");
const sizes: number[][] = [];
lo.registerOuterResize((s) => void sizes.push(s));
// React flushes effects on its own schedule (later on a loaded machine): wait for what the screen shows, not a fixed time.
async function waitFor(what: string, fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
after(() => fs.rmSync(vault, { recursive: true, force: true }));

test("a top and a bottom half beside the docked chat: their line's crossing with the chat's edge drags both", async () => {
  useStore.setState({ vaultPath: vault, rightCollapsed: false, popoutOpen: false, showChatsPanel: false });
  useTiles.setState({ slots: [{ id: "a", rect: { x: 0, y: 0, w: 2, h: 1 }, content: null }, { id: "b", rect: { x: 0, y: 1, w: 2, h: 1 }, content: null }], split: { ...HALF_SPLIT } });
  const root = createRoot(document.getElementById("app")!);
  root.render(createElement(TileArea));
  await waitFor("a corner on the chat's edge", () => !!document.querySelector("[data-dock]"));
  try {
    const j = document.querySelector('[data-dock]') as any;
    assert.ok(j, "a corner on the chat's edge");
    assert.equal(j.getAttribute("data-el"), "tile-divider-joint");
    assert.match(j.className, /cursor-move/);
    assert.match(j.className, /w-3\.5 h-3\.5/, "the tile corners' 14 px");
    assert.equal(j.style.left, "1000px");
    assert.equal(j.style.top, "400px");
    j.dispatchEvent(new ElementPointerEvent("pointerdown", { clientX: 1000, clientY: 400 }));
    j.dispatchEvent(new ElementPointerEvent("pointermove", { clientX: 900, clientY: 600 }));
    j.dispatchEvent(new ElementPointerEvent("pointerup", { clientX: 900, clientY: 600 }));
    assert.equal(useTiles.getState().split.left, 0.75, "the tiles' line follows");
    assert.ok(sizes.length > 0, "the chat's width was set (resize {chat})");
    assert.equal(sizes.at(-1)![2], 500, "the chat's edge follows the pointer: 1400 - 900");
    // The chat closed: no corner on its edge.
    useStore.setState({ rightCollapsed: true });
    await waitFor("the corner gone with the chat closed", () => !document.querySelector("[data-dock]"));
  } finally {
    root.unmount();
  }
});
