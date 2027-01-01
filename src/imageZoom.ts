// Zoom and pan of a picture in its stage: the image viewer's (src/ImageView.tsx) and a chat image's large view
// (src/LargeImage.tsx). Registered by `key`, so the buttons and the agent zoom it alike (src/plugins/viewer/zoom.ts).
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { registerZoom, zoomMoved } from "./plugins/viewer/zoom";

type Zoom = { scale: number; tx: number; ty: number };
const FIT: Zoom = { scale: 1, tx: 0, ty: 0 };

/** `zoomable`: the stage is drawn (the wheel listener goes on it). `min`: the smallest scale. */
export function useImageZoom(key: string, stageRef: RefObject<HTMLElement | null>, imgRef: RefObject<HTMLImageElement | null>, { zoomable, min }: { zoomable: unknown; min: number }) {
  const MAX = 8;
  // State is per file, so opening a new image resets the view back to fit-to-screen.
  const [zoom, setZoom] = useState(FIT);
  useEffect(() => setZoom(FIT), [key]);
  const scaleRef = useRef(1);
  scaleRef.current = zoom.scale;
  useEffect(() => zoomMoved(), [zoom.scale]);

  /** The pan that keeps the picture over the stage: centred while it is smaller, else no gap at an edge. */
  const held = (z: Zoom): Zoom => {
    const img = imgRef.current;
    const stage = stageRef.current;
    if (!img || !stage) return z;
    const hold = (t: number, at: number, size: number, room: number) => {
      const big = size * z.scale;
      return big <= room ? (room - big) / 2 - at : Math.min(-at, Math.max(room - big - at, t));
    };
    return { ...z, tx: hold(z.tx, img.offsetLeft, img.offsetWidth, stage.clientWidth), ty: hold(z.ty, img.offsetTop, img.offsetHeight, stage.clientHeight) };
  };
  // Keep the image pixel under (cx, cy), stage-local, where it is as the scale changes. With transform-origin 0 0, an
  // image point at offset (u, v) from the img's layout top-left maps to (offsetLeft + tx + u*scale, ...). Setting the
  // new position equal across old and new state gives newTx = u − (u − oldTx) * (newScale/oldScale).
  const scaleTo = (to: (now: number) => number, cx: number, cy: number) =>
    setZoom((z) => {
      const img = imgRef.current;
      const next = Math.max(min, Math.min(MAX, to(z.scale)));
      // Back at 1x, the image returns to its fit-to-screen place. (Only there: a slow pinch starts in steps under 1%.)
      if (!img || Math.abs(next - 1) < 1e-4) return FIT;
      const ratio = next / z.scale;
      const u = cx - img.offsetLeft;
      const v = cy - img.offsetTop;
      return held({ scale: next, tx: u - (u - z.tx) * ratio, ty: v - (v - z.ty) * ratio });
    });
  const pan = (dx: number, dy: number) => setZoom((z) => (z.scale <= 1 ? z : held({ ...z, tx: z.tx + dx, ty: z.ty + dy })));
  const now = useRef({ scaleTo, pan });
  now.current = { scaleTo, pan };

  // The buttons' and the agent's zoom: about the stage's centre.
  useEffect(
    () =>
      registerZoom(key, {
        get: () => scaleRef.current,
        set: (s) => now.current.scaleTo(() => s, (stageRef.current?.clientWidth ?? 0) / 2, (stageRef.current?.clientHeight ?? 0) / 2),
        min,
        max: MAX,
      }),
    [key, min, stageRef],
  );

  // A touchpad pinch reaches the page as a `wheel` with ctrlKey set, its deltaY 100 × the log of how far the fingers
  // spread; a two-finger scroll is a wheel without it. Every wheel over the stage is taken, zoomed or not, so the
  // webview neither zooms the page nor scrolls what is behind (non-passive: React's onWheel may not be).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!e.ctrlKey) return now.current.pan(-e.deltaX, -e.deltaY);
      const r = stage.getBoundingClientRect();
      // At most a quarter an event: a mouse wheel's notch is 100 or more, where a pinch's step is a few.
      const by = Math.exp(Math.max(-22, Math.min(22, -e.deltaY)) / 100);
      now.current.scaleTo((s) => s * by, e.clientX - r.left, e.clientY - r.top);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [zoomable, stageRef]);

  /** A drag pans the picture while it is zoomed in, from its first movement: a press, or a touchpad's double tap held and
   *  slid (a click, then a press that moves; so a double click does nothing here). The press is held at fit too: let go
   *  beside the picture, it is no click there. */
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const el = e.currentTarget;
    let { clientX: x, clientY: y } = e;
    el.setPointerCapture(e.pointerId);
    const move = (ev: globalThis.PointerEvent) => {
      const dx = ev.clientX - x;
      const dy = ev.clientY - y;
      x = ev.clientX;
      y = ev.clientY;
      now.current.pan(dx, dy);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  return { scale: zoom.scale, onPointerDown, style: { transform: `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`, transformOrigin: "0 0" } };
}
