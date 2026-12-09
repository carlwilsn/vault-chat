// A chat tile is the docked panel's chat view of its own chat (Carl 12-09: "make sure we are all good"): what it opens,
// expands and captures belongs to it. A tool-call row opened in a tile opens only there (the rows' open state is keyed
// by chat, not only by index); a capture asked from a tile's + menu lands in that tile's draft, not the panel's; a
// worker opened from a tile's reply (or Back to the parent) opens in that tile.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-tileparity-");
installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
const G = globalThis as any;
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.dispatchEvent ??= () => true;
G.CustomEvent ??= class extends Event { detail: unknown; constructor(t: string, o?: { detail?: unknown }) { super(t); this.detail = o?.detail; } };

const { useStore } = await import("../../src/store.ts");
const { rowKey, rowOpenParts, setRowOpen } = await import("../../src/rowOpen.ts");
const { startCapture, chatCaptureTarget } = await import("../../src/capture.ts");
const tiles = await import("../../src/tiles.ts");

test("a row's open state is its chat's: the same index in another chat stays closed", () => {
  setRowOpen(rowKey(2, "tools", "tile1")!, true);
  assert.deepEqual(rowOpenParts(2, "tile1"), ["tools"]);
  assert.deepEqual(rowOpenParts(2, "panel"), [], "the panel's row 2 is not opened by the tile's");
  assert.deepEqual(rowOpenParts(2, "tile2"), []);
  assert.match(fs.readFileSync("src/plugins/chat/Transcript.tsx", "utf8"), /<RowChat\.Provider value=\{activeConversationId/, "each transcript names its rows' chat (scoped in a tile)");
  assert.ok(!/from "\.\/store"/.test(fs.readFileSync("src/rowOpen.ts", "utf8")), "the rows' state needs no store (rows render without it)");
});

test("a capture remembers whose composer asked: a tile's chat, or the panel's", () => {
  startCapture("chat", "tile1");
  assert.equal(chatCaptureTarget(), "tile1");
  startCapture("chat");
  assert.equal(chatCaptureTarget(), null, "the panel's capture (the viewer's Capture for the chat, Ctrl+M)");
  const src = fs.readFileSync("src/plugins/composer/Composer.tsx", "utf8");
  assert.match(src, /chatCaptureTarget\(\) !== chatId/, "each composer takes only its own capture");
  assert.match(src, /startCapture\("chat", chatId\)/, "the + menu's Capture names the tile's chat");
});

test("in a chat tile, a worker or the parent opens in that tile; with no tile showing the chat, nothing is changed", () => {
  tiles.ensureTilesStarted?.();
  const id = tiles.placeTile({ chat: "parent1" });
  assert.ok(tiles.leaves(tiles.useTiles.getState().slots).some((l) => l.id === id && l.content.type === "chat" && l.content.chatId === "parent1"));
  assert.equal(tiles.openChatInTileOf("parent1", "worker1"), true);
  const leaf = tiles.leaves(tiles.useTiles.getState().slots).find((l) => l.id === id)!;
  assert.deepEqual(leaf.content, { type: "chat", chatId: "worker1" });
  assert.equal(tiles.openChatInTileOf("nowhere", "worker1"), false);
});

test("a tile's ⋯ menu is its own: the shared (panel's) open state is not used inside a chat tile", () => {
  const src = fs.readFileSync("src/plugins/chat/Header.tsx", "utf8");
  assert.match(src, /const open = inTile \? tileOpen : panelOpen;/);
});
