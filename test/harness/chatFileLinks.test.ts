// A file link in a chat's reply names a file of the vault that owns the chat (src/chatLink.ts), whatever is open: twice
// on 2026-12-22 a click on [Open the PDF](<.vault-chat/visuals/...pdf>) replaced the web page in the active tile with
// that page's address plus the path. Through the real reply renderer (chatComponents) and the real click path
// (src/linkNav.ts tryOpenLink), with a box that answers for each chat's vault.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { FakeBox } from "./fakeBox.ts";

const vault = makeTempVault("vc-chatlinks-");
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


const { useStore } = await import("../../src/store.ts");
const tiles = await import("../../src/tiles.ts");
const bc = await import("../../src/boxChat.ts");
const { layoutOnLaptop } = await import("../../src/layoutOnLaptop.ts");
const { readShownBytes } = await import("../../src/liveReload.ts");
const { tryOpenLink } = await import("../../src/linkNav.ts");
const { Markdown } = await import("../../src/Markdown.tsx");
const { ChatScope } = await import("../../src/chatScope.ts");
const { chatComponents } = await import("../../src/plugins/chat-rows/rows.tsx");
const S = () => useStore.getState();
const WEB = "https://thinkbox.tail1234.ts.net:18995/after/?scenario=x";
const PDF = ".vault-chat/visuals/Do two dice really favor 7.pdf";

const op = async (o: Record<string, unknown>) => {
  const a = await layoutOnLaptop({ type: "layout", id: "", ops: [{ op: "openInPane", ...o }] });
  assert.equal(a.ok, true, a.error);
};
const files = () => (tiles.tilesForLayout((p: string) => (p.startsWith(vault + "/") ? p.slice(vault.length + 1) : p)) as any[]).map((t) => t.file ?? t.chat ?? "-");
const toasts = () => [...document.querySelectorAll('[data-el="host-toast"]')].map((e) => e.textContent ?? "");
const until = async (ok: () => unknown, what: string) => {
  for (const end = Date.now() + 10_000; !ok(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) assert.fail(`never: ${what}`);
};
/** The one link of a reply in chat `conv`, clicked as the app's window handler does (a chip: its own click). */
async function clickReply(conv: string, md: string): Promise<void> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as any);
  root.render(createElement(ChatScope.Provider, { value: conv }, createElement(Markdown, { source: md, profile: "chat", components: chatComponents } as any)));
  await until(() => host.querySelector("a, [data-el=file-chip]"), "the link");
  const el = host.querySelector("a, [data-el=file-chip]") as any;
  if (el.getAttribute("data-el") === "file-chip") {
    const k = Object.keys(el).find((x) => x.startsWith("__reactProps$"))!;
    el[k].onClick({ preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 300));
  } else await tryOpenLink(el.getAttribute("data-href") ?? el.getAttribute("href"), el);
  root.unmount();
  host.remove();
}
const listed = (rel: string) => ({ path: `${vault}/${rel}`, name: rel.split("/").pop()!, is_dir: false, depth: 0, hidden: false });

before(async () => {
  await box.start();
  fs.mkdirSync(`${vault}/.vault-chat/visuals`, { recursive: true });
  fs.mkdirSync(`${vault}/sub`, { recursive: true });
  fs.writeFileSync(`${vault}/sub/n.md`, "# N");
  fs.writeFileSync(`${vault}/sub/o.md`, "# O");
  fs.writeFileSync(`${vault}/same.md`, "the open vault's");
  useStore.setState({ vaultPath: vault, leftCollapsed: false, rightCollapsed: false, chatFullscreen: false, popoutOpen: false, keysLoaded: true });
  await S().loadConversations();
  await until(() => S().boxChat?.on === true && S().boxChat?.reachable === true, "box chat online");
  tiles.ensureTilesStarted();
  box.otherVaultChats.set("away", new Map([[PDF, Buffer.from("%PDF-away")], ["same.md", Buffer.from("the owner's")]]));
});
beforeEach(async () => {
  document.querySelectorAll('[data-el="host-toast"]').forEach((e) => e.remove());
  await op({ url: WEB, spot: "full" });
  assert.deepEqual(files(), [WEB]);
});
after(async () => {
  bc.stopBoxChat();
  await box.close();
  fs.rmSync(vault, { recursive: true, force: true });
});

test("a web tile is active: the PDF (spaces in its name) opens beside it, the page stays; a second click changes nothing", async () => {
  fs.writeFileSync(`${vault}/${PDF}`, "%PDF-here");
  box.files.set(PDF, Buffer.from("%PDF-here"));
  try {
    for (let i = 0; i < 2; i++) {
      await clickReply("home", `[Open the PDF](<${PDF}>)`);
      assert.deepEqual(files(), [WEB, PDF]);
    }
    assert.deepEqual(toasts(), []);
  } finally {
    fs.rmSync(`${vault}/${PDF}`);
    box.files.delete(PDF);
  }
});

test("another vault is open: the owner's PDF opens beside the page, in the PDF viewer, and the open vault stays", async () => {
  await clickReply("away", `[Open the PDF](<${PDF}>)`);
  const [web, pdf] = files();
  assert.equal(web, WEB);
  assert.equal(pdf, `box:chat/away/${PDF}`);
  assert.equal(Buffer.from(await readShownBytes(pdf!)).toString(), "%PDF-away", "what the PDF viewer reads");
  await import("../../src/plugins/viewer/builtins.tsx");
  const { viewerChainFor } = await import("../../src/viewerRegistry.ts");
  assert.equal(viewerChainFor(pdf!)[0]?.id, "builtin:pdf");
  assert.equal(S().vaultPath, vault);
});

test("another vault's PDF tile comes back after a core swap, its bytes read again", async () => {
  await clickReply("away", `[Open the PDF](<${PDF}>)`);
  const { relToVault } = await import("../../src/paneLayout.ts");
  const { readForPane } = await import("../../src/boxFiles.ts");
  const kept = JSON.parse(JSON.stringify(tiles.snapshotTiles((p: string) => relToVault(vault, p))));
  await op({ path: "same.md", spot: "full" });
  assert.equal(await tiles.restoreTiles(kept, { vault, read: readForPane, how: "swap" }), true);
  assert.deepEqual(files(), [WEB, `box:chat/away/${PDF}`]);
});

test("both vaults have the name: the chat owner's file opens, not the open vault's", async () => {
  useStore.setState({ files: [listed("same.md")] } as any);
  await clickReply("away", "[same.md](same.md)");
  useStore.setState({ files: [] } as any);
  assert.deepEqual(files(), [WEB, "box:chat/away/same.md"]);
  assert.equal(S().currentContent, "the owner's");
});

test("a missing file says so; the tiles stay, in either vault", async () => {
  for (const conv of ["home", "away"]) {
    await clickReply(conv, "[Open it](<.vault-chat/visuals/not there.pdf>)");
    assert.deepEqual(files(), [WEB]);
    await until(() => toasts().some((t) => t.includes("not there.pdf was not found")), "the message");
    document.querySelectorAll('[data-el="host-toast"]').forEach((e) => e.remove());
  }
});

test("four tiles: nothing is closed or replaced; it says there is no room", async () => {
  await op({ path: "sub/n.md", spot: "right" });
  await op({ path: "sub/o.md", spot: "bottom-right" });
  await op({ path: "same.md", spot: "bottom-left" });
  const was = files();
  assert.equal(was.length, 4);
  await clickReply("away", `[Open the PDF](<${PDF}>)`);
  assert.deepEqual(files(), was);
  await until(() => toasts().some((t) => t.startsWith("No free spot")), "the message");
});

test("a link outside a chat and a tile, a web page active: from the vault's root, never from the page's address", async () => {
  await tryOpenLink("sub/n.md", document.createElement("a") as any);
  assert.ok(files().includes("sub/n.md"), files().join());
  await tryOpenLink("sub/gone.pdf", document.createElement("a") as any);
  assert.ok(files().includes("sub/n.md"), "a missing file replaces nothing");
  await until(() => toasts().some((t) => t.includes("gone.pdf")), "the message");
});

test("a link in a note is as before: relative to the note, beside its tile", async () => {
  await op({ path: "sub/n.md", spot: "full" });
  const id = tiles.useTiles.getState().slots.find((s) => s.content)!.id;
  const host = document.createElement("div");
  host.innerHTML = `<div data-tile-kind="file" data-tile="${id}"><div data-file="${vault}/sub/n.md"><a data-href="o.md">o</a></div></div>`;
  await tryOpenLink("o.md", host.querySelector("a") as any);
  assert.deepEqual(files(), ["sub/n.md", "sub/o.md"]);
});
