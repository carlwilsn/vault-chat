// Where a voice is in a file: a thin underline that moves with it (an outline round an area of a PDF's page), the view
// following. Set by the voice itself as it says a file (./speakAloud.ts), or by the agent at a word it says (a Show attached
// to the voice, ./showOnLaptop.ts). Drawn over the text, never in it: the file, the selection and the caret stay as they are.
import type { ViewTarget } from "./viewTarget";

/** The place of `text` in `hay`, letters and digits only (markup, hyphens and white space differ): [start, end) or null.
 *  From `from` on first: a voice moves forwards. */
export function lettersIn(hay: string, text: string, from = 0): [number, number] | null {
  const at: number[] = [];
  const flat = (s: string, keep: boolean) => {
    let out = "";
    for (let i = 0; i < s.length; i++) for (const c of s[i]!.normalize("NFKD").toLowerCase()) if (/[\p{L}\p{N}]/u.test(c)) (out += c), keep && at.push(i);
    return out;
  };
  const h = flat(hay, true);
  const q = flat(text, false);
  if (q.length < 2) return null;
  const start = at.findIndex((x) => x >= from);
  let i = start < 0 ? -1 : h.indexOf(q, start);
  if (i < 0) i = h.indexOf(q);
  return i < 0 ? null : [at[i]!, at[i + q.length - 1]! + 1];
}

/**
 * Mark `t` in the document `root` is in; null: nothing is marked any more. Answers why it could not, or null. It runs in the
 * app and, as its own source text (voiceMarkJs), in the pages the viewer shows: it uses nothing from outside but `find`.
 */
export async function markPlace(root: Element, t: ViewTarget | null, find: typeof lettersIn): Promise<string | null> {
  const d = root.ownerDocument;
  const w = d.defaultView as any;
  const st = (w.__vcVoice ??= { n: 0, last: 0, section: null, away: false, box: null, root: null });
  const mine = ++st.n;
  if (st.root !== root) {
    st.root = root;
    st.last = 0;
    st.section = null;
    // He looks elsewhere himself: the view is his until the voice comes to another page or section.
    for (const e of ["wheel", "touchmove"]) root.addEventListener(e, () => (st.away = true), { passive: true });
  }
  const none = () => {
    w.CSS?.highlights?.delete("vc-voice");
    st.box?.remove();
    st.box = null;
  };
  if (!t) return none(), (st.last = 0), (st.section = null), (st.away = false), null;
  if (!st.look) {
    // (Not a style element: a site may allow none but its own.)
    st.look = new w.CSSStyleSheet();
    st.look.replaceSync("::highlight(vc-voice){text-decoration:underline 2px #5b8def;text-underline-offset:3px}.vc-voice-box{position:absolute;inset:0;pointer-events:none;z-index:5}.vc-voice-box>*{position:absolute;box-sizing:border-box}.vc-voice-area{outline:2px solid #5b8def;outline-offset:3px;border-radius:2px}.vc-voice-line{border-bottom:2px solid #5b8def}");
    d.adoptedStyleSheets = [...d.adoptedStyleSheets, st.look];
  }
  /** Drawn on a page of a PDF, in parts of it, so that it stays right as the page is zoomed. */
  const box = (on: Element, all: { left: number; top: number; width: number; height: number }[], line: boolean) => {
    const p = on.getBoundingClientRect();
    st.box = d.createElement("div");
    st.box.className = "vc-voice-box";
    for (const b of all) {
      const e = st.box.appendChild(d.createElement("div"));
      e.className = line ? "vc-voice-line" : "vc-voice-area";
      Object.assign(e.style, { left: `${((b.left - p.left) / p.width) * 100}%`, top: `${((b.top - p.top) / p.height) * 100}%`, width: `${(b.width / p.width) * 100}%`, height: `${(b.height / p.height) * 100}%` });
    }
    on.appendChild(st.box);
  };
  const page = (): Element | null => (t.page ? root.querySelector(`.pdf-page-wrap[data-page="${t.page}"]`) : t.cell ? root.querySelector(`[data-cell="${t.cell}"]`) : null);
  const areaBox = (el: Element) => {
    const p = el.getBoundingClientRect();
    const [x, y, wide, high] = (t.area ?? [0, 0, 1, 1]) as [number, number, number, number];
    return { left: p.left + x * p.width, top: p.top + y * p.height, width: wide * p.width, height: high * p.height };
  };
  const shown = (e: Element) => e.getClientRects().length > 0;
  /** Its words, as a range over the text that is drawn (a formula is one piece: its source): on the page or cell it names, and
   *  in the area it names there. The same words elsewhere are not the place. */
  const range = (): Range | null => {
    const nodes: { n: Node; from: number }[] = [];
    let hay = "";
    const visit = (n: Node): void => {
      const e = n as Element;
      if (n.nodeType === 1 && /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(e.tagName)) return;
      const math = n.nodeType === 1 && e.classList.contains("katex");
      if (n.nodeType !== 3 && !math) return n.childNodes.forEach(visit);
      nodes.push({ n, from: hay.length });
      hay += math ? (e.querySelector("annotation")?.textContent ?? "") : (n as Text).data;
    };
    visit(root);
    const node = (x: number) => nodes.filter((y) => y.from <= x).pop()!;
    const over = ([from, to]: [number, number]): Range => {
      const r = d.createRange();
      const a = node(from);
      const b = node(to - 1);
      if (a.n.nodeType === 3) r.setStart(a.n, from - a.from);
      else r.setStartBefore(a.n);
      if (b.n.nodeType === 3) r.setEnd(b.n, to - b.from);
      else r.setEndAfter(b.n);
      return r;
    };
    const pg = page();
    const inPage = nodes.filter((x) => pg?.contains(x.n));
    const lo = inPage[0]?.from ?? 0;
    const last = inPage[inPage.length - 1];
    const hi = last ? last.from + last.n.textContent!.length : pg ? 0 : hay.length;
    const there = (g: [number, number]) => {
      if (g[1] <= lo || g[0] >= hi) return false;
      if (!pg || !t.area) return true;
      const r = over(g).getBoundingClientRect();
      const a = areaBox(pg);
      const mid = r.top + r.height / 2;
      return mid >= a.top - r.height && mid <= a.top + a.height + r.height && r.left < a.left + a.width && r.left + r.width > a.left;
    };
    let got: [number, number] | null = null;
    let first = -1;
    for (let from = st.last >= lo && st.last < hi ? st.last : lo; !got; ) {
      const g = find(hay, t.text!, from);
      // (It begins again from the top: all of them seen.)
      if (!g || g[0] === first) break;
      if (first < 0) first = g[0];
      if (there(g)) got = g;
      from = g[0] + 1;
    }
    // A sentence that runs over onto the next page: the part on this one.
    if (pg && !t.area)
      for (let k = t.text!.lastIndexOf(" "); k > 24 && !got; k = t.text!.lastIndexOf(" ", k - 1)) {
        const part = find(hay.slice(lo, hi), t.text!.slice(0, k));
        if (part && hi - (lo + part[1]) < 60) got = [part[0] + lo, part[1] + lo];
      }
    if (!got) return null;
    st.next = got[0];
    return over(got);
  };
  let at: { getBoundingClientRect(): DOMRect; el: Element } | null = null;
  let why = "";
  // A page being drawn, or turned to at this very word: a moment for it.
  for (let i = 0; i < 20 && !at; i++) {
    if (i) await new Promise((r) => setTimeout(r, 80));
    if (st.n !== mine) return null;
    const r = t.text ? range() : null;
    // Its words are not in the area it names (handwriting, a drawing): the area.
    if (t.text && (r || !t.area || (i < 10 && !page()?.textContent))) {
      const el = r && (r.startContainer.nodeType === 3 ? r.startContainer.parentElement! : (r.startContainer as Element));
      if (r && el && shown(el)) at = { getBoundingClientRect: () => r.getBoundingClientRect(), el };
      else why = r ? "those words are on a part of the page that is not shown" : "those words are not in it";
      if (r && el && at) {
        none();
        st.last = st.next;
        // A PDF's text lies unseen over its picture: a line of its own under each line of the words.
        const pg = el.closest(".pdf-page-wrap");
        if (pg) box(pg, [...r.getClientRects()], true);
        else if (w.CSS?.highlights && w.Highlight) w.CSS.highlights.set("vc-voice", new w.Highlight(r));
      }
    } else {
      const el = page();
      why = "it has no such page or cell";
      if (el) {
        none();
        if (t.area || t.cell) {
          box(el, [areaBox(el)], false);
        }
        const it: Element = st.box?.firstElementChild ?? el;
        at = { getBoundingClientRect: () => it.getBoundingClientRect(), el: it };
      }
    }
  }
  if (!at) return none(), why;
  const el = at.el;
  const heads = [...root.querySelectorAll("h1,h2,h3,h4,h5,h6")];
  const section = (el.closest(".pdf-page-wrap")?.getAttribute("data-page") ?? el.closest("[data-cell]")?.getAttribute("data-cell")) ?? heads.filter((h) => h.contains(el) || h.compareDocumentPosition(el) & 4).length;
  if (section !== st.section) st.away = false;
  st.section = section;
  if (st.away) return null;
  let sc: Element | null = root;
  while (sc && !(sc.scrollHeight > sc.clientHeight + 1 && /auto|scroll/.test(w.getComputedStyle(sc).overflowY))) sc = sc.parentElement;
  const view = sc && sc !== d.documentElement && sc !== d.body ? sc.getBoundingClientRect() : { top: 0, height: w.innerHeight };
  const b = at.getBoundingClientRect();
  const whole = !t.text && !t.area && !t.cell;
  const top = b.top - view.top;
  if (whole ? Math.abs(top) < view.height * 0.4 : top >= view.height * 0.06 && top + Math.min(b.height, view.height * 0.6) <= view.height * 0.92) return null;
  (sc && sc !== d.documentElement && sc !== d.body ? sc : w).scrollBy({ top: whole ? top - 8 : top - view.height * 0.3, behavior: Math.abs(top) > view.height * 2 ? "instant" : "smooth" });
  return null;
}

/** markPlace as text, for a page: `(target) => Promise<why | null>`. */
export const voiceMarkJs = (): string => `(function(t){return (${markPlace.toString()})(document.documentElement,t,${lettersIn.toString()})})`;

// ---------------------------------------------------------------- the open viewers

type Marker = (t: ViewTarget | null) => Promise<string | null> | string | null;
const viewers = new Map<string, Set<Marker>>();
const key = (p: string) => p.replace(/\\/g, "/").toLowerCase();
/** A viewer of `path` marks through `m`; returns the undo. */
export function marksIn(path: string, m: Marker): () => void {
  const set = viewers.get(key(path)) ?? new Set();
  viewers.set(key(path), set.add(m));
  return () => void (set.delete(m), !set.size && viewers.get(key(path)) === set && viewers.delete(key(path)));
}
/** Its viewer has nothing drawn yet. */
export const NOT_YET = "it is not on screen";
let marked: string | null = null;
/** A web page marks through the script that drives it (./webDrive.ts). */
export const markBy = (drive: (op: { op: "voice"; t?: ViewTarget | null; asked?: true }) => Promise<Record<string, unknown>>): Marker => async (t) => {
  // (He may have left the page: its view is gone.)
  const ask = (op: Parameters<typeof drive>[0]) => drive(op).catch((e: unknown): Record<string, unknown> => ({ error: e instanceof Error ? e.message : String(e) }));
  let a = await ask({ op: "voice", t });
  for (let i = 0; i < 20 && !a.done && !a.error; i++) (await new Promise((r) => setTimeout(r, 100)), (a = await ask({ op: "voice", asked: true })));
  return typeof (a.error ?? a.why) === "string" ? String(a.error ?? a.why) : null;
};
/** The voice is at `t` in the file (null: nowhere). Why nothing is marked, or null. `opening`: its viewer is still to come. */
export async function voiceAt(path: string | null, t: ViewTarget | null = null, opening = false): Promise<string | null> {
  const all = (p: string | null) => [...((p && viewers.get(key(p))) || [])];
  if (marked && marked !== path) for (const m of all(marked)) void m(null);
  marked = t ? path : null;
  let got = await Promise.all(all(path).map((m) => m(t)));
  for (let i = 0; opening && i < 50 && marked === path && got.every((x) => x === NOT_YET); i++) {
    await new Promise((r) => setTimeout(r, 100));
    got = await Promise.all(all(path).map((m) => m(t)));
  }
  return got.length ? (got.includes(null) ? null : got[0]!) : t ? "it is not open in the viewer" : null;
}
