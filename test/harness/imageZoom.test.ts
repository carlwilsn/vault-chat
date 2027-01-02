// Zoom and pan of a picture (src/imageZoom.ts), in the image viewer and a chat image's large view alike (in the chat itself: largeImage.test.ts): a pinch (a wheel
// with ctrlKey) zooms about the fingers, a two-finger scroll pans, never zooms (Carl, 2027-01-01).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-imagezoom-");
installFakeTauri(vault);
const G = globalThis as any;
G.React = React;
G.IS_REACT_ACT_ENVIRONMENT = true;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
G.window = G;
const et = new EventTarget();
for (const k of ["addEventListener", "removeEventListener", "dispatchEvent"] as const) G[k] = (et as any)[k].bind(et);
G.document = document;
(document as any).defaultView ??= lw;
after(() => fs.rmSync(vault, { recursive: true, force: true }));
// A 400×300 stage at (100, 50) on screen; the picture, fitted, is 400×200 in its middle.
const P = (lw as any).HTMLElement.prototype;
const isImg = (el: any) => el.tagName === "IMG";
const size = (img: number, stage: number) => ({ configurable: true, get(this: any) { return isImg(this) ? img : stage; } });
Object.defineProperties(P, { offsetLeft: size(0, 0), offsetTop: size(50, 0), offsetWidth: size(400, 400), offsetHeight: size(200, 300), clientWidth: size(400, 400), clientHeight: size(200, 300) });
P.getBoundingClientRect = () => ({ left: 100, top: 50, x: 100, y: 50, width: 400, height: 300 });

P.setPointerCapture = () => {};

const { useImageZoom } = await import("../../src/imageZoom.ts");
const { setZoomOf } = await import("../../src/plugins/viewer/zoom.ts");
const { LargeImage, openLargeImage, closeLargeImage } = await import("../../src/LargeImage.tsx");

function Viewer() {
  const stage = useRef<HTMLDivElement>(null);
  const pic = useRef<HTMLImageElement>(null);
  const z = useImageZoom("a.png", stage, pic, { zoomable: true, min: 0.2 });
  return createElement("div", { ref: stage, "data-el": "viewer-stage", onPointerDown: z.onPointerDown }, createElement("img", { ref: pic, style: z.style }));
}
const host = document.createElement("div");
document.body.appendChild(host);
await act(async () => createRoot(host as any).render(createElement("div", null, createElement(Viewer), createElement(LargeImage))));

const q = (s: string) => document.querySelector(s) as any;
/** Turns the wheel over the picture's stage, at a stage-local point; whether the webview was kept from it. */
async function wheel(on: string, o: { ctrl?: boolean; dx?: number; dy?: number; x?: number; y?: number }): Promise<boolean> {
  const e = Object.assign(new lw.Event("wheel", { bubbles: true, cancelable: true }), { ctrlKey: !!o.ctrl, deltaX: o.dx ?? 0, deltaY: o.dy ?? 0, clientX: 100 + (o.x ?? 200), clientY: 50 + (o.y ?? 150) });
  await act(async () => void q(on).dispatchEvent(e));
  return e.defaultPrevented;
}
const at = (on: string) => {
  const m = /translate\((\S+)px, (\S+)px\) scale\((\S+)\)/.exec(q(`${on} img`).getAttribute("style"))!;
  return { tx: +m[1]!, ty: +m[2]!, scale: +m[3]! };
};
const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 0.01, `${what}: ${a}, not ${b}`);

for (const [name, key, stage] of [["the image viewer", "a.png", '[data-el="viewer-stage"]'], ["a chat image's large view", "img1", '[data-el="large-image-stage"]']] as const) {
  const open = async () => {
    await act(async () => openLargeImage({ id: "img1", url: "data:,", title: "plot", img: null, from: null }));
    await act(async () => void setZoomOf(key, "reset"));
  };
  test(`${name}: at fit a scroll does nothing, and nothing behind gets it`, async () => {
    await open();
    assert.equal(await wheel(stage, { dy: 120 }), true);
    assert.equal(await wheel(stage, { dx: 40, dy: -120 }), true);
    assert.deepEqual(at(stage), { tx: 0, ty: 0, scale: 1 });
  });
  test(`${name}: a pinch zooms about the fingers from its first small step, as far as they spread`, async () => {
    await open();
    assert.equal(await wheel(stage, { ctrl: true, dy: -0.5, x: 100, y: 150 }), true);
    near(at(stage).scale, Math.exp(0.005), "the first step");
    for (let i = 0; i < 100; i++) await wheel(stage, { ctrl: true, dy: -1, x: 100, y: 150 });
    const z = at(stage);
    near(z.scale, Math.exp(1.005), "the spread");
    // The picture's point that was under the fingers (100, 100 from its corner) still is.
    near(z.tx + 100 * z.scale, 100, "x under the fingers");
    near(50 + z.ty + 100 * z.scale, 150, "y under the fingers");
  });
  test(`${name}: a mouse wheel's notch, or a wild pinch, is one modest step`, async () => {
    await open();
    await wheel(stage, { ctrl: true, dy: -120 });
    assert.ok(at(stage).scale > 1.1 && at(stage).scale < 1.3, `${at(stage).scale}`);
    await wheel(stage, { ctrl: true, dy: 120 });
    assert.deepEqual(at(stage), { tx: 0, ty: 0, scale: 1 });
  });
  test(`${name}: zoomed in, a scroll pans both ways and stops at the picture's edges`, async () => {
    await open();
    await act(async () => void setZoomOf(key, 2));
    // 800×400 over 400×300, centred.
    assert.deepEqual(at(stage), { tx: -200, ty: -100, scale: 2 });
    assert.equal(await wheel(stage, { dx: 30, dy: -20 }), true);
    assert.deepEqual(at(stage), { tx: -230, ty: -80, scale: 2 });
    await wheel(stage, { dx: 5000, dy: 5000 });
    assert.deepEqual(at(stage), { tx: -400, ty: -150, scale: 2 });
    await wheel(stage, { dx: -5000, dy: -5000 });
    assert.deepEqual(at(stage), { tx: 0, ty: -50, scale: 2 });
  });
  test(`${name}: a double tap held and slid (down, up, down, move, up) pans from its first movement, as a plain drag does`, async () => {
    await open();
    await act(async () => void setZoomOf(key, 2));
    const el = q(`${stage} img`);
    const send = (type: string, x = 0, y = 0, detail = 1) => act(async () => void el.dispatchEvent(Object.assign(new lw.Event(type, { bubbles: true, cancelable: true }), { button: 0, pointerId: 1, detail, clientX: 300 + x, clientY: 200 + y })));
    for (const t of ["pointerdown", "pointerup", "click"]) await send(t);
    assert.deepEqual(at(stage), { tx: -200, ty: -100, scale: 2 }, "the first tap");
    await send("pointerdown", 0, 0, 2);
    await send("pointermove", 1, 2);
    assert.deepEqual(at(stage), { tx: -199, ty: -98, scale: 2 }, "the first movement");
    await send("pointermove", -40, 30);
    for (const t of ["pointerup", "click", "dblclick"]) await send(t, -40, 30, 2);
    assert.deepEqual(at(stage), { tx: -240, ty: -70, scale: 2 }, "let go");
    await send("pointermove", 90, 90);
    assert.deepEqual(at(stage), { tx: -240, ty: -70, scale: 2 }, "a move after it");
    assert.ok(q('[data-el="large-image"]'), "still open");
    await send("pointerdown");
    await send("pointermove", 10, 10);
    await send("pointerup", 10, 10);
    assert.deepEqual(at(stage), { tx: -230, ty: -60, scale: 2 }, "a plain drag");
  });
  test(`${name}: lower than the stage, it stays in the middle up and down`, async () => {
    await open();
    await act(async () => void setZoomOf(key, 1.25));
    await wheel(stage, { dx: 20, dy: 500 });
    assert.deepEqual(at(stage), { tx: -70, ty: -25, scale: 1.25 });
  });
}

test("beside the large picture, the wheel reaches nothing behind it either", async () => {
  await act(async () => openLargeImage({ id: "img1", url: "data:,", title: "plot", img: null, from: null }));
  assert.equal(await wheel('[data-el="large-image-head"]', { dy: 120 }), true);
  assert.equal(await wheel('[data-el="large-image-head"]', { ctrl: true, dy: -5 }), true);
  await act(async () => closeLargeImage());
});
