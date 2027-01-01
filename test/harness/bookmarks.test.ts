// Bookmarks in the window (src/apps/Bookmarks.tsx): a row each under the apps, one press opens the page beside what is
// there or goes to the tile that has it; dragged, it lands where it is dropped; the button in a web tile's row saves the page and takes it away.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-marks-");
installFakeTauri(vault);
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
Object.assign(G, { React, IS_REACT_ACT_ENVIRONMENT: true, document });
const et = new EventTarget();
G.window = G;
// (Node does not find a listener to remove when capture is said as a plain `true`, as the app says it)
for (const f of ["addEventListener", "removeEventListener"] as const) G[f] = (t: string, h: any, o?: any) => et[f](t, h, typeof o === "boolean" ? { capture: o } : o);
G.dispatchEvent = et.dispatchEvent.bind(et);
G.requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame = (t: any) => clearTimeout(t);
G.NodeFilter ??= { SHOW_TEXT: 4 };
G.getComputedStyle ??= () => ({ getPropertyValue: () => "" });
for (const o of ["MutationObserver", "IntersectionObserver"]) G[o] ??= class { observe() {} unobserve() {} disconnect() {} };
(document as any).createRange = () => ({ setStart() {}, setEnd() {}, getBoundingClientRect: () => ({ width: 0 }) });
(document as any).elementsFromPoint ??= () => [];
(lw as any).Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0 });
G.window.innerWidth ??= 1400;
G.window.innerHeight ??= 900;
(document as any).defaultView ??= lw;
G.ResizeObserver ??= class { observe() {} disconnect() {} };

const { useStore } = await import("../../src/store.ts");
const T = await import("../../src/tiles.ts");
const { setApps, setBookmarks, bookmarksNow } = await import("../../src/apps/client.ts");
const { appLiveHost } = await import("../../src/liveBridgeApp.ts");
const { AppsFoot } = await import("../../src/apps/AppMenu.tsx");
const { TileArea } = await import("../../src/TileArea.tsx");
await import("../../src/MonacoEditor.tsx").catch(() => {}); // (the editor ends in an error here: now, not inside a drag)
const { tileDrag } = await import("../../src/tileDrag.ts");
const { BookmarkButton } = await import("../../src/apps/Bookmarks.tsx");

const posts: [string, any][] = [];
(appLiveHost as any).post = async (path: string, body: any) => {
  posts.push([path, body]);
  const rest = bookmarksNow().filter((b) => b.url !== body.url);
  return { status: 200, json: { bookmarks: path.endsWith("/bookmark") ? [...rest, { url: body.url, title: body.title ?? "", at: 1 }] : rest, vaults: [] } };
};
const mark = (n: number, o = {}) => ({ url: `https://s${n}.org/a`, title: `Page ${n}`, at: n, ...o });
const app = { id: ".apps/Browser/app.html", name: "Browser", about: "", file: null, on: false, open: 0, process: null, background: { clock: [], follow: [] }, last: null };
let root: any = null, el: any;
const gone = async () => { if (root) await act(async () => root.unmount()); root = null; };
after(gone);
async function draw(what: any) {
  await gone();
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root.render(what));
}
const q = (s: string) => el.querySelector(s);
const click = (e: any, type = "click") => act(async () => void e.dispatchEvent(new (lw as any).Event(type, { bubbles: true, cancelable: true })));
const tiles = (files: string[]) => {
  const spots = ["top-left", "top-right", "bottom-left", "bottom-right"] as const;
  useStore.setState({ vaultPath: vault, leftCollapsed: false, currentFile: null, panes: files.map((file, i) => ({ id: `p${i}`, file, content: "", mode: "view" })), activePaneId: files.length ? "p0" : null } as any);
  T.useTiles.setState({ slots: files.map((_, i) => ({ id: `t${i}`, rect: files.length === 1 ? { x: 0, y: 0, w: 2, h: 2 } : T.SPOTS[spots[i]!], content: { type: "file", paneId: `p${i}` } })), focused: files.length ? "t0" : null } as any);
};
const menu = async () => { await draw(createElement(AppsFoot)); if (q('[data-el="app-menu-button"]')) await click(q('[data-el="app-menu-button"]')); };

test("no bookmarks: no line and no rows; with some and no apps, the button is there and no line", async () => {
  tiles([]);
  setApps([app] as any); setBookmarks([]);
  await menu();
  assert.deepEqual([!!q('[data-el="app-grid"]'), !!q('[data-el="bookmarks"]'), !!q('[data-el="bookmarks-line"]')], [true, false, false]);
  setApps([]);
  await menu();
  assert.equal(!!q('[data-el="app-menu-button"]'), false);
  setBookmarks([mark(1)]);
  await menu();
  assert.deepEqual([el.querySelectorAll("[data-bookmark]").length, !!q('[data-el="bookmarks-line"]')], [1, false]);
  setApps([app] as any);
  await menu();
  assert.equal(!!q('[data-el="bookmarks-line"]'), true);
});

test("a row: the title, whole on hover, never the address; the site's icon only as an <img>, else the plain one", async () => {
  setBookmarks([mark(1, { icon: "data:image/png;base64,AAAA" }), mark(2)]);
  await menu();
  const [a, b] = [...el.querySelectorAll("[data-bookmark]")] as any[];
  assert.deepEqual([a.textContent, a.getAttribute("title")], ["Page 1", "Page 1"]);
  assert.equal(a.querySelector("img").getAttribute("src"), "data:image/png;base64,AAAA");
  assert.deepEqual([!!b.querySelector("img"), !!b.querySelector("svg")], [false, true]);
  assert.doesNotMatch(el.textContent, /https?:|s1\.org/);
});

test("a press opens it beside what is there and the menu closes; open already, its tile is focused; no room is said", async () => {
  tiles(["/v/a.md"]);
  setBookmarks([mark(1)]);
  await menu();
  await click(q("[data-bookmark]"));
  const files = () => useStore.getState().panes.map((p: any) => p.file);
  assert.deepEqual(files(), ["/v/a.md", "https://s1.org/a"]);
  assert.equal(!!q('[data-el="app-grid"]'), false);
  tiles(["/v/a.md", "https://s1.org/a/#part"]);
  await menu();
  await click(q("[data-bookmark]"));
  assert.deepEqual([files().length, T.useTiles.getState().focused], [2, "t1"]);
  tiles(["/v/a.md", "/v/b.md", "/v/c.md", "/v/d.md"]);
  await menu();
  await click(q("[data-bookmark]"));
  assert.deepEqual([files().length, q("[role=status]").textContent], [4, "No room: four tiles are open. Close one first."]);
});

// A real press, moves and release on a row, over the real tile area (a 1000 x 800 viewer at the origin).
const onWindow = (type: string, o: any) => act(async () => { const e = new Event(type, { cancelable: true }); Object.assign(e, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, ...o }); G.window.dispatchEvent(e); await new Promise((r) => setTimeout(r, 0)); });
const press = (e: any) => act(async () => { const d = new (lw as any).Event("pointerdown", { bubbles: true, cancelable: true }); Object.assign(d, { pointerId: 1, button: 0, buttons: 1, clientX: 10, clientY: 700 }); e.dispatchEvent(d); });
const drawn = async () => { await draw(createElement("div", null, createElement(AppsFoot), createElement(TileArea))); await click(q('[data-el="app-menu-button"]')); };
const shown = () => T.useTiles.getState().slots.map((s: any) => `${T.spotName(s.rect)}=${s.content ? useStore.getState().panes.find((p: any) => p.id === s.content.paneId)?.file ?? useStore.getState().currentFile : "-"}`).sort();

test("Esc in a drag: nothing lands and the menu is gone", async () => {
  tiles(["/v/a.md"]);
  await drawn();
  await press(q("[data-bookmark]"));
  await onWindow("pointermove", { clientX: 990, clientY: 400 });
  await onWindow("keydown", { key: "Escape" });
  await onWindow("pointerup", { clientX: 990, clientY: 400, buttons: 0 });
  assert.deepEqual(shown(), ["full=/v/a.md"]);
  assert.deepEqual([tileDrag.current(), !!q('[data-el="app-grid"]'), !!q('[data-el="tile-drop-preview"]')], [null, false, false]);
});

test("dragged: the menu goes, the drop box shows, it lands in that spot; open already, its tile moves; a taken spot is replaced", async () => {
  tiles([]);
  await act(async () => void T.openFilling({ file: "/v/a.md", text: "" }));
  setBookmarks([mark(1), mark(2), mark(3)]);
  await drawn();
  await press(q("[data-bookmark]"));
  await onWindow("pointermove", { clientX: 13, clientY: 700 });
  assert.deepEqual([tileDrag.current(), q('[data-el="app-grid"]').className.includes("invisible")], [null, false], "a small movement is no drag");
  await onWindow("pointermove", { clientX: 990, clientY: 400 });
  assert.equal(q('[data-el="app-grid"]').className.includes("invisible"), true);
  assert.equal(q('[data-el="tile-drop-preview"]').getAttribute("data-spot"), "right");
  await onWindow("pointerup", { clientX: 990, clientY: 400, buttons: 0 });
  assert.deepEqual(shown(), ["left=/v/a.md", "right=https://s1.org/a"]);
  assert.deepEqual([!!q('[data-el="app-grid"]'), !!q('[data-el="tile-drop-preview"]')], [false, false]);
  const drag = async (n: number, clientX: number, clientY: number) => {
    if (!q('[data-el="app-grid"]')) await click(q('[data-el="app-menu-button"]'));
    await press(el.querySelectorAll("[data-bookmark]")[n]);
    await onWindow("pointermove", { clientX, clientY });
    await onWindow("pointerup", { clientX, clientY, buttons: 0 });
  };
  // Open already (the bookmark at another #part of it): that tile moves, no second one.
  await act(async () => setBookmarks([mark(1, { url: "https://s1.org/a/#part" }), mark(2), mark(3)]));
  await drag(0, 5, 400);
  assert.deepEqual(shown(), ["left=https://s1.org/a", "right=/v/a.md"]);
  // A quarter of a taken half, then that quarter again: what is there closes, as for a file (no stacking).
  await drag(1, 5, 5);
  assert.deepEqual(shown(), ["bottom-left=https://s1.org/a", "right=/v/a.md", "top-left=https://s2.org/a"]);
  await drag(2, 5, 5);
  assert.deepEqual(shown(), ["bottom-left=https://s1.org/a", "right=/v/a.md", "top-left=https://s3.org/a"]);
});

test("right-click: Open and Remove; Remove takes the row away and leaves the menu open", async () => {
  tiles([]);
  setBookmarks([mark(1), mark(2)]);
  await menu();
  await click(q("[data-bookmark]"), "contextmenu");
  const items = [...el.querySelectorAll('[data-app-menu] [role="menu"] button')] as any[];
  assert.deepEqual(items.map((i) => i.textContent), ["Open", "Remove"]);
  await click(items[1]);
  assert.deepEqual([...el.querySelectorAll("[data-bookmark]")].map((r: any) => r.textContent), ["Page 2"]);
  assert.equal(posts.at(-1)![0], "/api/v2/apps/unbookmark");
});

test("the button in a web tile's row: saves with the page's title, filled, then takes it away; none on a dev server's page", async () => {
  setBookmarks([]);
  useStore.setState({ webTitles: { "https://s3.org/a#x": "Third" } } as any);
  await draw(createElement(BookmarkButton, { url: "https://s3.org/a#x" }));
  const b = () => q('[data-el="web-pane-bookmark"]');
  assert.equal(b().getAttribute("aria-pressed"), "false");
  await click(b());
  assert.deepEqual([b().getAttribute("aria-pressed"), b().querySelector("svg").getAttribute("fill"), bookmarksNow()[0]!.title], ["true", "currentColor", "Third"]);
  await click(b());
  assert.deepEqual([b().getAttribute("aria-pressed"), bookmarksNow().length], ["false", 0]);
  for (const url of ["https://thinkbox.tail1234.ts.net:1560/", "https://me:pw@a.org/"]) { await draw(createElement(BookmarkButton, { url })); assert.equal(!!b(), false, url); }
});
