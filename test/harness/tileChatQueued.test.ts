// A chat tile's queued messages (Carl 12-09: "Send now · Edit · Cancel don't work inside tile chats"). A row drawn in a
// chat tile (inside <ChatScope value={its chat}>) acts on the tile's chat, not on the chat the docked panel shows: its
// Send now and Cancel reach the box for that chat, its Edit goes back into that tile's composer (its own draft). The
// composer plugin's sendQueuedNow / editQueued / cancelQueued take the same `chat`, and its tiles state lists them.
import { test, before, after } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { FakeBox } from "./fakeBox.ts";

const vault = makeTempVault("vc-tilequeued-");
const fake = installFakeTauri(vault);
const box = new FakeBox();
(globalThis as any).React = React;
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.dispatchEvent ??= () => true;
G.CustomEvent ??= class extends Event { detail: unknown; constructor(t: string, o?: { detail?: unknown }) { super(t); this.detail = o?.detail; } };
G.document = document;
(document as any).defaultView ??= lw;
(lw as any).getComputedStyle ??= () => ({ getPropertyValue: () => "" });
G.MutationObserver ??= class { observe() {} disconnect() {} };
G.ResizeObserver ??= class { observe() {} disconnect() {} };
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);

async function waitFor(what: string, fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function fetchVia(url: string, init: RequestInit, timeoutMs: number) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  return { status: r.status, body: await r.text() };
}
fake.setHandler("vault_box_config", () => ({ box: box.url, vault: "v" }));
fake.setHandler("box_get_json", ({ url, timeoutMs }) => fetchVia(url, { method: "GET" }, timeoutMs ?? 20000));
fake.setHandler("box_post_json", ({ url, body }) => fetchVia(url, { method: "POST", body, headers: { "content-type": "application/json" } }, 20000));
fake.setHandler("conversations_write_all", () => {});

const { useStore } = await import("../../src/store.ts");
const bc = await import("../../src/boxChat.ts");
const chat = await import("../../src/chat-controller.ts");
const { ChatScope } = await import("../../src/chatScope.ts");
const { MessageBubble } = await import("../../src/plugins/chat-rows/rows.tsx");
const { draftFor, useDraft, queuedMessages } = await import("../../src/plugins/composer/draft.ts");
const { composerOffers } = await import("../../src/plugins/composer/index.tsx");
const S = () => useStore.getState();

before(async () => {
  await box.start();
  useStore.setState({ vaultPath: vault });
  await S().loadConversations();
  await waitFor("box chat online", () => S().boxChat?.on === true && S().boxChat?.reachable === true);
});
after(async () => {
  bc.stopBoxChat();
  await box.close();
  fs.rmSync(vault, { recursive: true, force: true });
});

function click(node: Element | null): void {
  assert.ok(node, "the button is there");
  const k = Object.keys(node as object).find((x) => x.startsWith("__reactProps$"));
  (node as any)[k!].onClick({ preventDefault() {}, stopPropagation() {} });
}
/** The chat's rows as a chat tile of it draws them (its own scope), while the panel shows another chat. */
function tileRows(convId: string): HTMLElement {
  const host = document.createElement("div") as unknown as HTMLElement;
  const msgs = S().conversations.find((c) => c.id === convId)!.messages;
  flushSync(() => createRoot(host).render(createElement(ChatScope.Provider, { value: convId }, msgs.map((m, i) => createElement(MessageBubble, { key: i, message: m, index: i })))));
  return host;
}
const rowOf = (host: HTMLElement, text: string) =>
  [...(host as any).querySelectorAll('[data-el="waiting-actions"]')].find((a: any) => a.parentElement.parentElement.textContent.includes(text)) as Element | undefined;

test("in a chat tile, a queued message's Send now / Edit / Cancel act on the tile's chat, not the panel's", async () => {
  const tileChat = S().newConversation();
  await chat.sendMessage("Go through the chapters.");
  await waitFor("running", () => S().busy);
  for (const t of ["first", "second", "third"]) await chat.sendMessage(t);
  await waitFor("three queued", () => queuedMessages().length === 3);
  // The docked panel moves on to another chat; the tile keeps showing this one.
  const panelChat = S().newConversation();
  assert.notEqual(S().activeConversationId, tileChat);
  assert.equal(S().activeConversationId, panelChat);
  await waitFor("the tile's chat keeps its queued messages", () => queuedMessages(tileChat).length === 3);
  assert.deepEqual(queuedMessages(), [], "the panel's chat has none");

  // Cancel: taken back on the box, for the tile's chat.
  let host = tileRows(tileChat);
  const firstId = queuedMessages(tileChat).find((q) => q.text === "first")!.id;
  click(rowOf(host, "first")!.querySelector('[data-el="waiting-cancel"]'));
  await waitFor("unqueue sent", () => box.intents.at(-1)?.type === "unqueue");
  assert.deepEqual([box.intents.at(-1)!.convId, box.intents.at(-1)!.id], [tileChat, firstId]);
  await waitFor("gone from the tile's chat", () => !queuedMessages(tileChat).some((q) => q.text === "first"));

  // Edit: taken back into the tile's own composer, the panel's draft untouched.
  host = tileRows(tileChat);
  useDraft.setState({ input: "" });
  click(rowOf(host, "second")!.querySelector('[data-el="waiting-edit"]'));
  await waitFor("unqueue sent", () => box.intents.at(-1)?.type === "unqueue" && box.intents.at(-1)?.convId === tileChat && box.intents.at(-1)?.id !== firstId);
  assert.equal(draftFor(tileChat).useDraft.getState().input, "second");
  assert.equal(useDraft.getState().input, "", "not into the panel's composer");

  // Send now: the box cuts the tile chat's step.
  host = tileRows(tileChat);
  const thirdId = queuedMessages(tileChat).find((q) => q.text === "third")!.id;
  click(rowOf(host, "third")!.querySelector('[data-el="send-now"]'));
  await waitFor("now sent", () => box.intents.at(-1)?.type === "now");
  assert.deepEqual([box.intents.at(-1)!.convId, box.intents.at(-1)!.id], [tileChat, thirdId]);
  box.endTurn(tileChat);
});

test("the composer plugin's queued actions take the tile's chat (the agent's path is the same as the click's)", async () => {
  const tileChat = S().newConversation();
  await chat.sendMessage("Long job.");
  await waitFor("running", () => S().busy);
  await chat.sendMessage("later");
  await waitFor("queued", () => queuedMessages().length === 1);
  S().newConversation();
  await waitFor("kept on the tile's chat", () => queuedMessages(tileChat).length === 1);
  draftFor(tileChat);
  const o = composerOffers() as any;
  const id = queuedMessages(tileChat)[0]!.id;
  assert.deepEqual(o.state.tiles.read()[tileChat].queued, [{ id, text: "later" }]);
  assert.throws(() => o.actions.cancelQueued.run({ id }), /no queued message/, "not the panel's chat");
  assert.deepEqual(o.actions.cancelQueued.run({ id, chat: tileChat }), { cancelled: id });
  await waitFor("unqueue sent", () => box.intents.at(-1)?.type === "unqueue");
  assert.equal(box.intents.at(-1)!.convId, tileChat);
  box.endTurn(tileChat);
});
