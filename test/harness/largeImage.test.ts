// An image in a reply opens over the whole window (src/LargeImage.tsx): by a click or the agent's inline action, and Esc
// closes it without reaching the composer, whose Esc stops the reply.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-largeimage-");
installFakeTauri(vault);
const G = globalThis as any;
G.React = React;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
G.window = G;
const et = new EventTarget();
for (const k of ["addEventListener", "removeEventListener", "dispatchEvent"] as const) G[k] = (et as any)[k].bind(et);
G.document = document;
(document as any).defaultView ??= lw;
G.getSelection = () => null;
after(() => fs.rmSync(vault, { recursive: true, force: true }));

const { ChatImage } = await import("../../src/plugins/chat-rows/rows.tsx");
const { LargeImage, largeImageId } = await import("../../src/LargeImage.tsx");
const { chatRowsOffers } = await import("../../src/plugins/chat-rows/index.ts");

const until = async (what: string, ok: () => unknown) => {
  for (const end = Date.now() + 5_000; !ok(); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) assert.fail(`${what}: ${document.body.innerHTML}`);
};
const large = () => document.querySelector('[data-el="large-image"]') as any;
const click = (el: any) => el.dispatchEvent(new lw.Event("click", { bubbles: true, cancelable: true }));
/** Whether what listens after it (the composer) still gets the key. */
function press(key: string, repeat = false): boolean {
  let reached = false;
  const on = () => void (reached = true);
  G.addEventListener("keydown", on);
  G.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key, repeat }));
  G.removeEventListener("keydown", on);
  return reached;
}

const SRC = "data:image/svg+xml,%3Csvg%3E%3C/svg%3E";
const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host as any);
const draw = (shown: boolean) =>
  root.render(
    createElement("div", null,
      shown && createElement("p", { key: "p" }, createElement(ChatImage, { src: SRC, alt: "plot" })),
      createElement("a", { key: "a", href: "https://example.com" }, createElement(ChatImage, { src: SRC, alt: "linked" })),
      createElement(LargeImage, { key: "l" }),
    ),
  );
const offers = chatRowsOffers(document as any);
const images = () => (offers.state.inline.read() as any[]).filter((x) => x.kind === "image");

test("a click opens it, Esc closes it, and neither that press nor its repeats go further", async () => {
  draw(true);
  await until("drawn", () => host.querySelector('img[alt="plot"]') && images().length);
  assert.ok(press("Escape"), "nothing open: Esc is the composer's");
  click(host.querySelector('img[alt="plot"]'));
  await until("open", large);
  assert.equal(images()[0].larger, true);
  assert.equal(press("Escape"), false);
  await until("closed", () => !large());
  assert.equal(press("Escape", true), false, "still held");
  assert.ok(press("Escape"), "a new press is the composer's again");
});

test("the agent opens, reads, watches and closes it with the same action; an image in a link is the link's", async () => {
  assert.deepEqual(images().map((x) => x.title), ["plot"]);
  const { id } = images()[0];
  let changes = 0;
  const off = offers.watch(() => void changes++);
  const r = (await offers.actions.inline.run({ id, action: "larger" })) as any;
  assert.equal(r.larger, true);
  assert.ok(changes);
  await until("open", large);
  changes = 0;
  click(large());
  await until("closed by a click", () => !large());
  assert.ok(changes, "his close is told");
  off();
  click(host.querySelector('img[alt="linked"]'));
  assert.equal(largeImageId(), null);
});

test("its row drawn anew while it is open (a reply that finished): it stays, and the agent can still close it", async () => {
  const { id } = images()[0];
  await offers.actions.inline.run({ id, action: "larger" });
  draw(false);
  await until("the row is gone", () => !host.querySelector('p img'));
  assert.ok(large());
  await offers.actions.inline.run({ id, action: "larger", on: false });
  await until("closed", () => !large());
  assert.deepEqual(images(), []);
});
