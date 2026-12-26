// A streaming reply's words fade in where they are, one after another, and only once. The reply's open block is drawn again on
// every flush, and may change what it is as it grows (a paragraph into a list, `**bold` into bold, a table, a closed
// code block), so the fade is never on the elements: it is on the text, by how many letters came before it, with the
// CSS Custom Highlight API (App.css ::highlight(vc-f0…)). The elements, the layout and React's work are what they were
// without it. Markdown's own marks are no letters, so a word keeps its place when they turn into formatting; when text
// goes away (a link's address, once it closes) what follows shows at once rather than fading twice.
// A reply comes in bursts (a paragraph within 15 ms, then nothing for half a second), so the words wait their turn: each
// has a time of its own to start, a new flush queues after the words still waiting, and the longer the queue the faster
// it goes (pace()). The layout has the whole text at once; what waits is only unseen.
// No highlights in this webview, or reduced motion: the text just appears.

export const FADE = 300;
/** The longest wait between two words that came together. */
export const GAP = 30;
/** Every word has started to show this long after it came, however many came with it. */
export const LAG = 560;
/** Shades between unseen and full; App.css has one ::highlight per shade. */
const SHADES = 12;

/** Where in the text (letters before it) something starts to show, and when. */
export type Birth = { at: number; t: number };
type Piece = { range: StaticRange; t: number; shade: number };

/** `starts` (new words, in order) queue after what still waits in `births`; what waits only ever moves up. */
export function pace(births: Birth[], starts: number[], now: number): Birth[] {
  const first = births.findIndex((b) => b.t > now);
  const born = first < 0 ? births : births.slice(0, first);
  const waiting = first < 0 ? [] : births.slice(first);
  const gap = Math.min(GAP, LAG / Math.max(1, waiting.length + starts.length));
  let t = Math.max(now, (born[born.length - 1]?.t ?? -Infinity) + gap) - gap;
  const queue = waiting.map((b) => ({ at: b.at, t: (t = Math.min(b.t, t + gap)) }));
  for (const at of starts) queue.push({ at, t: (t += gap) });
  return [...born, ...queue];
}

/** Drawn by others (a formula, a picture, a page) or no text at all: each counts as one letter. */
const WHOLE = ".katex, img, video, iframe, svg, canvas, button, input, hr";
/** What shows more than its text (a frame, a bullet): it comes with its first word, not before. */
const BOX = "pre, table, blockquote, li, :not(pre) > code";
/** Every text in `el`, in order; what is one thing is told to `thing`, what frames text to `box` before that text. */
function eachText(el: Element, text: (n: Text) => void, thing: (e: Element) => void = () => {}, box: (e: Element) => void = () => {}): void {
  if (el.matches(WHOLE)) return thing(el);
  if (el.matches(BOX)) box(el);
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) => {
    if (n.nodeType !== 1 || !(n as Element).matches(WHOLE)) return NodeFilter.FILTER_ACCEPT;
    thing(n as Element);
    return NodeFilter.FILTER_REJECT;
  });
  while (walk.nextNode()) {
    const n = walk.currentNode;
    if (n.nodeType === 3) text(n as Text);
    else if ((n as Element).matches(BOX)) box(n as Element);
  }
}

const letter = (c: number) => c > 0x7f || (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const lettersIn = (s: string) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (letter(s.charCodeAt(i))) n++;
  return n;
};
const lettersOf = (el: Element) => {
  let all = "";
  eachText(el, (n) => void (all += n.data));
  return all.replace(/[^0-9A-Za-z\u0080-\uffff]/g, "");
};

const faders = new Set<WordFade>();
let shades: Highlight[] | null = null;
let frame = 0;

const calm = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const canFade = () => typeof Highlight === "function" && typeof CSS !== "undefined" && "highlights" in CSS && !calm();

/** A piece in the shade its age gives it (none once it is fully there). */
function shade(p: Piece, t: number): boolean {
  if (!shades) {
    shades = Array.from({ length: SHADES }, () => new Highlight());
    shades.forEach((h, i) => CSS.highlights.set(`vc-f${i}`, h));
  }
  const x = Math.max(0, (t - p.t) / FADE);
  const to = x >= 1 ? -1 : Math.min(SHADES - 1, Math.floor((1 - (1 - x) ** 2) * SHADES));
  if (to !== p.shade) {
    shades[p.shade]?.delete(p.range);
    shades[to]?.add(p.range);
    p.shade = to;
  }
  return to >= 0;
}

function draw() {
  frame = 0;
  const t = performance.now();
  for (const f of faders) f.step(t);
}

export class WordFade {
  private pieces: Piece[] = [];
  private births: Birth[] = [];
  private known = 0;
  private counted = new WeakMap<Element, number>();
  /** Things and frames coming in, by when each starts. */
  private boxes = new Map<Element, { t: number; anim: Animation }>();
  private ended = false;
  private scroller: Element | null = null;
  /** This webview can: else nothing is read or drawn at all. */
  private on = canFade();

  /** `shown`: its text was there before this view (a chat opened mid-reply): none of it fades. */
  constructor(private root: Element, shown: boolean) {
    if (!this.on) return;
    this.scroller = root.closest('[data-el="chat-scroll"]');
    faders.add(this);
    if (shown) this.see(true);
  }

  /** A reply that came whole, never drawn as it streamed. */
  static whole(root: Element): void {
    const f = new WordFade(root, false);
    f.see();
    f.ended = true;
    f.step(performance.now());
  }

  /** The text was drawn again: what is new in it queues to fade in, what was fading goes on. Before the browser paints. */
  see(settled = false): void {
    if (!this.on) return;
    const t = performance.now();
    const kids = this.root.children;
    const alive = this.births.find((b) => t - b.t < FADE)?.at ?? Infinity;
    // Finished blocks never change: counted once. The newest few are read again.
    const from = Math.min(alive, this.known);
    let at = 0;
    const words: { node: Text; start: number; end: number; at: number; to: number }[] = [];
    const boxes: { el: Element; at: number }[] = [];
    const starts: number[] = [];
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i]!;
      const was = i < kids.length - 3 ? this.counted.get(el) : undefined;
      if (was !== undefined && at + was <= from) {
        at += was;
        continue;
      }
      const a0 = at;
      eachText(el, (n) => {
        const s = n.data;
        const count = lettersIn(s);
        if (at + count >= from) {
          const re = /\S+/g;
          let done = 0;
          let c = at;
          for (let m = re.exec(s); m; m = re.exec(s)) {
            c += lettersIn(s.slice(done, m.index));
            const to = c + lettersIn(m[0]);
            done = m.index + m[0].length;
            if (to >= from) words.push({ node: n, start: m.index, end: done, at: c, to });
            if (to > this.known) starts.push(Math.max(c, this.known));
            c = to;
          }
        }
        at += count;
      }, (e) => {
        if (at >= from) boxes.push({ el: e, at });
        if (at >= this.known) starts.push(at);
        at++;
      }, (e) => void (at >= from && boxes.push({ el: e, at })));
      this.counted.set(el, at - a0);
    }
    this.clear();
    if (settled) this.births = [];
    else {
      // Text went away: what is left was all seen, or waits its turn already.
      if (at < this.known) this.births = this.births.filter((b) => b.at < at);
      const after = this.births[this.births.length - 1]?.at ?? -1;
      this.births = pace(this.births, [...new Set(starts)].filter((s) => s > after), t);
      while (this.births.length > 1 && t - this.births[1]!.t >= FADE) this.births.shift();
      for (const w of words) this.piece(w, t);
      for (const b of boxes) this.box(b.el, this.births[this.bornAt(b.at)]?.t ?? -Infinity, t);
    }
    this.known = at;
    this.step(t);
  }

  /** The birth that `at` belongs to (-1: before them all). */
  private bornAt(at: number): number {
    let lo = 0;
    let hi = this.births.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.births[mid]!.at <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  /** One word: a range for each of its parts that came at a time of its own (a flush may cut a word in two). */
  private piece(w: { node: Text; start: number; end: number; at: number; to: number }, now: number) {
    let start = w.start;
    let at = w.at;
    while (start < w.end) {
      const k = this.bornAt(at);
      const born = this.births[k]?.t ?? -Infinity;
      const next = this.births[k + 1]?.at ?? Infinity;
      let end = w.end;
      if (next < w.to) {
        end = start;
        for (let c = at; end < w.end; end++) {
          if (letter(w.node.data.charCodeAt(end)) && c++ >= next) break;
        }
      }
      if (now - born < FADE) this.pieces.push({ range: new StaticRange({ startContainer: w.node, startOffset: start, endContainer: w.node, endOffset: end }), t: born, shade: -1 });
      start = end;
      at = next;
    }
  }

  /** A thing or a frame: unseen until its turn. Drawn again as another element, it goes on from where it was. */
  private box(el: Element, born: number, now: number) {
    const was = this.boxes.get(el);
    if (was && Math.abs(was.t - born) < 1) return;
    was?.anim.cancel();
    this.boxes.delete(el);
    if (now - born >= FADE || !el.animate) return;
    const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE, easing: "ease-out", fill: "backwards" });
    // On the words' own clock: left to start by itself it waits for a free frame, and comes in after them.
    anim.startTime = born;
    this.boxes.set(el, { t: born, anim });
  }

  private clear() {
    for (const p of this.pieces) shades?.[p.shade]?.delete(p.range);
    this.pieces = [];
  }

  private drop() {
    this.clear();
    for (const b of this.boxes.values()) b.anim.cancel();
    this.boxes.clear();
    faders.delete(this);
  }

  /** Each piece in its shade for now; another frame while any is on its way. */
  step(t: number): void {
    // The finished reply was drawn anew: on in the new one.
    if (this.ended && !this.root.isConnected) return this.end();
    this.pieces = this.pieces.filter((p) => shade(p, t));
    for (const [el, b] of this.boxes) if (t - b.t >= FADE) this.boxes.delete(el);
    if (this.pieces.length || this.boxes.size) frame ||= requestAnimationFrame(draw);
    else if (this.ended) this.drop();
  }

  /** The streaming row is gone: if the finished reply stands in its place, its words go on there, with any that came
   *  only with it. */
  end(): void {
    if (!this.on) return;
    this.ended = true;
    queueMicrotask(() => {
      const mine = lettersOf(this.root);
      const all = [...(this.scroller?.querySelectorAll(".prose-chat") ?? [])].slice(-4).reverse();
      // Its end may read otherwise once finished (a link closed); another reply shares no such start.
      const el = mine && all.find((e) => e !== this.root && e.getAttribute("data-el") !== "stream" && lettersOf(e).startsWith(mine.slice(0, Math.ceil(mine.length / 2))));
      if (!el) return this.drop();
      this.root = el;
      this.counted = new WeakMap();
      this.see();
    });
  }
}
