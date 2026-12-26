// The transcript never takes a reader who scrolled up down to the bottom (Carl 12-22: "it should never snap to the
// bottom"): not a new message, not his own send, not the stream. Only scrolling down there himself or Jump to latest
// does; at the bottom, the view follows what comes in (src/plugins/chat/Transcript.tsx, follow.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React from "react";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault, withOffers } from "./fakes.ts";

const vault = makeTempVault("vc-chatfollow-");
installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
const G = globalThis as any;
G.React = React;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.dispatchEvent ??= () => true;
G.document = document;
(document as any).defaultView ??= lw;
(lw as any).getComputedStyle ??= () => ({ getPropertyValue: () => "" });
G.MutationObserver ??= class { observe() {} disconnect() {} };
G.ResizeObserver ??= class { observe() {} disconnect() {} };
G.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} };
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame ??= (t: any) => clearTimeout(t);

// linkedom lays nothing out: every element measures 0 until the scroller gets its sizes below.
for (const k of ["scrollTop", "scrollHeight", "clientHeight"]) Object.defineProperty((lw as any).HTMLElement.prototype, k, { value: 0, writable: true, configurable: true });

const { useStore } = await import("../../src/store.ts");
const { mountPlugin } = await import("../../src/mountHost.ts");
const { appHostBackend } = await import("../../src/hostBackend.ts");
const { actOffers, readOffers } = (await import("../../src/pluginOffers.ts")) as any;
const { CHAT_PLUGIN_ID } = await import("../../src/appPlugins.ts");
const { follows } = await import("../../src/plugins/chat/follow.ts");
const chat = await import("../../src/plugins/chat/index.tsx");

const VIEW = 500;
const ROW = 100;
const msgs = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i}`, mid: `m${i}` }));
const set = (s: Record<string, unknown>) => useStore.setState(s as any);
const add = (m: Record<string, unknown>) => set({ messages: [...useStore.getState().messages, m] });
const settle = () => new Promise((r) => setTimeout(r, 40));
/** What is to come shows within 5 s: on a loaded box a render can take longer than settle's 40 ms. */
const comes = async (ok: () => boolean) => { const end = Date.now() + 5_000; do await settle(); while (!ok() && Date.now() < end); };

let box: any;
let top = 0;
const height = () => ROW * box.querySelectorAll("[data-row]").length + (useStore.getState().streamingText ? ROW : 0);
const end = () => height() - VIEW;
const jump = () => !!host.querySelector('[title="Jump to latest"]');
/** Carl moves the scroller. */
async function scrollTo(y: number) {
  box.scrollTop = y;
  box.dispatchEvent(new (lw as any).Event("scroll"));
  await settle();
}
const host = document.createElement("div") as any;

test("scrolled up, nothing takes him down; at the bottom, the view follows", async () => {
  set({ vaultPath: vault, boxChat: { on: true, reachable: true, starting: false }, conversations: [{ id: "a", title: "A", messages: [] }, { id: "b", title: "B", messages: [] }], activeConversationId: "a", messages: msgs(20), busy: true });
  const h = mountPlugin(host, { name: "Chat pane", module: withOffers(chat.transcript, chat) }, { path: CHAT_PLUGIN_ID, theme: () => ({ mode: "dark" as const, vars: {} }), host: appHostBackend });
  after(() => h.unmount());
  await h.ready;
  await settle();
  box = host.querySelector('[data-el="chat-scroll"]');
  Object.defineProperty(box, "clientHeight", { get: () => VIEW });
  Object.defineProperty(box, "scrollHeight", { get: height });
  Object.defineProperty(box, "scrollTop", { get: () => top, set: (v: number) => void (top = Math.max(0, Math.min(v, end()))) });
  box.scrollTo = (o: { top: number }) => void (box.scrollTop = o.top);

  // At the bottom: a message and the stream are followed.
  add({ role: "assistant", content: "one", mid: "x1" });
  await comes(() => top === end());
  assert.equal(top, end(), "a new message is followed");
  set({ streamingText: "words" });
  await comes(() => top === end());
  assert.equal(top, end(), "the stream is followed");
  set({ streamingText: "" });
  await settle();

  // Scrolled up.
  await scrollTo(700);
  for (const m of [
    { role: "assistant", content: "", toolCalls: [{ id: "t", name: "Bash", input: {}, result: "ok" }], mid: "x2" },
    { role: "assistant", content: "two", mid: "x3" },
    { role: "user", system: true, content: "a line from the box", mid: "x4" },
    { role: "user", content: "his own send", mid: "x5" },
    { role: "assistant", content: "three", mid: "x6" },
  ]) {
    add(m);
    await settle();
    set({ streamingText: `after ${m.mid}` });
    await settle();
    assert.equal(top, 700, `still where he was after ${m.mid}`);
    set({ streamingText: "" });
    await settle();
  }

  // Idle, something new below: Jump to latest shows, and takes him there and on.
  await scrollTo(end());
  set({ busy: false });
  await settle();
  await scrollTo(700);
  assert.equal(jump(), false, "nothing new: no button");
  add({ role: "user", content: "sent while up", mid: "x7" });
  await comes(jump);
  assert.equal(top, 700);
  assert.equal(jump(), true, "his send landed below: the button shows");
  assert.equal((await readOffers("app/chat", "scroll")).state.scroll.jump, true);
  assert.equal((await actOffers("app/chat", "scrollToBottom", {})).ok, true);
  await comes(() => top === end());
  assert.equal(top, end());
  assert.equal(jump(), false);
  add({ role: "assistant", content: "followed again", mid: "x8" });
  await comes(() => top === end());
  assert.equal(top, end());

  // The first pixels up count: the next words do not take them back.
  await scrollTo(end() - 15);
  const at = top;
  set({ streamingText: "more" });
  await settle();
  assert.equal(top, at);
  set({ streamingText: "" });

  // Another chat opens at its newest message.
  set({ activeConversationId: "b", messages: msgs(30) });
  await comes(() => top === end());
  assert.equal(top, end());
});

test("content that shrinks under a reader does not take hold of the bottom for him", () => {
  assert.equal(follows(false, { top: 900, max: 1000 }, { top: 860, max: 860 }), false, "folded: he is at the end, not by his move");
  assert.equal(follows(true, { top: 1000, max: 1000 }, { top: 860, max: 860 }), true, "following: still following");
  assert.equal(follows(false, { top: 900, max: 1000 }, { top: 980, max: 1000 }), true, "scrolled down to the end");
  assert.equal(follows(true, { top: 1000, max: 1000 }, { top: 990, max: 1000 }), false, "one tick up lets go");
  assert.equal(follows(true, { top: 1000, max: 1000 }, { top: 1000, max: 1300 }), true, "grown below: follow");
});
