import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { pdfjs } from "./pdfjsSetup";
import { FileText, ZoomIn, ZoomOut, BoxSelect, X } from "lucide-react";
import { cn } from "./lib/utils";
import { InlineEditPrompt, type InlineEditRequest } from "./InlineEditPrompt";
import { useStore } from "./store";
import { cropsRegions, type Cropper } from "./regionCapture";
import { readShownBytes } from "./liveReload";
import { reportScroll } from "./scrollTarget";
import { decodeTarget, landPdf, type ViewTarget } from "./viewTarget";
import { lettersIn, markPlace, marksIn, NOT_YET } from "./voiceMark";
import { edge, isPicture, lookZoom, SMALL } from "./pdfFrame";
import { pinchStep, registerZoom, setZoomOf, zoomMoved } from "./plugins/viewer/zoom";
import { TileHeadActions, useFileTile } from "./TileTitle";


const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;
const BASE_RENDER_SCALE = 1.5;
// Cap on how much the rasterizer scales up with zoom. Beyond this, CSS
// zoom takes over and the bitmap is upscaled (mild blur), but memory
// stays bounded — at MAX_ZOOM × BASE_RENDER_SCALE × fitScale a long doc
// would otherwise eat several GB of canvas memory.
const RENDER_SCALE_CAP = 3;
// Cap on one page's bitmap (device pixels, 4096²): a page fitted to a wide pane, zoomed and on a hi-DPI screen asked
// for 4200×5400 (91 MB, twice over while it becomes a static bitmap); past this the bitmap is upscaled a little.
const MAX_PAGE_PIXELS = 4096 * 4096;
/** The pane's width the pages fit (the scroller's box less its padding and the pages' margin; no scrollbar in it). */
const fitWidthOf = (scroller: HTMLElement) => scroller.getBoundingClientRect().width - 64;
/** Too far to scroll to: every page between would be drawn on the way. */
const farOff = (el: Element, view: Element | null): boolean => {
  const v = view?.getBoundingClientRect();
  return !!v && Math.abs(el.getBoundingClientRect().top - v.top) > v.height * 2;
};
/** The scale at which a page fits `w`. A narrow pane keeps a letter page at 0.8 (its text stays readable, he scrolls
 *  sideways); a wider page (a slide, its print larger) comes down to that same width on screen. */
const fitTo = (w: number, page: number) => Math.max(Math.min(0.8, 490 / page), w / page);

/** The height of most of the letters in `spans`, as they are on screen; null: there are none. */
function typicalHeight(spans: HTMLElement[]): number | null {
  const all = spans.map((e) => ({ h: Math.min(e.getBoundingClientRect().height, e.getBoundingClientRect().width * 3), n: e.textContent!.trim().length })).sort((a, b) => a.h - b.h);
  let left = all.reduce((n, x) => n + x.n, 0) / 2;
  return all.find((x) => (left -= x.n) <= 0)?.h ?? null;
}
/** The pieces of a page's text that hold `text`, and the part of the page (`p`) they take. */
function spokenArea(spans: HTMLElement[], text: string, p: DOMRect): { spans: HTMLElement[]; area: number[] } | null {
  let hay = "";
  const from = spans.map((e) => ((at) => ((hay += `${e.textContent} `), at))(hay.length));
  const got = lettersIn(hay, text);
  const on = got ? spans.filter((e, i) => from[i]! < got[1] && from[i]! + e.textContent!.length > got[0]) : [];
  if (!on.length) return null;
  const r = on.map((e) => e.getBoundingClientRect());
  const [l, t, rt, b] = [Math.min(...r.map((x) => x.left)), Math.min(...r.map((x) => x.top)), Math.max(...r.map((x) => x.right)), Math.max(...r.map((x) => x.bottom))];
  return { spans: on, area: [(l - p.left) / p.width, (t - p.top) / p.height, (rt - l) / p.width, (b - t) / p.height] };
}

/** A page pdf.js finished drawing into `work`, as a canvas holding a static bitmap (its "bitmaprenderer" context):
 *  same size, still a canvas (drawImage / toDataURL / the marquee read it as before), but never re-copied by the
 *  compositor. `work` is freed. Without createImageBitmap or bitmaprenderer, `work` itself. */
export async function showStatic(work: HTMLCanvasElement): Promise<HTMLCanvasElement> {
  try {
    const bitmap = await createImageBitmap(work);
    const shown = document.createElement("canvas");
    shown.width = work.width;
    shown.height = work.height;
    const ctx = shown.getContext("bitmaprenderer");
    if (!ctx) {
      bitmap.close();
      return work;
    }
    ctx.transferFromImageBitmap(bitmap);
    work.width = work.height = 0;
    return shown;
  } catch {
    return work;
  }
}

/** Sampled FNV-1a over a file's bytes (64 KiB spread across it): with the path and length, the text cache's key. */
function quickHash(data: Uint8Array): string {
  let h = 0x811c9dc5;
  const step = Math.max(1, Math.floor(data.length / 65536));
  for (let i = 0; i < data.length; i += step) h = Math.imul(h ^ data[i]!, 0x01000193);
  return (h >>> 0).toString(16);
}

const TEXT_CACHE_DOCS = 4;
const textCache = new Map<string, string[]>();
const yieldToInput = () =>
  new Promise<void>((r) =>
    typeof requestIdleCallback === "function" ? requestIdleCallback(() => r(), { timeout: 200 }) : setTimeout(r, 0),
  );

/** Every page's plain text (index = page - 1), a few pages per task, yielding between them; cached per file
 *  (the last TEXT_CACHE_DOCS). Null when `stop()` says the view went away first. */
async function pageTexts(
  key: string,
  pages: Array<{ getTextContent: () => Promise<{ items: Array<{ str?: string }> }> }>,
  stop: () => boolean,
): Promise<string[] | null> {
  const hit = textCache.get(key);
  if (hit) {
    textCache.delete(key);
    textCache.set(key, hit);
    return hit;
  }
  const out: string[] = new Array(pages.length).fill("");
  const BATCH = 4;
  for (let i = 0; i < pages.length; i += BATCH) {
    if (stop()) return null;
    await Promise.all(
      pages.slice(i, i + BATCH).map(async (page, k) => {
        try {
          const tc = await page.getTextContent();
          out[i + k] = tc.items.map((it) => (typeof it.str === "string" ? it.str : "")).join(" ");
        } catch {
          /* ignore */
        }
      }),
    );
    await yieldToInput();
  }
  if (stop()) return null;
  textCache.set(key, out);
  while (textCache.size > TEXT_CACHE_DOCS) textCache.delete(textCache.keys().next().value!);
  return out;
}

function clampZoom(z: number) {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
}

export function PdfView({
  path,
  relPath,
  paneId,
  extraToolbar,
  rev = 0,
}: {
  path: string;
  relPath?: string;
  paneId?: string | null;
  /** Bumped when the file changed on disk (liveReload.ts): re-read it, keeping scroll and zoom. */
  rev?: number;
  // Optional cluster of buttons inserted into the right-side toolbar
  // immediately before the marquee toggle. TexView uses this slot to
  // render its source/preview toggle so .tex preview has one bar (not
  // two) and stays visually identical to a plain PDF.
  extraToolbar?: React.ReactNode;
}) {
  // the file tile showing this PDF (its toolbar is then the tile's handle).
  const tile = useFileTile(paneId ?? undefined);
  /** The file its tile has open: a .tex's own, whose compiled PDF is `path`. */
  const fileHere = () => {
    const s = useStore.getState();
    return (paneId ? s.panes.find((p) => p.id === paneId)?.file : s.currentFile) ?? path;
  };
  const closePane = useStore((s) => s.closePane);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Per-page plain-text dump of the PDF (index = page-1). Used to build
  // the structured page-keyed ask-mode context when the user marquees a
  // region — the canvas-overlap page (`bestPage`) tells us which entry
  // is "current," and adjacent entries become PREV/NEXT context. Keeping
  // pages separate (vs. one joined string) avoids the old indexOf-based
  // anchor lookup, which could land on the wrong section of the doc and
  // feed the model context for a different theorem entirely.
  const pageTextsRef = useRef<string[]>([]);
  const [pages, setPages] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [zoom, setZoom] = useState(1);
  // The agent's zoom (app/viewer's zoom action, src/plugins/viewer/zoom.ts) sets the same zoom as the toolbar.
  const zoomNowRef = useRef(1);
  zoomNowRef.current = zoom;
  useEffect(() => registerZoom(path, { get: () => zoomNowRef.current, set: (z) => setZoom(clampZoom(z)), min: MIN_ZOOM, max: MAX_ZOOM }), [path]);
  useEffect(() => zoomMoved(), [zoom]);
  // A pinch (a wheel with ctrlKey) zooms about the fingers: the page's point under them stays there.
  const pinchAt = useRef<{ x: number; y: number; u: number; v: number } | null>(null);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const r = hostRef.current!.getBoundingClientRect();
      const z = zoomNowRef.current;
      pinchAt.current = { x: e.clientX, y: e.clientY, u: (e.clientX - r.left) / z, v: (e.clientY - r.top) / z };
      setZoom((was) => clampZoom(was * pinchStep(e)));
    };
    scroller.addEventListener("wheel", onWheel, { passive: false });
    return () => scroller.removeEventListener("wheel", onWheel);
  }, []);
  useLayoutEffect(() => {
    const p = pinchAt.current;
    pinchAt.current = null;
    if (!p) return;
    const r = hostRef.current!.getBoundingClientRect();
    scrollRef.current!.scrollBy(r.left + p.u * zoom - p.x, r.top + p.v * zoom - p.y);
  }, [zoom]);
  const [inlineAsk, setInlineAsk] = useState<InlineEditRequest | null>(null);
  const [marqueeOn, setMarqueeOn] = useState(false);
  // Current drag state for the marquee rectangle. Stored as client-space
  // pixels. Null when no drag is active.
  const [marquee, setMarquee] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);
  const marqueeStartRef = useRef<{ x: number; y: number } | null>(null);
  // Refs that let the zoom-change effect (below) call into the
  // rendering machinery built inside the main `[path]`-scoped useEffect
  // without re-running its setup. zoomRef tracks the current zoom so
  // renderPage can read it at render time without going stale.
  const zoomRef = useRef(1);
  // Every drawn page is out of date (zoom, pane width or screen density changed): redrawn in place, the old pixels
  // stretched over the page until its new ones are there.
  const invalidateRef = useRef<(() => void) | null>(null);
  const syncWindowRef = useRef<(() => void) | null>(null);

  // Ctrl+M fires a `vc-marquee-toggle` window event from the top-level
  // keydown handler; each marquee-capable viewer listens and flips its
  // local state.
  useEffect(() => {
    const onToggle = () => setMarqueeOn((v) => !v);
    window.addEventListener("vc-marquee-toggle", onToggle);
    return () => window.removeEventListener("vc-marquee-toggle", onToggle);
  }, []);

  // Watch for a pending scroll request (e.g. "open anchor" from the
  // Notes panel). Gated on !loading so the page wrappers are in the
  // DOM with their final heights — otherwise scrollIntoView lands on
  // a position that shifts as later wrappers append. Targets the
  // pdf-page-wrap (always present after load, even before the canvas
  // for that page has rendered under virtualization) rather than the
  // canvas itself.
  const pendingScrollAnchor = useStore((s) => s.pendingScrollAnchor);
  const clearScrollAnchor = useStore((s) => s.clearScrollAnchor);
  useEffect(() => {
    if (loading) return;
    if (!pendingScrollAnchor) return;
    if (pendingScrollAnchor.path !== path) return;
    const anchor = pendingScrollAnchor.anchor;
    clearScrollAnchor();
    const name = path.split(/[\\/]/).pop() ?? path;
    const t = decodeTarget(anchor);
    void (async () => {
      // A phrase: the first page whose text holds it (a heading, a term). The text is read just after load.
      if (t.page === undefined && !(t.query && /^(?:page\s*=?\s*)?\d+$|page=\d+/i.test(t.query.trim())))
        for (let i = 0; i < 200 && !pageTextsRef.current.length; i++) await new Promise((r) => setTimeout(r, 100));
      const r = landPdf(t, pages, pageTextsRef.current, path);
      if ("error" in r) {
        reportScroll(path, r.error);
        return;
      }
      await new Promise((res) => requestAnimationFrame(res));
      const wrap = hostRef.current?.querySelector<HTMLDivElement>(`.pdf-page-wrap[data-page="${r.page}"]`);
      await drawnRef.current?.(r.page);
      wrap?.scrollIntoView({ behavior: farOff(wrap, scrollRef.current) ? "instant" : "smooth", block: "start" });
      reportScroll(path, wrap ? r.said : `Error: page ${r.page} of ${name} is not on screen; try again in a moment.`);
    })();
  }, [pendingScrollAnchor, path, loading, clearScrollAnchor, pages]);

  /** The page a voice speaks of stands in the view whole and alone, or closer (./pdfFrame.ts). `from`: his own zoom before, his
   *  again afterwards; `at`: where the view was put, to tell his own scroll from ours. */
  const framed = useRef<{ t: ViewTarget; page: number; from: number; to: number; close: boolean; at: { top: number; left: number; h: number } | null } | null>(null);
  const settled = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  /** The pages around it are seen again (he looks elsewhere himself). */
  const reveal = () => hostRef.current?.classList.remove("pdf-alone");
  /** No page is framed any more: his zoom again (unless he changed it), at the same place. */
  const release = async () => {
    const f = framed.current, view = scrollRef.current, host = hostRef.current;
    framed.current = null;
    if (!f || !view || !host) return;
    const wrap = host.querySelector<HTMLElement>(`.pdf-page-wrap[data-page="${f.page}"]`);
    const v = view.getBoundingClientRect(), mid = v.top + view.clientHeight / 2;
    const p = wrap?.getBoundingClientRect();
    const part = p ? (mid - p.top) / p.height : 0;
    reveal();
    host.style.paddingBlock = "";
    if (Math.abs(f.to - zoomNowRef.current) < 0.001 && f.from !== f.to) setZoom(f.from), await settled();
    const q = wrap?.getBoundingClientRect();
    if (q && !framed.current) view.scrollBy({ top: q.top + part * q.height - mid, behavior: "instant" });
  };
  const awayNow = (page: number) => ((v) => !!v?.away && v.root === hostRef.current && v.section === String(page))((window as any).__vcVoice);
  /** Whether the view is set for `t`: then nothing else moves it. */
  const frame = async (t: ViewTarget, wrap: HTMLElement): Promise<boolean> => {
    const view = scrollRef.current, host = hostRef.current;
    // He looks elsewhere on this page himself: the view is his (./voiceMark.ts).
    if (!view || !host || awayNow(t.page!)) return !!framed.current;
    const now = zoomNowRef.current;
    const p = wrap.getBoundingClientRect();
    const page = { w: p.width / now, h: p.height / now };
    const size = { w: view.clientWidth, h: view.clientHeight };
    const spans = [...wrap.querySelectorAll<HTMLElement>(".pdf-text-layer span")].filter((e) => e.textContent?.trim());
    const words = t.text ? spokenArea(spans, t.text, p) : null;
    const area = t.area ?? words?.area ?? null;
    const was = framed.current;
    const mine = !!was && was.page === t.page && Math.abs(was.to - now) < 0.001;
    // A part was brought to fill the view: so it stays while the voice is in that part.
    const a = mine && !t.fill && was.t.fill ? was.t.area : null;
    if (a && (area ? area[0]! >= a[0]! - 0.02 && area[1]! >= a[1]! - 0.02 && area[0]! + area[2]! <= a[0]! + a[2]! + 0.02 && area[1]! + area[3]! <= a[1]! + a[3]! + 0.02 : !!t.text)) return true;
    if (!t.fill && !isPicture({ page, view: size, chars: spans.reduce((n, e) => n + e.textContent!.trim().length, 0) })) {
      await release();
      return false;
    }
    const near = words?.spans ?? (t.area ? spans.filter((e) => ((r) => (r.left + r.width / 2 - p.left) / p.width >= t.area![0]! && (r.left + r.width / 2 - p.left) / p.width <= t.area![0]! + t.area![2]! && (r.top + r.height / 2 - p.top) / p.height >= t.area![1]! && (r.top + r.height / 2 - p.top) / p.height <= t.area![1]! + t.area![3]!)(e.getBoundingClientRect())) : []);
    const letters = typicalHeight(near);
    let { zoom, close } = lookZoom({ page, view: size, chars: 0, area, letters: letters === null ? null : letters / now, fill: t.fill });
    zoom = clampZoom(zoom);
    // Closer already, and this is in view and can be read: it stays still.
    const v = view.getBoundingClientRect();
    if (mine && was.close && close && !t.fill && area && p.left + area[0]! * p.width >= v.left && p.left + (area[0]! + area[2]!) * p.width <= v.left + size.w && p.top + area[1]! * p.height >= v.top && p.top + (area[1]! + area[3]!) * p.height <= v.top + size.h && letters! >= SMALL) return true;
    const f: NonNullable<typeof framed.current> = { t, page: t.page!, from: was && Math.abs(was.to - now) < 0.001 ? was.from : now, to: zoom, close, at: null };
    framed.current = f;
    host.querySelector(".pdf-on")?.classList.remove("pdf-on");
    wrap.classList.add("pdf-on");
    host.classList.add("pdf-alone");
    // Room for the first and the last page to stand in the middle too.
    host.style.paddingBlock = `${size.h / zoom}px`;
    if (Math.abs(zoom - now) > 0.001) setZoom(zoom);
    await settled();
    if (framed.current !== f) return true;
    const q = wrap.getBoundingClientRect();
    const [x, y, w, h] = (area && close ? area : [0, 0, 1, 1]) as [number, number, number, number];
    const top = edge(q.height, size.h, y * q.height, (y + h) * q.height), left = edge(q.width, size.w, x * q.width, (x + w) * q.width);
    view.scrollBy({ top: q.top - v.top - top, left: q.left - v.left - left, behavior: mine && Math.abs(zoom - now) < 0.001 ? "smooth" : "instant" });
    if (mine && Math.abs(zoom - now) < 0.001) await new Promise((r) => setTimeout(r, 500));
    f.at = { top: view.scrollTop, left: view.scrollLeft, h: view.clientHeight };
    return true;
  };
  // When he last had a hand on the wheel, a key or the pointer (Infinity: it is down).
  const hand = useRef(0);
  useEffect(() => {
    const now = () => void (hand.current = Date.now()), held = () => void (hand.current = Infinity);
    const on: [string, () => void][] = [["wheel", now], ["touchmove", now], ["keydown", now], ["pointerup", now], ["pointercancel", now], ["pointerdown", held]];
    for (const [e, f] of on) window.addEventListener(e, f, { capture: true, passive: true });
    return () => on.forEach(([e, f]) => window.removeEventListener(e, f, { capture: true }));
  }, []);
  // He scrolls or zooms while a page is framed: the view is his, with the pages around it. Moved by anything else (pages above
  // it that got their size, the tile's own): it is framed again.
  const moved = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const taken = () => {
    const f = framed.current, view = scrollRef.current;
    clearTimeout(moved.current);
    if (!f?.at || !view) return;
    if (Math.abs(f.to - zoomNowRef.current) < 0.001 && Math.abs(view.scrollTop - f.at.top) < 30 && Math.abs(view.scrollLeft - f.at.left) < 30) return;
    if (Date.now() - hand.current > 1000) return void (moved.current = setTimeout(() => framed.current === f && reframe.current(), 150));
    const voice = (window as any).__vcVoice;
    if (voice?.root === hostRef.current && voice.section === String(f.page)) voice.away = true;
    reveal();
  };
  useEffect(taken, [zoom]);
  /** The pane has another size: what is spoken of is shown and marked again, as it is now. */
  const marked = useRef<{ t: ViewTarget; mark: (t: ViewTarget) => unknown } | null>(null);
  const reframe = useRef(() => {});
  reframe.current = () => {
    if (framed.current) framed.current.at = null;
    if (marked.current) marked.current.mark(marked.current.t);
  };
  // Where a voice is in it: its page first (its text is there only once it is drawn), then the words.
  useEffect(() => (loading || !path ? undefined : marksIn(path, async function mark(t) {
    const host = hostRef.current;
    if (!host) return NOT_YET;
    marked.current = t && { t, mark };
    if (t?.text && !t.page) {
      const at = landPdf(t, pages, pageTextsRef.current, path);
      if ("error" in at) return at.error;
      marked.current = { t: (t = { ...t, page: at.page }), mark };
    }
    const wrap = t?.page && host.querySelector<HTMLElement>(`.pdf-page-wrap[data-page="${t.page}"]`);
    // Its page is drawn before the view and the mark go there; the mark leaves the words before at once.
    if (t?.page && wrap && !wrap.querySelector(".pdf-text-layer")?.firstChild) {
      for (const b of host.querySelectorAll(".vc-voice-box")) b.remove();
      if (!(await drawnRef.current?.(t.page))) return null;
    }
    const still = t?.page && wrap ? await frame(t, wrap) : (await release(), false);
    const why = await markPlace(host, t, lettersIn, still);
    // Those words are not found on the page he was told of: the page is turned to all the same.
    if (why && t?.text && wrap) await markPlace(host, { page: t.page }, lettersIn, still);
    return why;
  })), [path, loading, pages]);

  /** Draws that page (its words too) before any other; false: another was asked for meanwhile, or the file is gone. */
  const drawnRef = useRef<((page: number) => Promise<boolean>) | null>(null);
  const loadedPathRef = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const host = hostRef.current;
    if (!host) return;
    // The same file again (it changed on disk): come back to where Carl was.
    const reload = loadedPathRef.current === path;
    loadedPathRef.current = path;
    const keepScroll = reload ? scrollRef.current?.scrollTop ?? 0 : 0;
    host.innerHTML = "";
    pageTextsRef.current = [];
    setLoading(true);
    setError(null);
    setPages(0);
    if (!reload) setZoom(1);

    // Virtualized rendering: build empty page wrappers up front so the
    // scroll height is correct, then lazily render canvas + text-layer
    // for pages near the viewport via IntersectionObserver. Pages that
    // scroll far away get torn down to free GPU/RAM. Without this, a
    // 350-page book would render every canvas at startup (~6 GB on
    // hi-DPI screens) and lock the UI for tens of seconds.
    type PageProxy = {
      getViewport: (opts: { scale: number }) => { width: number; height: number };
      render: (opts: {
        canvas: HTMLCanvasElement;
        viewport: { width: number; height: number };
        transform: [number, number, number, number, number, number];
      }) => { promise: Promise<void>; cancel(): void };
      getTextContent: () => Promise<{ items: Array<{ str?: string; hasEOL?: boolean }> }>;
      cleanup: () => void;
    };
    type PageState = {
      page: PageProxy;
      fitScale: number;
      displayViewport: { width: number; height: number };
      renderViewport: { width: number; height: number };
      rendered: boolean;
      /** Its words are there too. */
      worded: boolean;
      renderTask: { promise: Promise<void>; cancel(): void } | null;
    };

    let doc: { destroy: () => void; numPages: number; getPage(n: number): Promise<PageProxy> } | null = null;
    const wrappers: HTMLDivElement[] = [];
    const pageStates: PageState[] = [];
    let resizeObserver: ResizeObserver | null = null;
    let syncRaf = 0;
    let stopSync: (() => void) | null = null;
    let scheduleSync = () => {};
    // Bumped when every drawn page went out of date: a render started before finishes into nothing and draws again.
    let gen = 0;
    const failures: number[] = [];
    // The page something turns to next (drawnRef): drawn before it is on screen.
    let wanted = -1;
    let asked = 0;

    const renderPage = async (idx: number) => {
      if (cancelled) return;
      const state = pageStates[idx];
      const wrap = wrappers[idx];
      if (!state || !wrap || state.rendered || state.renderTask) return;

      // Re-rasterize at current zoom (capped) so canvas pixels stay
      // sharp instead of getting CSS-stretched. The `style.{width,
      // height}` keeps the layout box at the unzoomed display
      // dimensions — CSS zoom on the host wrapper still owns visual
      // scaling, but now the pixels behind it match the zoom level.
      const myGen = gen;
      const z = Math.min(zoomRef.current, RENDER_SCALE_CAP);
      const dpr = window.devicePixelRatio || 1;
      let scale = state.fitScale * BASE_RENDER_SCALE * z;
      const unit = state.page.getViewport({ scale: 1 });
      const area = unit.width * unit.height * scale * scale * dpr * dpr;
      if (area > MAX_PAGE_PIXELS) scale *= Math.sqrt(MAX_PAGE_PIXELS / area);
      const renderViewport = state.page.getViewport({ scale });
      state.renderViewport = renderViewport;

      // pdf.js draws into a detached canvas: its 2D context is CPU-backed (willReadFrequently, no HWA), and a CPU
      // canvas on screen is copied into a new compositor resource on every frame the app paints, so a big PDF beside
      // the composer made each keystroke pay for its page canvases (Carl: 67 ms a key next to a 617-page book).
      // The finished pixels go on screen as a static bitmap (bitmaprenderer), which the compositor uploads once.
      const work = document.createElement("canvas");
      work.width = Math.floor(renderViewport.width * dpr);
      work.height = Math.floor(renderViewport.height * dpr);

      const transform: [number, number, number, number, number, number] =
        dpr === 1 ? [1, 0, 0, 1, 0, 0] : [dpr, 0, 0, dpr, 0, 0];
      const task = state.page.render({
        canvas: work,
        viewport: renderViewport,
        transform,
      });
      state.renderTask = task;
      try {
        await task.promise;
      } catch {
        work.width = work.height = 0;
        // Torn down mid-render (tearDownPage took the task first): nothing to do. Otherwise the render failed (a
        // canvas the webview could not allocate mid-resize, a worker hiccup): try again shortly, a few times, instead
        // of leaving the page blank until the next scroll.
        if (state.renderTask !== task) return;
        state.renderTask = null;
        const n = (failures[idx] = (failures[idx] ?? 0) + 1);
        if (!cancelled && n <= 4) setTimeout(() => scheduleSync(), 250 * n);
        return;
      }
      if (cancelled || state.renderTask !== task) {
        work.width = work.height = 0;
        if (state.renderTask === task) state.renderTask = null;
        return;
      }
      if (myGen !== gen) {
        // Zoom, pane width or density moved while it drew: draw again at the new ones.
        work.width = work.height = 0;
        state.renderTask = null;
        scheduleSync();
        return;
      }
      const canvas = await showStatic(work);
      if (cancelled || state.renderTask !== task) {
        state.renderTask = state.renderTask === task ? null : state.renderTask;
        return;
      }
      state.renderTask = null;
      if (myGen !== gen) {
        canvas.width = canvas.height = 0;
        scheduleSync();
        return;
      }
      failures[idx] = 0;
      // The page's box (pageWrap) has its size; the bitmap fills it, so pixels drawn for an older size stretch over
      // the page until the new ones replace them (no blank flash on a window resize or a zoom).
      canvas.style.width = "100%";
      canvas.style.height = "100%";
      canvas.style.display = "block";
      canvas.className = "pdf-page shadow-md rounded";
      canvas.dataset.page = String(idx + 1);

      const textLayerDiv = document.createElement("div");
      textLayerDiv.className = "pdf-text-layer";
      textLayerDiv.style.setProperty("--scale-factor", String(state.fitScale));
      // The older drawing (if any) goes in the same step the new one comes in.
      wrap.replaceChildren(canvas, textLayerDiv, ...wrap.querySelectorAll(".vc-voice-box"));
      state.rendered = true;
      state.worded = false;
      // The next one (syncWindow: what he sees comes first).
      scheduleSync();

      const textContent = await state.page.getTextContent();
      if (cancelled || textLayerDiv.parentNode !== wrap) return;
      // Laid out off the page: each of its words is measured, and in the page each measuring had all of the app styled again
      // (a paper opened beside a long chat held it still for seconds).
      const words = textLayerDiv.cloneNode() as HTMLDivElement;

      const TL = (pdfjs as unknown as {
        TextLayer?: new (o: {
          textContentSource: typeof textContent;
          container: HTMLElement;
          viewport: typeof state.displayViewport;
        }) => { render: () => Promise<void> };
      }).TextLayer;
      if (TL) {
        const layer = new TL({
          textContentSource: textContent,
          container: words,
          viewport: state.displayViewport,
        });
        try {
          await layer.render();
        } catch {
          /* layer cancelled — ignore */
        }
      } else {
        const legacy = (pdfjs as unknown as {
          renderTextLayer?: (o: {
            textContentSource: typeof textContent;
            container: HTMLElement;
            viewport: typeof state.displayViewport;
          }) => { promise: Promise<void> };
        }).renderTextLayer;
        if (legacy) {
          try {
            await legacy({
              textContentSource: textContent,
              container: words,
              viewport: state.displayViewport,
            }).promise;
          } catch {
            /* ignore */
          }
        }
      }
      if (textLayerDiv.parentNode === wrap) textLayerDiv.replaceWith(words), (state.worded = true);
      // The page was put away and is drawn anew while the voice is on it.
      const voice = marked.current;
      if (state.worded && voice?.t.page === idx + 1 && !wrap.querySelector(".vc-voice-box")) voice.mark(voice.t);
    };

    const tearDownPage = (idx: number) => {
      const state = pageStates[idx];
      const wrap = wrappers[idx];
      if (!state || !wrap || (!state.rendered && !state.renderTask && !wrap.firstChild)) return;
      if (state.renderTask) {
        try {
          state.renderTask.cancel();
        } catch {
          /* ignore */
        }
        state.renderTask = null;
      }
      wrap.innerHTML = "";
      try {
        state.page.cleanup();
      } catch {
        /* ignore */
      }
      state.rendered = state.worded = false;
    };

    (async () => {
      try {
        // The box's copy while it is ahead of the disk (a live edit), else the file.
        const data = (await readShownBytes(path)).slice();
        if (cancelled) return;
        const cacheKey = `${path}\u0000${data.length}\u0000${quickHash(data)}`;
        doc = (await pdfjs.getDocument({ data }).promise) as unknown as typeof doc;
        if (cancelled) {
          doc!.destroy();
          return;
        }
        setPages(doc!.numPages);

        const scroller0 = scrollRef.current;
        let fittedWidth = scroller0 ? fitWidthOf(scroller0) : host.clientWidth - 32;
        let drawnDpr = window.devicePixelRatio || 1;

        // Fetch all PageProxy in parallel — pdf.js queues internally,
        // and parallel `getPage` is dramatically faster than serial.
        const proxies: PageProxy[] = await Promise.all(
          Array.from({ length: doc!.numPages }, (_, i) => doc!.getPage(i + 1)),
        );
        if (cancelled) {
          doc!.destroy();
          return;
        }

        // Build empty wrappers at correct dimensions so the document
        // has its true scroll height immediately.
        for (let i = 0; i < proxies.length; i++) {
          const page = proxies[i];
          const unscaled = page.getViewport({ scale: 1 });
          const fitScale = fitTo(fittedWidth, unscaled.width);
          const displayViewport = page.getViewport({ scale: fitScale });
          const renderViewport = page.getViewport({
            scale: fitScale * BASE_RENDER_SCALE,
          });

          const pageWrap = document.createElement("div");
          pageWrap.className = "pdf-page-wrap";
          pageWrap.style.position = "relative";
          pageWrap.style.width = `${displayViewport.width}px`;
          pageWrap.style.height = `${displayViewport.height}px`;
          pageWrap.dataset.page = String(i + 1);

          // Centred by auto margins, not justify-content: a page wider than the pane (zoomed in, a window snapped to
          // half the screen) overflows to the right and scrolls; centred by justify-content its left part was cut
          // off where no scrollbar reaches.
          pageWrap.style.margin = "0 auto";
          pageWrap.style.flexShrink = "0";
          const outerWrap = document.createElement("div");
          outerWrap.className = "flex";
          outerWrap.appendChild(pageWrap);
          host.appendChild(outerWrap);

          wrappers.push(pageWrap);
          pageStates.push({
            page,
            fitScale,
            displayViewport,
            renderViewport,
            rendered: false,
            worded: false,
            renderTask: null,
          });
        }
        // Surface the rendering machinery so the zoom-change effect
        // can re-rasterize visible pages without re-running this
        // whole `[path]`-scoped setup.

        // Background: pull all pages' text content for ask-mode context and phrase targets. A few pages at a
        // time with the main thread handed back in between (each page's text is decoded on the main thread: all
        // 617 of a book at once were seconds of work queued in front of every key), and kept per file so a reload
        // or a reopen does not read it again. Marquee captures still work for visible pages even if this hasn't
        // completed yet — `textInRect` reads from the live text-layer DOM, not from `pageTextsRef`.
        void (async () => {
          const allText = await pageTexts(cacheKey, proxies, () => cancelled);
          if (!allText) return;
          if (!cancelled) {
            pageTextsRef.current = allText;
            // Publish initial viewport so follow-along voice mode has
            // page 1's content right after the doc loads, before the
            // user has scrolled.
            const total = allText.length;
            if (total > 0) {
              const PAGE_CAP = 4000;
              const text = allText[0] ?? "";
              const trunc =
                text.length > PAGE_CAP ? text.slice(0, PAGE_CAP) + "\n[...]" : text;
              useStore.getState().setViewport({
                path,
                page: 1,
                totalPages: total,
                pageText: trunc,
              });
            }
          }
        })();

        const scroller = scrollRef.current;
        if (!scroller || cancelled) {
          if (cancelled) doc!.destroy();
          return;
        }

        // Which pages have pixels, from the scroll position (no IntersectionObserver: one on every page wrapper of
        // a 617-page book, twice, was re-measured on every frame the app drew, a key in the composer included).
        // Render zone: 1200px above + below the view. Keep-alive zone: 5000px; rendered pages outside it are torn
        // down to free canvas memory. Hysteresis between the two means small scrolls don't churn.
        const RENDER_MARGIN = 1200;
        const KEEP_MARGIN = 5000;
        const syncWindow = () => {
          syncRaf = 0;
          if (cancelled || !wrappers.length) return;
          const sr = scroller.getBoundingClientRect();
          if (sr.height <= 0 || sr.width <= 0) return;
          // First page whose bottom reaches the render zone (pages are in document order).
          let lo = 0;
          let hi = wrappers.length;
          const top = sr.top - RENDER_MARGIN;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (wrappers[mid]!.getBoundingClientRect().bottom < top) lo = mid + 1;
            else hi = mid;
          }
          // The page something is about to turn to, then what he sees, then what is around it, nearest first and one at
          // a time: all at once they held each other up, and a page he was taken to stayed empty for 3-4 s (2027-01-01).
          const todo = (i: number) => !!pageStates[i] && !pageStates[i]!.rendered && (failures[i] ?? 0) <= 4;
          const zone: { i: number; off: number }[] = [];
          for (let i = lo; i < wrappers.length; i++) {
            const r = wrappers[i]!.getBoundingClientRect();
            if (r.top > sr.bottom + RENDER_MARGIN) break;
            zone.push({ i, off: Math.max(0, sr.top - r.bottom, r.top - sr.bottom) });
          }
          for (let i = 0; i < pageStates.length; i++) {
            const st = pageStates[i]!;
            if (!st.renderTask || i === wanted || zone.some((z) => z.i === i)) continue;
            const task = st.renderTask;
            st.renderTask = null;
            task.cancel();
          }
          const seen = zone.filter((z) => z.off === 0 && todo(z.i));
          if (todo(wanted)) void renderPage(wanted);
          else if (seen.length) for (const z of seen) void renderPage(z.i);
          else {
            const next = zone.filter((z) => todo(z.i)).sort((a, b) => a.off - b.off)[0];
            if (next) void renderPage(next.i);
          }
          for (let i = 0; i < pageStates.length; i++) {
            if (i === wanted || (!pageStates[i]!.rendered && !wrappers[i]!.firstChild)) continue;
            const r = wrappers[i]!.getBoundingClientRect();
            if (r.bottom < sr.top - KEEP_MARGIN || r.top > sr.bottom + KEEP_MARGIN) tearDownPage(i);
          }
        };
        scheduleSync = () => {
          if (!syncRaf && !cancelled) syncRaf = requestAnimationFrame(syncWindow);
        };
        const invalidate = () => {
          gen++;
          // (Turned to by now: no longer before what he sees.)
          if (pageStates[wanted]?.worded) wanted = -1;
          for (const st of pageStates) st.rendered = false;
          scheduleSync();
        };
        invalidateRef.current = invalidate;
        drawnRef.current = async (n) => {
          const mine = ++asked;
          wanted = n - 1;
          scheduleSync();
          const ready = () => !pageStates[n - 1] || pageStates[n - 1]!.worded || (failures[n - 1] ?? 0) > 4;
          for (const end = Date.now() + 8000; !cancelled && asked === mine && !ready() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 30));
          return !cancelled && asked === mine;
        };

        // The window resized (Snap to half the screen and back, maximize / restore, a split, the docked chat moved) or
        // moved to a screen of another density: pages fit the pane's new width (zoom 1 = fit the pane) and are drawn
        // again at the new size and density, once it has settled. Scrolled to the same place in the document.
        let refitTimer: ReturnType<typeof setTimeout> | null = null;
        const refit = () => {
          refitTimer = null;
          if (cancelled || !wrappers.length) return;
          const r = scroller.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return; // hidden or minimized: fit when it is back
          const w = fitWidthOf(scroller);
          const dprNow = window.devicePixelRatio || 1;
          const widthMoved = w > 0 && Math.abs(w - fittedWidth) >= 2;
          // (Only its height: what was framed in it is so again.)
          if (!widthMoved && dprNow === drawnDpr) return void (framed.current?.at && Math.abs(framed.current.at.h - scroller.clientHeight) > 2 && reframe.current());
          drawnDpr = dprNow;
          if (widthMoved) {
            const at = scroller.scrollHeight > 0 ? scroller.scrollTop / scroller.scrollHeight : 0;
            fittedWidth = w;
            for (let i = 0; i < pageStates.length; i++) {
              const st = pageStates[i]!;
              const unscaled = st.page.getViewport({ scale: 1 });
              st.fitScale = fitTo(w, unscaled.width);
              st.displayViewport = st.page.getViewport({ scale: st.fitScale });
              wrappers[i]!.style.width = `${st.displayViewport.width}px`;
              wrappers[i]!.style.height = `${st.displayViewport.height}px`;
            }
            scroller.scrollTop = at * scroller.scrollHeight;
          }
          invalidate();
          reframe.current();
        };
        const scheduleRefit = () => {
          if (refitTimer) clearTimeout(refitTimer);
          if (!cancelled) refitTimer = setTimeout(refit, 150);
        };
        const onResize = () => {
          scheduleSync();
          scheduleRefit();
        };
        // Back from hidden (minimized, another virtual desktop): check the pages near the view are drawn.
        const onVisible = () => {
          if (document.visibilityState === "visible") onResize();
        };
        let dprQuery: MediaQueryList | null = null;
        const onDpr = () => {
          watchDpr();
          onResize();
        };
        const watchDpr = () => {
          dprQuery?.removeEventListener("change", onDpr);
          dprQuery = typeof window.matchMedia === "function" ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`) : null;
          dprQuery?.addEventListener("change", onDpr);
        };
        watchDpr();
        scroller.addEventListener("scroll", scheduleSync, { passive: true });
        resizeObserver = new ResizeObserver(onResize);
        resizeObserver.observe(scroller);
        resizeObserver.observe(host);
        window.addEventListener("resize", onResize);
        document.addEventListener("visibilitychange", onVisible);
        stopSync = () => {
          scroller.removeEventListener("scroll", scheduleSync);
          window.removeEventListener("resize", onResize);
          document.removeEventListener("visibilitychange", onVisible);
          dprQuery?.removeEventListener("change", onDpr);
          if (refitTimer) clearTimeout(refitTimer);
          if (syncRaf) cancelAnimationFrame(syncRaf);
        };
        syncWindowRef.current = scheduleSync;
        scheduleSync();

        if (keepScroll) scroller.scrollTop = keepScroll;
        setLoading(false);
      } catch (e) {
        if (!cancelled) {
          setError((e as Error).message);
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      stopSync?.();
      syncWindowRef.current = null;
      for (const state of pageStates) {
        if (state.renderTask) {
          try {
            state.renderTask.cancel();
          } catch {
            /* ignore */
          }
        }
        try {
          state.page.cleanup();
        } catch {
          /* ignore */
        }
      }
      invalidateRef.current = null;
      drawnRef.current = null;
      if (doc) doc.destroy();
    };
  }, [path, rev]);

  // Re-rasterize visible pages when zoom changes so canvas pixels
  // stay sharp instead of getting CSS-stretched by the host wrapper's
  // `style={{ zoom }}`. Debounced so dragging the zoom controls
  // doesn't kick off a render storm — the heavy work fires only when
  // the user has settled on a value for ~150ms. Beyond
  // RENDER_SCALE_CAP, renderPage clamps the rasterization scale and
  // CSS zoom does the rest with mild bilinear blur.
  useEffect(() => {
    if (zoomRef.current === zoom) return; // pages are drawn at this zoom already
    zoomRef.current = zoom;
    const timer = setTimeout(() => {
      // Redrawn in place (and zooming out brings more pages into view).
      invalidateRef.current?.();
    }, 150);
    return () => clearTimeout(timer);
  }, [zoom]);

  // Capture the pixels in the given client-space rectangle by compositing
  // the overlapping canvases into a new canvas. Returns a PNG data URL
  // or null if nothing overlapped. Crosses page boundaries if the box
  // does — each canvas is clipped + drawn at its relative offset.
  const imageOfRect = (clientRect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }): string | null => {
    const host = hostRef.current;
    if (!host) return null;
    const canvases = host.querySelectorAll<HTMLCanvasElement>("canvas.pdf-page");
    const width = clientRect.right - clientRect.left;
    const height = clientRect.bottom - clientRect.top;
    if (width < 4 || height < 4) return null;

    // Output canvas at device-pixel resolution for crispness.
    const dpr = window.devicePixelRatio || 1;
    const out = document.createElement("canvas");
    out.width = Math.floor(width * dpr);
    out.height = Math.floor(height * dpr);
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, out.width, out.height);

    let drewSomething = false;
    for (const canvas of canvases) {
      const cr = canvas.getBoundingClientRect();
      // Overlap rect in client space.
      const ix1 = Math.max(cr.left, clientRect.left);
      const iy1 = Math.max(cr.top, clientRect.top);
      const ix2 = Math.min(cr.right, clientRect.right);
      const iy2 = Math.min(cr.bottom, clientRect.bottom);
      if (ix2 <= ix1 || iy2 <= iy1) continue;

      // Map client-space sub-rect to canvas-internal pixel space.
      const scaleX = canvas.width / cr.width;
      const scaleY = canvas.height / cr.height;
      const sx = (ix1 - cr.left) * scaleX;
      const sy = (iy1 - cr.top) * scaleY;
      const sw = (ix2 - ix1) * scaleX;
      const sh = (iy2 - iy1) * scaleY;

      // Destination rect in the output canvas (device pixels).
      const dx = (ix1 - clientRect.left) * dpr;
      const dy = (iy1 - clientRect.top) * dpr;
      const dw = (ix2 - ix1) * dpr;
      const dh = (iy2 - iy1) * dpr;

      ctx.drawImage(canvas, sx, sy, sw, sh, dx, dy, dw, dh);
      drewSomething = true;
    }

    if (!drewSomething) return null;
    try {
      return out.toDataURL("image/png");
    } catch {
      return null;
    }
  };

  // The page a rect lands on: the one it covers most of.
  const pageOfRect = (rect: { left: number; top: number; right: number; bottom: number }): string | null => {
    let best: string | null = null;
    let bestArea = 0;
    for (const c of hostRef.current?.querySelectorAll<HTMLCanvasElement>("canvas.pdf-page[data-page]") ?? []) {
      const cr = c.getBoundingClientRect();
      const ix = Math.max(0, Math.min(cr.right, rect.right) - Math.max(cr.left, rect.left));
      const iy = Math.max(0, Math.min(cr.bottom, rect.bottom) - Math.max(cr.top, rect.top));
      if (ix * iy > bestArea) {
        bestArea = ix * iy;
        best = c.dataset.page ?? null;
      }
    }
    return best;
  };

  // A Ctrl+K box's Capture dragged over this PDF.
  const cropRef = useRef<Cropper>(() => null);
  cropRef.current = (rect) => {
    const image = imageOfRect(rect);
    const page = pageOfRect(rect);
    return image ? { imageDataUrl: image, sourcePath: path, sourceAnchor: page ? `page=${page}` : null } : null;
  };
  useEffect(() => cropsRegions(() => scrollRef.current, (r) => cropRef.current(r)), []);

  // Extract all text whose client rect intersects the given rect from
  // the text layer spans currently in the DOM. Preserves reading order
  // via pdf.js's left-to-right, top-to-bottom span layout. We also
  // insert a newline when we cross from one span's bottom to the next
  // span's top (rough paragraph boundary) — good enough for ask context.
  const textInRect = (clientRect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }): string => {
    const host = hostRef.current;
    if (!host) return "";
    const spans = host.querySelectorAll<HTMLElement>(".pdf-text-layer span");
    let out = "";
    let prevBottom: number | null = null;
    for (const s of spans) {
      const r = s.getBoundingClientRect();
      const intersects =
        r.left < clientRect.right &&
        r.right > clientRect.left &&
        r.top < clientRect.bottom &&
        r.bottom > clientRect.top;
      if (!intersects) continue;
      const txt = s.textContent ?? "";
      if (!txt) continue;
      if (prevBottom !== null && r.top > prevBottom + 2) out += "\n";
      else if (out && !out.endsWith(" ") && !out.endsWith("\n")) out += " ";
      out += txt;
      prevBottom = r.bottom;
    }
    return out.trim();
  };

  // Marquee drag — attached to the scroll container when marqueeOn is
  // true. On release, hit-test the text layer, compute context slices
  // around the captured text, and open the ask popover automatically.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !marqueeOn) return;

    // Track the last known pointer position from move events. If a fast
    // drag flings the cursor outside the window right before release,
    // the pointerup event can arrive with stale/clamped coordinates —
    // so we prefer the most recent pointermove position as the end.
    let lastMove: { x: number; y: number } | null = null;
    let capturedPointerId: number | null = null;

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      if (loading) return;
      const target = e.target as HTMLElement;
      if (!scroller.contains(target)) return;
      e.preventDefault();
      marqueeStartRef.current = { x: e.clientX, y: e.clientY };
      lastMove = { x: e.clientX, y: e.clientY };
      setMarquee({ x1: e.clientX, y1: e.clientY, x2: e.clientX, y2: e.clientY });
      // Pointer capture — guarantees we keep receiving move/up events
      // on `scroller` even if the cursor flies off the window during a
      // fast drag.
      try {
        scroller.setPointerCapture(e.pointerId);
        capturedPointerId = e.pointerId;
      } catch {
        // Older platforms without pointer capture — fall back to the
        // window-level listeners below.
      }
    };

    const onMove = (e: PointerEvent) => {
      if (!marqueeStartRef.current) return;
      lastMove = { x: e.clientX, y: e.clientY };
      setMarquee({
        x1: marqueeStartRef.current.x,
        y1: marqueeStartRef.current.y,
        x2: e.clientX,
        y2: e.clientY,
      });
    };

    const onUp = (e: PointerEvent) => {
      const start = marqueeStartRef.current;
      marqueeStartRef.current = null;
      if (capturedPointerId !== null) {
        try {
          scroller.releasePointerCapture(capturedPointerId);
        } catch {
          /* already released */
        }
        capturedPointerId = null;
      }
      if (!start) return;
      // Prefer the last pointermove position — pointerup sometimes
      // fires with older/stale coords on fast flings.
      const endX = lastMove?.x ?? e.clientX;
      const endY = lastMove?.y ?? e.clientY;
      lastMove = null;
      const rect = {
        left: Math.min(start.x, endX),
        top: Math.min(start.y, endY),
        right: Math.max(start.x, endX),
        bottom: Math.max(start.y, endY),
      };
      setMarquee(null);

      // Ignore tiny boxes (treat as a stray click). Fast small drags can
      // legitimately be a handful of pixels, so keep this lenient.
      if (rect.right - rect.left < 3 || rect.bottom - rect.top < 3) return;

      const captured = textInRect(rect);
      const image = imageOfRect(rect);
      // Need either text or an image to be useful.
      if (!captured && !image) return;
      // What he marked is where he points: the shared context (app/context selection) and the agent's "you" layer
      // ("current selection") have it, so "what's this?" on a call answers about it (the live-agency bench, V5).
      if (captured && captured.trim()) useStore.getState().setEditorSelection({ path: fileHere(), text: captured, lineStart: 0, lineEnd: 0 });

      setMarqueeOn(false);
      // Drag direction — popover opens on the side the mouse ended.
      // Treat a pure-vertical or pure-horizontal drag as +1 on the
      // missing axis so the popover still picks a consistent side.
      const dirX = endX === start.x ? 1 : Math.sign(endX - start.x);
      const dirY = endY === start.y ? 1 : Math.sign(endY - start.y);
      const bestPage = pageOfRect(rect);
      const sourceAnchor = bestPage ? `page=${bestPage}` : null;

      // Page-keyed context: instead of the (buggy) indexOf-based slice
      // of a joined full-text string, use the canvas-overlap page as
      // ground truth. PREV/NEXT come from adjacent entries in
      // `pageTextsRef`. before/after still get filled (so the
      // chat-transplant hidden preamble has something), and pdfContext
      // carries the structured form for the ask agent to reason from.
      const PAGE_CHAR_CAP = 3000;
      const cap = (s: string) =>
        s.length > PAGE_CHAR_CAP ? s.slice(0, PAGE_CHAR_CAP) + "…" : s;
      const pageTexts = pageTextsRef.current;
      const pageIdx = bestPage ? Number(bestPage) - 1 : -1;
      const currentPageText =
        pageIdx >= 0 && pageIdx < pageTexts.length ? pageTexts[pageIdx] ?? "" : "";
      const prevPageText =
        pageIdx > 0 ? pageTexts[pageIdx - 1] ?? "" : "";
      const nextPageText =
        pageIdx >= 0 && pageIdx + 1 < pageTexts.length ? pageTexts[pageIdx + 1] ?? "" : "";
      const before = prevPageText ? cap(prevPageText) : "";
      const after = nextPageText ? cap(nextPageText) : "";
      const pdfContext =
        pageIdx >= 0
          ? {
              pageNum: pageIdx + 1,
              totalPages: pageTexts.length || pages,
              fileName: path.split("/").pop() ?? path,
              currentPageText: cap(currentPageText),
              prevPageText: prevPageText ? cap(prevPageText) : null,
              nextPageText: nextPageText ? cap(nextPageText) : null,
            }
          : undefined;
      // Marquee output is owned by whichever popup it feeds (chat
      // capture, edit-prompt, note, or a fresh inline-ask). Don't
      // stash in the global lastCapture — Ctrl+N is supposed to be
      // vault-context-only and shouldn't pick up popup leftovers.
      const store = useStore.getState();
      if (store.voiceCapturePending && image) {
        store.setVoiceLastCapture({
          imageDataUrl: image,
          sourcePath: path,
          sourceAnchor: sourceAnchor,
        });
        store.setVoiceCapturePending(false);
        return;
      }
      if (store.chatPaneCapturePending && image) {
        store.setChatPaneLastCapture({
          imageDataUrl: image,
          sourcePath: path,
          sourceAnchor: sourceAnchor,
        });
        store.setChatPaneCapturePending(false);
        return;
      }
      if (store.noteCapturePending) {
        const stashed = store.noteComposer;
        const prev = stashed.initialAnchors ?? [];
        const hasPrimary = prev.some((a) => a.primary);
        const appendImage = (a: typeof prev[number]) => {
          const existing =
            a.images && a.images.length > 0
              ? a.images
              : a.image_data_url
                ? [a.image_data_url]
                : [];
          const next = image ? [...existing, image] : existing;
          return {
            ...a,
            image_data_url: next[0] ?? null,
            images: next,
            source_anchor: a.source_anchor ?? sourceAnchor ?? null,
          };
        };
        const updated = prev.length > 0
          ? prev.map((a) => (a.primary ? appendImage(a) : a))
          : [];
        const anchors = hasPrimary
          ? updated
          : [
              ...updated,
              {
                source_path: path,
                source_kind: "pdf" as const,
                source_anchor: sourceAnchor,
                image_data_url: image ?? null,
                images: image ? [image] : [],
                source_selection: captured || null,
                primary: true,
              },
            ];
        store.openNoteComposer({
          initialDraft: stashed.initialDraft,
          initialAnchors: anchors,
          initialTurns: stashed.initialTurns,
        });
        store.setNoteCapturePending(false);
        return;
      }
      setInlineAsk({
        anchor: {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          dirX,
          dirY,
        },
        selection: captured,
        before,
        after,
        language: "pdf",
        imageDataUrl: image ?? undefined,
        sourceAnchor: sourceAnchor ?? undefined,
        pdfContext,
      });
    };

    const onKeyEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        marqueeStartRef.current = null;
        setMarquee(null);
        setMarqueeOn(false);
        // Cancel any pending capture reservations so the next
        // marquee, wherever it's launched from, isn't claimed by a
        // destination the user already gave up on.
        const s = useStore.getState();
        s.setChatPaneCapturePending(false);
        s.setEditPromptCapturePending(false);
        s.setNoteCapturePending(false);
        s.setVoiceCapturePending(false);
      }
    };

    scroller.addEventListener("pointerdown", onDown);
    scroller.addEventListener("pointermove", onMove);
    scroller.addEventListener("pointerup", onUp);
    scroller.addEventListener("pointercancel", onUp);
    window.addEventListener("keydown", onKeyEsc);
    return () => {
      scroller.removeEventListener("pointerdown", onDown);
      scroller.removeEventListener("pointermove", onMove);
      scroller.removeEventListener("pointerup", onUp);
      scroller.removeEventListener("pointercancel", onUp);
      window.removeEventListener("keydown", onKeyEsc);
    };
  }, [marqueeOn, loading]);

  // Throttled scroll → publishes the most-visible page (and its
  // extracted text) into the store as the active viewport, so voice
  // mode follow-along sends the page the user is actually reading.
  // rAF coalesces bursty scroll events; one update per frame max.
  const scrollPublishRaf = useRef<number | null>(null);
  const onScroll = () => {
    taken();
    if (scrollPublishRaf.current !== null) return;
    scrollPublishRaf.current = requestAnimationFrame(() => {
      scrollPublishRaf.current = null;
      const scroller = scrollRef.current;
      const host = hostRef.current;
      if (!scroller || !host) return;
      const sRect = scroller.getBoundingClientRect();
      const center = sRect.top + sRect.height / 2;
      const canvases = host.querySelectorAll<HTMLCanvasElement>(
        "canvas.pdf-page[data-page]",
      );
      let bestPage: number | null = null;
      let bestDist = Infinity;
      for (const c of canvases) {
        const r = c.getBoundingClientRect();
        const pageCenter = r.top + r.height / 2;
        const dist = Math.abs(pageCenter - center);
        if (dist < bestDist) {
          bestDist = dist;
          const p = c.dataset.page;
          if (p) bestPage = parseInt(p, 10);
        }
      }
      if (bestPage === null) return;
      const texts = pageTextsRef.current;
      const total = texts.length || pages;
      const text = texts[bestPage - 1] ?? "";
      const PAGE_CAP = 4000;
      const trunc =
        text.length > PAGE_CAP ? text.slice(0, PAGE_CAP) + "\n[...]" : text;
      useStore.getState().setViewport({
        path,
        page: bestPage,
        totalPages: total,
        pageText: trunc,
      });
    });
  };

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-muted/20">
      {/* in a tile this toolbar is the tile's handle (src/TileTitle.tsx): its buttons at the left,
          the path and page count centred, zoom / close at the right end on hover only. */}
      <div data-tile-head={tile ? "" : undefined} className="sticky top-0 z-10 bg-muted/80 backdrop-blur border-b border-border/60 px-6 py-2 flex items-center gap-3 text-[11px] text-muted-foreground shrink-0">
        <div data-el="tile-head-name" className={cn("flex items-center gap-3 min-w-0", tile ? "order-2 flex-1 justify-center" : "contents")}>
          {relPath && (
            <span className="font-mono truncate select-none">{relPath}</span>
          )}
          {pages > 0 && (
            <span className="font-mono shrink-0 select-none">{pages} page{pages === 1 ? "" : "s"}</span>
          )}
        </div>
        <div className={cn("flex items-center gap-1", tile ? "order-1 shrink-0 -ml-1.5" : "ml-auto")}>
          {extraToolbar}
          <button data-offer="app/viewer.capture"
            onClick={() => {
              if (loading) return;
              setMarqueeOn((v) => !v);
            }}
            className={cn(
              "h-6 w-6 flex items-center justify-center rounded hover:bg-accent/60 text-muted-foreground hover:text-foreground mr-1",
              marqueeOn && "bg-primary/20 text-foreground",
            )}
            title={
              marqueeOn
                ? "Marquee ask: drag a box over text (Esc to cancel)"
                : "Marquee ask: click, then drag a box over text to ask about it"
            }
          >
            <BoxSelect className="h-3 w-3" />
          </button>
          <button data-offer="app/viewer.zoom"
            onClick={() => {
              if (loading) return;
              setZoomOf(path, "out");
            }}
            className="h-6 w-6 flex items-center justify-center rounded hover:bg-accent/60 text-muted-foreground hover:text-foreground"
            title="Zoom out"
          >
            <ZoomOut className="h-3 w-3" />
          </button>
          <button data-offer="app/viewer.zoom"
            onClick={() => {
              if (loading) return;
              setZoomOf(path, "reset");
            }}
            className="h-6 min-w-[48px] px-2 flex items-center justify-center rounded hover:bg-accent/60 text-muted-foreground hover:text-foreground font-mono text-[10.5px]"
            title="Reset zoom"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button data-offer="app/viewer.zoom"
            onClick={() => {
              if (loading) return;
              setZoomOf(path, "in");
            }}
            className="h-6 w-6 flex items-center justify-center rounded hover:bg-accent/60 text-muted-foreground hover:text-foreground"
            title="Zoom in"
          >
            <ZoomIn className="h-3 w-3" />
          </button>
          {paneId && !tile && (
            <button data-offer="app/viewer.closePane"
              onClick={(e) => {
                e.stopPropagation();
                closePane(paneId);
              }}
              className="h-6 w-6 flex items-center justify-center rounded hover:bg-accent/60 text-muted-foreground hover:text-foreground ml-1"
              title="Close pane"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        {tile && <TileHeadActions right={8} />}
      </div>
      {error && (
        <div className="p-8 text-destructive text-sm font-mono flex items-center gap-2">
          <FileText className="h-4 w-4" /> Failed to load PDF: {error}
        </div>
      )}
      {loading && !error && (
        <div className="p-8 text-muted-foreground text-sm">Loading PDF…</div>
      )}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        data-look-scroll
        className={cn(
          "flex-1 overflow-auto p-4 relative",
          marqueeOn && "cursor-crosshair select-none",
        )}
      >
        <div
          ref={hostRef}
          className="space-y-4"
          style={{ zoom }}
        />
        {marqueeOn && (
          <div className="pointer-events-none absolute top-2 left-1/2 -translate-x-1/2 z-20 rounded-full bg-card border border-border shadow px-3 py-1 text-[10.5px] text-muted-foreground">
            drag a box over text · Esc to cancel
          </div>
        )}
      </div>
      {marquee && (
        <div
          className="pointer-events-none fixed z-40 border border-primary/80 bg-primary/15 rounded-sm"
          style={{
            left: Math.min(marquee.x1, marquee.x2),
            top: Math.min(marquee.y1, marquee.y2),
            width: Math.abs(marquee.x2 - marquee.x1),
            height: Math.abs(marquee.y2 - marquee.y1),
          }}
        />
      )}
      {inlineAsk && (
        <InlineEditPrompt
          request={inlineAsk}
          file={fileHere()}
          onCancel={() => setInlineAsk(null)}
        />
      )}
    </div>
  );
}
