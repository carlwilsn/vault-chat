// The live editor's part of what a note can do (src/LiveEditor.tsx takes it): the control and the result of each
// ```python run block, embeds, where things stand, and the sections its style speaks of. The words are never touched:
// results stand beside the text as widgets, so typing, undo, copy and the saved bytes are the plain editor's. In a note
// that uses none of it there is nothing here but one look at its text when it changes.
import { EditorState, Prec, RangeSet, StateField, type Extension, type Range, type Text, type Transaction } from "@codemirror/state";
import { BlockWrapper, Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import GithubSlugger from "github-slugger";
import { currentFileField, embedFacet, setCurrentFileEffect } from "../livePreview";
import { isVc, noteStyle, placeOf, placeWords, pythonBlocks, runInfo, type Block, type Place } from "./blocks";
import { embedGuest, embedHeight, embedKind, guestKey, isAlive, mountEmbed } from "./embeds";
import { canSit, guestOf, heightOf, seatOf, sit, stand } from "./guests";
import { noteAsks } from "./asks";
import { noteValues } from "./values";
import { cmKey } from "../shortcuts";
import { glide, keepPlace, lookAt } from "../keepPlace";
import { applyPlace, beside } from "./place";
import { mountControls, mountResult, resultHeight, type ResultView } from "./resultView";
import { holdSession, sessionOf } from "./session";
import { sectionsIn } from "./style";

const views = new WeakMap<HTMLElement, ResultView>();
const samePlace = (a: Place | null, b: Place | null) => a?.side === b?.side && a?.width === b?.width;

/** Where a block is now, by its key (Val.keys). */
const indexOf = (view: EditorView, key: number) => view.state.field(noteField).keys.indexOf(key);
/** A block's control or result: the same element as long as the block is in the note, whatever comes or goes around it. */
class RunWidget extends WidgetType {
  constructor(readonly file: string, readonly key: number) {
    super();
  }
  eq(o: RunWidget) {
    return o.file === this.file && o.key === this.key;
  }
  toDOM(view: EditorView) {
    // The controls stand in the panel's corner; the element itself has its place in the line, where the cursor is measured.
    const host = document.createElement("span"), s = sessionOf(this.file);
    if (s) views.set(host, mountControls(host.appendChild(document.createElement("span")), s, () => indexOf(view, this.key), () => lookAt(view, () => view.state.field(noteField).blocks[indexOf(view, this.key)]?.from ?? null)));
    return host;
  }
  destroy(dom: HTMLElement) {
    views.get(dom)?.destroy();
  }
  ignoreEvent() {
    return true;
  }
}
/** A run started with the keys: its output comes into view when it lands, as far as the block itself can stay in view.
 *  The page glides there, so he sees where things went. Over once he does anything else. */
const following = new WeakMap<EditorView, { key: number; top: number; till: number; soon?: boolean }>();
function follow(view: EditorView, host: HTMLElement, key: number): void {
  const f = following.get(view), n = indexOf(view, key), at = view.scrollDOM;
  if (!f || f.key !== key || !host.isConnected) return;
  if (Date.now() > f.till || Math.abs(at.scrollTop - f.top) > 2) return void following.delete(view);
  if (!sessionOf(view.state.field(noteField).file)?.rows[n]?.live && f.till === Infinity) f.till = Date.now() + 1200; // (a chart's picture is still to load)
  // Once the editor has measured what just changed: a scroll in the middle of that it would take back.
  if (f.soon) return;
  f.soon = true;
  setTimeout(() => {
    f.soon = false;
    glide(view, () => {
      const b = view.state.field(noteField).blocks[indexOf(view, key)];
      if (following.get(view) !== f || !host.isConnected || !b) return 0;
      const pane = at.getBoundingClientRect(), top = view.coordsAtPos(b.from)?.top ?? pane.top;
      return Math.min(host.getBoundingClientRect().bottom + 20 - pane.bottom, top - pane.top - 24);
    }, () => (f.top = at.scrollTop));
  }, 40);
}

/** Each result as drawn, by its block's number. What is around it may be laid out anew (it goes from the side to the
 *  middle, a heading above it comes or goes): the same drawing goes to its new place. */
const results = new WeakMap<EditorView, Map<number, HTMLElement>>();
const drawnIn = new WeakMap<HTMLElement, EditorView>();
const end = (host: HTMLElement) => (drawnIn.delete(host), views.get(host)?.destroy());
const drawnOf = (view: EditorView) => results.get(view) ?? results.set(view, new Map()).get(view)!;

class ResultWidget extends WidgetType {
  /** `n`: where it was when made (its height is guessed before it is drawn). */
  constructor(readonly file: string, readonly key: number, readonly place: Place | null, readonly n: number) {
    super();
  }
  eq(o: ResultWidget) {
    return o.file === this.file && o.key === this.key && samePlace(o.place, this.place);
  }
  get estimatedHeight() {
    return beside(this.place) ? 0 : resultHeight(sessionOf(this.file)?.rows[this.n]?.result ?? null);
  }
  toDOM(view: EditorView) {
    const had = drawnOf(view).get(this.key);
    if (had) return this.put(had), had;
    const host = document.createElement("div");
    host.className = `cm-ln-result${beside(this.place) ? " cm-ln-aside" : ""}`;
    drawnOf(view).set(this.key, host);
    drawnIn.set(host, view);
    const box = host.appendChild(document.createElement("div"));
    applyPlace(box, this.place);
    box.dataset.lnBlock = String(this.key);
    const s = sessionOf(this.file);
    if (s) views.set(host, mountResult(box, s, () => indexOf(view, this.key), () => (view.requestMeasure(), follow(view, host, this.key)), (f) => keepPlace(view, f)));
    // A click in it that selects nothing leaves the cursor where he writes (the browser would put it in here, out of sight).
    host.addEventListener("mouseup", (e) => !(e.target as HTMLElement).closest("button, summary, a, input") && getSelection()?.isCollapsed && toText(view));
    return host;
  }
  /** Only its place changed: the same drawing, moved. */
  updateDOM(host: HTMLElement, _view: EditorView, from: WidgetType) {
    const box = host.firstElementChild as HTMLElement | null;
    if (!box || !(from instanceof ResultWidget) || from.file !== this.file || from.key !== this.key) return false;
    this.put(host);
    return true;
  }
  private put(host: HTMLElement) {
    host.classList.toggle("cm-ln-aside", beside(this.place));
    applyPlace(host.firstElementChild as HTMLElement, this.place);
  }
  /** Out of the page: over only if it has no other place there by the time the editor is done. */
  destroy(host: HTMLElement) {
    setTimeout(() => {
      const view = drawnIn.get(host);
      if (!view || view.contentDOM.contains(host)) return;
      if (drawnOf(view).get(this.key) === host) drawnOf(view).delete(this.key);
      end(host);
    });
  }
  // Scrolling and selecting text in an output are its own; the editor's cursor stays put.
  ignoreEvent() {
    return true;
  }
}

/** The browser's cursor back to where the editor's is. */
function toText(view: EditorView): void {
  view.focus();
  const at = view.domAtPos(view.state.selection.main.head);
  getSelection()?.collapse(at.node, at.offset);
}
/** He selected something in a result, and types: that goes where he writes. */
const typesOn = ViewPlugin.define((view) => {
  const key = (e: KeyboardEvent) => {
    const n = getSelection()?.focusNode, el = n instanceof Element ? n : n?.parentElement;
    if (e.ctrlKey || e.metaKey || e.altKey || !(e.key.length === 1 || /^(Enter|Backspace|Delete|Arrow)/.test(e.key)) || !el?.closest(".cm-ln-result") || !view.contentDOM.contains(el)) return;
    toText(view);
  };
  view.contentDOM.addEventListener("keydown", key, true);
  return { destroy: () => view.contentDOM.removeEventListener("keydown", key, true) };
});

const ends = new WeakMap<HTMLElement, () => void>();
class EmbedWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string, readonly title: string | undefined, readonly file: string) {
    super();
  }
  eq(o: EmbedWidget) {
    return o.src === this.src && o.alt === this.alt && o.title === this.title && o.file === this.file;
  }
  get estimatedHeight() {
    return beside(placeOf(this.title)) ? 0 : heightOf(guestKey(this)) ?? embedHeight(embedKind(this.src), this.title);
  }
  toDOM(view: EditorView) {
    const host = document.createElement("span");
    if (this.alive) {
      host.className = "cm-page-widget cm-ln-seat";
      host.dataset.src = this.src;
      applyPlace(host, placeOf(this.title));
      sit(view, host, guestKey(this), embedHeight(embedKind(this.src), this.title), embedGuest(this), (d) => d.show?.(this.alt, this.title));
      return host;
    }
    ends.set(host, mountEmbed(host, this, () => view.requestMeasure()));
    return host;
  }
  get alive() {
    return canSit() && isAlive(embedKind(this.src));
  }
  /** Another place, size or label: the same thing, still going. */
  updateDOM(dom: HTMLElement, _view: EditorView, from: WidgetType) {
    if (!(from instanceof EmbedWidget) || from.src !== this.src || from.file !== this.file || !dom.classList.contains("cm-ln-seat") || !guestOf(dom)) return false;
    applyPlace(dom, placeOf(this.title));
    guestOf(dom)!.show?.(this.alt, this.title);
    return true;
  }
  destroy(dom: HTMLElement) {
    if (dom.classList.contains("cm-ln-seat")) return stand(dom);
    ends.get(dom)?.();
    ends.delete(dom);
  }
  // An image is the editor's (a click puts the cursor there); a player, a PDF or a page takes its own input.
  ignoreEvent() {
    return embedKind(this.src) !== "image";
  }
}

// ---------------------------------------------------------------- what the note has

export type Val = { file: string; blocks: Block[]; /** Each block's own number, kept while it is in the note. */ keys: number[]; deco: DecorationSet; wraps: RangeSet<BlockWrapper>; /** it has sections or things at a side: their ends follow the text */ laid: boolean };
const NONE = { blocks: [] as Block[], keys: [] as number[], deco: Decoration.none, wraps: RangeSet.empty as RangeSet<BlockWrapper>, laid: false };
const IMAGE = /^\s*!\[[^\]\n]*\]\((?:<[^>\n]+>|[^)\n]+?)\s+"([^"\n]*)"\)\s*$/;
const HEAD = /^(?:ATX|Setext)Heading(\d)$/;
const STOP = /^(?:(?:ATX|Setext)Heading\d|FencedCode|CodeBlock|HorizontalRule|Table)$/;

let lastKey = 0;
/** The blocks' numbers: a block keeps the one it had where it was (`was`, carried over the change), or of the same code. */
function keysOf(blocks: Block[], was?: { v: Val; map: (p: number, side: -1 | 1) => number }): number[] {
  const old = (was?.v.blocks ?? []).map((b, i) => ({ key: was!.v.keys[i]!, code: b.code, from: was!.map(b.from, 1), to: was!.map(b.to, -1), used: false }));
  const take = (o: (typeof old)[number] | undefined) => (o ? ((o.used = true), o.key) : undefined);
  const keys = blocks.map((b) => take(old.find((o) => !o.used && o.code === b.code && o.from === b.from && o.to > o.from)));
  return blocks.map((b, i) => keys[i] ?? take(old.find((o) => !o.used && o.from < b.to && o.to > b.from)) ?? take(old.find((o) => !o.used && o.to <= o.from && o.code === b.code)) ?? ++lastKey);
}
function look(state: EditorState, was?: Parameters<typeof keysOf>[1]): Val {
  const file = state.field(currentFileField, false) ?? "", { doc } = state, text = doc.toString();
  const blocks = pythonBlocks(text);
  const placed = /"[^"\n]*\b(?:left|right)\b[^"\n]*"\)/i.test(text);
  const ids = new Set(sectionsIn(noteStyle(text)?.css ?? ""));
  if (!blocks.length && !placed && !ids.size) return { file, ...NONE };
  const at: Range<Decoration>[] = [], wraps: Range<BlockWrapper>[] = [];
  const keys = keysOf(blocks, was);
  blocks.forEach((b, n) => {
    at.push(Decoration.widget({ widget: new RunWidget(file, keys[n]!), side: 1 }).range(doc.lineAt(b.from).to));
    at.push(Decoration.widget({ widget: new ResultWidget(file, keys[n]!, b.place, n), block: true, side: 1 }).range(b.to));
  });
  const asides = blocks.filter((b) => beside(b.place)).map((b) => b.from);
  if (placed)
    for (let i = 1; i <= doc.lines; i++) {
      const l = doc.line(i), m = l.text.includes("![") ? IMAGE.exec(l.text) : null;
      if (m && beside(placeOf(m[1]))) asides.push(l.from);
    }
  // Up to what comes next, empty lines too: one he makes at the end stands in it from the start, not first under it.
  // (`spare`: the one empty line before the next heading is the page's.)
  const wrap = (from: number, end: number, attributes: Record<string, string>, spare = 0) => {
    let last = end === doc.length ? doc.lines : doc.lineAt(end).number - 1;
    if (end < doc.length && !doc.line(last).length) last -= spare;
    const to = doc.line(last).to;
    if (to > from) wraps.push(BlockWrapper.create({ tagName: "div", attributes }).range(from, to));
  };
  if (asides.length || ids.size) {
    const tops: { name: string; from: number; to: number }[] = [];
    for (let c = syntaxTree(state).topNode.firstChild; c; c = c.nextSibling) tops.push({ name: c.name, from: doc.lineAt(c.from).from, to: c.to });
    for (const from of asides) {
      const own = tops.find((t) => t.from <= from && t.to > from);
      const end = tops.find((t) => t.from > from && t !== own && STOP.test(t.name))?.from ?? doc.length;
      wrap(from, end, { class: "ln-beside" });
    }
    const slugs = new GithubSlugger();
    if (ids.size)
      tops.forEach((t, i) => {
        const l = Number(HEAD.exec(t.name)?.[1] ?? 0);
        if (!l) return;
        const id = slugs.slug(doc.lineAt(t.from).text.replace(/^\s*#+\s*|\s*#+\s*$/g, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*`]|(?<!\w)_|_(?!\w)/g, ""));
        if (!ids.has(id)) return;
        const end = tops.slice(i + 1).find((x) => Number(HEAD.exec(x.name)?.[1] ?? 9) <= l)?.from ?? doc.length;
        wrap(t.from, end, { "data-ln-section": id }, 1);
      });
  }
  return { file, blocks, keys, deco: Decoration.set(at, true), wraps: wraps.length ? BlockWrapper.set(wraps, true) : RangeSet.empty, laid: wraps.length > 0 };
}

/** Typing in one line of a block's code: that block's code, and where the rest now is. The note is not read again. */
export function inCode(v: Val, tr: Transaction): Val | null {
  let at: { from: number; to: number; ins: Text } | null = null, n = 0;
  tr.changes.iterChanges((from, to, _a, _b, ins) => ((at = { from, to, ins }), n++));
  const c = at as { from: number; to: number; ins: Text } | null, old = tr.startState.doc, i = c ? v.blocks.findIndex((b) => c.from > b.from && c.to < b.to) : -1;
  if (n !== 1 || !c || i < 0 || c.ins.lines > 1) return null;
  const b = v.blocks[i]!, l = old.lineAt(c.from);
  // Not its fence lines, not a line that is or could become one, and not a block in a list or a quote (its code is cut free of the marks).
  if (c.to > l.to || l.from <= old.lineAt(b.from).to || l.to >= old.lineAt(b.to).from || !/^[`~]/.test(old.sliceString(b.from, b.from + 1)) || /[`~]/.test(l.text + c.ins.toString())) return null;
  const m = (p: number) => tr.changes.mapPos(p, 1), start = old.lineAt(b.from).to + 1;
  const code = b.code.slice(0, c.from - start) + c.ins.toString() + b.code.slice(c.to - start);
  return { ...v, blocks: v.blocks.map((x, k) => ({ ...x, from: m(x.from), to: m(x.to), code: k === i ? code : x.code })), deco: v.deco.map(tr.changes), wraps: v.wraps.map(tr.changes) };
}
export const noteField = StateField.define<Val>({
  create: look,
  update(v, tr) {
    if (tr.effects.some((e) => e.is(setCurrentFileEffect))) return look(tr.state);
    const was = { v, map: (p: number, side: -1 | 1) => tr.changes.mapPos(p, side) };
    if (!tr.docChanged) return v.laid && syntaxTree(tr.state) !== syntaxTree(tr.startState) ? look(tr.state, was) : v;
    const typed = inCode(v, tr);
    if (typed) return typed;
    // Typing in the words (nothing near that could be a fence, an image, a heading or the style) only moves things.
    let plain = true;
    const old = tr.startState.doc;
    tr.changes.iterChanges((from, to, _a, _b, ins) => {
      if (!plain) return;
      if (ins.lines > 1 || ins.length > 2000 || v.blocks.some((b) => from <= b.to && to >= b.from)) return void (plain = false);
      const l = old.lineAt(from), now = tr.state.doc.lineAt(tr.changes.mapPos(from, -1)).text;
      if (to > l.to || SPECIAL.test(l.text) || SPECIAL.test(now) || (v.laid && (l.from === 0 || !l.length))) plain = false;
    });
    if (!plain) return look(tr.state, was);
    if (!v.blocks.length && !v.laid) return v;
    const m = (p: number) => tr.changes.mapPos(p, 1);
    return { ...v, blocks: v.blocks.map((b) => ({ ...b, from: m(b.from), to: m(b.to) })), deco: v.deco.map(tr.changes), wraps: v.wraps.map(tr.changes) };
  },
  provide: (f) => [EditorView.decorations.from(f, (v) => v.deco), Prec.low(EditorView.blockWrappers.from(f, (v) => v.wraps))] /* (the lowest is the outermost: a code panel stands inside its section) */,
});
/** A line that can open or end something: a fence, an image, a heading, the style, a rule, a table. */
const SPECIAL = /[`~]|!\[|<!--|-->|^\s*(?:#|[-*_=|])|[{};]/;

// ---------------------------------------------------------------- moving things about

const ICON: Record<Place["side"], string> = { left: "M1 2h6v6H1zM9 3h6M9 7h6M1 11h14", center: "M4 2h8v6H4zM1 11h14", right: "M9 2h6v6H9zM1 3h6M1 7h6M1 11h14" };
/** Over a chart, an image or any embed the pointer is on: left, middle, right. Writes the one word into the note. */
const placer = ViewPlugin.define((view) => {
  const bar = document.createElement("div");
  bar.className = "ln-placer";
  let on: HTMLElement | null = null;
  for (const side of ["left", "center", "right"] as const) {
    const b = bar.appendChild(document.createElement("button"));
    b.type = "button";
    b.title = { left: "At the left, words beside it", center: "In the middle", right: "At the right, words beside it" }[side];
    b.setAttribute("aria-label", b.title);
    b.dataset.side = side;
    b.dataset.offer = "app/viewer.type";
    b.innerHTML = `<svg viewBox="0 0 16 13" width="16" height="13" fill="none" stroke="currentColor"><path d="${ICON[side]}"/></svg>`;
    b.addEventListener("mousedown", (e) => (e.preventDefault(), e.stopPropagation()));
    b.addEventListener("click", (e) => (e.preventDefault(), e.stopPropagation(), on && put(on, side))); // data-offer="app/viewer.type"
  }
  const find = (over: HTMLElement): { from: number; to: number; now: Place | null; write: (p: Place | null) => string } | null => {
    const el = seatOf(over);
    const { state } = view, block = el.closest<HTMLElement>("[data-ln-block]");
    if (block) {
      const b = state.field(noteField).blocks[indexOf(view, Number(block.dataset.lnBlock))];
      if (!b) return null;
      const l = state.doc.lineAt(b.from), m = /^(.*?(?:`{3,}|~{3,}))(.*)$/.exec(l.text)!;
      const name = /^\s*(\S+)/.exec(m[2]!)![1]!;
      return { from: l.from + m[1]!.length, to: l.to, now: runInfo(m[2]!)?.place ?? null, write: (p) => `${name} run${runInfo(m[2]!)?.live ? " live" : ""}${p ? ` ${placeWords(p)}` : ""}` };
    }
    const l = state.doc.lineAt(view.posAtDOM(el)), src = el.dataset.src ?? el.querySelector<HTMLElement>("[data-src]")?.dataset.src;
    for (const m of l.text.matchAll(/!\[[^\]\n]*\]\((<[^>\n]+>|[^)\n"]+?)(?:\s+"([^"\n]*)")?\)/g)) {
      if (src && m[1]!.replace(/^<|>$/g, "") !== src) continue;
      const h = (m[2] ?? "").match(/(?:height|file)=\S+/g)?.join(" "), end = l.from + m.index + m[0].length - 1, start = l.from + m.index + m[0].indexOf(m[1]!) + m[1]!.length;
      return { from: start, to: end, now: placeOf(m[2]), write: (p) => (p || h ? ` "${[p && placeWords(p), h].filter(Boolean).join(" ")}"` : "") };
    }
    return null;
  };
  const put = (el: HTMLElement, side: Place["side"]) => {
    const t = find(el);
    if (!t) return;
    const next = t.now?.side === side ? null : { side, ...(t.now?.width ? { width: t.now.width } : {}) };
    hide();
    view.dispatch({ changes: { from: t.from, to: t.to, insert: t.write(next) }, userEvent: "input.place" });
    lookAt(view, () => t.from); // (what he moves stays under his pointer, not the line his cursor is on)
  };
  const hide = () => ((on = null), bar.remove());
  const over = (e: Event) => {
    const el = (e.target as HTMLElement).closest?.<HTMLElement>(".ln-guest, .ln-image, .cm-image-widget, .cm-page-widget, :not(.ln-guest) > .ln-embed, .ln-frame");
    if (!el || el === on || bar.contains(e.target as Node)) return;
    const t = find(el);
    if (!t) return;
    on = el;
    for (const b of Array.from(bar.children) as HTMLElement[]) b.toggleAttribute("data-on", b.dataset.side === (t.now?.side ?? ""));
    el.append(bar);
  };
  const out = (e: MouseEvent) => on && !on.contains(e.relatedTarget as Node) && hide();
  view.scrollDOM.addEventListener("mouseover", over);
  view.scrollDOM.addEventListener("mouseout", out);
  return {
    update(u: ViewUpdate) {
      if (u.docChanged && on) hide();
    },
    destroy() {
      view.scrollDOM.removeEventListener("mouseover", over);
      view.scrollDOM.removeEventListener("mouseout", out);
    },
  };
});

/** Everything a note's powers add to the editor. It follows the file the editor shows (currentFileField). */
export function liveNoteEditor(): Extension {
  const here = (view: EditorView): number => {
    const p = view.state.selection.main.head;
    return view.state.field(noteField).blocks.findIndex((b) => p >= b.from && p <= b.to);
  };
  const session = (view: EditorView) => sessionOf(view.state.field(noteField).file);
  return [
    // The session is held before the first widget asks for it, and only by a note with code that runs.
    noteField,
    noteAsks(),
    noteValues(),
    ViewPlugin.define((view) => {
      let held: ReturnType<typeof holdSession> | null = null, was: Val | null = null;
      const sync = (v: Val) => {
        if (v.blocks === was?.blocks && v.file === was.file) return;
        const want = v.blocks.length && v.file ? v.file : null;
        if (want !== (held?.session.file ?? null)) {
          held?.release();
          held = want ? holdSession(want) : null;
        }
        was = v;
        held?.session.setCodes(v.blocks.map((b) => b.code), v.blocks.map((b) => b.live));
      };
      sync(view.state.field(noteField));
      return { update: (u: ViewUpdate) => sync(u.state.field(noteField)), destroy: () => (drawnOf(view).forEach(end), results.delete(view), held?.release()) };
    }),
    placer,
    typesOn,
    embedFacet.of((src, alt, title, file) => {
      const k = embedKind(src);
      // (an ordinary note's images and live pages are the editor's own)
      return !file || k === "web" || (!isVc(file) && (k === "image" || k === "page")) ? null : new EmbedWidget(src, alt, title, file);
    }),
    Prec.highest(
      keymap.of([
        {
          key: cmKey("note.run"),
          run: (view) => {
            const i = here(view);
            if (i >= 0) return following.set(view, { key: view.state.field(noteField).keys[i]!, top: view.scrollDOM.scrollTop, till: Infinity }), void session(view)?.run([i]), true;
            // Python that has never been asked to run: this makes it a block that can. The next press runs it.
            const { state } = view, p = state.selection.main.head;
            for (let n = syntaxTree(state).resolveInner(p, -1); ; n = n.parent!) {
              if (n.name === "FencedCode") {
                const l = state.doc.lineAt(n.from), m = /^(.*?(?:`{3,}|~{3,})\s*(?:python3?|py))\s*$/i.exec(l.text);
                if (!m || state.doc.lineAt(p).number === l.number) return false;
                view.dispatch({ changes: { from: l.from + m[1]!.length, to: l.to, insert: " run" }, userEvent: "input.run" });
                return true;
              }
              if (!n.parent) return false;
            }
          },
        },
        { key: cmKey("note.runAll"), run: (view) => (view.state.field(noteField).blocks.length ? (void session(view)?.run("all"), true) : false) },
      ]),
    ),
  ];
}
