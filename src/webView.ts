// The desktop shell's native browser views (src-tauri/src/web_embed.rs) as the app uses them: made, laid over a
// placeholder and kept on it as it moves, resizes or is covered (src/inlineWeb.ts has the pure parts), kept across a core
// swap, closed when nothing live wants it. A web page in a tile (src/plugins/viewer/WebPane.tsx) and the pages in the
// background (src/webBackground.ts) are its users.
import { useCallback, useEffect, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useStore } from "./store";
import { startWebProfile } from "./webProfile";
import { inOrder, keptViews, nativeBounds, probePoints, setSwapViews, swapViews, takeSwapView, trackedViews, trackView, viewPlacer, viewsToClose, visibleBox, type Bounds, type Box, type ViewPlacer } from "./inlineWeb";

export { inOrder, type Bounds };

export const native = () => { try { return isTauri(); } catch { return false; } };

// No native view outlives its tile. A view lives in the shell, not in the page, so whatever forgets one leaves it drawn
// over the app. So no path closes views by remembering to: every view made in this window is on one list (`made`, and
// the window's sessionStorage, which a load keeps: src/inlineWeb.ts VIEWS_KEY) from before the shell is asked for it
// until the shell has closed it, and each is wanted only while something live says so: a pane (`owned`), a page in the
// background (the store's list), or a short hold while it passes from one to another (`held`). Any other is closed
// (closeStrayViews): when a pane leaves, when a run starts, and once a second while there are views; a close that
// failed is tried again by the next.
const made = new Set<string>();
/** The views a pane has now, each with the address it shows (a swap finds it again by it). */
const owned = new Map<string, () => string>();
/** Views passing to a pane or the background: until when (performance.now) each is kept without one. */
const held = new Map<string, number>();
const allMade = () => [...new Set([...made, ...trackedViews()])];
const wanted = (id: string) => owned.has(id) || (held.get(id) ?? 0) > performance.now() || useStore.getState().webBackground.some((p) => p.id === id);

/** How long a view kept across a core swap (or shown again from the background) waits for its pane. */
const CLAIM_MS = 10_000;
/** How long a view whose pane left waits for another pane showing the same address: one pane drawn in place of another
 *  (the one viewer becoming tiles, app/viewer starting) takes it as it is, and the page does not load again. */
const HANDOVER_MS = 500;
const SWEEP_MS = 1_000;

/** Kept for a while with no pane and not in the background yet. */
export function holdView(id: string, ms = CLAIM_MS): void {
  held.set(id, performance.now() + ms);
}
/** Nothing holds it any more: closed now, unless a pane or the background has it. */
export async function letGo(...ids: string[]): Promise<void> {
  for (const id of ids) held.delete(id);
  await closeStrayViews();
}
/** The shell is about to be asked to make this view. */
export function viewMade(id: string): void {
  made.add(id);
  trackView(id, true);
  sweep();
}
/** The shell has it no more. */
export function viewGone(id: string): void {
  made.delete(id);
  held.delete(id);
  trackView(id, false);
}
/** Close one view (run in its queue: inOrder). It stays on the list until the shell has closed it. */
const shellClose = async (id: string) => {
  await invoke("web_embed_close", { id });
  viewGone(id);
};
const closing = new Set<string>();
/** Close every view of this window that nothing live wants. */
export async function closeStrayViews(): Promise<void> {
  await Promise.all(allMade().filter((id) => !wanted(id) && !closing.has(id)).map(async (id) => {
    closing.add(id);
    takeKept(id);
    await inOrder(id, () => shellClose(id)).catch(() => undefined);
    closing.delete(id);
  }));
}
let sweeping: ReturnType<typeof setInterval> | null = null;
function sweep(): void {
  if (sweeping) return;
  sweeping = setInterval(() => {
    if (allMade().length) return void closeStrayViews();
    clearInterval(sweeping!);
    sweeping = null;
  }, SWEEP_MS);
  (sweeping as { unref?: () => void }).unref?.();
}

/** Once per run, before its first view (src/main.tsx runs it at start when the last run left views): the last run's
 *  views are closed, but the ones a core swap kept and the pages in the background (src/webBackground.ts), which wait
 *  for this run to take them. */
let startOver: Promise<unknown> | null = null;
async function closeEarlierViews(): Promise<void> {
  const earlier = allMade();
  const none = viewsToClose() === null && !earlier.some(wanted);
  for (const id of keptViews()) holdView(id);
  // Nothing to keep: every view the shell has in this window goes, on the list or not.
  if (none) await invoke("web_embed_close", {}).then(() => earlier.forEach(viewGone), () => undefined);
  await closeStrayViews();
  sweep();
}
export function ready(): Promise<unknown> {
  if (!startOver) {
    startOver = native() ? closeEarlierViews() : Promise.resolve();
    // The views' downloads go to the vault open (src/webProfile.ts).
    startWebProfile();
  }
  return startOver;
}

/** Just before a core swap's load (src/coreSwap.ts saveSwapState): this window's views on screen are kept for the new
 *  run to adopt (src/inlineWeb.ts SWAP_VIEWS_KEY), by the address they were opened at and the one they show now. */
export async function keepViewsForSwap(): Promise<number> {
  if (!native()) return 0;
  const kept: { id: string; urls: string[] }[] = [];
  const there = new Set(allMade());
  // Pages in the background live on by their own list (src/webBackground.ts restoreBackground).
  for (const [id, url] of owned) {
    if (!there.has(id)) continue;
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
/** A view with no pane showing `url` (kept across a swap, or its pane just left: src/inlineWeb.ts takeSwapView): its id,
 *  taken once; null when none. The pane that takes it claims it when it is on screen (nativeView). */
export function adoptSwapView(url: string): string | null {
  const id = native() ? takeSwapView(url) : null;
  if (id) holdView(id);
  return id;
}
/** Off the list of views waiting for a pane; whether it was there. */
function takeKept(id: string): boolean {
  const list = swapViews();
  const rest = list.filter((v) => v.id !== id);
  if (rest.length === list.length) return false;
  setSwapViews(rest);
  return true;
}

let seq = 0;
export const newId = () => `w${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** The native view `id` kept on its placeholder (src/inlineWeb.ts viewPlacer): made with `open` (web_embed_open, or the
 *  dev variant) at the address `url()` holds when the call runs. `onMoving`: hidden for a drag / resize, and back.
 *  `onOpen`: runs in the view's queue once the shell has it. */
export function nativeView(id: string, url: () => string, open = "web_embed_open", onMoving?: (moving: boolean) => void, onOpen?: () => Promise<unknown>): NativeView {
  let left = false;
  const placer = viewPlacer(id, {
    open: async (b) => {
      if (left) return; // its pane went before the view was made
      owned.set(id, url);
      viewMade(id);
      await invoke(open, { id, url: url(), ...b });
      await onOpen?.().catch(() => undefined);
    },
    place: (b) => invoke("web_embed_place", { id, ...b }),
    close: () => (owned.delete(id), shellClose(id)), // runs in the view's queue already (viewPlacer)
  }, ready, { onMoving });
  const release = (): boolean => {
    if (left) return false;
    left = true;
    placer.reset();
    owned.delete(id);
    return allMade().includes(id);
  };
  return Object.assign(placer, {
    claim() {
      left = false;
      takeKept(id);
      held.delete(id);
      owned.set(id, url);
    },
    leave() {
      if (!release()) return;
      holdView(id, HANDOVER_MS);
      setSwapViews([...swapViews(), { id, urls: [url()] }]);
      // Off the screen at once, unless a pane drawn in this one's place has it by now.
      setTimeout(() => {
        if (swapViews().some((v) => v.id === id)) void inOrder(id, () => invoke("web_embed_place", { id, x: 0, y: 0, width: 1, height: 1, visible: false })).catch(() => undefined);
      }, 0);
      setTimeout(() => void closeStrayViews(), HANDOVER_MS + 10);
    },
    handOver() {
      if (release()) holdView(id);
    },
  });
}
export type NativeView = ViewPlacer & {
  /** The pane is on screen: the view is its own until leave or handOver. */
  claim(): void;
  /** The pane went, whether or not it ever placed the view: closed, unless another pane takes it within HANDOVER_MS. */
  leave(): void;
  /** The view goes to the background as it is (src/webBackground.ts puts it on its list). */
  handOver(): void;
};

/** The page's zoom, the browser's own: its viewport is its view's size over `z`, and it hears of it as a resize, so a page
 *  that lays itself out by script fills its tile (a zoom on its root element is told to no page, and leaves the size
 *  such a page reads as it was: it draws to `z` of the tile). Kept by the view across loads. A shell from before
 *  web_embed_zoom has only the root element's, to be set again after each load. Run in the view's queue (inOrder). */
export async function zoomView(id: string, z: number): Promise<void> {
  try {
    await invoke("web_embed_zoom", { id, factor: z });
  } catch (e) {
    if (!/web_embed_zoom not found/i.test(String(e))) throw e;
    await invoke("web_embed_eval", { id, js: `(document.documentElement.style.zoom = ${JSON.stringify(z === 1 ? "" : String(z))}, "1")` });
  }
}

/** Where the window's logical pixels are, per CSS pixel: the page zoom (devicePixelRatio over the window's scale
 *  factor, read again when the window's scale changes, `rescaled`: another monitor). */
export function useZoom(onChange: (rescaled: boolean) => void): () => number {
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
      cb.current(false);
      const u = await w.onScaleChanged((e) => { scale.current = e.payload.scaleFactor; cb.current(true); });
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
  // A box small enough to fall between the probes: the view would cover it. A menu (a right-click menu, a picker's
  // list), or one that is no menu but holds something to press or type in (data-over-web: the Ready card, Ctrl+K).
  for (const m of document.querySelectorAll('[role="menu"], [role="listbox"], [data-over-web]')) {
    const b = m.getBoundingClientRect();
    if (b.width && b.height && !el.contains(m) && b.left < vis.right && b.right > vis.left && b.top < vis.bottom && b.bottom > vis.top) return hide;
  }
  return { ...nativeBounds(vis, zoom), visible: true };
}
