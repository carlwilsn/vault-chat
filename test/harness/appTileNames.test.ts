// An app is an app to Carl, never an address (12-25): an address app's tile has its icon and name in its row, says in plain
// words that it did not open, and tries again; the Browser app and an ordinary web tile keep their address.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-appname-");
installFakeTauri(vault);
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
Object.assign(G, { React, IS_REACT_ACT_ENVIRONMENT: true, document });
G.window ??= G;
const heard = new Set<(e: any) => void>();
G.window.addEventListener = (t: string, f: any) => t === "message" && heard.add(f);
G.window.removeEventListener = (t: string, f: any) => t === "message" && heard.delete(f);
G.window.innerWidth ??= 1400;
G.window.innerHeight ??= 900;
(document as any).defaultView ??= lw;
G.ResizeObserver ??= class { observe() {} disconnect() {} };

const { useStore } = await import("../../src/store.ts");
const T = await import("../../src/tiles.ts");
const { setApps } = await import("../../src/apps/client.ts");
const { WebPane } = await import("../../src/plugins/viewer/WebPane.tsx");
const { applyLayoutOps } = await import("../../src/layoutOps.ts");

const DEV = "https://thinkbox.tail1234.ts.net:1560/after/?file=Home.md";
const app = (name: string, url: string, o = {}) => ({ id: `.apps/${name}/app.html`, name, about: "", icon: "M3 5h18", file: null, on: false, open: 0, process: null, background: { clock: [], follow: [] }, last: null, url, ...o });
setApps([app("Trails", DEV), app("Browser", DEV, { bar: true })] as any);
const q = (e: any, name: string) => e.querySelector(`[data-el="${name}"]`);
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
let root: any = null;
const gone = async () => { if (root) await act(async () => root.unmount()); root = null; };
after(gone);
async function pane(slot: object) {
  await gone();
  useStore.setState({ vaultPath: vault, panes: [], currentFile: DEV, currentContent: "", webTitles: { [DEV]: "server title" } } as any);
  T.useTiles.setState({ slots: [{ id: "t1", rect: { x: 0, y: 0, w: 2, h: 2 }, content: { type: "file", paneId: null }, barHidden: false, ...slot }], focused: "t1" } as any);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el as any);
  await act(async () => root.render(createElement(WebPane, { url: DEV })));
  return el;
}
const APP = { app: ".apps/Trails/app.html" };
const load = (el: any) => act(async () => void q(el, "web-pane-frame").dispatchEvent(new (lw as any).Event("load")));
const speak = (el: any) => act(async () => { for (const f of heard) f({ source: q(el, "web-pane-frame").contentWindow, origin: new URL(DEV).origin, data: { vcFrame: "at", url: DEV, title: "server title" } }); });
/** All Carl can read or hover, the frame's own source left out. */
const seen = (el: any) => el.textContent + [...el.querySelectorAll("[title],[value],[aria-label]")].map((e: any) => `${e.getAttribute("title") ?? ""}${e.getAttribute("value") ?? ""}${e.getAttribute("aria-label") ?? ""}`).join(" ");

test("an address app: its icon and name in the row, no address or browser buttons, quiet until its page speaks", async () => {
  const el = await pane(APP);
  assert.equal(q(el, "tile-head-name").textContent, "Trails");
  assert.equal(!!q(el, "tile-head-name").querySelector("svg"), true);
  for (const e of ["web-pane-back", "web-pane-reload", "web-pane-address", "web-pane-browser"]) assert.equal(!!q(el, e), false, e);
  assert.equal(!!q(el, "app-loading"), true);
  await speak(el);
  await load(el);
  await wait(560);
  assert.deepEqual([!!q(el, "app-loading"), !!q(el, "app-down")], [false, false]);
  assert.doesNotMatch(seen(el), /thinkbox|1560|http|server/);
  assert.equal(T.tileTitle(T.useTiles.getState().slots[0]!.content!), "Trails");
});

test("not reached: plain words and Try again; gone once its page speaks", async () => {
  const el = await pane(APP);
  await load(el);
  await wait(560);
  assert.equal(q(el, "app-down").textContent, "Trails didn’t open.Try again");
  assert.doesNotMatch(seen(el), /thinkbox|1560|http|server/);
  await speak(el);
  assert.equal(!!q(el, "app-down"), false);
});

test("the Browser app and a plain web tile keep the address, and their page is never covered", async () => {
  for (const slot of [{ app: ".apps/Browser/app.html" }, {}]) {
    const el = await pane(slot);
    await load(el);
    await wait(560);
    assert.deepEqual([!!q(el, "web-pane-address"), !!q(el, "web-pane-back"), !!q(el, "app-loading"), !!q(el, "app-down")], [true, true, false, false]);
  }
});

test("sent to another site, the tile is that site's; elsewhere on its own, still the app's", async () => {
  const go = (url: string) => applyLayoutOps([{ op: "openInPane", tile: "t1", url }], { openInPane: async () => ({ ok: false, error: "no" }) } as any);
  await pane(APP);
  await act(async () => void (await go(DEV.replace("Home", "Game"))));
  assert.equal(T.useTiles.getState().slots[0]!.app, APP.app);
  await act(async () => void (await go("https://example.com/")));
  assert.equal(T.useTiles.getState().slots[0]!.app, undefined);
});
