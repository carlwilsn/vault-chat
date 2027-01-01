import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Minimize2, Minus, Plus } from "lucide-react";
import { create } from "zustand";
import { useImageZoom } from "./imageZoom";
import { inlineChanged } from "./inlineFrames";
import { setZoomOf, zoomOf } from "./plugins/viewer/zoom";
import { useStore } from "./store";

// A chat's image, large over the app (Carl 12-31): its "Larger" button or a click on it (src/plugins/chat-rows/rows.tsx
// ChatImage), a pinch outward on it, which goes on zooming here, or the agent's app/chat-rows inline {action: "larger"}. A panel over the dimmed app (Carl's pick, "Window"; its
// look: src/App.css .large-image): the picture grows from its place in the chat, a pinch or the bar zooms it, a
// two-finger scroll or a drag pans it. Esc, "Smaller" or a click beside the picture closes it, and the focus goes back where it was.

type Shown = {
  /** The image's id among the chat's inline things (src/inlineFrames.ts). */
  id: string;
  url: string;
  title: string;
  /** The image in the chat: where it grows from, and its shape. */
  img: HTMLImageElement | null;
  /** What had the focus before. */
  from: Element | null;
  /** Its row went while it was large (a reply that finished streaming is drawn anew): forgotten once it closes. */
  gone?: () => void;
};
const useLarge = create<{ at: Shown | null }>(() => ({ at: null }));

export const largeImageId = () => useLarge.getState().at?.id ?? null;
/** How far the large image is zoomed (1 = fitted). */
export const largeImageZoom = () => zoomOf(largeImageId() ?? "") ?? 1;
/** Zoom it: its bar's buttons and the agent alike. */
export const zoomLargeImage = (want: number | "in" | "out" | "reset") => setZoomOf(largeImageId() ?? "", want, 1.4);
export function openLargeImage(image: Omit<Shown, "gone">): void {
  closeLargeImage();
  useLarge.setState({ at: image });
  inlineChanged();
}
/** A pinch on an image in the chat goes on in the large view: `u`, `v`: the picture's point under the fingers. */
type Pinch = (e: WheelEvent, from: { u: number; v: number }) => void;
let pinchOn: Pinch | null = null;
export const pinchLargeImage: Pinch = (e, from) => pinchOn?.(e, from);
export function closeLargeImage(): void {
  const at = useLarge.getState().at;
  if (!at) return;
  useLarge.setState({ at: null });
  at.gone?.();
  (at.from as HTMLElement | null)?.focus?.({ preventScroll: true });
  inlineChanged();
}
/** An image's row is gone: `forget` it now, or when it closes if it is the large one. */
export function largeImageGone(id: string, forget: () => void): void {
  const at = useLarge.getState().at;
  if (at?.id === id) at.gone = forget;
  else forget();
}

/** Whether a picture's dark ink would be lost on a dark ground: part of it is see-through, and more of what is drawn is
 *  dark than light. `px`: its pixels, RGBA. */
export function darkInk(px: ArrayLike<number>): boolean {
  let clear = 0, ink = 0, dark = 0, light = 0;
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3]! / 255;
    if (a < 0.1) { clear++; continue; }
    const y = (0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!) / 255;
    ink += a;
    if (y < 0.35) dark += a;
    else if (y > 0.8) light += a;
  }
  return clear > px.length / 4 / 20 && dark > ink / 10 && dark > light;
}
function hasDarkInk(img: HTMLImageElement): boolean {
  try {
    const c = document.createElement("canvas");
    c.width = c.height = 160;
    const x = c.getContext("2d")!;
    x.drawImage(img, 0, 0, 160, 160);
    return darkInk(x.getImageData(0, 0, 160, 160).data);
  } catch {
    return false; // another site's picture: its pixels can't be read
  }
}

export function LargeImage() {
  const at = useLarge((s) => s.at);
  useEffect(() => {
    // The press of Esc that closed it, still held: its repeats would reach the composer and stop the reply.
    let held = false;
    const key = (e: KeyboardEvent) => {
      held = e.key === "Escape" && (!!useLarge.getState().at || (held && e.repeat));
      if (!held) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeLargeImage();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  return at && <Viewer key={at.id} at={at} />;
}

function Viewer({ at }: { at: Shown }) {
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const pic = useRef<HTMLImageElement>(null);
  const [shape, setShape] = useState(() => (at.img?.naturalWidth && at.img.naturalHeight ? at.img.naturalWidth / at.img.naturalHeight : 1));
  const [inked, setInked] = useState(false);
  const dark = useStore((s) => s.theme !== "light");
  const zoom = useImageZoom(at.id, stage, pic, { zoomable: true, min: 1 });
  useEffect(() => inlineChanged(), [zoom.scale]);
  useLayoutEffect(() => void (pinchOn = zoom.pinch));
  useLayoutEffect(() => () => void (pinchOn = null), []);
  // Beside the picture too, the wheel neither zooms the page nor scrolls the chat behind.
  useEffect(() => {
    const el = root.current!;
    const keep = (e: WheelEvent) => e.preventDefault();
    el.addEventListener("wheel", keep, { passive: false });
    return () => el.removeEventListener("wheel", keep);
  }, []);
  useLayoutEffect(() => {
    root.current?.focus({ preventScroll: true });
    if (typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const a = at.img?.isConnected && at.img.getBoundingClientRect();
    const b = pic.current?.getBoundingClientRect();
    // (Its box moves, not the picture: a pinch may already be zooming that.)
    const box = pic.current?.parentElement;
    const o = box?.getBoundingClientRect();
    if (!a || !b || !o || !a.width || !b.width) return;
    const grow = box!.animate([{ transformOrigin: `${b.x - o.x}px ${b.y - o.y}px`, transform: `translate(${a.x - b.x}px, ${a.y - b.y}px) scale(${a.width / b.width}, ${a.height / b.height})` }, { transformOrigin: `${b.x - o.x}px ${b.y - o.y}px`, transform: "none" }], { duration: 200, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
    return () => grow.cancel();
  }, [at]);
  return (
    // (The second click of a double click that opened it does not close it.)
    <div
      ref={root}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={at.title}
      data-offer="app/chat-rows.inline"
      data-el="large-image"
      className="large-image fixed inset-0 z-[90] outline-none"
      onClick={(e) => void (e.detail > 1 || e.target === pic.current || (e.target as Element).closest('[data-el="large-image-head"]') || closeLargeImage())}
    >
      <div className="large-image-panel">
        <div className="large-image-bar" data-el="large-image-head">
          <span className="truncate flex-1 pl-1">{at.title}</span>
          <button data-offer="app/chat-rows.inline" type="button" onClick={() => zoomLargeImage("out")} data-el="large-image-out" aria-label="Zoom out">
            <Minus className="h-3 w-3" />
          </button>
          <span className="min-w-[38px] text-center" data-el="large-image-zoom">{Math.round(zoom.scale * 100)}%</span>
          <button data-offer="app/chat-rows.inline" type="button" onClick={() => zoomLargeImage("in")} data-el="large-image-in" aria-label="Zoom in">
            <Plus className="h-3 w-3" />
          </button>
          <button data-offer="app/chat-rows.inline" type="button" onClick={closeLargeImage} data-el="large-image-smaller">
            <Minimize2 className="h-3 w-3" /> Smaller
          </button>
        </div>
        <div ref={stage} data-el="large-image-stage" className="relative flex-1 min-h-0 overflow-hidden select-none">
          <div className="h-full w-full flex items-center justify-center" style={{ containerType: "size" }}>
            <img
              ref={pic}
              src={at.url}
              alt={at.title}
              draggable={false}
              onLoad={(e) => {
                const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                if (w && h) setShape(w / h);
                setInked(hasDarkInk(e.currentTarget));
              }}
              onPointerDown={zoom.onPointerDown}
              className={`max-w-none shrink-0 select-none touch-none ${dark && inked ? "bg-white" : ""} ${zoom.scale > 1 ? "cursor-grab active:cursor-grabbing" : ""}`}
              // Fitted, small ones scaled up: as wide as the room, or as its height allows.
              style={{ ...zoom.style, aspectRatio: shape, width: `min(100cqw, ${100 * shape}cqh)` }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
