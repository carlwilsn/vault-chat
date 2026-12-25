// No native web view outlives its tile (2026-12-23, Carl's laptop: a page stayed drawn over the app after its tile was
// closed). The shell is a stand-in that keeps the views themselves, as web_embed.rs does, and like it they live on when
// the window loads again (a core swap, a reload). The cause: on a core swap's load the viewer with no tiles yet is one
// pane; putting the tiles back made that pane the web page for one render, it took the kept view, and left before it had
// ever placed it, so nothing closed it. The tile's own pane then made a second view over it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-webvieworphan-");
const tauri = installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
const G = globalThis as any;
G.React = React;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body><div id=app></div></body></html>");
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.dispatchEvent ??= () => true;
G.window.innerWidth ??= 1400;
G.window.innerHeight ??= 900;
G.CustomEvent ??= class extends Event { detail: unknown; constructor(t: string, o?: { detail?: unknown }) { super(t); this.detail = o?.detail; } };
G.document = document;
(document as any).defaultView ??= lw;
G.getComputedStyle ??= () => ({ getPropertyValue: () => "" });
(lw as any).getComputedStyle ??= G.getComputedStyle;
for (const o of ["MutationObserver", "ResizeObserver", "IntersectionObserver"]) G[o] ??= class { observe() {} unobserve() {} disconnect() {} };
G.NodeFilter ??= { SHOW_TEXT: 4 };
G.document.createRange = () => ({ selectNodeContents() {}, getClientRects: () => [] }); // (nothing is laid out here)
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame ??= (t: any) => clearTimeout(t);
const mem = new Map<string, string>();
G.sessionStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, String(v)), removeItem: (k: string) => void mem.delete(k) };
G.isTauri = true;
G.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
G.__TAURI_INTERNALS__.metadata = { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } };

/** The shell's views: id → the address each was made with (an existing one is only placed, as in web_embed.rs). */
const shell = new Map<string, { url: string; visible: boolean }>();
let failCloses = 0;
/** The views the shell still had when it failed a close. */
let atFailedClose: string[] | null = null;
tauri.setHandler("web_embed_open", ({ id, url, visible }) => void (shell.has(id) ? (shell.get(id)!.visible = visible) : shell.set(id, { url, visible })));
tauri.setHandler("web_embed_place", ({ id, visible }) => void (shell.has(id) && (shell.get(id)!.visible = visible)));
tauri.setHandler("web_embed_close", ({ id }) => {
  if (failCloses > 0) {
    failCloses--;
    atFailedClose = [...shell.keys()];
    throw "the app's main thread dropped the request";
  }
  if (id) shell.delete(id);
  else shell.clear();
});
tauri.setHandler("web_embed_url", ({ id }) => {
  const v = shell.get(id);
  if (!v) throw "no such inline page";
  return v.url;
});
tauri.setHandler("web_embed_eval", () => "null");
tauri.setHandler("web_embed_go", () => null);

/** The new screen is hidden until the swap's screen is back (index.html vc-swapping): nothing is hit by a probe. */
let hidden = false;
(lw as any).Element.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, right: 900, bottom: 700, width: 800, height: 600, x: 100, y: 100 });
(document as any).elementFromPoint = () => (hidden ? document.documentElement : document.querySelector('[data-el="web-pane-body"]'));

const PAGE = "https://claude.dev/blog/post/";
const KEPT = "wkept1";
// This run starts as a core swap's load: the last run kept the page's view, which is on screen.
shell.set(KEPT, { url: PAGE, visible: true });
mem.set("vc.webViews", JSON.stringify([KEPT]));
mem.set("vc.swapViews", JSON.stringify([{ id: KEPT, urls: [PAGE] }]));

const { useStore } = await import("../../src/store.ts");
const tiles = await import("../../src/tiles.ts");
const { TileArea } = await import("../../src/TileArea.tsx");
const { _appReconciler } = await import("../../src/pluginSupervisorApp.ts");
const { ready } = await import("../../src/webView.ts");
// The first file drawn loads the editor (src/plugins/viewer/builtins.tsx, lazily). Here that ends in an error (its
// workers are Vite's), after holding the process for up to 20 s on a loaded box: now, not inside a later test's wait.
await import("../../src/MonacoEditor.tsx").catch(() => {});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, fn: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}; the shell has ${JSON.stringify([...shell])}`);
    await tick();
  }
}
const tileOfPage = () => tiles.leaves(tiles.useTiles.getState().slots).find((l) => l.content.type === "file" && useStore.getState().panes.find((p) => p.id === (l.content as any).paneId)?.file === PAGE)!;
const root = createRoot(document.getElementById("app") as unknown as HTMLElement);
after(() => root.unmount());

test("a core swap: the page's tile takes the kept view as it is, and closing the tile leaves no view", async () => {
  tiles.startTiles();
  _appReconciler(true);
  hidden = true;
  void ready(); // src/main.tsx, on a swap's load
  root.render(createElement(TileArea)); // no tiles yet: the one viewer
  await tick(60);
  // Carl's screen: two files on top, the page below, the page's tile the focused one.
  assert.ok(await tiles.restoreTiles({ tiles: [{ spot: "top-left", file: "Thoughts.md" }, { spot: "top-right", file: "TODO.md" }, { spot: "bottom", file: PAGE, focused: true }] }, { vault, read: async () => "# hi", how: "swap" }));
  await tick(150);
  hidden = false;
  await waitFor("the page on screen", () => [...shell.values()].some((v) => v.visible) && !!document.querySelector("[data-embed-id]"));
  await tick(700);
  assert.deepEqual([...shell.keys()], [KEPT], "one view: the one the swap kept (the page did not load again)");
  tiles.closeTile(tileOfPage().id);
  await waitFor("no view left once its tile is closed", () => shell.size === 0, 3000);
});

/** The page in the one viewer, its view made; what the shell has is that view alone. */
async function openPage(url: string): Promise<string> {
  useStore.getState().setCurrentFile(url, "");
  await waitFor("the page's view", () => [...shell.values()].some((v) => v.url === url && v.visible));
  assert.equal(shell.size, 1);
  return [...shell.keys()][0]!;
}
const clearTiles = () => {
  useStore.setState({ panes: [], currentFile: null, currentContent: "", splitDirection: null, activePaneId: null } as any);
  tiles.useTiles.setState({ slots: [], focused: null });
};

test("a file opened over the page, or the whole layout gone (another vault): no view left", async () => {
  clearTiles();
  await openPage("https://example.com/a");
  useStore.getState().setCurrentFile(`${vault}/notes.md`, "# hi");
  await waitFor("the view gone with its page", () => shell.size === 0);
  await openPage("https://example.com/b");
  clearTiles();
  await waitFor("the view gone with the layout", () => shell.size === 0);
});

test("a tile closed while its page is covered, or before it was ever placed: no view left", async () => {
  clearTiles();
  shell.set("wcovered", { url: "https://example.com/c", visible: true });
  mem.set("vc.webViews", JSON.stringify(["wcovered"]));
  mem.set("vc.swapViews", JSON.stringify([{ id: "wcovered", urls: ["https://example.com/c"] }]));
  hidden = true;
  useStore.getState().setCurrentFile("https://example.com/c", "");
  await waitFor("its pane took the view", () => !!document.querySelector('[data-embed-id="wcovered"]'));
  clearTiles();
  hidden = false;
  await waitFor("the view gone", () => shell.size === 0);
});

test("a close the shell fails is tried again", async () => {
  clearTiles();
  const id = await openPage("https://example.com/d");
  failCloses = 1;
  clearTiles();
  // The next try comes with the sweep, up to a second later: seen as it fails, not at a time that may be after it.
  await waitFor("the first close failed", () => atFailedClose !== null);
  assert.deepEqual(atFailedClose, [id], "the view outlived the failed close");
  await waitFor("closed by the next try", () => shell.size === 0);
});

test("a pane drawn in place of another (app/viewer turned off, then on): one view; the one turned on takes it as it is", async () => {
  clearTiles();
  let id = await openPage("https://example.com/e");
  let seq = 9000;
  for (const state of ["stopped", "running"] as const) {
    const rec = _appReconciler(true);
    rec.sup.fold({ seq: ++seq, at: seq, type: "signal", signal: { type: "plugin.desired", plugin: "app/viewer", state, at: seq, by: "agent" } } as any);
    rec.changed();
    await tick(700);
    assert.deepEqual([...shell.values()], [{ url: "https://example.com/e", visible: true }], state);
    // Turned off, the app's own pane is drawn before the plugin's has left: a view of its own.
    if (state === "stopped") id = [...shell.keys()][0]!;
    else assert.deepEqual([...shell.keys()], [id], "not loaded again");
  }
  clearTiles();
  await waitFor("closed with its tile", () => shell.size === 0);
});

test("a new run (a reload, a swap) closes what the last one left, but the background's and what a swap kept", async () => {
  clearTiles();
  await tick(700);
  mem.clear();
  const view = (id: string) => shell.set(id, { url: `https://example.com/${id}`, visible: true });
  // A plain reload: nothing kept, no web page in the new screen. A view on no list goes too.
  view("wleft"), view("wunlisted");
  mem.set("vc.webViews", JSON.stringify(["wleft"]));
  const reload = "../../src/webView.ts?reload";
  await (await import(reload)).ready();
  assert.deepEqual([...shell.keys()], []);
  // A swap: one page kept for its tile, one playing in the background, one left behind by an older core.
  view("wkept"), view("wbackground"), view("wleft");
  mem.set("vc.webViews", JSON.stringify(["wkept", "wbackground", "wleft"]));
  mem.set("vc.swapViews", JSON.stringify([{ id: "wkept", urls: ["https://example.com/wkept"] }]));
  mem.set("vc.webBackground", JSON.stringify([{ id: "wbackground", url: "https://example.com/wbackground", playing: true, since: "" }]));
  const swap = "../../src/webView.ts?swap";
  const W = await import(swap);
  await W.ready();
  assert.deepEqual([...shell.keys()], ["wkept", "wbackground"]);
  useStore.setState({ webBackground: [{ id: "wbackground", url: "https://example.com/wbackground", playing: true, since: "" }] } as any);
  // No tile takes the kept one: closed after its wait. The page in the background stays.
  await waitFor("the unclaimed view closed", () => shell.size === 1, 14_000);
  assert.deepEqual([...shell.keys()], ["wbackground"]);
  assert.equal(W.adoptSwapView("https://example.com/wkept"), null, "no tile is given a view already closed");
  useStore.setState({ webBackground: [] } as any);
  await waitFor("gone once it is off the background's list", () => shell.size === 0);
});
