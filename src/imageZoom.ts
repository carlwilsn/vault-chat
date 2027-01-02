// Zoom and pan of a picture in its stage: the image viewer's (src/ImageView.tsx), a chat image's own frame
// (src/plugins/chat-rows/rows.tsx ChatPicture) and its large view (src/LargeImage.tsx). Registered by `key`, so the
// buttons and the agent zoom it alike (src/plugins/viewer/zoom.ts).
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { pinchStep, registerZoom, zoomMoved } from "./plugins/viewer/zoom";

type Zoom = { scale: number; tx: number; ty: number };
/** A pinch is over when nothing of it came for this long. */
const PINCH_QUIET_MS = 300;
const FIT: Zoom = { scale: 1, tx: 0, ty: 0 };
/** In place, a pinch that ends this near to fit ends at fit: a zoom nobody sees would keep the chat from scrolling. */
const NEAR_FIT = 1.05;

// A picture in the chat is drawn anew when its reply finishes: what it leaves here (its zoom, at which width) the next
// one of the same name takes, in the order they left.
type Left = { zoom: Zoom; width: number; at: number };
const left = new Map<string, Left[]>();
const LEFT_MS = 10_000;
const fresh = (key: string) => (left.get(key) ?? []).filter((l) => Date.now() - l.at < LEFT_MS);
function leave(key: string, zoom: Zoom, width: number): void {
  const at = Date.now();
  for (const k of [...left.keys()]) if (!fresh(k).length) left.delete(k);
  left.set(key, [...fresh(key), { zoom, width, at }]);
}
function take(key: string): Left | undefined {
  const [first, ...rest] = fresh(key);
  if (rest.length) left.set(key, rest);
  else left.delete(key);
  return first;
}

/** The click now coming is the end of a drag of a picture in place (src/linkNav.ts: on a linked one it opens no link). */
let dropped = false;
export const pictureDropped = () => dropped;

/** `zoomable`: the stage is drawn (the wheel listener goes on it). `min`: the smallest scale. `inPlace`: the stage is the
 *  picture's own frame in something that scrolls, which has the wheel and the press until the picture is zoomed in; the
 *  name its zoom is kept under when it is drawn anew. */
export function useImageZoom(key: string, stageRef: RefObject<HTMLElement | null>, imgRef: RefObject<HTMLImageElement | null>, { zoomable, min, inPlace }: { zoomable: unknown; min: number; inPlace?: string }) {
  const MAX = 8;
  // State is per file, so opening a new image resets the view back to fit-to-screen.
  const [zoom, setZoom] = useState(FIT);
  useEffect(() => void (inPlace === undefined && setZoom(FIT)), [key]);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  useEffect(() => zoomMoved(), [zoom.scale]);

  /** The picture's layout box (unzoomed) in its stage, and the stage's size. In place they are one, to the fraction of a
   *  pixel: rounded, 8x would show a gap at an edge. */
  const box = () => {
    const img = imgRef.current;
    const stage = stageRef.current;
    if (!img || !stage) return null;
    if (inPlace === undefined) return { x: img.offsetLeft, y: img.offsetTop, w: img.offsetWidth, h: img.offsetHeight, W: stage.clientWidth, H: stage.clientHeight };
    const { width: w, height: h } = stage.getBoundingClientRect();
    return w && h ? { x: 0, y: 0, w, h, W: w, H: h } : null;
  };
  /** The pan that keeps the picture over the stage: centred while it is smaller, else no gap at an edge. */
  const held = (z: Zoom): Zoom => {
    const b = box();
    if (!b) return z;
    const hold = (t: number, at: number, size: number, room: number) => {
      const big = size * z.scale;
      return big <= room ? (room - big) / 2 - at : Math.min(-at, Math.max(room - big - at, t));
    };
    return { ...z, tx: hold(z.tx, b.x, b.w, b.W), ty: hold(z.ty, b.y, b.h, b.H) };
  };
  // Keep the image pixel under (cx, cy), stage-local, where it is as the scale changes. With transform-origin 0 0, an
  // image point at offset (u, v) from the img's layout top-left maps to (offsetLeft + tx + u*scale, ...). Setting the
  // new position equal across old and new state gives newTx = u − (u − oldTx) * (newScale/oldScale).
  const scaleTo = (to: (now: number) => number, cx: number, cy: number) =>
    setZoom((z) => {
      const b = box();
      const next = Math.max(min, Math.min(MAX, to(z.scale)));
      // Back at 1x, the image returns to its fit-to-screen place. (Only there: a slow pinch starts in steps under 1%.)
      if (!b || Math.abs(next - 1) < 1e-4) return FIT;
      const ratio = next / z.scale;
      const u = cx - b.x;
      const v = cy - b.y;
      return held({ scale: next, tx: u - (u - z.tx) * ratio, ty: v - (v - z.ty) * ratio });
    });
  const pan = (dx: number, dy: number) => setZoom((z) => (z.scale <= 1 ? z : held({ ...z, tx: z.tx + dx, ty: z.ty + dy })));
  /** The picture's point in the middle of the stage, as parts of its width and height; and bringing one there. */
  const middle = () => {
    const b = box();
    const { scale, tx, ty } = zoomRef.current;
    return b ? { x: (b.W / 2 - b.x - tx) / (b.w * scale), y: (b.H / 2 - b.y - ty) / (b.h * scale) } : { x: 0.5, y: 0.5 };
  };
  const moveTo = (x: number, y: number) =>
    setZoom((z) => {
      const b = box();
      return !b || z.scale <= 1 ? z : held({ ...z, tx: b.W / 2 - b.x - x * b.w * z.scale, ty: b.H / 2 - b.y - y * b.h * z.scale });
    });
  const now = useRef({ box, scaleTo, pan, held, middle, moveTo });
  now.current = { box, scaleTo, pan, held, middle, moveTo };

  /** In place: the frame's width the pan is in. */
  const width = useRef(0);
  useLayoutEffect(() => {
    if (inPlace === undefined) return;
    const was = take(inPlace);
    width.current = was?.width ?? 0;
    setZoom(was?.zoom ?? FIT);
    return () => leave(inPlace, zoomRef.current, width.current);
  }, [inPlace]);
  // In place the frame changes size with what it is in (a narrower chat): the same part of the picture stays in it.
  useEffect(() => {
    const stage = stageRef.current;
    if (inPlace === undefined || !stage || typeof ResizeObserver === "undefined") return;
    const seen = new ResizeObserver(() => {
      const w = stage.getBoundingClientRect().width;
      if (!w) return;
      const by = width.current ? w / width.current : 1;
      width.current = w;
      setZoom((z) => (z.scale <= 1 ? z : now.current.held({ ...z, tx: z.tx * by, ty: z.ty * by })));
    });
    seen.observe(stage);
    return () => seen.disconnect();
  }, [inPlace, stageRef]);

  // The buttons' and the agent's zoom: about the stage's centre.
  useEffect(
    () =>
      registerZoom(key, {
        get: () => zoomRef.current.scale,
        set: (s) => now.current.scaleTo(() => s, (now.current.box()?.W ?? 0) / 2, (now.current.box()?.H ?? 0) / 2),
        middle: () => now.current.middle(),
        moveTo: (x, y) => now.current.moveTo(x, y),
        min,
        max: MAX,
      }),
    [key, min, stageRef],
  );

  // A pinch is a `wheel` with ctrlKey set (pinchStep), a two-finger scroll one without it. Every wheel over the stage is taken, zoomed or not, so the
  // webview neither zooms the page nor scrolls what is behind (non-passive: React's onWheel may not be). In place, a scroll
  // is the chat's while the picture is not zoomed, and one the chat already has (not cancelable) stays its.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const settle = () => setZoom((z) => (z.scale < NEAR_FIT ? FIT : z));
    const onWheel = (e: WheelEvent) => {
      if (inPlace !== undefined && !e.ctrlKey && (!e.cancelable || zoomRef.current.scale < NEAR_FIT)) return settle();
      e.preventDefault();
      if (!e.ctrlKey) return now.current.pan(-e.deltaX, -e.deltaY);
      const r = stage.getBoundingClientRect();
      now.current.scaleTo((s) => s * pinchStep(e), e.clientX - r.left, e.clientY - r.top);
      if (inPlace === undefined) return;
      clearTimeout(quiet);
      quiet = setTimeout(settle, PINCH_QUIET_MS);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      clearTimeout(quiet);
      stage.removeEventListener("wheel", onWheel);
    };
  }, [zoomable, inPlace, stageRef]);

  /** A drag pans the picture while it is zoomed in, from its first movement: a press, or a touchpad's double tap held and
   *  slid (a click, then a press that moves; so a double click does nothing here). The press is held at fit too: let go
   *  beside the picture, it is no click there. In place, a press on a picture not zoomed is the chat's, and letting go of a
   *  drag is no click on a link around it. */
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || (inPlace !== undefined && zoomRef.current.scale <= 1)) return;
    const el = e.currentTarget;
    let { clientX: x, clientY: y } = e;
    let moved = false;
    el.setPointerCapture(e.pointerId);
    const move = (ev: globalThis.PointerEvent) => {
      const dx = ev.clientX - x;
      const dy = ev.clientY - y;
      x = ev.clientX;
      y = ev.clientY;
      moved ||= !!(dx || dy);
      now.current.pan(dx, dy);
    };
    const up = () => {
      if (moved && inPlace !== undefined) {
        const no = (c: Event) => (c.preventDefault(), c.stopImmediatePropagation());
        dropped = true;
        window.addEventListener("click", no, { capture: true, once: true });
        setTimeout(() => {
          dropped = false;
          window.removeEventListener("click", no, true);
        });
      }
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  return { ...zoom, onPointerDown, style: { transform: `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`, transformOrigin: "0 0" } };
}
