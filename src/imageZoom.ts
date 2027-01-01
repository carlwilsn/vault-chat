// Zoom and pan of a picture in its stage: the image viewer's (src/ImageView.tsx) and a chat image's large view
// (src/LargeImage.tsx). Registered by `key`, so the buttons and the agent zoom it alike (src/plugins/viewer/zoom.ts).
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { pinchStep, registerZoom, zoomMoved } from "./plugins/viewer/zoom";

type Zoom = { scale: number; tx: number; ty: number };
/** A pinch is over when nothing of it came for this long. */
export const PINCH_QUIET_MS = 300;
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
  // `point`: the picture's point to bring there instead, as parts of its width and height.
  const scaleTo = (to: (now: number) => number, cx: number, cy: number, point?: { u: number; v: number } | null) =>
    setZoom((z) => {
      const img = imgRef.current;
      const next = Math.max(min, Math.min(MAX, to(z.scale)));
      // Back at 1x, the image returns to its fit-to-screen place. (Only there: a slow pinch starts in steps under 1%.)
      if (!img || Math.abs(next - 1) < 1e-4) return FIT;
      if (point) return held({ scale: next, tx: cx - img.offsetLeft - point.u * img.offsetWidth * next, ty: cy - img.offsetTop - point.v * img.offsetHeight * next });
      const ratio = next / z.scale;
      const u = cx - img.offsetLeft;
      const v = cy - img.offsetTop;
      return held({ scale: next, tx: u - (u - z.tx) * ratio, ty: v - (v - z.ty) * ratio });
    });
  const pan = (dx: number, dy: number) => setZoom((z) => (z.scale <= 1 ? z : held({ ...z, tx: z.tx + dx, ty: z.ty + dy })));
  /** One step of a pinch. One that began on the picture elsewhere (in the chat) says which point was under the fingers:
   *  the rest of that pinch, wherever its events land, brings that point there. */
  const began = useRef<{ u: number; v: number; at: number } | null>(null);
  const pinch = (e: WheelEvent, from?: { u: number; v: number }) => {
    const r = stageRef.current?.getBoundingClientRect();
    if (!r) return;
    const at = Date.now();
    const point = from ?? (began.current && at - began.current.at < PINCH_QUIET_MS ? began.current : null);
    began.current = point && { u: point.u, v: point.v, at };
    scaleTo((s) => s * pinchStep(e), e.clientX - r.left, e.clientY - r.top, point);
  };
  const now = useRef({ scaleTo, pan, pinch });
  now.current = { scaleTo, pan, pinch };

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

  // A pinch is a `wheel` with ctrlKey set (pinchStep), a two-finger scroll one without it. Every wheel over the stage is taken, zoomed or not, so the
  // webview neither zooms the page nor scrolls what is behind (non-passive: React's onWheel may not be).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!e.ctrlKey) return now.current.pan(-e.deltaX, -e.deltaY);
      now.current.pinch(e);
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

  return { scale: zoom.scale, pinch, onPointerDown, style: { transform: `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`, transformOrigin: "0 0" } };
}
