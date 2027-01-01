// What the laptop's webview tells the page of a gesture over a picture or a PDF, one line each in the app's log (tag
// "app.gesture", on the box too: src/appShip.ts). Carl pinched a picture open large and nothing happened (2027-01-01): this
// says whether a pinch reached the page, as what, on what, and what it did. Scrolls elsewhere are not written.
import { vlog } from "./debugLog";

/** A gesture is over when nothing of it came for this long. */
const QUIET_MS = 400;
const OVER = "img, canvas, [data-el=large-image], .pdf-text-layer";

/** What is under it, by its marks: "img in large-image-stage". */
function place(t: EventTarget | null): string {
  const el = t as Element | null;
  if (!el?.closest) return "";
  const at = el.closest("[data-el]");
  return `${el.tagName.toLowerCase()}${at ? ` in ${at.getAttribute("data-el")}` : ""}`;
}

export function installGestureLog(w: Window & typeof globalThis = window): () => void {
  type G = { kind: string; on: string; n: number; at: number; first: number[]; dx: number; dy: number; taken: boolean };
  let g: G | null = null;
  let last: Event | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const view = () => [w.visualViewport?.scale ?? 1, w.devicePixelRatio ?? 1].map((x) => Math.round(x * 100) / 100);
  const end = () => {
    clearTimeout(timer);
    if (!g) return;
    const { at, dx, dy, ...rest } = g;
    // (Read at its end: whoever handled the last event has by then. `view`: the webview's own zoom, pinched and page.)
    vlog("app.gesture", { ...rest, dx: Math.round(dx), dy: Math.round(dy), taken: !!last?.defaultPrevented && !(last as { vcFree?: boolean }).vcFree, ms: Date.now() - at - QUIET_MS, view: view() });
    g = last = null;
  };
  const see = (kind: string, e: Event, dx = 0, dy = 0) => {
    if (g && g.kind !== kind) end();
    g ??= { kind, on: place(e.target), n: 0, at: Date.now(), first: [], dx: 0, dy: 0, taken: false };
    g.n++;
    if (g.first.length < 4) g.first.push(Math.round(dy * 100) / 100);
    g.dx += dx;
    g.dy += dy;
    last = e;
    clearTimeout(timer);
    timer = setTimeout(end, QUIET_MS);
  };
  const onWheel = (e: WheelEvent) => {
    if (e.ctrlKey || (e.target as Element | null)?.closest?.(OVER)) see(e.ctrlKey ? "wheel+ctrl" : "wheel", e, e.deltaX, e.deltaY);
  };
  // Two fingers told as touches (a touch screen, or a touchpad the webview passes on raw), and the webview zooming itself.
  const onTouch = (e: TouchEvent) => void (e.touches?.length > 1 && see("touch", e));
  const onView = (e: Event) => void (w.visualViewport!.scale !== 1 && see("view", e));
  const quiet = { capture: true, passive: true } as const;
  w.addEventListener("wheel", onWheel, quiet);
  w.addEventListener("touchmove", onTouch, quiet);
  w.visualViewport?.addEventListener("resize", onView);
  return () => {
    clearTimeout(timer);
    w.removeEventListener("wheel", onWheel, quiet);
    w.removeEventListener("touchmove", onTouch, quiet);
    w.visualViewport?.removeEventListener("resize", onView);
  };
}
