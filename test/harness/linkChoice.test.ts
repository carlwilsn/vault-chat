// A web link clicked in the app asks where it goes (Carl 12-09): "Open in browser" (the agent's webPage {do: browser,
// url}) or "Open in vault-chat", dragged onto a spot as "+ New chat" is; the drop is the agent's own openInPane
// {url, spot}. Esc or a click away closes the choice and opens nothing.
//  1. The box's real Layout tool: openInPane {url, spot}.
//  2. The real anchor path (src/linkNav.ts tryOpenLink), popover (src/LinkChoice.tsx), drag and tile area's drop.
//  3. Where the choice shows, and the button a web page in a reply is (src/plugins/chat-rows/rows.tsx WebPageLink).
//  4. The drag: the real header listener (src/tileDrag.ts startPageDrag) and the real tile area's drop (src/TileArea.tsx).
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

fake.setHandler("plugin:opener|open_url", () => null);

const { useStore } = await import("../../src/store.ts");
const tiles = await import("../../src/tiles.ts");
const bc = await import("../../src/boxChat.ts");
const { layoutTool } = await import("../../server/layoutTool.ts");
const { resetPresence } = await import("../../server/show.ts");
const { webDropOp } = await import("../../src/layoutOps.ts");
const { TileArea } = await import("../../src/TileArea.tsx");
const { LinkChoice, askLinkChoice, closeLinkChoice, linkChoiceNow } = await import("../../src/LinkChoice.tsx");
// The first file drawn loads the editor (src/plugins/viewer/builtins.tsx, lazily). Here that ends in an error (its
// workers are Vite's), after holding the process for up to 20 s on a loaded box: now, not inside the drag's waits.
await import("../../src/MonacoEditor.tsx").catch(() => {});
const { clickPoint, tryOpenLink } = await import("../../src/linkNav.ts");
const { placeAtPoint } = await import("../../src/ui.tsx");
const { Markdown } = await import("../../src/Markdown.tsx");
const { chatComponents } = await import("../../src/plugins/chat-rows/rows.tsx");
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
const spots = (l: any) => (l.tiles as any[]).map((t) => `${t.spot}=${t.empty ? "-" : t.url ?? t.file ?? t.chat}`).join(" | ");
const tilesNow = () => tiles.tilesForLayout((p: string) => (p.startsWith(vault) ? p.slice(vault.length + 1) : p)) as any[];
const browserOpens = () => fake.calls.filter((c) => c.cmd === "plugin:opener|open_url").map((c) => c.args.url);
const tick = () => new Promise((r) => setTimeout(r, 30));
/** Until `ok()` holds (React commits when it gets to it: under a loaded gate later than any fixed wait), at most 10 s. */
const until = async (ok: () => unknown, what: string) => {
  for (const end = Date.now() + 10_000; !ok(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) assert.fail(`never: ${what}`);
};

/** The popover takes links only once it is mounted; until then they go to the browser (askLinkChoice says false). */
const choiceMounted = async () => {
  await until(() => askLinkChoice("https://example.com/mounted", 0, 0), "the popover is mounted");
  closeLinkChoice();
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

test("the agent's openInPane {url, spot}: the page in that spot", async () => {
  let r = await Layout({ action: "openInPane", path: "a.md", spot: "full" });
  assert.equal(r.ok, true, r.text);
  r = await Layout({ action: "openInPane", url: "https://example.com/spot", spot: "left" });
  assert.equal(r.ok, true, r.text);
  assert.match(spots(layoutOf(r.text)), /left=https:\/\/example\.com\/spot/);
  assert.match(spots(layoutOf(r.text)), /right=a\.md/);
  assert.match((await Layout({ action: "openInPane", url: "https://x.com", spot: "left", chat: "main" })).text, /not two/);
});

test("a link: Esc closes its choice; a click away too; nothing opens", async () => {
  await Layout({ action: "openInPane", path: "a.md", spot: "full" });
  const root = createRoot(document.getElementById("app")!);
  root.render(createElement(LinkChoice));
  await choiceMounted();
  const a = document.createElement("a");
  a.setAttribute("href", "https://example.com/esc");
  document.body.appendChild(a);
  const before = browserOpens().length;
  try {
    assert.equal(await tryOpenLink("https://example.com/esc", a), true);
    assert.equal(linkChoiceNow()?.url, "https://example.com/esc");
    await until(() => document.querySelector('[data-el="link-choice"]'), "the popover is drawn");
    const esc = new Event("keydown", { cancelable: true }) as any;
    esc.key = "Escape";
    G.dispatchEvent(esc);
    assert.equal(linkChoiceNow(), null);
    await until(() => !document.querySelector('[data-el="link-choice"]'), "the popover goes");
    // Again, and a press away from it.
    await tryOpenLink("https://example.com/esc", a);
    await until(() => document.querySelector('[data-el="link-choice"]'), "the popover is drawn again");
    const away = new G.PointerEvent("pointerdown", { clientX: 500, clientY: 500 });
    Object.defineProperty(away, "target", { value: document.body });
    G.dispatchEvent(away);
    assert.equal(linkChoiceNow(), null);
    assert.equal(browserOpens().length, before, "nothing went to the browser");
    assert.equal(spots({ tiles: tilesNow() }), "full=a.md", "nothing opened in a tile");
  } finally {
    a.remove();
    root.unmount();
  }
});

test("a link's choice shows where he clicked; a key press puts it under the link's first line, a wrapped one too", async () => {
  const root = createRoot(document.getElementById("app")!);
  root.render(createElement(LinkChoice));
  await choiceMounted();
  // Wrapped: it starts mid-line at 520, so its own box starts at the paragraph's left edge (the far-left popup).
  const a = document.createElement("a") as any;
  a.getClientRects = () => [{ left: 520, top: 100, right: 700, bottom: 120 }, { left: 40, top: 120, right: 300, bottom: 140 }];
  a.getBoundingClientRect = () => ({ left: 40, top: 100, right: 700, bottom: 140, width: 660, height: 40 });
  try {
    await tryOpenLink("https://example.com/wrapped", a, { clientX: 333, clientY: 66 });
    assert.deepEqual(linkChoiceNow(), { url: "https://example.com/wrapped", x: 333, y: 66 });
    await until(() => document.querySelector('[data-el="link-choice"]'), "the popover is drawn");
    assert.equal((document.querySelector('[data-el="link-choice"]') as any).style.left, "333px");
    assert.deepEqual(clickPoint(a, { clientX: 0, clientY: 0 }), { x: 520, y: 120 }, "Enter on the link");
  } finally {
    root.unmount();
  }
});

test("a box put at a point stays inside the window: left of it at the right edge, above it at the bottom", () => {
  const at = (x: number, y: number) => {
    const el = { style: {} as Record<string, string>, getBoundingClientRect: () => ({ width: 160, height: 80 }) };
    placeAtPoint(el as any, { x, y });
    return [el.style.left, el.style.top];
  };
  assert.deepEqual(at(600, 300), ["600px", "302px"]);
  assert.deepEqual(at(1390, 300), ["1230px", "302px"]);
  assert.deepEqual(at(600, 890), ["600px", "808px"]);
});

test("a web page on its own line in a reply is a button with its title and site, a link: no browser view", async () => {
  const root = createRoot(document.getElementById("app")!);
  root.render(createElement(Markdown as any, { profile: "chat", components: chatComponents, source: "Here:\n\n![Malleable software](https://www.example.com/post)\n\nDone." }));
  try {
    await until(() => document.querySelector('[data-el="chat-web-page"]'), "the button is drawn");
    const a = document.querySelector('a[data-el="chat-web-page"]')!;
    assert.equal(a.getAttribute("href"), "https://www.example.com/post");
    assert.match(a.textContent!, /Malleable software.*example\.com/);
    assert.equal(fake.calls.filter((c) => c.cmd === "web_embed_open" && String(c.args.url).includes("example.com/post")).length, 0);
  } finally {
    root.unmount();
  }
});

test("a link: Open in browser is the agent's webPage {do: browser, url}", async () => {
  const root = createRoot(document.getElementById("app")!);
  root.render(createElement(LinkChoice));
  await choiceMounted();
  const a = document.createElement("a");
  document.body.appendChild(a);
  try {
    await tryOpenLink("https://example.com/out", a);
    await until(() => document.querySelector('[data-el="link-browser"]'), "the popover is drawn");
    (document.querySelector('[data-el="link-browser"]') as any).click();
    await waitFor("the browser opens it", () => browserOpens().includes("https://example.com/out"));
    assert.equal(linkChoiceNow(), null);
  } finally {
    a.remove();
    root.unmount();
  }
});

test("a link: Open in vault-chat dragged onto the right half opens it there (the agent's openInPane {url, spot})", async () => {
  assert.deepEqual(webDropOp("https://example.com/d", tiles.SPOTS.right), { op: "openInPane", url: "https://example.com/d", spot: "right" });
  assert.deepEqual(webDropOp("https://example.com/d", tiles.SPOTS.right, true), { op: "openInPane", url: "https://example.com/d", spot: "full" });
  await Layout({ action: "openInPane", path: "a.md", spot: "full" });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(document.getElementById("app")!);
  root.render(createElement(TileArea));
  const root2 = createRoot(host);
  root2.render(createElement(LinkChoice));
  await choiceMounted();
  await until(() => document.querySelector("[data-tile]"), "the tile area is drawn");
  const a = document.createElement("a");
  document.body.appendChild(a);
  const before = browserOpens().length;
  try {
    await tryOpenLink("https://example.com/drag", a);
    await until(() => document.querySelector('[data-el="link-vault-chat"]'), "the draggable button");
    const btn = document.querySelector('[data-el="link-vault-chat"]')!;
    // A click alone opens nothing.
    (btn as any).click();
    await tick();
    assert.equal(spots({ tiles: tilesNow() }), "full=a.md");
    btn.dispatchEvent(new ElementPointerEvent("pointerdown", { clientX: 10, clientY: 10, buttons: 1 }));
    for (const [x, y] of [[40, 40], [600, 400], [990, 400]]) G.dispatchEvent(new G.PointerEvent("pointermove", { clientX: x, clientY: y, buttons: 1 }));
    await tick();
    assert.equal(linkChoiceNow(), null, "the popover goes when the drag starts");
    G.dispatchEvent(new G.PointerEvent("pointerup", { clientX: 990, clientY: 400 }));
    await waitFor("the page in the right half", () => tilesNow().some((t) => t.spot === "right" && (t.url ?? t.file) === "https://example.com/drag"));
    const r = await Layout({ action: "get" });
    assert.match(spots(layoutOf(r.text)), /left=a\.md \| right=https:\/\/example\.com\/drag/);
    assert.equal(browserOpens().length, before, "not the browser");
  } finally {
    a.remove();
    host.remove();
    root.unmount();
    root2.unmount();
  }
});
