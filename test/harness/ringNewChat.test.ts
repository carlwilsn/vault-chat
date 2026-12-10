// The composer footer on a blank chat (Carl 12-10): the context ring shows 0 with no explanatory words, its popover
// reads "0 / 1M · 0%" (the window another chat on the model reported), token counts read 1M not 1000k, and the
// chat-list button is there and opens the list as in a started chat.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
const vault = makeTempVault("vc-ringnew-");
installFakeTauri(vault);
(globalThis as any).React = React;
after(() => fs.rmSync(vault, { recursive: true, force: true }));

const conv = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: "New chat", messages: [], createdAt: 1, lastActivityAt: 1, ...extra });

test("a blank chat's ring reads 0 of the model's window, docked and in a tile, with no words about it", async () => {
  const { ChatFooterTools } = await import("../../src/ChatFooter.tsx");
  const { ChatScope } = await import("../../src/chatScope.ts");
  const { useStore } = await import("../../src/store.ts");
  const snap = useStore.getInitialState();
  const started = conv("c-old", { messages: [{ role: "user", content: "hi" }], contextWindow: 1_000_000, contextUsed: 98_500, lastActivityAt: 5 });
  Object.assign(snap, { vaultPath: vault, boxChat: { on: true, reachable: true }, activeConversationId: "c-new", messages: [], lastContext: 0, conversations: [conv("c-new"), conv("c-tile"), started], convRuntime: {} });
  const docked = renderToStaticMarkup(createElement(ChatFooterTools, { ready: true, archived: false }));
  assert.match(docked, /data-el="context-ring"/);
  assert.match(docked, /title="Context: 0 of 1,000,000 tokens \(0%\)"/);
  assert.match(docked, /<span>0<\/span>/);
  assert.doesNotMatch(docked, /measure|not known|first message/i);
  const tile = renderToStaticMarkup(createElement(ChatScope.Provider, { value: "c-tile" }, createElement(ChatFooterTools, { ready: true, archived: false })));
  assert.match(tile, /title="Context: 0 of 1,000,000 tokens \(0%\)"/);
  assert.doesNotMatch(tile, /measure|not known|first message/i);
});

test("the open popover on a blank chat says 0 / 1M · 0% and nothing else about it", async () => {
  const { UsagePopover, useUsage } = await import("../../src/UsagePopover.tsx");
  Object.assign(useUsage.getInitialState(), { open: true, owner: null });
  const html = renderToStaticMarkup(createElement(UsagePopover, { ring: null, used: 0, limit: 1_000_000, known: true, title: "" }));
  assert.match(html, /0 \/ 1M · 0%/);
  assert.doesNotMatch(html, /measure|not known|first message|new chat/i);
});

test("token counts: k under a million, M from it (never 1000k)", async () => {
  const { fmtTokens, contextValue } = await import("../../src/UsagePopover.tsx");
  const cases: [number, string][] = [[0, "0"], [512, "512"], [1000, "1k"], [46_300, "46.3k"], [98_500, "98.5k"], [250_400, "250k"], [999_499, "999k"], [999_500, "1M"], [1_000_000, "1M"], [1_200_000, "1.2M"], [2_000_000, "2M"]];
  for (const [n, want] of cases) assert.equal(fmtTokens(n), want, String(n));
  assert.equal(contextValue(98_500, 1_000_000, true), "98.5k / 1M · 10%");
  assert.equal(contextValue(0, 1_000_000, true), "0 / 1M · 0%");
  assert.equal(contextValue(46_300, 200_000, false), "46.3k / ~200k · 23%");
});

test("a blank chat's window: its own, else the latest reported on the global model, else any", async () => {
  const { windowFor } = await import("../../src/ChatFooter.tsx");
  const cs = [conv("a", { contextWindow: 200_000, model: "sonnet", lastActivityAt: 9 }), conv("b", { contextWindow: 1_000_000, model: "opus", lastActivityAt: 3 }), conv("new")] as any;
  assert.equal(windowFor(cs, "a", "opus"), 200_000);
  assert.equal(windowFor(cs, "new", "opus"), 1_000_000);
  assert.equal(windowFor(cs, "new", ""), 200_000);
  assert.equal(windowFor([conv("new")] as any, "new", "opus"), undefined);
});

test("in a blank chat the chat-list button is drawn and opens the list, as in a started chat", async () => {
  const { ChatFooterTools } = await import("../../src/ChatFooter.tsx");
  const { toggleChatsList } = await import("../../src/chatDock.ts");
  const { useStore } = await import("../../src/store.ts");
  const snap = useStore.getInitialState();
  Object.assign(snap, { activeConversationId: "c-new", messages: [], conversations: [conv("c-new")], chatFullscreen: false, showChatsPanel: false });
  const html = renderToStaticMarkup(createElement(ChatFooterTools, { ready: true, archived: false }));
  assert.match(html, /data-el="chats-toggle"/);
  useStore.setState({ activeConversationId: "c-new", conversations: [conv("c-new")] as any, messages: [], chatFullscreen: false, showChatsPanel: false });
  toggleChatsList();
  assert.equal(useStore.getState().showChatsPanel, true);
  toggleChatsList();
  assert.equal(useStore.getState().showChatsPanel, false);
});
