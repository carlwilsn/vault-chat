// The context ring on a chat with no turns yet (Carl 12-10): it shows, empty, in the docked panel and in a chat tile,
// and its popover says the context is not measured yet instead of a false "0 tokens".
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

test("a never-started chat shows its context ring, empty, docked and in a tile", async () => {
  const { ChatFooterTools } = await import("../../src/ChatFooter.tsx");
  const { ChatScope } = await import("../../src/chatScope.ts");
  const { useStore } = await import("../../src/store.ts");
  const snap = useStore.getInitialState();
  const fresh = { id: "c-new", title: "New chat", messages: [], createdAt: 1, lastActivityAt: 1 };
  const other = { id: "c-tile", title: "New chat", messages: [], createdAt: 1, lastActivityAt: 1 };
  Object.assign(snap, { vaultPath: vault, activeConversationId: "c-new", messages: [], lastContext: 0, conversations: [fresh, other], convRuntime: {} });
  const docked = renderToStaticMarkup(createElement(ChatFooterTools, { ready: true, archived: false }));
  assert.match(docked, /data-el="context-ring"/);
  assert.match(docked, /title="Context: not measured yet \(the first message measures it\)"/);
  const tile = renderToStaticMarkup(createElement(ChatScope.Provider, { value: "c-tile" }, createElement(ChatFooterTools, { ready: true, archived: false })));
  assert.match(tile, /data-el="context-ring"/);
  assert.match(tile, /not measured yet/);
  // Once measured, the count shows as before.
  Object.assign(snap, { lastContext: 46_300, messages: [{ role: "user", content: "hi" }] });
  const measured = renderToStaticMarkup(createElement(ChatFooterTools, { ready: true, archived: false }));
  assert.match(measured, /46\.3k/);
  assert.match(measured, /Context: 46,300 of/);
});

test("the popover's context figures are honest when nothing is measured", async () => {
  const { contextValue } = await import("../../src/UsagePopover.tsx");
  assert.equal(contextValue(0, 200_000, false), "not measured yet");
  assert.equal(contextValue(46_300, 200_000, true), "46.3k / 200k · 23%");
  assert.equal(contextValue(46_300, 200_000, false), "46.3k / ~200k · 23%");
});

test("the open popover on a new chat says its first message measures the context", async () => {
  const { UsagePopover, useUsage } = await import("../../src/UsagePopover.tsx");
  Object.assign(useUsage.getInitialState(), { open: true, owner: null });
  const html = renderToStaticMarkup(createElement(UsagePopover, { ring: null, used: 0, limit: 200_000, known: false, started: false, title: "" }));
  assert.match(html, /not measured yet/);
  assert.match(html, /A new chat: its first message measures it\./);
  assert.doesNotMatch(html, /0 \/ ~200k/);
});
