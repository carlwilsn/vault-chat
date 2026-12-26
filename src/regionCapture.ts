// A Ctrl+K box's Capture (src/plugins/ask): Carl drags a region anywhere in the window, over whatever is there (a note
// being edited, code, a page, a PDF), and gets its picture. An open PDF or image gives its own pixels; everything else
// comes from the window's drawing of itself (src/screenCapture.ts). Esc, or `signal`, calls it off.
import type { Rect } from "./screenCapture";

export type Region = { imageDataUrl: string; sourcePath?: string; sourceAnchor?: string | null };
export type Box = { left: number; top: number; right: number; bottom: number };
export type Cropper = (rect: Box) => Region | null;

const croppers = new Set<{ el: () => Element | null; crop: Cropper }>();
/** A viewer that has better pixels of what it shows than the window's drawing. */
export function cropsRegions(el: () => Element | null, crop: Cropper): () => void {
  const c = { el, crop };
  croppers.add(c);
  return () => void croppers.delete(c);
}

const inside = (r: Box, b: Box) => r.left >= b.left && r.top >= b.top && r.right <= b.right && r.bottom <= b.bottom;

/** The viewer's own picture of the region, when all of it is in that viewer. `under`: what is on screen at its middle. */
export function viewerCrop(rect: Box, under: Element | null): Region | null {
  for (const { el, crop } of croppers) {
    const e = el();
    if (e && under && e.contains(under) && inside(rect, e.getBoundingClientRect())) return crop(rect);
  }
  return null;
}

const div = (parent: Element, className: string): HTMLElement => {
  const d = document.createElement("div");
  d.className = className;
  return parent.appendChild(d);
};

/** The region he drags; null: called off. */
export async function pickRegion(signal: AbortSignal): Promise<Region | null> {
  const { drawWindow, viewportSize } = await import("./screenCapture");
  if (signal.aborted) return null;
  const win: Rect = { x: 0, y: 0, ...viewportSize() };
  // Drawn as it is now, before anything of the capture lies over it.
  const drawing = drawWindow(win, { maxWidth: 4096 });
  drawing.catch(() => {});
  // A public page (the shell's view) hides under anything of the app's: its picture stands in for it meanwhile.
  const still = document.querySelector("[data-native-view]") ? (await drawing).canvas : null;
  if (signal.aborted) return null;
  const rect = await drag(still, signal);
  if (!rect) return null;
  const under = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
  const own = viewerCrop(rect, under);
  if (own) return own;
  const { canvas, scale } = await drawing;
  if (signal.aborted) return null;
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round((rect.right - rect.left) * scale));
  out.height = Math.max(1, Math.round((rect.bottom - rect.top) * scale));
  out.getContext("2d")!.drawImage(canvas, rect.left * scale, rect.top * scale, out.width, out.height, 0, 0, out.width, out.height);
  return { imageDataUrl: out.toDataURL("image/png"), sourcePath: under?.closest("[data-file]")?.getAttribute("data-file") || undefined, sourceAnchor: null };
}

function drag(still: HTMLCanvasElement | null, signal: AbortSignal): Promise<Box | null> {
  return new Promise((resolve) => {
    const cover = div(document.body, "fixed inset-0 z-[999] cursor-crosshair select-none outline-none");
    cover.dataset.el = "region-capture";
    cover.style.touchAction = "none";
    cover.tabIndex = -1;
    if (still) {
      still.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
      cover.appendChild(still);
    }
    div(cover, "pointer-events-none absolute top-2 left-1/2 -translate-x-1/2 rounded-full bg-card border border-border shadow px-3 py-1 text-[10.5px] text-muted-foreground").textContent = "drag a box · Esc to cancel";
    const mark = div(cover, "pointer-events-none absolute border border-primary/80 bg-primary/15 rounded-sm");
    mark.hidden = true;
    let from: { x: number; y: number } | null = null;
    let box: Box = { left: 0, top: 0, right: 0, bottom: 0 };
    const done = (r: Box | null) => {
      window.removeEventListener("keydown", onKey, true);
      signal.removeEventListener("abort", off);
      cover.remove();
      resolve(r);
    };
    const off = () => done(null);
    // The app's keys wait meanwhile: this is the only thing under way.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Escape") off();
    };
    const onMove = (e: PointerEvent) => {
      if (!from) return;
      const x = Math.max(0, Math.min(e.clientX, window.innerWidth));
      const y = Math.max(0, Math.min(e.clientY, window.innerHeight));
      box = { left: Math.min(from.x, x), top: Math.min(from.y, y), right: Math.max(from.x, x), bottom: Math.max(from.y, y) };
      mark.hidden = false;
      Object.assign(mark.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px` });
    };
    cover.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      from = { x: e.clientX, y: e.clientY };
      box = { left: from.x, top: from.y, right: from.x, bottom: from.y };
      cover.setPointerCapture?.(e.pointerId);
    });
    cover.addEventListener("pointermove", onMove);
    const onUp = () => {
      if (!from) return;
      from = null;
      mark.hidden = true;
      // A stray click is no region.
      if (box.right - box.left >= 4 && box.bottom - box.top >= 4) done(box);
    };
    cover.addEventListener("pointerup", onUp);
    cover.addEventListener("pointercancel", onUp);
    window.addEventListener("keydown", onKey, true);
    signal.addEventListener("abort", off);
    // Keys come here, not to a page or the text he was in.
    cover.focus({ preventScroll: true });
  });
}
