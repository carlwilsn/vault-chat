// Web pages in the background (src/webBackground.ts): a page kept playing with no tile, its native view alive and
// hidden. End to end on the app's side, through the workspace noun (box:workspace background, the real feed to the
// laptop and its layout op):
//  1. send: a YouTube page in a tile goes to the background: its view is hidden, never closed or made again, the
//     tile closes, and layout.background / the noun's `background` state say what plays.
//  2. play / pause run in the page; show puts it back in a pane as the same view (nothing reloads); close closes it.
//  3. open: a url straight into the background (a hidden view) and its media started.
//  4. a core swap's new run spares the background views when it closes the earlier run's (src/InlineWebPage.tsx ready).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { FakeBox } from "./fakeBox.ts";

const vault = makeTempVault("vc-webbackground-");
const tauri = installFakeTauri(vault);
const box = new FakeBox();
box.showVault = vault;
(globalThis as any).React = React;
const G = globalThis as any;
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
G.MutationObserver ??= class { observe() {} disconnect() {} };
G.ResizeObserver ??= class { observe() {} disconnect() {} };
G.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} };
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame ??= (t: any) => clearTimeout(t);
const mem = new Map<string, string>();
G.sessionStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, String(v)), removeItem: (k: string) => void mem.delete(k) };
G.isTauri = true;
G.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
(globalThis as any).__TAURI_INTERNALS__.metadata = { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } };

// The feed to the box (as test/harness/webProfile.test.ts).
async function fetchVia(url: string, init: RequestInit, timeoutMs: number) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  return { status: r.status, body: await r.text() };
}
tauri.setHandler("vault_box_config", () => ({ box: box.url, vault: "v" }));
tauri.setHandler("box_get_json", ({ url, timeoutMs }) => fetchVia(url, { method: "GET" }, timeoutMs ?? 20000));
tauri.setHandler("box_post_json", ({ url, body }) => fetchVia(url, { method: "POST", body, headers: { "content-type": "application/json" } }, 20000));
tauri.setHandler("path_exists", ({ path }) => fs.existsSync(path));
tauri.setHandler("conversations_write_all", () => null);
tauri.setHandler("web_profile_vault", () => null);

// The shell's views: which exist, and what each page's media does (play / pause scripts change it). As in Chromium, a
// view never shown loads no media: its element says it plays (not paused) but its time stays at 0 and nothing is heard.
type View = { url: string; visible: boolean; x: number; shown: boolean; playing: boolean; muted: boolean; t: number; lastT: number | null; media: number; title: string };
const views = new Map<string, View>();
tauri.setHandler("web_embed_open", ({ id, url, visible, x }) => {
  const v = views.get(id);
  if (v) Object.assign(v, { visible, x, shown: v.shown || visible }); // made already: moved and shown (web_embed.rs open_embed)
  else views.set(id, { url, visible, x, shown: visible, playing: false, muted: false, t: 0, lastT: null, media: 1, title: "Lofi beats - YouTube" });
  return null;
});
tauri.setHandler("web_embed_place", ({ id, visible, x }) => {
  const v = views.get(id);
  if (v) Object.assign(v, { visible, ...(visible ? { x } : {}), shown: v.shown || visible });
  return null;
});
function mediaOf(v: View) {
  if (v.playing && v.shown) v.t += 0.5;
  const moved = v.lastT === null ? null : v.t > v.lastT;
  v.lastT = v.t;
  return { paused: !v.playing, ended: false, muted: v.muted, volume: 1, t: v.t, ready: v.shown ? 4 : 0, error: 0, moved };
}
tauri.setHandler("web_embed_close", ({ id }) => {
  if (id) views.delete(id);
  else views.clear();
  return null;
});
tauri.setHandler("web_embed_go", () => null);
tauri.setHandler("web_embed_url", ({ id }) => {
  const v = views.get(id);
  if (!v) throw "no such inline page";
  return v.url;
});
// A page's own script steps (src/webDrive.ts driveScript): the op it carries, answered as the page would.
const driven: Record<string, unknown>[] = [];
let likedText = "Liked videos\nSong A\nSong B";
const likedPage = (url: string) => ({ url, title: "Liked videos - YouTube", text: likedText, textLength: likedText.length, elements: ['e1 link "Song A" -> /watch?v=a', 'e2 link "Song B" -> /watch?v=b'], scroll: { y: 0, max: 2400 } });
tauri.setHandler("web_embed_eval", ({ id, js }) => {
  const v = views.get(id);
  if (!v) throw "no such inline page";
  const opAt = js.indexOf('{"op":"');
  if (opAt >= 0) {
    const op = JSON.parse(js.slice(opAt, js.indexOf("}", opAt) + 1)) as Record<string, unknown>;
    driven.push(op);
    if (op.op === "click" && op.text === "Song A") likedText = "Song A - now on its page";
    if (op.op === "describe") return JSON.stringify(JSON.stringify({ picked: { url: v.url, ref: op.ref, tag: "a", label: "Song B", text: "Song B", html: "<a>Song B</a>" } }));
    return JSON.stringify(JSON.stringify(op.op === "read" ? likedPage(v.url) : { did: `${op.op} done` }));
  }
  if (js.includes('did:"play"')) v.playing = true;
  else if (js.includes('did:"pause"')) v.playing = false;
  else if (!js.includes("__vcBgLast")) return js.includes("__vcBgBlocked") ? JSON.stringify(JSON.stringify({ did: "x" })) : "null"; // the pane's own scripts (its read, its input recorder)
  return JSON.stringify(JSON.stringify({ url: v.url, title: v.title, media: v.media, state: v.media ? mediaOf(v) : null, blocked: null }));
});

(lw as any).Element.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, right: 900, bottom: 700, width: 800, height: 600, x: 100, y: 100 });
(document as any).elementFromPoint = () => document.querySelector('[data-el="web-pane-body"]');

const { useStore } = await import("../../src/store.ts");
const tiles = await import("../../src/tiles.ts");
const { TileArea } = await import("../../src/TileArea.tsx");
const bc = await import("../../src/boxChat.ts");
const { resetPresence } = await import("../../server/show.ts");
const { actBoxOffer, readBoxOffer } = await import("../../server/boxOffers.ts");
const { readLayout } = await import("../../src/layoutOps.ts");
const bg = await import("../../src/webBackground.ts");
const iw = await import("../../src/inlineWeb.ts");
const S = () => useStore.getState();
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await tick();
  }
}
const emit = (ev: Record<string, unknown>) => void box.emit(null, { type: "signal", signal: ev } as any);
const deps = { vault, emit, ackMs: 20000 };
const act = (args: Record<string, unknown>) => actBoxOffer(deps, "box:workspace", "background", args);
const embedIds = () => [...document.querySelectorAll("[data-embed-id]")].map((e: any) => e.getAttribute("data-embed-id") as string);
const PAGE = "https://www.youtube.com/watch?v=jfKfPfyJRdk";

let root: ReturnType<typeof createRoot>;
before(async () => {
  resetPresence();
  await box.start();
  useStore.setState({ vaultPath: vault });
  await S().loadConversations();
  await waitFor("box chat online", () => S().boxChat?.on === true && S().boxChat?.reachable === true);
  // The noun's actions need the laptop's control link up (its feed polled), not only the chat: under a loaded run the
  // first action came before it and was refused "the laptop isn't online".
  const { controlDown } = await import("../../server/deviceLink.ts");
  await waitFor("the laptop's control link up", () => controlDown("laptop") === null, 20_000);
  tiles.startTiles();
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container as unknown as HTMLElement);
  root.render(createElement(TileArea));
});
after(async () => {
  await act({ do: "close" }).catch(() => undefined);
  await tick(2_100); // the read loop stops once nothing is left
  root.unmount();
  bc.stopBoxChat();
  await box.close();
  fs.rmSync(vault, { recursive: true, force: true });
});

test("send, play / pause, show, close: one live view, never reloaded, read back through the noun", async () => {
  S().setCurrentFile(PAGE, "");
  // The pane's first view is closed and made again (a new id) 50-100 ms after it is made, in every run: wait until one
  // view has held still, so "Carl pressed play" lands on the view that is sent, and take the id from what was sent.
  const wp = await import("../../src/webPane.ts");
  let seen = "";
  let since = Date.now();
  await waitFor("one settled view and the pane's handle", () => {
    const now = embedIds().length === 1 && views.has(embedIds()[0]!) ? embedIds()[0]! : "";
    if (now !== seen) [seen, since] = [now, Date.now()];
    return !!now && Date.now() - since >= 400 && !!wp.webPaneHandle("main")?.detach;
  }, 20_000);
  const press = () => void (views.get(embedIds()[0]!) && (views.get(embedIds()[0]!)!.playing = true)); // Carl pressed play in the tile
  press();
  let sent = await act({ do: "send" });
  for (let i = 0; i < 40 && !sent.ok && /live view/.test(sent.text); i++) {
    await tick(200);
    press();
    sent = await act({ do: "send" });
  }
  assert.equal(sent.ok, true, sent.text);
  // The view that went is the one in the background list (and in the answer).
  const id = S().webBackground[0]!.id;
  assert.ok(sent.text.includes(`(id ${id})`), sent.text);
  assert.match(sent.text, /sent to the background: "Lofi beats - YouTube" .*playing \(heard\) \(id /);
  assert.ok(views.has(id), "the view was not closed");
  assert.equal(views.get(id)!.visible, false, "it is hidden");
  await waitFor("the tile closed", () => embedIds().length === 0 && S().currentFile === null);
  assert.equal(views.get(id)!.visible, false, "nothing showed it again");
  assert.deepEqual(readLayout().background?.map((p) => [p.id, p.url, p.playing]), [[id, PAGE, true]]);
  const state = (await readBoxOffer({ vault } as any, "box:workspace", "background")) as any;
  assert.equal(JSON.stringify(state).includes(id), true, JSON.stringify(state));

  const paused = await act({ do: "pause" });
  assert.equal(paused.ok, true, paused.text);
  assert.match(paused.text, /: NOT playing: paused \(id /);
  assert.equal(views.get(id)!.playing, false);
  const played = await act({ do: "play", id });
  assert.match(played.text, /: playing \(heard\) \(id /);

  const shown = await act({ do: "show" });
  assert.equal(shown.ok, true, shown.text);
  await waitFor("back in a tile", () => embedIds().length === 1);
  assert.equal(embedIds()[0], id, "the same view, adopted (not made again)");
  await waitFor("shown", () => views.get(id)!.visible === true);
  assert.equal(views.get(id)!.playing, true, "still playing");
  assert.equal(readLayout().background, undefined);

  await act({ do: "send" });
  const closed = await act({ do: "close" });
  assert.equal(closed.ok, true, closed.text);
  assert.ok(!views.has(id), "closed");
  assert.equal(readLayout().background, undefined);
  const none = await act({ do: "play" });
  assert.equal(none.ok, false);
  assert.match(none.text, /no page is in the background/);
});

test("open: a url straight into a view shown off the window, its media started, hidden once heard", async () => {
  const r = await act({ do: "open", url: PAGE });
  assert.equal(r.ok, true, r.text);
  const [p] = S().webBackground;
  assert.ok(p);
  const v = views.get(p.id)!;
  assert.equal(v.shown, true, "shown once: a view never shown loads no media");
  assert.ok(v.x >= 10_000, `placed off the window (x ${v.x})`);
  assert.ok(v.t > 0, "its time moved");
  assert.match(r.text, /in the background: .*playing \(heard\)/);
  await waitFor("hidden once heard", () => v.visible === false);
  assert.equal(embedIds().length, 0, "no tile");
  // Muted in the page: the element plays, nothing is heard, and the state says so.
  v.muted = true;
  await waitFor("read as muted", () => S().webBackground[0]?.playing === false);
  assert.match(S().webBackground[0]!.blocked!, /muted/);
  v.muted = false;
  await act({ do: "close" });
  // A box address never opens there.
  const bad = await act({ do: "open", url: "http://100.64.0.1:8848/" });
  assert.equal(bad.ok, false);
  const noUrl = await act({ do: "open" });
  assert.match(noUrl.text, /background open needs url/);
});

test("open to read (play: false) and webPage {id}: a page used out of sight, nothing on Carl's screen", async () => {
  const LIKED = "https://www.youtube.com/playlist?list=LL";
  const before = { file: S().currentFile, panes: S().panes.length, tiles: embedIds().length };
  const evalsBefore = views.size;
  const r = await act({ do: "open", url: LIKED, play: false });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /to read \(nothing on screen\)/);
  const p = S().webBackground.find((x) => x.url === LIKED)!;
  assert.ok(p, "in the background");
  const v = views.get(p.id)!;
  assert.ok(v.x >= 10_000 && v.visible, "kept shown off the window: renders as on screen, seen nowhere");
  assert.equal(v.playing, false, "nothing was played");
  assert.deepEqual({ file: S().currentFile, panes: S().panes.length, tiles: embedIds().length }, before, "the screen is as it was");
  assert.equal(views.size, evalsBefore + 1);
  assert.match(readLayout().background!.find((x) => x.id === p.id)!.page!.text, /Song A/, "opened and read");

  const page = (args: Record<string, unknown>) => actBoxOffer(deps, "box:workspace", "webPage", args);
  const read = await page({ do: "read", id: p.id });
  assert.equal(read.ok, true, read.text);
  const state = JSON.stringify(await readBoxOffer({ vault } as any, "box:workspace", "background"));
  assert.match(state, /Song B/, "the noun's background state carries the page");
  const click = await page({ do: "click", id: p.id, text: "Song A" });
  assert.equal(click.ok, true, click.text);
  assert.ok(driven.some((o) => o.op === "click" && o.text === "Song A"));
  assert.match(S().webBackground.find((x) => x.id === p.id)!.page!.text, /now on its page/, "read again after the step");
  const scrolled = await page({ do: "scroll", id: p.id, by: "bottom" });
  assert.equal(scrolled.ok, true, scrolled.text);
  // Select waits for Carl's click: not on a page he cannot see. By ref it is a chip, as in a pane.
  const sel = await page({ do: "select", id: p.id });
  assert.equal(sel.ok, false);
  assert.match(sel.text, /not on his screen/);
  const both = await page({ do: "read", id: p.id, pane: "left" });
  assert.equal(both.ok, false);
  assert.match(both.text, /pane .* or id/);
  const none = await page({ do: "read", id: "nope" });
  assert.equal(none.ok, false);
  assert.match(none.text, /no page "nope" in the background/);
  assert.deepEqual({ file: S().currentFile, panes: S().panes.length, tiles: embedIds().length }, before, "still nothing on screen");
  await act({ do: "close", id: p.id });
  assert.ok(!views.has(p.id));
});

test("a core swap's new run closes the earlier views but the background's", () => {
  mem.clear();
  iw.trackView("pane1", true);
  iw.trackView("bg1", true);
  assert.equal(iw.viewsToClose(), null, "nothing in the background: every view closes, as before");
  mem.set(iw.BACKGROUND_KEY, JSON.stringify([{ id: "bg1", url: PAGE, playing: true, since: "" }]));
  assert.deepEqual(iw.viewsToClose(), ["pane1"]);
});

test("a core swap keeps the views on screen for the new run: never closed, adopted by address, the rest closed", async () => {
  mem.clear();
  const IW = await import("../../src/InlineWebPage.tsx");
  const VIDEO = "https://www.youtube.com/watch?v=swap";
  const pv = IW.nativeView("paneV", () => VIDEO);
  pv.to({ x: 10, y: 10, width: 400, height: 300, visible: true });
  for (let i = 0; i < 20 && !views.has("paneV"); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(views.has("paneV"));
  await IW.keepViewsForSwap();
  const kept = iw.swapViews();
  assert.deepEqual(kept.find((v) => v.id === "paneV")?.urls, [VIDEO]);
  // The new run's first view closes the earlier run's views, but not the kept ones.
  iw.trackView("stale", true);
  assert.deepEqual(iw.viewsToClose(), ["stale"]);
  // Its pane showing the same address takes the very view (once).
  assert.equal(IW.adoptSwapView(VIDEO), "paneV");
  assert.equal(IW.adoptSwapView(VIDEO), null);
  assert.equal(iw.swapViews().some((v) => v.id === "paneV"), false, "taken: no longer kept");
  // A swap that did not start keeps nothing for later.
  await IW.keepViewsForSwap();
  IW.dropSwapViews();
  assert.deepEqual(iw.swapViews(), []);
  await pv.close?.();
});

test("the pure parts: which page an action means, and a read", () => {
  const a = { id: "a", url: PAGE, playing: true, since: "" };
  const b = { id: "b", url: "https://example.com/", playing: false, since: "" };
  assert.match(String(bg.pickPages([a, b], undefined, false)), /2 pages are in the background/);
  assert.deepEqual(bg.pickPages([a, b], undefined, true), [a, b]);
  assert.deepEqual(bg.pickPages([a], undefined, false), [a]);
  assert.match(String(bg.pickPages([a], "z", false)), /no page "z"/);
  const read = bg.pageAfterRead(a, { url: PAGE, title: " Song ", state: { paused: true, ended: false, muted: false, volume: 1, t: 0, ready: 4, error: 0, moved: null }, blocked: "NotAllowedError" });
  assert.equal(read.title, "Song");
  assert.equal(read.playing, false);
  assert.match(read.blocked!, /without a click/);
  assert.equal(bg.pageAfterRead(a, { error: "x" }), a);
  // A read that has no media state (an old script's answer) is no proof of playing.
  assert.equal(bg.pageAfterRead(a, { url: PAGE, playing: true }).playing, null);
});

test("heard: playing only when not paused, ended, muted, at volume 0 or failed, and its time moves", () => {
  const on = { paused: false, ended: false, muted: false, volume: 0.9, t: 12, ready: 4, error: 0, moved: true };
  assert.deepEqual(bg.heard(on), { playing: true });
  assert.deepEqual(bg.heard(null), { playing: null });
  // Never shown (Carl's laptop, 2026-12-02): the player says Pause at 0:00, its element is not paused, nothing loads.
  const never = { ...on, t: 0, ready: 0, moved: false };
  assert.equal(bg.heard(never).playing, false);
  assert.match(bg.heard(never).why!, /not started/);
  assert.equal(bg.heard({ ...never, moved: null }).playing, false, "a first read at 0:00 with no data is not playing");
  // A page with nothing to play ("not available on this device", "Video unavailable"): never playing.
  assert.equal(bg.heard({ ...never, paused: true }).playing, false);
  assert.equal(bg.heard({ ...on, muted: true }).playing, false);
  assert.match(bg.heard({ ...on, muted: true }).why!, /muted/);
  assert.match(bg.heard({ ...on, volume: 0 }).why!, /volume/);
  assert.match(bg.heard({ ...on, error: 4 }).why!, /media error 4/);
  assert.match(bg.heard({ ...on, ended: true }).why!, /ended/);
  assert.match(bg.heard({ ...on, t: 83, moved: false }).why!, /stuck at 1:23/);
  assert.match(bg.heard({ ...on, paused: true }, "NotAllowedError").why!, /without a click/);
  assert.deepEqual(bg.heard({ ...on, moved: null }), { playing: true }, "a first read, with data and off 0");
  assert.equal(bg.heard({ ...on, moved: null, ready: 2 }).playing, false);
});
