// Where a voice is in a file: an underline that moves with it (an outline round an area of a PDF's page, or a cell), the view
// following. As thick as the thing is large, in one of two colours: whichever can be told from what is behind it (markTools). Set by the voice itself as it says a file (./speakAloud.ts), or by the agent at a word it says (a Show attached
// to the voice, ./showOnLaptop.ts). Drawn over the text, never in it: the file, the selection and the caret stay as they are.
import type { ViewTarget } from "./viewTarget";

/** The place of `text` in `hay`, found by its letters and digits (markup, hyphens and white space differ), with the brackets, quotes
 *  and full stops at its ends that are there too: [start, end) or null.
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
  if (i < 0) return null;
  const ends = /^([^\p{L}\p{N}]*).*?([^\p{L}\p{N}]*)$/su.exec(text)!;
  const plain = (c: string) => c.replace(/[\u2018\u2019]/, "'").replace(/[\u201c\u201d]/, '"');
  const on = (x: number, step: 1 | -1, more: string[]): number => {
    for (const c of more) {
      let y = x + step;
      while (hay[y] === " ") y += step;
      if (c.trim() && hay[y] !== undefined && plain(hay[y]!) === plain(c)) x = y;
    }
    return x;
  };
  return [on(at[i]!, -1, [...ends[1]!].reverse()), on(at[i + q.length - 1]!, 1, [...ends[2]!]) + 1];
}

/** How a mark is drawn, in every kind of file. Like markPlace it also runs as its own source text: nothing from outside. */
export function markTools() {
  /** The two colours there are: for what is light behind, for what is dark. Neither is near a link's or a slide's blue. */
  const INK = { dark: "#b0006d", light: "#ffd24a" };
  /** Less contrast than this along a tenth of it, and it gets a fine edge of the other colour. */
  const LEAST = 3;
  const lum = (r: number, g: number, b: number): number => {
    const f = (c: number) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ofInk = (h: string) => lum(parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16));
  const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  type Tone = { ink: "dark" | "light"; edge: boolean; /** of the worst tenth */ contrast: number };
  /** The colour for what is behind it (the luminance of places along it). */
  const tone = (behind: number[]): Tone => {
    const worst = (ink: string) => behind.map((x) => contrast(x, ofInk(ink))).sort((a, b) => a - b)[Math.floor(behind.length / 10)] ?? 21;
    const d = worst(INK.dark), l = worst(INK.light);
    return { ink: d >= l ? "dark" : "light", edge: Math.max(d, l) < LEAST, contrast: Math.max(d, l) };
  };
  const clamp = (lo: number, x: number, hi: number) => Math.max(lo, Math.min(hi, x));
  /** An underline's weight under letters `h` high; an outline's round something w by h (on screen). */
  const line = (h: number) => clamp(1.5, h * 0.08, 3);
  const outline = (w: number, h: number) => clamp(2, Math.sqrt(w * h) * 0.012, 3);

  let dot: CanvasRenderingContext2D | null = null;
  const pixels = (d: Document, from: CanvasImageSource, x: number, y: number, w: number, h: number, tw: number, th: number): Uint8ClampedArray | null => {
    try {
      const c = d.createElement("canvas");
      c.width = tw;
      c.height = th;
      const g = c.getContext("2d", { willReadFrequently: true })!;
      g.drawImage(from, x, y, w, h, 0, 0, tw, th);
      return g.getImageData(0, 0, tw, th).data;
    } catch {
      return null; // another site's picture
    }
  };
  const lums = (p: Uint8ClampedArray): number[] => {
    const out: number[] = [];
    for (let i = 0; i < p.length; i += 4) out.push(lum(p[i]!, p[i + 1]!, p[i + 2]!));
    return out;
  };
  const rgba = (d: Document, css: string): [number, number, number, number] => {
    const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(css);
    if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    if (!dot) ((dot = d.createElement("canvas").getContext("2d", { willReadFrequently: true })!).canvas.width = 1), (dot.canvas.height = 1);
    dot.clearRect(0, 0, 1, 1);
    dot.fillStyle = css;
    dot.fillRect(0, 0, 1, 1);
    const p = dot.getImageData(0, 0, 1, 1).data;
    return [p[0]!, p[1]!, p[2]!, p[3]! / 255];
  };
  /** What is behind the points, on a page of elements: their colours, a picture's pixels. Where that cannot be known (a gradient,
   *  another site's picture, nothing at all) it is what the words there can be read on. */
  const behind = (el: Element, points: [number, number][]): number[] => {
    const d = el.ownerDocument, w = d.defaultView!;
    const up: Element[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) up.push(e);
    const ink = rgba(d, w.getComputedStyle(el).color);
    const guess = lum(ink[0], ink[1], ink[2]) > 0.3 ? [0.02, 0.15] : [0.9, 0.6];
    return points.flatMap(([x, y]) => {
      const here = d.elementsFromPoint(x, y);
      // (Not scrolled into view yet: what of it lies there, the innermost first.)
      const under = () => [...[...el.querySelectorAll("*")].filter((e) => ((r) => x >= r.left && x < r.right && y >= r.top && y < r.bottom)(e.getBoundingClientRect())).reverse(), ...up];
      const stack = here.some((e) => el.contains(e) || e.contains(el)) ? here : under();
      const on: [number, number, number, number][] = [];
      const over = (base: [number, number, number]): number => {
        for (const c of on.reverse()) base = base.map((b, i) => b * (1 - c[3]) + c[i]! * c[3]) as [number, number, number];
        return lum(base[0], base[1], base[2]);
      };
      for (const e of stack) {
        if (/^(IMG|CANVAS|VIDEO)$/.test(e.tagName)) {
          const r = e.getBoundingClientRect(), i = e as HTMLImageElement & HTMLCanvasElement & HTMLVideoElement;
          const W = i.naturalWidth || i.videoWidth || i.width, H = i.naturalHeight || i.videoHeight || i.height;
          const p = pixels(d, i, ((x - r.left) / r.width) * W - 2, ((y - r.top) / r.height) * H - 2, 4, 4, 1, 1);
          if (!p) return guess;
          if (p[3]! > 250) return [over([p[0]!, p[1]!, p[2]!])];
          // (A picture one sees through: what it stands on, its own background first.)
          if (p[3]! > 0) on.push([p[0]!, p[1]!, p[2]!, p[3]! / 255]);
        }
        const s = w.getComputedStyle(e);
        if (s.backgroundImage !== "none" && e !== el) return guess;
        const c = rgba(d, /^(rect|path|circle|ellipse|polygon)$/.test(e.tagName) ? (/^rgb/.test(s.fill) ? s.fill : "transparent") : s.backgroundColor);
        if (c[3] >= 0.99) return [over([c[0], c[1], c[2]])];
        if (c[3] > 0) on.push(c);
      }
      return guess;
    });
  };
  /** `a` (parts of the picture) as far as what is drawn there goes: a side that cuts through something moves out to the gap next to
   *  it, one in a gap moves in to what is there. Nothing plain behind it (a photo): as it is. */
  const hug = (d: Document, from: HTMLCanvasElement, a: [number, number, number, number]): [number, number, number, number] => {
    const W = 800, H = Math.round((W * from.height) / from.width);
    const px = pixels(d, from, 0, 0, from.width, from.height, W, H);
    if (!px) return a;
    let [l, t, r, b] = [a[0] * W, a[1] * H, (a[0] + a[2]) * W, (a[1] + a[3]) * H].map(Math.round) as [number, number, number, number];
    const wide = r - l, high = b - t;
    if (wide < 4 || high < 4) return a;
    const count = new Map<number, number>();
    const code = (i: number) => ((px[i]! >> 4) << 8) | ((px[i + 1]! >> 4) << 4) | (px[i + 2]! >> 4);
    let n = 0;
    // (What is round it and just inside: the thing itself may be dark all over.)
    const rim = (size: number) => Math.round(clamp(4, size * 0.12, 24));
    const [rx, ry] = [rim(wide), rim(high)];
    for (let y = Math.max(0, t - ry); y < Math.min(H, b + ry); y++) for (let x = Math.max(0, l - rx); x < Math.min(W, r + rx); x++) if (x < l + rx || x >= r - rx || y < t + ry || y >= b - ry) n++, count.set(code((y * W + x) * 4), (count.get(code((y * W + x) * 4)) ?? 0) + 1);
    const top = [...count].sort((x, y) => y[1] - x[1])[0];
    if (!top || top[1] < n * 0.25) return a;
    const plain = [((top[0] >> 8) & 15) * 17, ((top[0] >> 4) & 15) * 17, (top[0] & 15) * 17];
    const ink = (x: number, y: number) => ((i) => Math.abs(px[i]! - plain[0]!) + Math.abs(px[i + 1]! - plain[1]!) + Math.abs(px[i + 2]! - plain[2]!) > 90)((y * W + x) * 4);
    /** Whether something stands on this row or column of it (a thin rule that crosses it does not count). */
    const row = (y: number) => { let k = 0; for (let x = Math.max(0, l); x < Math.min(W, r); x++) k += ink(x, y) ? 1 : 0; return k > 2 + (r - l) * 0.01; };
    const col = (x: number) => { let k = 0; for (let y = Math.max(0, t); y < Math.min(H, b); y++) k += ink(x, y) ? 1 : 0; return k > 2 + (b - t) * 0.01; };
    const side = (at: number, out: number, size: number, max: number, on: (i: number) => boolean): number => {
      const far = clamp(6, size * 0.12, 40);
      const ok = (i: number) => i >= 0 && i < max;
      if (ok(at) && on(at)) {
        for (let k = 1; k <= far && ok(at + out * k); k++) if (!on(at + out * k)) return at + out * k;
        return at;
      }
      for (let k = 1; k < size * 0.45; k++) if (ok(at - out * k) && on(at - out * k)) return at - out * (k - 1);
      return at;
    };
    for (let i = 0; i < 2; i++) {
      t = side(t, -1, high, H, row);
      b = side(b, 1, high, H, row);
      l = side(l, -1, wide, W, col);
      r = side(r, 1, wide, W, col);
    }
    return [l / W, t / H, (r - l) / W, (b - t) / H];
  };
  /** Words in the page itself are underlined by these (a CSS highlight, or a class where an editor draws its own text). */
  const rules = (["dark", "light"] as const).flatMap((ink) => {
    const look = (more: number, c: string) => `text-decoration:underline solid ${c};text-decoration-skip-ink:none;text-decoration-thickness:calc(clamp(1.5px,.095em,3px) + ${2 * more}px);text-underline-offset:calc(clamp(3px,.26em,12px) - ${more}px)`;
    return [`::highlight(vc-voice-edge-${ink}){${look(1, INK[ink === "dark" ? "light" : "dark"])}}`, `::highlight(vc-voice-${ink}),.vc-voice-${ink}{${look(0, INK[ink])}}`];
  });
  const look = (d: Document): void => {
    const w = d.defaultView as any;
    if (w.__vcVoiceLook) return;
    // (Not a style element: a site may allow none but its own.)
    w.__vcVoiceLook = new w.CSSStyleSheet();
    w.__vcVoiceLook.replaceSync(`${rules.join("")}.vc-voice-box{position:absolute;inset:0;pointer-events:none;z-index:5}.vc-voice-box>*{position:absolute;box-sizing:border-box}`);
    d.adoptedStyleSheets = [...d.adoptedStyleSheets, w.__vcVoiceLook];
  };
  return { INK, tone, line, outline, pixels, lums, behind, hug, look };
}

/**
 * Mark `t` in the document `root` is in; null: nothing is marked any more. Answers why it could not, or null. It runs in the
 * app and, as its own source text (voiceMarkJs), in the pages the viewer shows: it uses nothing from outside but `find` and `tools`. `still`: the view stays as it is.
 */
export async function markPlace(root: Element, t: ViewTarget | null, find: typeof lettersIn, still = false, tools = markTools()): Promise<string | null> {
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
    for (const n of ["dark", "light", "edge-dark", "edge-light"]) w.CSS?.highlights?.delete(`vc-voice-${n}`);
    st.box?.remove();
    st.box = null;
  };
  if (!t) return none(), (st.last = 0), (st.section = null), (st.away = false), null;
  tools.look(d);
  type Box = { left: number; top: number; width: number; height: number };
  /** Drawn on a page of a PDF, in parts of it, so that it goes with the page as that is zoomed; or round a cell. */
  const box = (on: Element, all: Box[], line: boolean) => {
    const p = on.getBoundingClientRect();
    const scale = p.width / ((on as HTMLElement).offsetWidth || p.width);
    const canvas = on.querySelector<HTMLCanvasElement>("canvas.pdf-page");
    const parts = (b: Box): [number, number, number, number] => [(b.left - p.left) / p.width, (b.top - p.top) / p.height, b.width / p.width, b.height / p.height];
    const sheet = (b: Box): number[] => {
      const [x, y, wide, high] = parts(b);
      const px = canvas && tools.pixels(d, canvas, x * canvas.width, y * canvas.height, Math.max(1, wide * canvas.width), Math.max(1, high * canvas.height), wide * p.width > high * p.height ? 60 : 2, wide * p.width > high * p.height ? 2 : 60);
      return px ? tools.lums(px) : [1];
    };
    st.box = d.createElement("div");
    st.box.className = "vc-voice-box";
    const drawn = all.map((b) => {
      if (line) {
        const thick = tools.line(b.height);
        return { b: { left: b.left, top: b.top + b.height, width: b.width, height: thick }, thick };
      }
      const thick = tools.outline(b.width, b.height);
      let it = b;
      if (canvas && t!.area) {
        const [x, y, wide, high] = tools.hug(d, canvas, parts(b));
        it = { left: p.left + x * p.width, top: p.top + y * p.height, width: wide * p.width, height: high * p.height };
      }
      // Round it and clear of its own border; on a sheet, not beyond that.
      const air = thick + 4;
      const [l, top, r, b2] = [it.left - air, it.top - air, it.left + it.width + air, it.top + it.height + air];
      const [x0, y0, x1, y1] = canvas ? [Math.max(p.left, l), Math.max(p.top, top), Math.min(p.right, r), Math.min(p.bottom, b2)] : [l, top, r, b2];
      return { b: { left: x0, top: y0, width: x1 - x0, height: y1 - y0 }, thick };
    });
    const edges = ({ b, thick: k }: { b: Box; thick: number }): Box[] => (line ? [b] : [{ ...b, height: k }, { ...b, top: b.top + b.height - k, height: k }, { ...b, width: k }, { ...b, left: b.left + b.width - k, width: k }]);
    const behind = canvas ? drawn.flatMap(edges).flatMap(sheet) : tools.behind(on, drawn.flatMap(({ b, thick: k }) => [0.04, 0.2, 0.35, 0.5, 0.65, 0.8, 0.96].flatMap((f): [number, number][] => [[b.left + b.width * f, b.top + k / 2], [b.left + b.width * f, b.top + b.height - k / 2], [b.left + k / 2, b.top + b.height * f], [b.left + b.width - k / 2, b.top + b.height * f]])));
    const tone = (st.tone = tools.tone(behind));
    const ink = tools.INK[tone.ink as "dark" | "light"], other = tools.INK[tone.ink === "dark" ? "light" : "dark"];
    for (const { b, thick } of drawn) {
      const e = st.box.appendChild(d.createElement("div"));
      const [x, y, wide, high] = parts(b);
      const k = Math.max(thick, tone.edge ? 2.5 : 0) / scale, fine = Math.max(1, thick * 0.35) / scale;
      e.className = line ? "vc-voice-line" : "vc-voice-area";
      Object.assign(e.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${wide * 100}%`, height: `${high * 100}%`, ...(line ? { background: ink, borderRadius: `${k / 2}px` } : { border: `${k}px solid ${ink}`, borderRadius: `${k * 1.5}px` }), ...(tone.edge ? { boxShadow: `0 0 0 ${fine}px ${other}${line ? "" : `, inset 0 0 0 ${fine}px ${other}`}` } : {}) });
    }
    on.appendChild(st.box);
  };
  /** The pieces of a PDF's text in `all`, a line of words each. */
  const lines = (all: DOMRect[]): Box[] => {
    const out: Box[] = [];
    for (const r of all.filter((x) => x.width > 0.5 && x.height > 0.5)) {
      const l = out.find((o) => Math.min(o.top + o.height, r.bottom) - Math.max(o.top, r.top) > Math.min(o.height, r.height) * 0.6 && r.left < o.left + o.width + o.height * 1.2 && r.right > o.left - o.height * 1.2);
      if (!l) out.push({ left: r.left, top: r.top, width: r.width, height: r.height });
      else {
        const right = Math.max(l.left + l.width, r.right), bottom = Math.max(l.top + l.height, r.bottom);
        Object.assign(l, { left: Math.min(l.left, r.left), top: Math.min(l.top, r.top) });
        Object.assign(l, { width: right - l.left, height: bottom - l.top });
      }
    }
    return out;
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
      // (Folded away: opened, so that he sees it.)
      for (let f = el?.closest("details"); f; f = f.parentElement?.closest("details")) if (el!.closest("summary")?.parentElement !== f) f.open = true;
      if (r && el && shown(el)) at = { getBoundingClientRect: () => r.getBoundingClientRect(), el };
      else why = r ? "those words are on a part of the page that is not shown" : "those words are not in it";
      if (r && el && at) {
        none();
        st.last = st.next;
        // A PDF's text lies unseen over its picture: a line of its own under each line of the words.
        const pg = el.closest(".pdf-page-wrap");
        if (pg) box(pg, lines([...r.getClientRects()]), true);
        else if (w.CSS?.highlights && w.Highlight) {
          const rects = [...r.getClientRects()].filter((x) => x.width > 1).slice(0, 12);
          const tone = (st.tone = tools.tone(tools.behind(el, rects.flatMap((x): [number, number][] => [[x.left + x.width * 0.1, x.bottom - 1], [x.left + x.width * 0.5, x.bottom - 1], [x.left + x.width * 0.9, x.bottom - 1]]))));
          w.CSS.highlights.set(`vc-voice-${tone.ink}`, Object.assign(new w.Highlight(r), { priority: 1 }));
          if (tone.edge) w.CSS.highlights.set(`vc-voice-edge-${tone.ink}`, new w.Highlight(r));
        }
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
  if (st.away || still) return null;
  let sc: Element | null = root;
  while (sc && !(sc.scrollHeight > sc.clientHeight + 1 && /auto|scroll/.test(w.getComputedStyle(sc).overflowY))) sc = sc.parentElement;
  const view = sc && sc !== d.documentElement && sc !== d.body ? sc.getBoundingClientRect() : { top: 0, height: w.innerHeight };
  const b = at.getBoundingClientRect();
  const whole = !t.text && !t.area && !t.cell;
  const top = b.top - view.top;
  if (whole ? Math.abs(top) < view.height * 0.4 : top >= view.height * 0.06 && top + Math.min(b.height, view.height * 0.86) <= view.height * 0.92) return null;
  (sc && sc !== d.documentElement && sc !== d.body ? sc : w).scrollBy({ top: whole ? top - 8 : top - Math.max(view.height * 0.04, Math.min(view.height * 0.3, (view.height - b.height) / 2)), behavior: Math.abs(top) > view.height * 2 ? "instant" : "smooth" });
  return null;
}

/** markPlace as text, for a page: `(target) => Promise<why | null>`. */
export const voiceMarkJs = (): string => `(function(t){return (${markPlace.toString()})(document.documentElement,t,${lettersIn.toString()},false,(${markTools.toString()})())})`;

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
