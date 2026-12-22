// New chats with nothing sent, and what is typed in every composer, across a load of the page (src/unsentChats.ts): a
// core swap (OK on the Ready card), an app restart, a vault switch, a core that failed. The box never heard of such a
// chat, so its tile used to come back empty, as a deleted chat's (12-22). A chat really deleted still leaves its spot empty.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { FakeBox } from "./fakeBox.ts";

const vault = makeTempVault("vc-unsent-");
const fake = installFakeTauri(vault);
const box = new FakeBox();
const G = globalThis as any;
const mem = new Map<string, string>();
let room = Infinity;
G.sessionStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (String(v).length > room) throw new Error("QuotaExceededError");
    mem.set(k, String(v));
  },
  removeItem: (k: string) => void mem.delete(k),
};
G.document = parseHTML("<!doctype html><html><body><div id=root></div></body></html>").document;
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);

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

const { useStore } = await import("../../src/store.ts");
const bc = await import("../../src/boxChat.ts");
const T = await import("../../src/tiles.ts");
const S = await import("../../src/coreSwap.ts");
const L = await import("../../src/layoutOps.ts");
const D = await import("../../src/plugins/composer/draft.ts");
const st = () => useStore.getState();
const EMPTY = { input: "", mentions: [], images: [], files: [], picks: [], attachError: null, sending: 0 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, fn: () => boolean) {
  for (const end = Date.now() + 8000; !fn(); await wait(20)) if (Date.now() > end) throw new Error(`timed out: ${what}`);
}

before(async () => {
  await box.start();
  for (const id of ["main", "sent-1", "gone-1"]) {
    box.create(id, id, Date.now() - 50_000);
    box.emit(id, { type: "meta", patch: { kind: id === "main" ? "main" : "separate" } });
  }
});
after(async () => {
  bc.stopBoxChat();
  await box.close();
});

/** The page loads: nothing of its memory is left, only its storage. */
async function load(): Promise<void> {
  bc.stopBoxChat();
  T.useTiles.setState({ slots: [], focused: null } as any);
  for (const [, d] of D.tileDraftList()) d.useDraft.setState(EMPTY as any);
  (T as any).parkedDrafts?.clear();
  D.useDraft.setState(EMPTY as any);
  useStore.setState({ vaultPath: vault, conversations: [], conversationsLoaded: false, activeConversationId: null, panes: [], currentFile: null, currentContent: "", messages: [] } as any);
  await st().loadConversations();
}
const reached = () => until("box online", () => st().boxChat?.reachable === true && st().conversations.some((c) => c.id === "sent-1"));
const newChat = (spot: string, place: string) => L.applyLayoutOps([{ op: "newChat", spot, place }] as any, {} as any);
const tiles = () => T.snapshotTiles((p) => p).tiles.map((t) => [t.spot, t.chat ?? null]);
const chatAt = (spot: string) => T.snapshotTiles((p) => p).tiles.find((t) => t.spot === spot)!.chat!;
const project = (id: string | null) => st().conversations.find((c) => c.id === id)?.project ?? null;
const png = (n = 4) => ({ imageDataUrl: `data:image/png;base64,${"A".repeat(n)}` });
const draftOf = (id: string | null) => {
  const { input, mentions, images, files } = D.draftFor(id).useDraft.getState();
  return { input, mentions, images, files };
};

/** Left: a chat the box has; top-right, bottom-right: new ones, nothing sent; the docked panel: a third. */
async function arrange() {
  mem.clear();
  localStorage.clear();
  await load();
  await reached();
  await L.applyLayoutOps([{ op: "openInPane", chat: "sent-1", spot: "full" }] as any, {} as any);
  await newChat("right", "vault-chat");
  await newChat("bottom-right", "main");
  const [a, b] = [chatAt("top-right"), chatAt("bottom-right")];
  const dock = (await import("../../src/chat-controller.ts")).newChatIn("vault-chat");
  await wait(10); // the docked composer's own draft for it is in
  const mention = { rel: "a.md", path: `${vault}/a.md`, name: "a.md", raw: "@a.md" };
  D.draftFor(a).useDraft.setState({ input: "see @a.md", mentions: [mention], images: [png()], files: [{ name: "x.pdf", dataBase64: "AAAA" } as any] });
  D.draftFor("sent-1").useDraft.setState({ input: "half a reply" });
  D.useDraft.setState({ input: "docked words", images: [png()] });
  return { a, b, dock, tiles: tiles(), drafts: [a, "sent-1", null].map(draftOf) };
}

test("a core swap: unsent chats come back in their spots, places and drafts, the docked one too", async () => {
  const was = await arrange();
  assert.deepEqual(was.tiles, [["left", "sent-1"], ["top-right", was.a], ["bottom-right", was.b]]);
  await S.saveSwapState();
  await load();
  await S.restoreAfterSwap();
  await reached();
  assert.deepEqual(tiles(), was.tiles);
  assert.deepEqual([project(was.a), project(was.b), project(was.dock)], ["vault-chat", null, "vault-chat"]);
  assert.equal(st().activeConversationId, was.dock, "the docked panel's");
  assert.deepEqual([was.a, "sent-1", null].map(draftOf), was.drafts);
  assert.equal(mem.has(S.SWAP_KEY), false, "used once");
});

test("a chat deleted since still leaves its spot empty", async () => {
  await arrange();
  await L.applyLayoutOps([{ op: "openInPane", chat: "gone-1", spot: "left" }] as any, {} as any);
  await S.saveSwapState();
  box.emit("gone-1", { type: "meta", patch: { deleted: true } as any });
  await load();
  await S.restoreAfterSwap();
  await reached();
  assert.equal(chatAt("left"), undefined);
  assert.ok(chatAt("top-right") && chatAt("bottom-right"));
});

test("a chat the box has, not in this laptop's old cache yet, is not taken for a deleted one", async () => {
  await arrange();
  await wait(1700); // the cache is written after a quiet moment: from here on it is old
  box.create("sent-late", "just sent");
  await until("it is listed", () => st().conversations.some((c) => c.id === "sent-late"));
  await L.applyLayoutOps([{ op: "openInPane", chat: "sent-late", spot: "left" }] as any, {} as any);
  await S.saveSwapState();
  await load();
  await S.restoreAfterSwap();
  assert.equal(chatAt("left"), "sent-late");
});

test("an older core's record (no unsent chats in it) still loads; the chat it does not carry is left out", async () => {
  const was = await arrange();
  await S.saveSwapState();
  const old = JSON.parse(mem.get(S.SWAP_KEY)!);
  delete old.unsent;
  delete old.draft.picks;
  mem.set(S.SWAP_KEY, JSON.stringify(old));
  localStorage.removeItem("vc.unsent");
  await load();
  await S.restoreAfterSwap();
  assert.deepEqual(tiles(), [["left", "sent-1"], ["top-right", null], ["bottom-right", null]]);
  assert.equal(D.useDraft.getState().input, was.drafts[2]!.input);
});

test("an app restart: the box's kept layout gets its unsent chats back, with the text typed in them", async () => {
  const U = await import("../../src/unsentChats.ts");
  const was = await arrange();
  const layout = L.readLayout();
  const off = U.keepUnsent();
  await wait(500);
  off();
  mem.clear(); // sessionStorage goes with the app
  await load();
  // restoredFrom() is this process's: the kept layout is put back as restoreKeptTiles does after its check.
  assert.equal(await U.chatsKnown([was.a, was.b, "sent-1"], 5000), true);
  await T.restoreTiles({ tiles: layout.tiles as any, tileSplit: layout.tileSplit as any }, { vault, read: async () => "", how: "box" });
  await reached();
  assert.deepEqual(tiles(), was.tiles);
  assert.deepEqual([project(was.a), st().activeConversationId], ["vault-chat", was.dock]);
  assert.equal(draftOf(was.a).input, "see @a.md");
  assert.equal(D.useDraft.getState().input, "docked words");
});

test("the page going any other way (a New window in a swap, a core that failed): attachments too", async () => {
  const U = await import("../../src/unsentChats.ts");
  const was = await arrange();
  const on: Record<string, () => void> = {};
  const add = G.window?.addEventListener;
  G.window ??= G;
  G.window.addEventListener = (k: string, f: () => void) => void (on[k] = f);
  const off = U.keepUnsent();
  G.window.addEventListener = add ?? (() => {});
  G.window.removeEventListener ??= () => {};
  on.pagehide!();
  off();
  await load();
  assert.ok(st().conversations.some((c) => c.id === was.a));
  assert.deepEqual([was.a, "sent-1", null].map(draftOf), was.drafts);
});

test("a new core that dies while putting the screen back leaves the record to the previous one", async () => {
  const was = await arrange();
  await S.saveSwapState();
  await load();
  const dying = S.restoreAfterSwap();
  assert.ok(mem.has(S.SWAP_KEY), "still there until all is back");
  await dying;
  assert.deepEqual(tiles(), was.tiles);
});

test("a swap the loader refused, and a vault switch, change no chat tile and no draft", async () => {
  const was = await arrange();
  await S.saveSwapState();
  await S.cancelSwap();
  st().setVault(`${vault}/other`);
  await wait(20);
  assert.deepEqual(tiles(), was.tiles);
  assert.deepEqual([was.a, "sent-1", null].map(draftOf), was.drafts);
  assert.ok(st().conversations.some((c) => c.id === was.a));
  st().setVault(vault);
});

test("a record too big for sessionStorage keeps the chats and the text there (its attachments go to IndexedDB)", async () => {
  const was = await arrange();
  D.draftFor(was.b).useDraft.setState({ input: "with a big picture", images: [png(200_000)] });
  room = 100_000;
  try {
    await S.saveSwapState();
  } finally {
    room = Infinity;
  }
  await load();
  await S.restoreAfterSwap();
  assert.deepEqual(tiles(), was.tiles);
  assert.equal(draftOf(was.b).input, "with a big picture");
});
