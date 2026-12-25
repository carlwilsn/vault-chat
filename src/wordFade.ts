// A streaming reply's words fade in where they are (0.32 s), and only once. The reply's open block is drawn again on
// every flush, and may change what it is as it grows (a paragraph into a list, `**bold` into bold, a table, a closed
// code block), so the fade is never on the elements: it is on the text, by how many letters came before it, with the
// CSS Custom Highlight API (App.css ::highlight(vc-f0…)). The elements, the layout and React's work are what they were
// without it. Markdown's own marks are no letters, so a word keeps its place when they turn into formatting; when text
// goes away (a link's address, once it closes) what follows shows at once rather than fading twice.
// No highlights in this webview, or reduced motion: the text just appears.

export const FADE = 320;
/** Shades between unseen and full; App.css has one ::highlight per shade. */
const SHADES = 12;
/** A flush's words come in one after another over about the box's own pace, not all at once. */
const SPREAD = 120;

type Birth = { at: number; t: number };
type Piece = { range: StaticRange; t: number };
/** Drawn by others (a formula, a picture, a page): counted as one thing each, never as letters. */
const WHOLE = ".katex, img, video, iframe, svg, canvas, button, input";
/** Every text in `el`, in order, skipping what is one thing (told to `thing`). */
function eachText(el: Element, text: (n: Text) => void, thing: (e: Element) => void = () => {}): void {
  if (el.matches(WHOLE)) return thing(el);
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) => {
    if (n.nodeType !== 1 || !(n as Element).matches(WHOLE)) return NodeFilter.FILTER_ACCEPT;
    thing(n as Element);
    return NodeFilter.FILTER_REJECT;
  });
  while (walk.nextNode()) if (walk.currentNode.nodeType === 3) text(walk.currentNode as Text);
}

const letter = (c: number) => c > 0x7f || (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const lettersIn = (s: string) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (letter(s.charCodeAt(i))) n++;
  return n;
};

const faders = new Set<WordFade>();
let shades: Highlight[] | null = null;
let frame = 0;

const calm = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const canFade = () => typeof Highlight === "function" && typeof CSS !== "undefined" && "highlights" in CSS && !calm();

function draw() {
  frame = 0;
  const t = performance.now();
  if (!shades) {
    shades = Array.from({ length: SHADES }, () => new Highlight());
    shades.forEach((h, i) => CSS.highlights.set(`vc-f${i}`, h));
  }
  for (const h of shades) if (h.size) h.clear();
  let more = false;
  for (const f of faders) {
    f.pieces = f.pieces.filter((p) => t - p.t < FADE);
    for (const p of f.pieces) {
      const x = Math.max(0, (t - p.t) / FADE);
      shades[Math.min(SHADES - 1, Math.floor((1 - (1 - x) ** 2) * SHADES))]!.add(p.range);
      more = true;
    }
  }
  if (more) frame = requestAnimationFrame(draw);
}

export class WordFade {
  pieces: Piece[] = [];
  private births: Birth[] = [];
  private known = 0;
  private things = 0;
  private counted = new WeakMap<Element, { letters: number; things: number }>();
  private last = 0;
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

  /** The text was drawn again: what is new in it starts to fade, what was fading goes on. Before the browser paints. */
  see(settled = false): void {
    if (!this.on) return;
    const t = performance.now();
    const kids = this.root.children;
    const alive = this.births.find((b) => t - b.t < FADE)?.at ?? Infinity;
    // Finished blocks never change: counted once. The newest few are read again.
    const from = Math.min(alive, this.known);
    let at = 0;
    let things = 0;
    const words: { node: Text; start: number; end: number; at: number; to: number }[] = [];
    const fresh: Element[] = [];
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i]!;
      const was = i < kids.length - 3 ? this.counted.get(el) : undefined;
      if (was && at + was.letters <= from) {
        at += was.letters;
        things += was.things;
        continue;
      }
      const a0 = at;
      const t0 = things;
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
            c = to;
          }
        }
        at += count;
      }, (e) => void (things++ >= this.things && fresh.push(e)));
      this.counted.set(el, { letters: at - a0, things: things - t0 });
    }
    if (settled) {
      this.births = [];
      this.pieces = [];
    } else {
      // Text went away: what is left was all seen.
      if (at < this.known) this.births = this.births.filter((b) => b.at < at);
      const known = Math.min(this.known, at);
      const starts = [...new Set(words.filter((w) => w.to > known).map((w) => Math.max(w.at, known)))];
      const gap = Math.min(SPREAD, this.last ? t - this.last : SPREAD) / Math.max(1, starts.length);
      starts.forEach((s, k) => {
        if (s > (this.births[this.births.length - 1]?.at ?? -1)) this.births.push({ at: s, t: t + k * gap });
      });
      while (this.births.length > 1 && t - this.births[1]!.t >= FADE) this.births.shift();
      this.pieces = [];
      for (const w of words) this.piece(w, t);
      for (const e of fresh) (e as HTMLElement).animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: FADE, easing: "ease-out" });
    }
    this.last = t;
    this.known = at;
    this.things = Math.max(this.things, things);
    if (this.pieces.length && !frame) draw();
  }

  /** One word: a range for each of its parts that came at a time of its own (a flush may cut a word in two). */
  private piece(w: { node: Text; start: number; end: number; at: number; to: number }, now: number) {
    let start = w.start;
    let at = w.at;
    while (start < w.end) {
      let born = -Infinity;
      let next = Infinity;
      for (const b of this.births) {
        if (b.at <= at) born = b.t;
        else {
          next = b.at;
          break;
        }
      }
      let end = w.end;
      if (next < w.to) {
        end = start;
        for (let c = at; end < w.end; end++) {
          if (letter(w.node.data.charCodeAt(end)) && c++ >= next) break;
        }
      }
      if (now - born < FADE) this.pieces.push({ range: new StaticRange({ startContainer: w.node, startOffset: start, endContainer: w.node, endOffset: end }), t: born });
      start = end;
      at = next;
    }
  }

  /** The streaming row is gone: if the finished reply stands in its place, its last words go on fading there. */
  end(): void {
    if (!this.pieces.length) return void faders.delete(this);
    queueMicrotask(() => {
      const all = this.scroller?.querySelectorAll(".prose-chat");
      const el = all?.[all.length - 1];
      const known = this.known;
      if (el && el !== this.root) {
        this.root = el;
        this.counted = new WeakMap();
        let n = 0;
        eachText(el, (x) => void (n += lettersIn(x.data)));
        this.pieces = [];
        // Another reply, or more than was streamed: it is simply there.
        if (n === known) {
          this.things = Infinity;
          this.see();
        }
      } else this.pieces = [];
      setTimeout(() => faders.delete(this), FADE + SPREAD);
    });
  }
}
