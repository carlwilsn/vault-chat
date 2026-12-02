// A vault page live in a chat goes into a tile (Carl 12-02), by the agent's openInPane or by Carl dragging the page's
// header bar onto a spot, even when this laptop does not have the file: a page the sync has not brought yet, or a
// machine-local one (.vault-chat/local/pages/, never synced). The tile reads the box's copy (src/boxFiles.ts
// readForPane), as the chat's frame does. The drag's drop is the agent's own openInPane at that spot (one path), and
// the layout the box keeps (its box:workspace watch) hears it.
//  1. The box's real Layout tool (server/layoutTool.ts) over a fake box's real feed, the laptop's real store and tiles.
//  2. The drag: the real header listener (src/tileDrag.ts startPageDrag) and the real tile area's drop (src/TileArea.tsx).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { FakeBox } from "./fakeBox.ts";

const vault = makeTempVault("vc-pagedrag-");
const fake = installFakeTauri(vault);
const box = new FakeBox();
box.showVault = vault;

// A DOM for the drag (linkedom), with a window that really dispatches pointer events.
(globalThis as any).React = React;
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body><div id=app></div></body></html>");
const et = new EventTarget();
G.window = G;
G.addEventListener = et.addEventListener.bind(et);
G.removeEventListener = et.removeEventListener.bind(et);
G.dispatchEvent = et.dispatchEvent.bind(et);
G.innerWidth = 1400;
G.innerHeight = 900;
G.CustomEvent ??= class extends Event { detail: unknown; constructor(t: string, o?: { detail?: unknown }) { super(t); this.detail = o?.detail; } };
// A pointer event on the window (a native Event) and one on an element (linkedom's own Event, which it dispatches).
const pointerOf = (Base: typeof Event) => class extends Base {
  clientX: number; clientY: number; pointerId: number; button: number; buttons: number; pointerType: string;
  constructor(t: string, o: any = {}) {
    super(t, { bubbles: true, cancelable: true });
    this.clientX = o.clientX ?? 0; this.clientY = o.clientY ?? 0; this.pointerId = o.pointerId ?? 1; this.button = o.button ?? 0; this.buttons = o.buttons ?? 0; this.pointerType = o.pointerType ?? "mouse";
  }
};
G.PointerEvent = pointerOf(Event);
const ElementPointerEvent = pointerOf((lw as any).Event);
G.document = document;
(document as any).defaultView ??= lw;
G.getComputedStyle ??= () => ({ getPropertyValue: () => "" });
G.MutationObserver ??= class { observe() {} disconnect() {} };
G.ResizeObserver ??= class { observe() {} disconnect() {} };
G.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} };
G.requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame = (t: any) => clearTimeout(t);
G.CSS ??= { escape: (s: string) => s };
G.NodeFilter ??= (lw as any).NodeFilter ?? { SHOW_TEXT: 4 };
// The tile area fills a 1000 x 800 viewer at the origin.
(lw as any).Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0 });

async function fetchVia(url: string, init: RequestInit, timeoutMs: number) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, body: await r.text() };
  } catch (e) {
    throw String((e as Error)?.message ?? e);
  }
}
fake.setHandler("vault_box_config", () => ({ box: box.url, vault: "v" }));
fake.setHandler("box_get_json", ({ url, timeoutMs }) => fetchVia(url, { method: "GET" }, timeoutMs ?? 20000));
fake.setHandler("box_post_json", ({ url, body }) => fetchVia(url, { method: "POST", body, headers: { "content-type": "application/json" } }, 20000));
fake.setHandler("path_exists", ({ path }) => fs.existsSync(path));
fake.setHandler("read_binary_file", ({ path }) => [...fs.readFileSync(path)]);
fake.setHandler("conversations_write_all", () => null);
fs.writeFileSync(`${vault}/a.md`, "# A\n");

// Only the box has these: a machine-local page and two the sync has not brought here.
const LOCAL = ".vault-chat/local/pages/lesson.html";
const UNSYNCED = "CS 336/Homework/hw8 graphs.html";
const DRAGGED = "CS 336/Homework/hw8 whiteboard.html";
const html = (t: string) => `<!doctype html><html><head><title>${t}</title></head><body><h1>${t}</h1></body></html>`;
box.files.set(LOCAL, Buffer.from(html("lesson")));
box.files.set(UNSYNCED, Buffer.from(html("graphs")));
box.files.set(DRAGGED, Buffer.from(html("whiteboard")));

const { useStore } = await import("../../src/store.ts");
const tiles = await import("../../src/tiles.ts");
const bc = await import("../../src/boxChat.ts");
const { layoutTool } = await import("../../server/layoutTool.ts");
const { resetPresence } = await import("../../server/show.ts");
const { startPageDrag } = await import("../../src/tileDrag.ts");
const { pageDropOp } = await import("../../src/layoutOps.ts");
const { TileArea } = await import("../../src/TileArea.tsx");
const S = () => useStore.getState();

async function waitFor(what: string, fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const emit = (ev: Record<string, unknown>) => void box.emit(null, { type: "signal", signal: ev } as any);
const Layout = (args: Record<string, unknown>, ackMs = 5000) => layoutTool({ vault, emit, ackMs }, args);
const layoutOf = (text: string) => JSON.parse(text.split("\n").at(-1)!);
const spots = (l: any) => (l.tiles as any[]).map((t) => `${t.spot}=${t.empty ? "-" : t.file ?? t.chat}`).join(" | ");
/** What the tile showing `rel` shows (its store pane's content, or the one viewer's). */
const shown = (rel: string) => {
  const s = S();
  const abs = `${vault}/${rel}`;
  return s.panes.find((p) => p.file === abs)?.content ?? (s.currentFile === abs ? s.currentContent : undefined);
};

before(async () => {
  resetPresence();
  await box.start();
  useStore.setState({ vaultPath: vault, leftCollapsed: false, rightCollapsed: false, chatFullscreen: false, popoutOpen: false, keysLoaded: true });
  await S().loadConversations();
  await waitFor("box chat online", () => S().boxChat?.on === true && S().boxChat?.reachable === true);
  await waitFor("the laptop polls the feed", () => box.seen.some((x) => x.route === "GET /poll"));
});
after(async () => {
  bc.stopBoxChat();
  await box.close();
  fs.rmSync(vault, { recursive: true, force: true });
});

test("openInPane of a machine-local page (.vault-chat/local/pages, never synced): the box's copy, in the spot asked", async () => {
  assert.equal(fs.existsSync(`${vault}/${LOCAL}`), false);
  const r = await Layout({ action: "openInPane", path: LOCAL, spot: "left" });
  assert.equal(r.ok, true, r.text);
  assert.match(spots(layoutOf(r.text)), new RegExp(`left=${LOCAL.replace(/\./g, "\\.")}`));
  assert.equal(shown(LOCAL), html("lesson"), "the tile shows the box's page");
});

test("openInPane of a page the sync has not brought yet: the box's copy now, by spot and by pane", async () => {
  assert.equal(fs.existsSync(`${vault}/${UNSYNCED}`), false);
  let r = await Layout({ action: "openInPane", path: UNSYNCED, spot: "right" });
  assert.equal(r.ok, true, r.text);
  assert.match(spots(layoutOf(r.text)), /right=CS 336\/Homework\/hw8 graphs\.html/);
  assert.equal(shown(UNSYNCED), html("graphs"));
  // The split's pane names (Show's path) land the same.
  r = await Layout({ action: "openInPane", path: "a.md", spot: "full" });
  assert.equal(r.ok, true, r.text);
  r = await Layout({ action: "openInPane", path: UNSYNCED, pane: "right" });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(layoutOf(r.text).panes.map((p: any) => p.file), ["a.md", UNSYNCED]);
  assert.equal(shown(UNSYNCED), html("graphs"));
  // Neither the laptop nor the box has it: said, nothing opened.
  r = await Layout({ action: "openInPane", path: "nowhere.html", spot: "left" });
  assert.equal(r.ok, false);
  assert.match(r.text, /not on this laptop and the box has no copy/);
});

test("Carl drags a page's header bar from a chat onto a spot: the agent's openInPane there, the box's copy, the kept layout hears it", async () => {
  // One file filling the viewer.
  let r = await Layout({ action: "openInPane", path: "a.md", spot: "full" });
  assert.equal(r.ok, true, r.text);
  assert.equal(spots(layoutOf(r.text)), "full=a.md");

  // The drop is the agent's own op.
  assert.deepEqual(pageDropOp(`${vault}/${DRAGGED}`, tiles.SPOTS.right), { op: "openInPane", path: DRAGGED, spot: "right" });
  assert.deepEqual(pageDropOp(`${vault}/${DRAGGED}`, tiles.SPOTS.right, true), { op: "openInPane", path: DRAGGED, spot: "full" });

  // The real tile area (its drop) and the real header listener; a page's header bar in a chat, as InlineHtmlFrame draws it.
  const root = createRoot(document.getElementById("app")!);
  root.render(createElement(TileArea));
  const off = startPageDrag();
  const head = document.createElement("span");
  head.setAttribute("data-el", "chat-html-head");
  head.setAttribute("data-page", `${vault}/${DRAGGED}`);
  head.setAttribute("data-title", "hw8 whiteboard.html");
  // (no text of its own: linkedom has no ranges for the pill to measure the title by)
  document.body.appendChild(head);
  await new Promise((r) => setTimeout(r, 50));
  const posted = box.seen.filter((x) => x.route === "POST /api/v2/layout").length;
  try {
    // Press on the bar, move past the threshold to the right edge's middle (the right half), let go there.
    head.dispatchEvent(new ElementPointerEvent("pointerdown", { clientX: 10, clientY: 10, buttons: 1 }));
    for (const [x, y] of [[40, 40], [600, 400], [990, 400]]) G.dispatchEvent(new G.PointerEvent("pointermove", { clientX: x, clientY: y, buttons: 1 }));
    G.dispatchEvent(new G.PointerEvent("pointerup", { clientX: 990, clientY: 400 }));
    await waitFor("the page in the right half", () => tiles.tilesForLayout((p: string) => p.slice(vault.length + 1)).some((t: any) => t.spot === "right" && t.file === DRAGGED));
    assert.equal(shown(DRAGGED), html("whiteboard"), "the tile shows the box's copy (not on this laptop)");
    // The agent reads it back where Carl put it.
    r = await Layout({ action: "get" });
    assert.match(spots(layoutOf(r.text)), /right=CS 336\/Homework\/hw8 whiteboard\.html/);
    // The box hears the change (the layout it keeps: box:workspace's watch).
    await waitFor("the layout kept on the box", () => box.seen.filter((x) => x.route === "POST /api/v2/layout").length > posted);
  } finally {
    off();
    head.remove();
    root.unmount();
  }
});
