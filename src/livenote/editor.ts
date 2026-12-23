// The live editor's part of what a note can do (src/LiveEditor.tsx takes it): the control and the result of each
// ```python run block, embeds, where things stand, and the sections its style speaks of. The words are never touched:
// results stand beside the text as widgets, so typing, undo, copy and the saved bytes are the plain editor's. In a note
// that uses none of it there is nothing here but one look at its text when it changes.
import { EditorState, Prec, RangeSet, StateField, type Extension, type Range } from "@codemirror/state";
import { BlockWrapper, Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import GithubSlugger from "github-slugger";
import { currentFileField, embedFacet, setCurrentFileEffect } from "../livePreview";
import { isVc, noteStyle, placeOf, placeWords, pythonBlocks, runInfo, type Block, type Place } from "./blocks";
import { embedHeight, embedKind, mountEmbed } from "./embeds";
import { keepPlace, lookAt } from "../keepPlace";
import { applyPlace, beside } from "./place";
import { mountControls, mountResult, resultHeight, type ResultView } from "./resultView";
import { holdSession, sessionOf } from "./session";
import { sectionsIn } from "./style";

const views = new WeakMap<HTMLElement, ResultView>();
const samePlace = (a: Place | null, b: Place | null) => a?.side === b?.side && a?.width === b?.width;

/** The nth block's control or result: the same element while he types anywhere, following its block by itself. */
class RunWidget extends WidgetType {
  constructor(readonly file: string, readonly n: number) {
    super();
  }
  eq(o: RunWidget) {
    return o.file === this.file && o.n === this.n;
  }
  toDOM(view: EditorView) {
    // The controls stand in the panel's corner; the element itself has its place in the line, where the cursor is measured.
    const host = document.createElement("span"), s = sessionOf(this.file);
    if (s) views.set(host, mountControls(host.appendChild(document.createElement("span")), s, () => this.n, () => lookAt(view, () => view.state.field(noteField).blocks[this.n]?.from ?? null)));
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
 *  Over once he does anything else. */
const following = new WeakMap<EditorView, { n: number; top: number; till: number; soon?: boolean }>();
function follow(view: EditorView, host: HTMLElement, n: number): void {
  const f = following.get(view);
  if (!f || f.n !== n || !host.isConnected) return;
  if (Date.now() > f.till || Math.abs(view.scrollDOM.scrollTop - f.top) > 2) return void following.delete(view);
  if (!sessionOf(view.state.field(noteField).file)?.rows[n]?.live && f.till === Infinity) f.till = Date.now() + 1200; // (a chart's picture is still to load)
  // Once the editor has measured what just changed: a scroll in the middle of that it would take back.
  if (f.soon) return;
  f.soon = true;
  setTimeout(() => {
    f.soon = false;
    const b = view.state.field(noteField).blocks[n];
    if (following.get(view) !== f || !host.isConnected || !b) return;
    const pane = view.scrollDOM.getBoundingClientRect(), top = view.coordsAtPos(b.from)?.top ?? pane.top;
    const by = Math.min(host.getBoundingClientRect().bottom + 20 - pane.bottom, top - pane.top - 24);
    if (by > 1) view.scrollDOM.scrollTop += by;
    f.top = view.scrollDOM.scrollTop;
  }, 60);
}

class ResultWidget extends WidgetType {
  constructor(readonly file: string, readonly n: number, readonly place: Place | null) {
    super();
  }
  eq(o: ResultWidget) {
    return o.file === this.file && o.n === this.n && samePlace(o.place, this.place);
  }
  get estimatedHeight() {
    return beside(this.place) ? 0 : resultHeight(sessionOf(this.file)?.rows[this.n]?.result ?? null);
  }
  toDOM(view: EditorView) {
    const host = document.createElement("div");
    host.className = `cm-ln-result${beside(this.place) ? " cm-ln-aside" : ""}`;
    const box = host.appendChild(document.createElement("div"));
    applyPlace(box, this.place);
    box.dataset.lnBlock = String(this.n);
    const s = sessionOf(this.file);
    if (s) views.set(host, mountResult(box, s, () => this.n, () => (view.requestMeasure(), follow(view, host, this.n)), (f) => keepPlace(view, f)));
    return host;
  }
  destroy(dom: HTMLElement) {
    views.get(dom)?.destroy();
  }
  // Scrolling and selecting text in an output are its own; the editor's cursor stays put.
  ignoreEvent() {
    return true;
  }
}

const ends = new WeakMap<HTMLElement, () => void>();
class EmbedWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string, readonly title: string | undefined, readonly file: string) {
    super();
  }
  eq(o: EmbedWidget) {
    return o.src === this.src && o.alt === this.alt && o.title === this.title && o.file === this.file;
  }
  get estimatedHeight() {
    return beside(placeOf(this.title)) ? 0 : embedHeight(embedKind(this.src), this.title);
  }
  toDOM(view: EditorView) {
    const host = document.createElement("span");
    ends.set(host, mountEmbed(host, this, () => view.requestMeasure()));
    return host;
  }
  destroy(dom: HTMLElement) {
    ends.get(dom)?.();
    ends.delete(dom);
  }
  // An image is the editor's (a click puts the cursor there); a player, a PDF or a page takes its own input.
  ignoreEvent() {
    return embedKind(this.src) !== "image";
  }
}

// ---------------------------------------------------------------- what the note has

type Val = { file: string; blocks: Block[]; deco: DecorationSet; wraps: RangeSet<BlockWrapper>; /** it has sections or things at a side: their ends follow the text */ laid: boolean };
const NONE = { blocks: [] as Block[], deco: Decoration.none, wraps: RangeSet.empty as RangeSet<BlockWrapper>, laid: false };
const IMAGE = /^\s*!\[[^\]\n]*\]\((?:<[^>\n]+>|[^)\n]+?)\s+"([^"\n]*)"\)\s*$/;
const HEAD = /^(?:ATX|Setext)Heading(\d)$/;
const STOP = /^(?:(?:ATX|Setext)Heading\d|FencedCode|CodeBlock|HorizontalRule|Table)$/;

function look(state: EditorState): Val {
  const file = state.field(currentFileField, false) ?? "", { doc } = state, text = doc.toString();
  const blocks = pythonBlocks(text);
  const placed = /"[^"\n]*\b(?:left|right)\b[^"\n]*"\)/i.test(text);
  const ids = new Set(sectionsIn(noteStyle(text)?.css ?? ""));
  if (!blocks.length && !placed && !ids.size) return { file, ...NONE };
  const at: Range<Decoration>[] = [], wraps: Range<BlockWrapper>[] = [];
  blocks.forEach((b, n) => {
    at.push(Decoration.widget({ widget: new RunWidget(file, n), side: 1 }).range(doc.lineAt(b.from).to));
    at.push(Decoration.widget({ widget: new ResultWidget(file, n, b.place), block: true, side: 1 }).range(b.to));
  });
  const asides = blocks.filter((b) => beside(b.place)).map((b) => b.from);
  if (placed)
    for (let i = 1; i <= doc.lines; i++) {
      const l = doc.line(i), m = l.text.includes("![") ? IMAGE.exec(l.text) : null;
      if (m && beside(placeOf(m[1]))) asides.push(l.from);
    }
  // Up to the last words before `end` (the empty lines before the next heading are the page's), and one short of a line
  // that starts there: a wrapper takes that one too.
  const wrap = (from: number, end: number, attributes: Record<string, string>) => {
    let last = end === doc.length ? doc.lines : doc.lineAt(end).number - 1;
    while (last > 1 && !doc.line(last).length) last--;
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
        wrap(t.from, end, { "data-ln-section": id });
      });
  }
  return { file, blocks, deco: Decoration.set(at, true), wraps: wraps.length ? BlockWrapper.set(wraps, true) : RangeSet.empty, laid: wraps.length > 0 };
}

const noteField = StateField.define<Val>({
  create: look,
  update(v, tr) {
    if (tr.effects.some((e) => e.is(setCurrentFileEffect))) return look(tr.state);
    if (!tr.docChanged) return v.laid && syntaxTree(tr.state) !== syntaxTree(tr.startState) ? look(tr.state) : v;
    // Typing in the words (nothing near that could be a fence, an image, a heading or the style) only moves things.
    let plain = true;
    const old = tr.startState.doc;
    tr.changes.iterChanges((from, to, _a, _b, ins) => {
      if (!plain) return;
      if (ins.lines > 1 || ins.length > 2000 || v.blocks.some((b) => from <= b.to && to >= b.from)) return void (plain = false);
      const l = old.lineAt(from), now = tr.state.doc.lineAt(tr.changes.mapPos(from, -1)).text;
      if (to > l.to || SPECIAL.test(l.text) || SPECIAL.test(now) || (v.laid && (l.from === 0 || !l.length))) plain = false;
    });
    if (!plain) return look(tr.state);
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
  const find = (el: HTMLElement): { from: number; to: number; now: Place | null; write: (p: Place | null) => string } | null => {
    const { state } = view, block = el.closest<HTMLElement>("[data-ln-block]");
    if (block) {
      const b = state.field(noteField).blocks[Number(block.dataset.lnBlock)];
      if (!b) return null;
      const l = state.doc.lineAt(b.from), m = /^(.*?(?:`{3,}|~{3,}))(.*)$/.exec(l.text)!;
      const name = /^\s*(\S+)/.exec(m[2]!)![1]!;
      return { from: l.from + m[1]!.length, to: l.to, now: runInfo(m[2]!)?.place ?? null, write: (p) => `${name} run${p ? ` ${placeWords(p)}` : ""}` };
    }
    const l = state.doc.lineAt(view.posAtDOM(el)), src = el.dataset.src ?? el.querySelector<HTMLElement>("[data-src]")?.dataset.src;
    for (const m of l.text.matchAll(/!\[[^\]\n]*\]\((<[^>\n]+>|[^)\n"]+?)(?:\s+"([^"\n]*)")?\)/g)) {
      if (src && m[1]!.replace(/^<|>$/g, "") !== src) continue;
      const h = /height=\d+/.exec(m[2] ?? "")?.[0], end = l.from + m.index + m[0].length - 1, start = l.from + m.index + m[0].indexOf(m[1]!) + m[1]!.length;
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
  };
  const hide = () => ((on = null), bar.remove());
  const over = (e: Event) => {
    const el = (e.target as HTMLElement).closest?.<HTMLElement>(".ln-image, .cm-image-widget, .cm-page-widget, .ln-embed, .ln-frame");
    if (!el || el === on || bar.contains(e.target as Node)) return;
    const t = find(el);
    if (!t) return;
    on = el;
    for (const b of Array.from(bar.children) as HTMLElement[]) b.toggleAttribute("data-on", b.dataset.side === (t.now?.side ?? ""));
    el.append(bar);
  };
  const out = (e: MouseEvent) => on && !on.contains(e.relatedTarget as Node) && hide();
  view.contentDOM.addEventListener("mouseover", over);
  view.contentDOM.addEventListener("mouseout", out);
  return {
    update(u: ViewUpdate) {
      if (u.docChanged && on) hide();
    },
    destroy() {
      view.contentDOM.removeEventListener("mouseover", over);
      view.contentDOM.removeEventListener("mouseout", out);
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
        held?.session.setCodes(v.blocks.map((b) => b.code));
      };
      sync(view.state.field(noteField));
      return { update: (u: ViewUpdate) => sync(u.state.field(noteField)), destroy: () => held?.release() };
    }),
    placer,
    embedFacet.of((src, alt, title, file) => {
      const k = embedKind(src);
      // (an ordinary note's images and live pages are the editor's own)
      return !file || k === "web" || (!isVc(file) && (k === "image" || k === "page")) ? null : new EmbedWidget(src, alt, title, file);
    }),
    Prec.highest(
      keymap.of([
        {
          key: "Shift-Enter",
          run: (view) => {
            const i = here(view);
            if (i >= 0) return following.set(view, { n: i, top: view.scrollDOM.scrollTop, till: Infinity }), void session(view)?.run([i]), true;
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
        { key: "Mod-Shift-Enter", run: (view) => (view.state.field(noteField).blocks.length ? (void session(view)?.run("all"), true) : false) },
      ]),
    ),
  ];
}
