// The hidden title row's handle (src/TileBar.tsx): an ordinary web tile has it; an app's tile has none, an address app's
// neither (Carl 12-25: a small grey rectangle over his mockup). In each, the pointer resting on the top edge brings the
// row, and its menu shows it for good.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-handle-");
installFakeTauri(vault);
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
Object.assign(G, { React, IS_REACT_ACT_ENVIRONMENT: true, document });
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.innerWidth ??= 1400;
G.window.innerHeight ??= 900;
(document as any).defaultView ??= lw;
G.ResizeObserver ??= class { observe() {} disconnect() {} };

const { useStore } = await import("../../src/store.ts");
const T = await import("../../src/tiles.ts");
const { TileBar } = await import("../../src/TileBar.tsx");

const APP = `${vault}/.apps/Mockup/app.html`, WEB = "https://example.com/";
const q = (e: any, name: string) => e.querySelector(`[data-el="${name}"]`);
// (yes or no, never the element: a failed comparison would print the whole page)
const has = (e: any, name: string) => !!q(e, name);
const fire = (e: any, type: string) => act(async () => void e.dispatchEvent(Object.assign(new (lw as any).Event(type, { bubbles: true, cancelable: true }), { clientX: 5, clientY: 5, relatedTarget: null })));
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
let root: any = null;
const gone = async () => { if (root) await act(async () => root.unmount()); root = null; };
after(gone);
async function bar(file: string, o: object = {}) {
  await gone();
  useStore.setState({ vaultPath: vault, panes: [], currentFile: file, currentContent: "" } as any);
  T.useTiles.setState({ slots: [{ id: "t1", rect: { x: 0, y: 0, w: 2, h: 2 }, content: { type: "file", paneId: null }, ...o }], focused: "t1" });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el as any);
  await act(async () => root.render(createElement(TileBar, { tile: "t1", native: false }, "row")));
  return el;
}

test("an ordinary web tile has the handle", async () => {
  assert.equal(has(await bar(WEB), "web-pane-barhandle"), true);
});

for (const [what, file, o] of [["one of the vault's apps", APP, {}], ["an address app", WEB, { app: ".apps/Trails/app.html" }]] as const)
  test(`${what}: no handle; resting on the top edge brings the row, its menu has Show bar`, async () => {
    const el = await bar(file, o);
    assert.equal(has(el, "web-pane-barstrip"), true);
    assert.equal(has(el, "web-pane-barhandle"), false);
    await fire(q(el, "web-pane-barzone"), "pointerover");
    await wait(260);
    await fire(q(el, "web-pane-bar"), "contextmenu");
    const show = q(document, "web-pane-barmenu-toggle");
    assert.equal(show?.textContent, "Show bar");
    await fire(show, "click");
    assert.equal(T.webBarHidden(T.useTiles.getState().slots[0]), false);
  });
