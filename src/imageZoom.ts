// Zoom and pan of a picture in its stage: the image viewer's (src/ImageView.tsx) and a chat image's large view
// (src/LargeImage.tsx). Registered by `key`, so the buttons and the agent zoom it alike (src/plugins/viewer/zoom.ts).
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { registerZoom, zoomMoved } from "./plugins/viewer/zoom";

type Zoom = { scale: number; tx: number; ty: number };
const FIT: Zoom = { scale: 1, tx: 0, ty: 0 };

/** `zoomable`: the stage is drawn (the wheel listener goes on it). `min`: the smallest scale. `wheelZooms`: a plain
 *  wheel zooms too (else it pans a zoomed picture) and the picture never leaves the stage. */
export function useImageZoom(key: string, stageRef: RefObject<HTMLElement | null>, imgRef: RefObject<HTMLImageElement | null>, { zoomable, min, wheelZooms = false }: { zoomable: unknown; min: number; wheelZooms?: boolean }) {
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
    if (!wheelZooms || !img || !stage) return z;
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
      // Back at 1x exactly, the image returns to its fit-to-screen place.
      if (!img || Math.abs(next - 1) < 0.01) return FIT;
      const ratio = next / z.scale;
      const u = cx - img.offsetLeft;
      const v = cy - img.offsetTop;
      return held({ scale: next, tx: u - (u - z.tx) * ratio, ty: v - (v - z.ty) * ratio });
    });
  const now = useRef({ scaleTo, held });
  now.current = { scaleTo, held };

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

  // On Windows touchpads the webview translates a pinch into a `wheel` event with ctrlKey set; regular two-finger scroll
  // arrives as a wheel without ctrl. Registered non-passive so preventDefault() actually stops the webview from also
  // page-zooming or scrolling underneath us (React attaches onWheel passive in some versions).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || wheelZooms) {
        e.preventDefault();
        const r = stage.getBoundingClientRect();
        // Exponential step so equal deltas produce equal multiplicative zoom, at 1x or 4x. (A mouse wheel's notch is
        // far more than a pinch's delta.)
        const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
        now.current.scaleTo((s) => s * factor, e.clientX - r.left, e.clientY - r.top);
        return;
      }
      // Regular two-finger scroll: pan when zoomed in. Left alone at 1x so the rest of the app behaves normally.
      setZoom((z) => {
        if (z.scale <= 1) return z;
        e.preventDefault();
        return { ...z, tx: z.tx - e.deltaX, ty: z.ty - e.deltaY };
      });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [zoomable, wheelZooms, stageRef]);

  /** A drag on the picture pans it while it is zoomed in. */
  const onPointerDown = (e: PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0 || scaleRef.current <= 1) return;
    const el = e.currentTarget;
    let { clientX: x, clientY: y } = e;
    el.setPointerCapture(e.pointerId);
    const move = (ev: globalThis.PointerEvent) => {
      const dx = ev.clientX - x;
      const dy = ev.clientY - y;
      x = ev.clientX;
      y = ev.clientY;
      setZoom((z) => now.current.held({ ...z, tx: z.tx + dx, ty: z.ty + dy }));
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

  return { scale: zoom.scale, reset: () => setZoom(FIT), onPointerDown, style: { transform: `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`, transformOrigin: "0 0" } };
}
