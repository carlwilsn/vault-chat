// A chat that speaks ends its voice when it is closed (src/chatOnScreen.ts): which changes of the screen are closing it.
import test from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { installFakeTauri } from "./fakes.ts";

const G = globalThis as any;
const { window } = parseHTML("<!doctype html><body></body>");
G.window = window;
G.document = window.document;
G.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
installFakeTauri();
const { chatOnScreen, whenClosed } = await import("../../src/chatOnScreen.ts");
const { useStore } = await import("../../src/store.ts");
const { useTiles } = await import("../../src/tiles.ts");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const panel = (chat: string | null, open = true) => useStore.setState({ activeConversationId: chat, conversationsLoaded: true, rightCollapsed: !open });
const tiles = (...chats: string[]) => useTiles.setState({ slots: chats.map((c, i) => ({ id: `t${i}`, rect: { x: i, y: 0, w: 1, h: 1 }, content: { type: "chat", chatId: c } })) as never });
async function closes(id: string, change: () => void, loading = false): Promise<boolean> {
  let gone = 0;
  const off = whenClosed(id, () => gone++, loading);
  change();
  await wait(250);
  off();
  assert.ok(gone < 2);
  return gone === 1;
}

test("closing its panel or tile, or another chat in that panel, ends it", async () => {
  tiles();
  panel("a");
  assert.equal(await closes("a", () => panel("a", false)), true);
  panel("a");
  assert.equal(await closes("a", () => panel("b")), true);
  tiles("a");
  panel("b");
  assert.equal(await closes("a", () => tiles()), true);
  tiles("a");
  assert.equal(await closes("a", () => tiles("c")), true);
});

test("moving it, another chat or a file beside it, a reload, and chats loading again do not", async () => {
  tiles();
  panel("a");
  assert.equal(await closes("a", () => (panel("a", false), setTimeout(() => tiles("a"), 40))), false, "the panel's chat dragged into a tile");
  assert.equal(await closes("a", () => tiles("a", "b")), false, "a chat beside it");
  assert.equal(await closes("a", () => panel("b")), false, "another one active");
  tiles();
  panel("a");
  assert.equal(await closes("a", () => useStore.setState({ activeConversationId: null, conversationsLoaded: false })), false, "loading again");
  panel("a", false);
  assert.equal(chatOnScreen("a"), false);
  assert.equal(await closes("a", () => setTimeout(() => panel("a"), 100), true), false, "back after a reload");
});
