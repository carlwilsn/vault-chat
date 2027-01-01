// An image in a reply opens over the whole window (src/LargeImage.tsx): by its "Larger" button, a click or the agent's inline action, and Esc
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
const { LargeImage, largeImageId, largeImageZoom, darkInk } = await import("../../src/LargeImage.tsx");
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

test("the agent opens, reads, watches and closes it with the same action; a linked image opens by its button only", async () => {
  assert.deepEqual(images().map((x) => x.title), ["plot", "linked"]);
  const { id } = images()[0];
  let changes = 0;
  const off = offers.watch(() => void changes++);
  const r = (await offers.actions.inline.run({ id, action: "larger" })) as any;
  assert.equal(r.larger, true);
  assert.ok(changes);
  await until("open", large);
  await assert.rejects(async () => offers.actions.inline.run({ id: images()[1].id, action: "zoom", zoom: "in" }), /larger first/);
  changes = 0;
  assert.equal(((await offers.actions.inline.run({ id, action: "zoom", zoom: 2 })) as any).zoom, 2);
  await until("zoomed", () => images()[0].zoom === 2);
  await until("a zoom is told", () => changes);
  click(large().querySelector("img"));
  assert.ok(largeImageId(), "a click on the picture is no close");
  changes = 0;
  click(large().querySelector('[data-el="large-image-stage"]'));
  await until("closed by a click", () => !large());
  assert.ok(changes, "his close is told");
  off();
  click(host.querySelector('img[alt="linked"]'));
  assert.equal(largeImageId(), null);
  click(host.querySelector('a [data-el="chat-image-larger"]'));
  await until("its button opens it", large);
  click(large().querySelector('[data-el="large-image-smaller"]'));
  await until("Smaller closes it", () => !large());
});

test("its row drawn anew while it is open (a reply that finished): it stays, and the agent can still close it", async () => {
  const { id } = images()[0];
  await offers.actions.inline.run({ id, action: "larger" });
  draw(false);
  await until("the row is gone", () => !host.querySelector('p img'));
  assert.ok(large());
  await offers.actions.inline.run({ id, action: "larger", on: false });
  await until("closed", () => !large());
  assert.deepEqual(images().map((x) => x.title), ["linked"]);
});

test("a light backing only for dark ink on a see-through ground", () => {
  const px = (clear: number, ...ink: [number, number][]) => [...Array(clear).fill([0, 0, 0, 0]), ...ink.flatMap(([n, v]) => Array(n).fill([v, v, v, 255]))].flat();
  assert.equal(darkInk(px(90, [10, 0])), true, "black lines");
  assert.equal(darkInk(px(90, [10, 255])), false, "white lines");
  assert.equal(darkInk(px(90, [10, 150])), false, "mid tones");
  assert.equal(darkInk(px(50, [20, 20], [30, 255])), false, "white words on dark boxes");
  assert.equal(darkInk(px(1, [99, 0])), false, "a dark photo with clear corners");
});

/** A wheel over the picture in the chat, `x`, `y` of it across and down; whether the webview was kept from it. */
const chatWheel = (img: any, o: { ctrl?: boolean; dy: number; x?: number; y?: number }) => {
  img.getBoundingClientRect = () => ({ left: 100, top: 100, x: 100, y: 100, width: 200, height: 100 });
  const e = Object.assign(new lw.Event("wheel", { bubbles: true, cancelable: true }), { ctrlKey: !!o.ctrl, deltaX: 0, deltaY: o.dy, clientX: 100 + 200 * (o.x ?? 0.5), clientY: 100 + 100 * (o.y ?? 0.5) });
  img.dispatchEvent(e);
  return e.defaultPrevented;
};
for (const alt of ["plot", "linked"])
  test(`a pinch outward on a picture in the chat (${alt}) opens it large and goes on zooming there; a scroll stays the chat's`, async () => {
    draw(true);
    await until("drawn", () => host.querySelector(`img[alt="${alt}"]`) && images().length === 2);
    await new Promise((r) => setTimeout(r, 20));
    const img = host.querySelector(`img[alt="${alt}"]`) as any;
    assert.equal(chatWheel(img, { dy: 80 }), false, "a scroll");
    assert.equal(chatWheel(img, { ctrl: true, dy: 12 }), true, "a pinch inward");
    assert.equal(chatWheel(img, { ctrl: true, dy: -1 }), true, "barely spread");
    assert.equal(large(), null);
    await new Promise((r) => setTimeout(r, 320));
    for (let i = 0; i < 3; i++) chatWheel(img, { ctrl: true, dy: -2 });
    assert.ok(large(), "open, in the same pinch");
    for (let i = 0; i < 20; i++) chatWheel(img, { ctrl: true, dy: -3 });
    await until("zoomed by the same pinch", () => largeImageZoom() > 1.8);
    press("Escape");
    await until("closed", () => !large());
  });
