// The desktop shell's native browser views (src-tauri/src/web_embed.rs) as the app uses them: made, laid over a
// placeholder and kept on it as it moves, resizes or is covered (src/inlineWeb.ts has the pure parts), kept across a core
// swap, closed when no longer wanted. A web page in a tile (src/plugins/viewer/WebPane.tsx) and the pages in the
// background (src/webBackground.ts) are its users.
import { useCallback, useEffect, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useStore } from "./store";
import { startWebProfile } from "./webProfile";
import { inOrder, nativeBounds, probePoints, setSwapViews, swapViews, takeSwapView, trackView, viewPlacer, viewsToClose, visibleBox, type Bounds, type Box, type ViewPlacer } from "./inlineWeb";

export { inOrder, type Bounds };

/** A reloaded window never leaves an earlier run's native views on screen: they are all closed before the first opens,
 *  except the pages playing in the background (src/webBackground.ts), which live on across a core swap. */
let startOver: Promise<unknown> | null = null;
export const native = () => { try { return isTauri(); } catch { return false; } };
async function closeEarlierViews(): Promise<void> {
  const some = viewsToClose();
  if (!some) return void (await invoke("web_embed_close", {}).catch(() => undefined));
  for (const id of some) {
    await invoke("web_embed_close", { id }).catch(() => undefined);
    trackView(id, false);
  }
}
export function ready(): Promise<unknown> {
  if (!startOver) {
    startOver = native() ? closeEarlierViews() : Promise.resolve();
    // Views a swap kept that no pane of this run took within a while: closed.
    if (native() && swapViews().length) setTimeout(() => void closeUnclaimed(), SWAP_CLAIM_MS);
    // The views' downloads go to the vault open (src/webProfile.ts).
    startWebProfile();
  }
  return startOver;
}

/** How long a view kept across a core swap waits for this run's pane to take it. */
const SWAP_CLAIM_MS = 10_000;
async function closeUnclaimed(): Promise<void> {
  const left = swapViews();
  setSwapViews([]);
  for (const v of left) {
    await inOrder(v.id, () => invoke("web_embed_close", { id: v.id })).catch(() => undefined);
    trackView(v.id, false);
  }
}
/** The address each live view was opened at (its pane's own), for a swap to find it again by. */
const openedAt = new Map<string, () => string>();

/** Just before a core swap's load (src/coreSwap.ts saveSwapState): this window's views on screen are kept for the new
 *  run to adopt (src/inlineWeb.ts SWAP_VIEWS_KEY), by the address they were opened at and the one they show now. */
export async function keepViewsForSwap(): Promise<number> {
  if (!native()) return 0;
  const kept: { id: string; urls: string[] }[] = [];
  // Pages in the background live on by their own list (src/webBackground.ts restoreBackground).
  const bg = new Set(useStore.getState().webBackground.map((p) => p.id));
  for (const [id, url] of openedAt) {
    if (bg.has(id)) continue;
    const now = await Promise.race([invoke<string>("web_embed_url", { id }).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 300))]);
    const urls = [...new Set([url(), now].filter((u): u is string => typeof u === "string" && !!u))];
    if (urls.length) kept.push({ id, urls });
  }
  setSwapViews(kept);
  return kept.length;
}
/** The swap did not start: nothing is kept for another run. */
export function dropSwapViews(): void {
  setSwapViews([]);
}
/** A view kept across a swap showing `url` (src/inlineWeb.ts takeSwapView): its id, taken once; null when none. */
export const adoptSwapView = (url: string): string | null => (native() ? takeSwapView(url) : null);

let seq = 0;
export const newId = () => `w${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** The native view `id` kept on its placeholder (src/inlineWeb.ts viewPlacer): made with `open` (web_embed_open, or the
 *  dev variant) at the address `url()` holds when the call runs. `onMoving`: hidden for a drag / resize, and back. */
export function nativeView(id: string, url: () => string, open = "web_embed_open", onMoving?: (moving: boolean) => void): ViewPlacer {
  return viewPlacer(id, {
    open: (b) => invoke(open, { id, url: url(), ...b }).then((r) => (trackView(id, true), openedAt.set(id, url), r)),
    place: (b) => invoke("web_embed_place", { id, ...b }),
    close: () => (trackView(id, false), openedAt.delete(id), invoke("web_embed_close", { id })),
  }, ready, { onMoving });
}

/** Where the window's logical pixels are, per CSS pixel: the page zoom (devicePixelRatio over the window's scale
 *  factor, read again when the window's scale changes: another monitor). */
export function useZoom(onChange: () => void): () => number {
  const scale = useRef(0);
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => {
    let alive = true;
    let off: (() => void) | null = null;
    void import("@tauri-apps/api/window").then(async (m) => {
      const w = m.getCurrentWindow();
      const s = await w.scaleFactor();
      if (!alive) return;
      scale.current = s;
      cb.current();
      const u = await w.onScaleChanged((e) => { scale.current = e.payload.scaleFactor; cb.current(); });
      if (alive) off = u; else u();
    }).catch(() => undefined);
    return () => { alive = false; off?.(); };
  }, []);
  return useCallback(() => (window.devicePixelRatio || 1) / (scale.current || window.devicePixelRatio || 1), []);
}

/** Calls `place` whenever the placeholder `el` may have moved, as soon as the frame that moved it is drawn (a task
 *  right after it, not the next frame's requestAnimationFrame: the view's move leaves a frame earlier, and sees the
 *  layout settled, not the first pass of a panel opening): its size (ResizeObserver: a sash, a split, a panel, full
 *  screen), the window's size, any scroll. Something of the app's opening over it (a menu, Ctrl+K, Settings, a dialog): checked on
 *  the next frame after a key or a click and after the app adds or removes an element (at most every 50 ms), and
 *  again shortly after (a menu mounts a moment after the click that opens it). And a 200 ms tick for what fires none
 *  of these (a pane moving without resizing). */
export function followPlaceholder(el: HTMLElement | null, place: () => void, also?: () => void): () => void {
  let raf = 0;
  let late: ReturnType<typeof setTimeout> | null = null;
  let lastDom = 0;
  const run = () => { raf = 0; place(); };
  const soon = () => { if (!raf) raf = requestAnimationFrame(run); };
  let queued = false;
  const ch = typeof MessageChannel !== "undefined" ? new MessageChannel() : null;
  if (ch) ch.port1.onmessage = () => { queued = false; place(); };
  const asap = () => {
    if (!ch) return soon();
    if (!queued) { queued = true; ch.port2.postMessage(0); }
  };
  /** Input or the DOM changed: maybe a menu or a dialog over the view. Next frame, and once more a little later. */
  const recheck = () => {
    soon();
    if (late) clearTimeout(late);
    late = setTimeout(() => { late = null; soon(); }, 120);
  };
  let domLater: ReturnType<typeof setTimeout> | null = null;
  const onDom = () => {
    const t = performance.now();
    if (t - lastDom >= 50) { lastDom = t; soon(); return; }
    // A streaming reply changes the DOM every frame: one check per 50 ms, the last change always checked.
    domLater ??= setTimeout(() => { domLater = null; lastDom = performance.now(); soon(); }, 50 - (t - lastDom));
  };
  const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { also?.(); asap(); }) : null;
  if (el) { ro?.observe(el); ro?.observe(document.body); }
  const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(onDom) : null;
  mo?.observe(document.body, { childList: true, subtree: true });
  const opts = { capture: true, passive: true } as const;
  window.addEventListener("scroll", asap, opts);
  window.addEventListener("resize", asap);
  for (const k of ["pointerdown", "pointerup", "keydown", "keyup"] as const) window.addEventListener(k, recheck, opts);
  document.addEventListener("visibilitychange", soon);
  // The tick measures now, not on a frame: it keeps working while no frame comes.
  const tick = setInterval(place, 200);
  soon();
  return () => {
    cancelAnimationFrame(raf);
    if (late) clearTimeout(late);
    if (domLater) clearTimeout(domLater);
    ro?.disconnect();
    mo?.disconnect();
    ch?.port1.close();
    window.removeEventListener("scroll", asap, opts);
    window.removeEventListener("resize", asap);
    for (const k of ["pointerdown", "pointerup", "keydown", "keyup"] as const) window.removeEventListener(k, recheck, opts);
    document.removeEventListener("visibilitychange", soon);
    clearInterval(tick);
  };
}

function clipsOf(el: HTMLElement): Box[] {
  const out: Box[] = [];
  for (let node: HTMLElement = el, p = el.parentElement; p && p !== document.documentElement; node = p, p = p.parentElement) {
    // Past a fixed-position box, the ancestors' overflow no longer clips it.
    if (getComputedStyle(node).position === "fixed") break;
    const s = getComputedStyle(p);
    if (s.display === "contents") continue;
    if (/(auto|scroll|hidden|clip)/.test(s.overflow + s.overflowX + s.overflowY)) {
      const r = p.getBoundingClientRect();
      out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
  }
  return out;
}

/** Where the view goes now: the visible part of the placeholder, hidden when it is off screen, under something, or
 *  the page is hidden. */
export function measure(el: HTMLElement, zoom: number): Bounds {
  const hide: Bounds = { x: 0, y: 0, width: 1, height: 1, visible: false };
  if (document.hidden || !el.isConnected) return hide;
  const r = el.getBoundingClientRect();
  const vis = visibleBox({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }, clipsOf(el), { w: window.innerWidth, h: window.innerHeight });
  if (!vis) return hide;
  for (const [x, y] of probePoints(vis)) {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !el.contains(hit)) return hide; // a menu, dialog or panel of the app lies over it
  }
  // A menu small enough to fall between the probes (a right-click menu, a picker's list): the view would cover it.
  for (const m of document.querySelectorAll('[role="menu"], [role="listbox"]')) {
    const b = m.getBoundingClientRect();
    if (b.width && b.height && !el.contains(m) && b.left < vis.right && b.right > vis.left && b.top < vis.bottom && b.bottom > vis.top) return hide;
  }
  return { ...nativeBounds(vis, zoom), visible: true };
}
