// A Ctrl+K edit shown in the note itself (src/plugins/ask/surface.ts), for the live editor. The review is a second,
// read-only editor over the first, with the same extensions, holding the text with the changes in it: rendered as the
// note is, tinted by decorations. It has no way to save. The note's own editor stays as it was underneath and takes the
// edit, as one step, only on accept.
import { StateEffect, StateField, Facet, Prec, ChangeSet, EditorSelection, EditorState, type Text, type Transaction, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, RectangleMarker, WidgetType, layer, type DecorationSet } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { blockPairs, diffMarks, LEAD, otherText, shownAt, shownText, type Change } from "./plugins/ask/review";
import type { BlockTint } from "./plugins/ask/tint";
import type { AskSurface, SurfaceEvents } from "./plugins/ask/surface";

type Shown = { from: number; to: number; other: string; cls: string; fresh: boolean };

/** The changes as they sit in this editor's text; [] when nothing is under review. */
export const setShown = StateEffect.define<Shown[]>();
const shownField = StateField.define<Shown[]>({
  create: () => [],
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setShown)) return e.value;
    return tr.docChanged && v.length ? [] : v;
  },
});

/** The review's editor: everything rendered, no line open as source. */
export const reviewing = Facet.define<boolean, boolean>({ combine: (v) => v.some(Boolean) });

/** Is an edit drawn in this text (or its settling)? */
export const underReview = (state: EditorState): boolean => !!state.field(shownField, false)?.length;

/** How the rendered block at from..to is tinted, or null (src/livePreview.ts asks for each it draws). */
export function tintOf(state: EditorState, from: number, to: number): BlockTint | null {
  const hit = (state.field(shownField, false) ?? []).filter((s) => s.from < to && s.to > from && state.sliceDoc(s.from, s.to).trim());
  if (!hit.length) return covers(askedPast(state), from, to) ? { other: null, cls: "" } : null;
  const cls = hit[0]!.cls + (hit[0]!.fresh ? " vc-in" : "");
  let other = "";
  let at = from;
  for (const s of hit) {
    if (s.from < from || s.to > to + 1) {
      // One block of a longer change: against the block it was.
      const b = blockPairs(s.other, state.sliceDoc(s.from, s.to)).find((p) => s.from + p.from <= from && s.from + p.to >= to);
      return b && b.other === state.sliceDoc(s.from + b.from, s.from + b.to) ? null : { other: b?.other ?? null, cls };
    }
    other += state.sliceDoc(at, s.from) + s.other;
    at = Math.min(s.to, to);
  }
  other = (other + state.sliceDoc(at, to)).trim();
  return { other: other || null, cls };
}

/** Where a block is not there (deleted, or new and Before is showing): a short dash. */
class Gone extends WidgetType {
  constructor(readonly cls: string) {
    super();
  }
  eq(o: Gone) {
    return o.cls === this.cls;
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = `vc-gone ${this.cls}`;
    return el;
  }
  get estimatedHeight() {
    return 0;
  }
}

/** The words a cut took, closing up. */
class Ghost extends WidgetType {
  constructor(readonly text: string, readonly cls: string) {
    super();
  }
  eq(o: Ghost) {
    return o.text === this.text && o.cls === this.cls;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = `vc-ghost ${this.cls}`;
    el.textContent = `${this.text} `;
    requestAnimationFrame(() => {
      if (!el.isConnected) return;
      const width = `${el.offsetWidth}px`;
      el.animate([{ width, opacity: 1 }, { width, opacity: 0.35, offset: 0.35 }, { width: 0, opacity: 0 }], { duration: 520, easing: "cubic-bezier(.3,.6,.2,1)" }).onfinish = () => (el.style.display = "none");
    });
    return el;
  }
}

/** What was just drawn, measured now: until then a block's height is a guess. */
const measured = (v: EditorView) => void v.coordsAtPos(v.viewport.from);

const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Within one code block: its changes are tinted as code's are, symbol by symbol. */
function inCode(state: EditorState, from: number, to: number): boolean {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(from, 1); n; n = n.parent) if (/^(FencedCode|CodeBlock)$/.test(n.name)) return n.to >= to - 1;
  return false;
}

function tints(state: EditorState): DecorationSet {
  const out: Range<Decoration>[] = [];
  for (const s of state.field(shownField)) {
    const text = state.sliceDoc(s.from, s.to);
    if (!text.trim()) {
      const l = state.doc.lineAt(s.from);
      const top = l.from === s.from;
      out.push(Decoration.widget({ widget: new Gone(s.cls), block: true, side: top ? -1 : 1 }).range(top ? l.from : l.to));
      continue;
    }
    let n = 0;
    for (const m of diffMarks(s.other, text, !inCode(state, s.from, s.to))) {
      const move = s.fresh && !m.cut;
      out.push(
        Decoration.mark({
          class: `vc-w ${s.cls}${m.cut ? " vc-cut" : ""}${move ? " vc-in" : ""}`,
          ...(move ? { attributes: { style: `animation-delay:${Math.min(n++ * 35, 280)}ms` } } : {}),
        }).range(s.from + m.from, s.from + m.to),
      );
      if (m.cut?.ghost && s.fresh && !s.cls.includes("old") && !calm()) out.push(Decoration.widget({ widget: new Ghost(m.cut.ghost, s.cls), side: -1 }).range(s.from + m.cut.at));
    }
  }
  return Decoration.set(out, true);
}

const tintField = StateField.define<DecorationSet>({
  create: tints,
  update: (d, tr) => (tr.state.field(shownField) !== tr.startState.field(shownField) ? tints(tr.state) : d),
  // Lowest: around the bold and code inside it, one tint.
  provide: (f) => Prec.lowest(EditorView.decorations.from(f)),
});

/** The tint on the words around from..to (a formula in a line), or null. */
export function tintAt(state: EditorState, from: number, to: number): string | null {
  let cls: string | null = null;
  state.field(tintField, false)?.between(from, to, (a, b, d) => {
    if (a <= from && b >= to && d.spec.class) cls = (d.spec.class as string).replace("vc-w ", "");
  });
  return cls;
}

/** What he asked about, tinted while the box has the keyboard. */
const setAsked = StateEffect.define<{ from: number; to: number } | null>();
type Asked = { from: number; to: number };
const askedField = StateField.define<Asked | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setAsked)) return e.value;
    // (With what replaces it, as the next question takes it along: ./plugins/ask/review.ts docNow. A cursor stays one.)
    return v && tr.docChanged ? { from: tr.changes.mapPos(v.from, -1), to: tr.changes.mapPos(v.to, v.from < v.to ? 1 : -1) } : v;
  },
  // Not on a line's bullet or number, as an edit's tint is not. Lowest: around the formulas in it too.
  provide: (f) =>
    Prec.lowest(
      EditorView.decorations.compute([f, "doc"], (state) => {
        const v = state.field(f);
        const out: Range<Decoration>[] = [];
        for (let at = v ? v.from : 0; v && at < v.to; ) {
          const l = state.doc.lineAt(at);
          const from = Math.max(at, l.from + LEAD.exec(l.text)![0].length);
          const to = Math.min(v.to, l.to);
          if (from < to) out.push(Decoration.mark({ class: "vc-asked" }).range(from, to));
          at = l.to + 1;
        }
        return Decoration.set(out);
      }),
    ),
});

/** What he asked about, when it goes past his selection (the text he just accepted): the blocks in it are drawn, not
 *  their source, and tinted as blocks. */
function askedPast(state: EditorState): Asked | null {
  const v = state.field(askedField, false);
  const at = state.selection.main;
  return v && v.from < v.to && (v.from < at.from || v.to > at.to) ? v : null;
}
const covers = (a: Asked | null, from: number, to: number) => !!a && a.from <= from && a.to >= to;
/** That came or went: the blocks are drawn again (src/livePreview.ts). */
export const askedTurned = (tr: Transaction): boolean => tr.effects.some((e) => e.is(setAsked)) && !!(askedPast(tr.state) ?? askedPast(tr.startState));

/** His cursor, drawn in the review: the editor under it that has the keyboard is out of sight, and its cursor with it. */
const setCursor = StateEffect.define<number | null>();
export const cursorField = StateField.define<number | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setCursor)) return e.value;
    return v === null ? v : tr.changes.mapPos(v, 1);
  },
});
const cursorLayer: Extension = [
  cursorField,
  layer({
    above: true,
    class: "vc-cursors",
    update: (u) => u.docChanged || u.geometryChanged || u.state.field(cursorField) !== u.startState.field(cursorField),
    markers: (v) => {
      const at = v.state.field(cursorField);
      return at === null ? [] : RectangleMarker.forRange(v, "vc-cursor", EditorSelection.cursor(at));
    },
  }),
];

/** What both editors need, the note's own and the review's. */
export const reviewMarks: Extension = [shownField, tintField, askedField];

/**
 * The live editor's side of an open Ctrl+K box. `look`: the editor's extensions that draw (never its listeners or keys:
 * the copy cannot save). `sameFile`: the editor still shows the file he asked about.
 */
export class NoteSurface implements AskSurface {
  prose = true;
  private on: SurfaceEvents | null = null;
  private over: { el: HTMLElement; view: EditorView; changes: Change[]; base: Text } | null = null;
  private busy = false;
  private off: (() => void) | null = null;
  private keyed = 0;

  constructor(
    private readonly view: EditorView,
    private readonly look: () => Extension,
    private readonly sameFile: () => boolean,
    readonly file?: string | null,
  ) {}

  text(): string | null {
    return this.view.dom.isConnected && this.sameFile() ? this.view.state.doc.toString() : null;
  }

  /** The editor's text changed (its update listener). */
  changed(): void {
    // (After this update: the review draws in this editor too.)
    if (!this.busy) queueMicrotask(() => this.on?.changed());
  }

  /** His cursor moved, or the keyboard came or went (`moved`: he moved it, so it stays on screen). */
  cursor(moved = false): void {
    const o = this.over;
    if (!o || o.base !== this.view.state.doc) return;
    const at = this.view.hasFocus ? this.set(o.changes).mapPos(this.view.state.selection.main.head, 1) : null;
    if (at === o.view.state.field(cursorField)) return;
    o.view.dispatch({ effects: [setCursor.of(at), ...(moved && at !== null ? [EditorView.scrollIntoView(at)] : [])] });
  }

  anchor() {
    if (!this.view.dom.isConnected) return null;
    const { from, to } = this.view.state.field(askedField, false) ?? this.view.state.selection.main;
    const top = this.view.documentTop;
    const c = this.view.contentDOM;
    return {
      left: c.getBoundingClientRect().left + parseFloat(getComputedStyle(c).paddingLeft || "0"),
      top: top + this.view.lineBlockAt(from).top,
      bottom: top + this.view.lineBlockAt(Math.max(from, to - 1)).bottom,
    };
  }

  bounds() {
    return this.view.dom.getBoundingClientRect();
  }

  idle(): number | null {
    return !this.view.hasFocus ? null : this.view.composing ? 0 : performance.now() - this.keyed;
  }

  focus(): void {
    this.view.focus();
  }

  leave(): void {
    this.off?.();
  }

  open(on: SurfaceEvents, asked: { from: number; to: number }): () => void {
    this.on = on;
    this.view.dispatch({ effects: setAsked.of({ from: asked.from, to: asked.to }) });
    const key = () => (this.keyed = performance.now());
    for (const k of ["keydown", "input"]) this.view.contentDOM.addEventListener(k, key);
    const moved = () => on.moved();
    const press = (e: Event) => this.view.contentDOM.contains(e.target as Node) && on.press();
    this.view.scrollDOM.addEventListener("scroll", moved);
    this.view.dom.addEventListener("mousedown", press);
    const size = new ResizeObserver(moved);
    size.observe(this.view.dom);
    return (this.off = () => {
      if (!this.on) return;
      this.on = null;
      size.disconnect();
      for (const k of ["keydown", "input"]) this.view.contentDOM.removeEventListener(k, key);
      this.view.scrollDOM.removeEventListener("scroll", moved);
      this.view.dom.removeEventListener("mousedown", press);
      this.clear();
      if (this.view.dom.isConnected) this.view.dispatch({ effects: setAsked.of(null) });
    });
  }

  private set(changes: Change[]): ChangeSet {
    return ChangeSet.of(changes.map((c) => ({ from: c.from, to: c.to, insert: shownText(c) })), this.view.state.doc.length);
  }

  private shown(changes: Change[], now: number, fresh: number[]): Shown[] {
    return shownAt(changes).map((r, i) => {
      const c = changes[i]!;
      return { ...r, other: otherText(c), cls: `${i === now ? "now" : ""}${c.off ? " old" : ""}`.trim(), fresh: fresh.includes(i) };
    });
  }

  show(changes: Change[], now: number, fresh: number[]): void {
    const effects = setShown.of(this.shown(changes, now, fresh));
    const o = this.over;
    const same = o && o.base === this.view.state.doc && o.changes.length === changes.length && changes.every((c, i) => c.from === o.changes[i]!.from && c.old === o.changes[i]!.old && c.neu === o.changes[i]!.neu);
    if (o && same) {
      // Before / After on some: only their text, and the page no shorter, so nothing on screen moves.
      o.view.contentDOM.style.minHeight = `${o.view.contentDOM.offsetHeight}px`;
      const was = shownAt(o.changes);
      o.view.dispatch({ changes: changes.flatMap((c, i) => (!c.off === !o.changes[i]!.off ? [] : [{ ...was[i]!, insert: shownText(c) }])), effects });
      o.changes = changes;
      this.cursor();
      return;
    }
    const top = o?.view.scrollDOM.scrollTop;
    this.drop();
    const el = document.createElement("div");
    el.className = "vc-review";
    const view = new EditorView({
      state: EditorState.create({ doc: this.view.state.doc, extensions: [reviewing.of(true), EditorView.editable.of(false), EditorState.readOnly.of(true), cursorLayer, this.look(), EditorView.updateListener.of((u) => u.geometryChanged && queueMicrotask(() => this.on?.moved()))] }),
      parent: el,
      scrollTo: this.view.scrollSnapshot(),
    });
    // Presses choose a change; nothing in the copy takes the keyboard from the box.
    el.addEventListener(
      "mousedown",
      (e) => {
        if (!view.contentDOM.contains(e.target as Node)) return;
        e.preventDefault();
        e.stopPropagation();
        const y = e.clientY - view.documentTop;
        const i = shownAt(this.over?.changes ?? []).findIndex((r, k) => {
          const c = this.over!.changes[k]!;
          const a = view.lineBlockAt(r.from);
          return shownText(c).trim() ? y >= a.top && y <= view.lineBlockAt(Math.max(r.from, r.to - 1)).bottom : Math.abs(y - a.top) < 9;
        });
        if (i >= 0) this.on?.pick(i);
      },
      true,
    );
    view.scrollDOM.addEventListener("scroll", () => this.on?.moved());
    // (`load` does not bubble. After the image's own listener, so its height counts.)
    el.addEventListener("load", (e) => (e.target as HTMLElement).closest?.(".vc-picture") && requestAnimationFrame(() => this.over?.el === el && this.on?.grew()), true);
    this.view.dom.parentElement!.append(el);
    // Out of sight; with the keyboard in it, it keeps it (what is hidden loses it, and his next letters).
    if (this.view.hasFocus) this.view.dom.style.opacity = "0";
    else this.view.dom.style.visibility = "hidden";
    this.over = { el, view, changes, base: this.view.state.doc };
    view.dispatch({ changes: this.set(changes), effects });
    if (top !== undefined) view.scrollDOM.scrollTop = top;
    this.cursor();
  }

  reveal(i: number, end: number, smooth: boolean, room: number, tail: boolean): void {
    const o = this.over;
    const spots = o ? shownAt(o.changes) : [];
    const r = spots[i];
    const last = spots[end];
    if (!o || !r || !last) return;
    const s = o.view.scrollDOM;
    const go = (behavior: ScrollBehavior) => {
      measured(o.view);
      const pad = o.view.documentTop - s.getBoundingClientRect().top + s.scrollTop;
      const top = pad + o.view.lineBlockAt(r.from).top;
      const bottom = pad + o.view.lineBlockAt(Math.max(last.from, last.to - 1)).bottom;
      const tall = bottom - top + room + 10 > s.clientHeight;
      const least = bottom + room - s.clientHeight;
      // It all fits from the top of the note: from there.
      if (!tall && bottom + room <= s.clientHeight) {
        if (s.scrollTop < 1) return false;
        s.scrollTo({ top: 0, behavior });
        return true;
      }
      if (tall && tail) {
        if (least <= s.scrollTop && bottom > s.scrollTop + 40) return false;
        s.scrollTo({ top: Math.max(0, least), behavior });
        return true;
      }
      if (top >= s.scrollTop + 16 && (tall ? top < s.scrollTop + s.clientHeight / 2 : least <= s.scrollTop)) return false;
      s.scrollTo({ top: Math.max(0, tall ? top - 24 : Math.max(least, top - s.clientHeight / 3)), behavior });
      return true;
    };
    if (go(smooth && !calm() ? "smooth" : "auto")) {
      // Text not drawn before has only a guessed height: once there, look again.
      setTimeout(() => this.over === o && go("auto") && this.on?.moved(), smooth ? 450 : 50);
    }
  }

  at(i: number) {
    const o = this.over;
    const r = o && shownAt(o.changes)[i];
    if (!o || !r) return null;
    measured(o.view);
    const c = o.view.contentDOM;
    const lefts = (of: string) => [...c.querySelectorAll(of)].flatMap((e) => e.getClientRects()[0]?.left ?? []);
    const words = lefts(".vc-w.now:not(.vc-cut)");
    const tints = words.length ? words : lefts(".vc-w.now, .vc-gone.now");
    const left = tints.length ? Math.min(...tints) : c.getBoundingClientRect().left + parseFloat(getComputedStyle(c).paddingLeft || "0");
    const gone = !shownText(o.changes[i]!).trim();
    const block = o.view.lineBlockAt(gone ? r.from : Math.max(r.from, r.to - 1));
    return { left, top: o.view.documentTop + o.view.lineBlockAt(r.from).top, bottom: o.view.documentTop + (gone ? block.top : block.bottom) };
  }

  accept(): number | null {
    const o = this.over;
    if (!o || o.base !== this.view.state.doc) return null;
    const changes = this.set(o.changes);
    const spots = shownAt(o.changes);
    const kept = spots.flatMap((r, i) => (o.changes[i]!.off ? [] : [r.to]));
    const page = o.view.scrollDOM.getBoundingClientRect();
    const seen = (at: number) => {
      const c = o.view.coordsAtPos(at);
      return !!c && c.top >= page.top && c.bottom <= page.bottom;
    };
    const shown = this.shown(o.changes, -1, []).filter((_, i) => !o.changes[i]!.off).map((s) => ({ ...s, cls: "vc-settle" }));
    const scroll = o.view.scrollSnapshot();
    // The cursor after the last change he sees; a rendered block stays rendered.
    let at = [...kept].reverse().find(seen) ?? kept[kept.length - 1] ?? null;
    if (at !== null) {
      for (let n: { name: string; to: number; parent: unknown } | null = syntaxTree(o.view.state).resolveInner(at, -1); n; n = n.parent as never) {
        if (/^(Table|FencedCode|DisplayMath|HTMLBlock)$/.test(n.name)) at = Math.min(n.to + 1, o.view.state.doc.length);
      }
    }
    this.drop();
    this.busy = true;
    // (not an "input": the guards on what he types, such as a block's fences, would turn an edit he accepted away)
    if (at !== null) this.view.dispatch({ changes, selection: { anchor: at }, annotations: isolateHistory.of("full"), userEvent: "accept", effects: [scroll, setShown.of(shown), setAsked.of(null)] });
    this.busy = false;
    const doc = this.view.state.doc;
    setTimeout(() => this.view.dom.isConnected && this.view.state.doc === doc && this.view.dispatch({ effects: setShown.of([]) }), 700);
    return this.view.state.selection.main.head;
  }

  clear(): void {
    const o = this.over;
    if (!o) return;
    // Where he is stays on screen.
    const scroll = this.view.dom.isConnected && o.base === this.view.state.doc ? o.view.scrollSnapshot().map(this.set(o.changes).invertedDesc) : null;
    this.drop();
    if (scroll) this.view.dispatch({ effects: scroll });
  }

  private drop(): void {
    this.over?.view.destroy();
    this.over?.el.remove();
    this.over = null;
    this.view.dom.style.visibility = this.view.dom.style.opacity = "";
  }
}
