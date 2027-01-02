// An image in a reply opens over the whole window (src/LargeImage.tsx): by its "Larger" button or the agent's inline action, never a
// click or a pinch on it (Carl 2027-01-01: that zooms it in its own frame, where a slide or a drag moves it), and Esc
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
const { LargeImage, largeImageId, darkInk } = await import("../../src/LargeImage.tsx");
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

test("a click does nothing, its button opens it, Esc closes it, and neither that press nor its repeats go further", async () => {
  draw(true);
  await until("drawn", () => host.querySelector('img[alt="plot"]') && images().length);
  assert.ok(press("Escape"), "nothing open: Esc is the composer's");
  click(host.querySelector('img[alt="plot"]'));
  assert.equal(largeImageId(), null);
  click(host.querySelector('p [data-el="chat-image-larger"]'));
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

// In place. The frame is 200×100 at (100, 100) on screen.
const P = (lw as any).HTMLElement.prototype;
const zoomable = () => {
  P.getBoundingClientRect = () => ({ left: 100, top: 100, x: 100, y: 100, width: 200, height: 100 });
  P.setPointerCapture = () => {};
};
const send = (el: any, type: string, o: Record<string, unknown>) => {
  const e = Object.assign(new lw.Event(type, { bubbles: true, cancelable: true }), o);
  el.dispatchEvent(e);
  return e.defaultPrevented;
};
/** A wheel over the picture, `x`, `y` of it across and down; whether the chat was kept from it. */
const wheel = (img: any, o: { ctrl?: boolean; dx?: number; dy?: number; x?: number; y?: number }) =>
  send(img, "wheel", { ctrlKey: !!o.ctrl, deltaX: o.dx ?? 0, deltaY: o.dy ?? 0, clientX: 100 + 200 * (o.x ?? 0.5), clientY: 100 + 100 * (o.y ?? 0.5) });
const pic = (alt: string) => host.querySelector(`img[alt="${alt}"]`) as any;
const at = (alt: string) => {
  const m = /translate\((\S+)px, (\S+)px\) scale\((\S+)\)/.exec(pic(alt).getAttribute("style") ?? "");
  return m ? { tx: +m[1]!, ty: +m[2]!, scale: +m[3]! } : null;
};
const image = (alt: string) => images().find((x) => x.title === alt);
const drawn = async (alt: string) => {
  zoomable();
  draw(true);
  await until("drawn", () => pic(alt) && images().length === 2);
  await new Promise((r) => setTimeout(r, 20));
  await offers.actions.inline.run({ id: image(alt).id, action: "zoom", zoom: "reset" });
};

for (const alt of ["plot", "linked"])
  test(`in place (${alt}): a pinch zooms about the fingers, a slide and a drag move it and stop at its edges, a pinch back out ends it`, async () => {
    await drawn(alt);
    assert.equal(wheel(pic(alt), { dy: 80 }), false, "not zoomed: a scroll is the chat's");
    assert.equal(wheel(pic(alt), { ctrl: true, dy: 12 }), true, "a pinch inward does nothing, to the app's zoom either");
    assert.equal(at(alt), null);
    for (let i = 0; i < 10; i++) wheel(pic(alt), { ctrl: true, dy: -10, x: 0.25, y: 0.5 });
    await until("zoomed", () => Math.abs((at(alt)?.scale ?? 1) - Math.E) < 0.001);
    assert.equal(large(), null, "never large by itself");
    const z = at(alt)!;
    assert.ok(Math.abs(z.tx + 50 * z.scale - 50) < 0.01 && Math.abs(z.ty + 50 * z.scale - 50) < 0.01, "what was under the fingers still is");
    assert.equal(wheel(pic(alt), { dx: 10, dy: -5 }), true, "a slide");
    await until("moved", () => Math.abs(at(alt)!.tx - (z.tx - 10)) < 0.01 && Math.abs(at(alt)!.ty - (z.ty + 5)) < 0.01);
    assert.equal(wheel(pic(alt), { dx: 9000, dy: 9000 }), true);
    await until("at its corner", () => Math.abs(at(alt)!.tx - (200 - 200 * z.scale)) < 0.01 && Math.abs(at(alt)!.ty - (100 - 100 * z.scale)) < 0.01);
    assert.equal(wheel(pic(alt), { dy: 40 }), true, "at its edge the chat still does not get it");
    let clicks = 0;
    const count = () => void clicks++;
    host.addEventListener("click", count);
    send(pic(alt), "pointerdown", { button: 0, pointerId: 1, clientX: 150, clientY: 150 });
    send(pic(alt), "pointermove", { pointerId: 1, clientX: 170, clientY: 160 });
    send(pic(alt), "pointerup", { pointerId: 1, clientX: 170, clientY: 160 });
    await until("dragged", () => Math.abs(at(alt)!.tx - (220 - 200 * z.scale)) < 0.01 && Math.abs(at(alt)!.ty - (110 - 100 * z.scale)) < 0.01);
    host.removeEventListener("click", count);
    for (let i = 0; i < 12; i++) wheel(pic(alt), { ctrl: true, dy: 10 });
    await until("as it was", () => at(alt) === null);
    assert.equal(wheel(pic(alt), { dy: 80 }), false, "a scroll is the chat's again");
  });

test("in place: a pinch that ends a hair from fit ends at fit, and a scroll right after it is the chat's", async () => {
  await drawn("plot");
  for (let i = 0; i < 3; i++) wheel(pic("plot"), { ctrl: true, dy: -1 });
  await until("a little zoomed", () => at("plot"));
  assert.equal(wheel(pic("plot"), { dy: 30 }), false);
  await until("fit", () => !at("plot"));
  for (let i = 0; i < 3; i++) wheel(pic("plot"), { ctrl: true, dy: -1 });
  await until("a little zoomed", () => at("plot"));
  await until("fit by itself", () => !at("plot"));
});

test("in place: the agent zooms and moves it as the hands do, reads both, and is told of the hands'", async () => {
  await drawn("plot");
  const { id } = image("plot");
  const run = (a: object) => offers.actions.inline.run({ id, ...a }) as Promise<any>;
  assert.deepEqual([image("plot").larger, image("plot").zoom, image("plot").middle], [false, 1, undefined]);
  await assert.rejects(async () => run({ action: "move", x: 0.5, y: 0.5 }), /zoom first/);
  const z = await run({ action: "zoom", zoom: 4 });
  assert.deepEqual([z.larger, z.zoom, z.middle], [false, 4, { x: 0.5, y: 0.5 }]);
  assert.deepEqual((await run({ action: "move", x: 0.25 })).middle, { x: 0.25, y: 0.5 });
  assert.deepEqual((await run({ action: "move", x: 0, y: 1 })).middle, { x: 0.125, y: 0.875 }, "as far as its edges let it");
  await assert.rejects(async () => run({ action: "move", x: 3 }), /from 0 to 1/);
  let changes = 0;
  const off = offers.watch(() => void changes++);
  wheel(pic("plot"), { dx: 80 });
  await until("his slide is told", () => changes);
  assert.deepEqual(image("plot").middle, { x: 0.225, y: 0.875 });
  off();
  assert.equal((await run({ action: "zoom", zoom: "reset" })).zoom, 1);
  assert.equal(at("plot"), null);
});

test("in place: drawn anew (its reply finished), it keeps its zoom and place; another picture does not get them", async () => {
  await drawn("plot");
  await offers.actions.inline.run({ id: image("plot").id, action: "zoom", zoom: 3 });
  wheel(pic("plot"), { dx: 30, dy: 10 });
  await until("moved", () => at("plot")?.tx === -230);
  const was = at("plot");
  const el = pic("plot");
  draw(false);
  await until("gone", () => !pic("plot"));
  draw(true);
  await until("drawn anew", () => pic("plot"));
  assert.notEqual(pic("plot"), el);
  assert.deepEqual(at("plot"), was);
  assert.equal(at("linked"), null);
});
