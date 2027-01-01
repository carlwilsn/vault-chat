// The live editor's in-place preview (CodeMirror decorations): headings,
// emphasis, links, lists, quotes, code, rules, images, tables, HTML blocks
// and math render where they are written, and turn back into source where
// the cursor is.
//
// It agrees with the viewer by construction where it can:
//   • math: the same scanner as the viewer (mdMath.scanMath) decides what is
//     math — `$…$`, `$$…$$`, `\(…\)`, `\[…\]`; never inside code, never a
//     currency `$`, and an escaped `\$` stays text;
//   • tables and HTML blocks: rendered by the viewer's own pipeline
//     (mdHtml.markdownHtml), so a cell shows exactly what the viewer shows
//     (pipes in code and math, alignment, escapes) and raw HTML is sanitised
//     — it used to be set as innerHTML unfiltered, so a note's
//     `<img onerror=…>` ran in edit mode.
import { EditorSelection, EditorState, RangeSet, StateEffect, StateField } from "@codemirror/state";
import type { Extension, Range, Transaction } from "@codemirror/state";
import { BlockWrapper, EditorView, Decoration, ViewPlugin, WidgetType } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import type { Tree } from "@lezer/common";
import { invoke } from "@tauri-apps/api/core";
import katex from "katex";
import { scanMath, texForRender, type MathSpan } from "./mdMath";
import { SPACED_DEST_RE, localPathFromUrl, safeUrl } from "./mdPipeline";
import { markdownHtml } from "./mdHtml";
import { isHtmlSrc } from "./inlineHtml";
import { isPlayable } from "./fileKind";
import { askedTurned, reviewing, setShown, tintAt, tintOf, underReview } from "./noteReview";
import { tintBlock, tintTex, type BlockTint } from "./plugins/ask/tint";
import { drawFence, fenceOf, languageOf, wrapFence, type Fence } from "./codeBlocks";
import { insetOf, listLine } from "./liveLists";
import { changedRev, onFileChanged, useChangedFiles } from "./changedFiles";
import { drawingOf } from "./drawings";

const hideDeco = Decoration.replace({});

/** The same Ctrl+K tint on a block (src/noteReview.ts), or none. */
const sameTint = (a: BlockTint | null, b: BlockTint | null) => a?.other === b?.other && a?.cls === b?.cls;

/** What stands beside a block in a quote or a list (`--q` bars, `--l` columns): App.css `.lp-in`. */
function inset(el: HTMLElement, at: string) {
  if (!at) return;
  el.classList.add("lp-in");
  el.style.cssText += at;
}

/** A rendered fragment of markdown (a table, an HTML block), through the viewer's pipeline. Block quote / list prefixes on
 *  its lines go first. */
class RenderedBlockWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly kind: "table" | "html",
    readonly inset = "",
    readonly tint: BlockTint | null = null,
  ) {
    super();
  }
  eq(other: RenderedBlockWidget) {
    return other.src === this.src && other.kind === this.kind && other.inset === this.inset && sameTint(other.tint, this.tint);
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    // Spacing is PADDING on the wrapper, not margin on the table: CodeMirror
    // measures a block widget by its border-box height, which excludes
    // margin — a margin makes clicks below it land too low. (note 2c611cee)
    wrap.className = this.kind === "table" ? "cm-table-wrap" : "cm-html-block";
    // Rendered HTML flows as HTML: the editor's `white-space: pre-wrap` would
    // turn the whitespace between tags into blank lines above the table.
    wrap.style.whiteSpace = "normal";
    wrap.innerHTML = markdownHtml(this.src, "note").trim();
    inset(wrap, this.inset);
    if (this.kind === "table") wrap.querySelectorAll("table").forEach((t) => t.classList.add("cm-table"));
    if (this.tint) {
      const was = this.tint.other === null ? null : document.createElement("div");
      if (was) was.innerHTML = markdownHtml(this.tint.other!, "note").trim();
      tintBlock(wrap, was, this.tint.cls);
    }
    if (this.kind === "table") wrap.addEventListener("mousedown", (e) => clickIntoTable(view, wrap, e));
    return wrap;
  }
  ignoreEvent(e: Event) {
    return this.kind === "table" && e.type === "mousedown" && !!(e.target as Element).closest?.("td, th");
  }
}

/** A click in a rendered table puts the cursor in that cell of its source, at that letter when the cell is plain words. */
function clickIntoTable(view: EditorView, wrap: HTMLElement, e: MouseEvent) {
  const cell = (e.target as Element).closest<HTMLTableCellElement>("td, th"), tr = cell?.closest("tr");
  if (e.button !== 0 || !cell || !tr) return;
  e.preventDefault();
  const { doc } = view.state, row = Array.from(wrap.querySelectorAll("tr")).indexOf(tr);
  const line = doc.line(Math.min(doc.lines, doc.lineAt(view.posAtDOM(wrap)).number + (row ? row + 1 : 0)));
  const c = cellsOf(line.text)[cell.cellIndex];
  const hit = caretAt(e.clientX, e.clientY), plain = c && cell.textContent === line.text.slice(c[0], c[1]) && hit && cell.contains(hit.node) && cell.childNodes.length === 1;
  view.dispatch({ selection: { anchor: c ? line.from + (plain ? c[0] + hit!.offset : c[1]) : line.to }, scrollIntoView: true, userEvent: "select" });
  view.focus();
}
/** Where each cell's words are in a table's source row: [start, end], without the spaces around them. */
export function cellsOf(row: string): [number, number][] {
  const out: [number, number][] = [], lead = /^[ \t>]*/.exec(row)![0].length;
  let at = row[lead] === "|" ? lead + 1 : lead, tick = "";
  for (let i = at; i <= row.length; i++) {
    const ch = row[i];
    if (ch === "\\") { i++; continue; }
    if (ch === "`") { const run = /^`+/.exec(row.slice(i))![0]; tick = tick === run ? "" : tick || (row.indexOf(run, i + run.length) > 0 ? run : ""); i += run.length - 1; continue; }
    if (i < row.length && (ch !== "|" || tick)) continue;
    const t = row.slice(at, i);
    if (i < row.length || t.trim()) { const s = at + (t.trim() ? t.length - t.trimStart().length : Math.min(1, t.length)); out.push([s, s + t.trim().length]); }
    at = i + 1;
  }
  return out;
}

/** The text node and offset under a point (caretPositionFromPoint where there is one). */
function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const d = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
  if (d.caretPositionFromPoint) {
    const p = d.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : null;
  }
  const r = document.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

/** Words drawn in place of their source (a wiki link's name, `&amp;`). */
class WordsWidget extends WidgetType {
  constructor(readonly text: string, readonly cls: string, /** `&amp;`: the letter it names. */ readonly entity = false) {
    super();
  }
  eq(o: WordsWidget) {
    return o.text === this.text && o.cls === this.cls;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = this.cls;
    if (this.entity && /^&#?\w+;$/.test(this.text)) el.innerHTML = this.text;
    else el.textContent = this.text;
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

// Replaces the `---` (or `***`/`___`) source on a horizontal-rule line
// with a thin rule that mirrors view mode's <hr>. Click the line and
// `lineActive` flips, so the widget is dropped and the raw chars come
// back for editing.
class HrWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-hr-widget";
    el.setAttribute("aria-hidden", "true");
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

// Tracks which file this editor is showing, so ImageWidget can resolve
// relative `![alt](./foo.png)` paths against the right base directory.
export const setCurrentFileEffect = StateEffect.define<string | null>();
export const currentFileField = StateField.define<string | null>({
  create: () => null,
  update: (val, tr) => {
    for (const e of tr.effects) {
      if (e.is(setCurrentFileEffect)) return e.value;
    }
    return val;
  },
});

// Resolve a possibly-relative image src against the file the editor is
// showing (MarkdownView's resolution: `%20` decoded, file:// dropped).
export function resolveImageSrc(baseFile: string, rel: string): string {
  const cleaned = localPathFromUrl(rel);
  if (/^([a-zA-Z]:[\/\\]|[\/\\])/.test(cleaned)) return cleaned;
  const sep = baseFile.includes("\\") ? "\\" : "/";
  const baseParts = baseFile.slice(0, baseFile.lastIndexOf(sep)).split(sep);
  const relParts = cleaned.replace(/^\.\/+/, "").split(/[\/\\]/);
  for (const p of relParts) {
    if (p === "..") baseParts.pop();
    else if (p && p !== ".") baseParts.push(p);
  }
  return baseParts.join(sep);
}

const IMAGE_EXT_MIME: Record<string, string> = {
  svg: "image/svg+xml",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
};

// Module-level cache so re-rendering the same image (a cursor move forces a
// buildDecorations pass) doesn't re-read bytes from disk every time. Keyed by
// the file's change count (src/changedFiles.ts): a file that arrives or
// changes later (a box sync merge, the agent's write) is read again. A failed
// read is never kept, so the next change tries again.
const imageBlobCache = new Map<string, { rev: number; url: Promise<string> }>();

export function imageBlobUrl(resolved: string): Promise<string> {
  const rev = changedRev(useChangedFiles.getState(), resolved);
  const hit = imageBlobCache.get(resolved);
  if (hit && hit.rev === rev) return hit.url;
  const url = (async () => {
    const drawing = drawingOf(resolved);
    const drawn = () => URL.createObjectURL(new Blob([drawing!.svg], { type: "image/svg+xml" }));
    if (drawing && !drawing.done) return drawn();
    let bytes: number[];
    try {
      bytes = await invoke<number[]>("read_binary_file", { path: resolved });
    } catch (e) {
      if (drawing) return drawn();
      throw e;
    }
    const dot = resolved.lastIndexOf(".");
    const ext = dot > 0 ? resolved.slice(dot + 1).toLowerCase() : "";
    const mime = IMAGE_EXT_MIME[ext] ?? `image/${ext || "png"}`;
    return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
  })();
  imageBlobCache.set(resolved, { rev, url });
  url.then(
    () => hit && void hit.url.then((old) => URL.revokeObjectURL(old), () => {}),
    () => imageBlobCache.get(resolved)?.url === url && imageBlobCache.delete(resolved),
  );
  return url;
}

/** Each drawn image widget's follow of its file's changes (stopped in destroy). */
const imageWatches = new WeakMap<HTMLElement, () => void>();

/** A picture's height is known only once it loads. The editor looks at its lines again when the page's height changes,
 *  which a short note's does not (it is as tall as the window): told so, or clicks and the Ctrl+K box go by the old heights. */
function measureAgain(view: EditorView) {
  const seen = (view as unknown as { viewState?: { mustMeasureContent?: unknown } }).viewState;
  if (seen) seen.mustMeasureContent ||= true;
  view.requestMeasure();
}

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly baseFile: string | null,
    /** Under its source, which the cursor is on. */
    readonly under = false,
    /** Of an edit under review. */
    readonly tint: string | null = null,
  ) {
    super();
  }
  eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt && other.baseFile === this.baseFile && other.under === this.under && other.tint === this.tint;
  }
  look() {
    return `cm-image-widget${this.under ? " cm-image-under" : ""}${this.tint === null ? "" : ` vc-w vc-picture ${this.tint}`}`;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = this.look();
    const img = document.createElement("img");
    img.alt = this.alt;
    img.addEventListener("load", () => measureAgain(view));
    // The file it shows (LookAtScreen names the images in view by it).
    img.setAttribute("data-src", this.src);
    wrap.appendChild(img);
    const fallback = () => {
      const el = document.createElement("span");
      el.className = "cm-image-fallback";
      el.textContent = `image not found: ${this.src}${this.alt ? ` (${this.alt})` : ""}`;
      wrap.replaceChildren(el);
    };
    // External / data / blob URLs go straight in (a javascript: one never).
    if (/^(https?:|data:|blob:)/i.test(this.src)) {
      const ok = safeUrl(this.src, "src");
      if (ok) img.src = ok;
      else fallback();
      return wrap;
    }
    if (!this.baseFile) {
      fallback();
      return wrap;
    }
    const resolved = resolveImageSrc(this.baseFile, this.src);
    let gen = 0;
    const load = () => {
      const mine = ++gen;
      imageBlobUrl(resolved).then(
        (url) => {
          if (mine !== gen) return;
          img.src = url;
          if (img.parentNode !== wrap) wrap.replaceChildren(img);
        },
        (err) => {
          if (mine !== gen) return;
          console.warn("[live-editor] image load failed:", resolved, err);
          fallback();
        },
      );
    };
    load();
    // Not there yet (the note synced ahead of it) or changed since: shown when its file lands.
    imageWatches.set(wrap, onFileChanged(resolved, load));
    return wrap;
  }
  destroy(dom: HTMLElement) {
    imageWatches.get(dom)?.();
    imageWatches.delete(dom);
  }
  ignoreEvent() {
    return false;
  }
}

/** A vault .html in image syntax: the live page a chat shows (InlineHtmlFrame's NotePageEmbed, a React root of its own
 *  in the widget). eq() keeps one frame across rebuilds (typing elsewhere, a cursor move), so the page keeps its state;
 *  its own clicks and keys stay its own (ignoreEvent). */
const pageRoots = new WeakMap<HTMLElement, { unmount(): void }>();
function unmountRoot(dom: HTMLElement) {
  const root = pageRoots.get(dom);
  pageRoots.delete(dom);
  // Not inside CodeMirror's own update (React warns on a synchronous unmount during a render it did not start).
  queueMicrotask(() => root?.unmount());
}
class PageWidget extends WidgetType {
  constructor(
    readonly path: string,
    readonly alt: string,
    readonly sizeHint: string | undefined,
  ) {
    super();
  }
  eq(other: PageWidget) {
    return other.path === this.path && other.alt === this.alt && other.sizeHint === this.sizeHint;
  }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-page-widget";
    wrap.style.display = "block";
    wrap.style.whiteSpace = "normal";
    let gone = false;
    pageRoots.set(wrap, { unmount: () => void (gone = true) });
    // Loaded when drawn: the headless tests of this file never pull in React and the app.
    void import("./InlineHtmlFrame").then(({ mountNotePage }) => {
      if (!gone) pageRoots.set(wrap, mountNotePage(wrap, this.path, this.alt, this.sizeHint));
    });
    return wrap;
  }
  destroy(dom: HTMLElement) {
    unmountRoot(dom);
  }
  ignoreEvent() {
    return true;
  }
}

/** A video or a sound in image syntax: the player a chat shows (NoteVideo, a React root of its own), which keeps playing
 *  through typing elsewhere (eq) and the cursor coming to it (updateDOM). */
class VideoWidget extends ImageWidget {
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = this.look();
    wrap.style.whiteSpace = "normal";
    const web = /^(https?:|blob:)/i.test(this.src);
    const path = web || !this.baseFile ? null : resolveImageSrc(this.baseFile, this.src);
    let gone = false;
    pageRoots.set(wrap, { unmount: () => void (gone = true) });
    void import("./NoteVideo").then(({ mountNoteVideo }) => {
      if (!gone) pageRoots.set(wrap, mountNoteVideo(wrap, { path, src: this.src, alt: this.alt, onSize: () => measureAgain(view) }));
    });
    return wrap;
  }
  updateDOM(dom: HTMLElement, _view: EditorView, from?: WidgetType) {
    if (!(from instanceof VideoWidget) || from.src !== this.src || from.alt !== this.alt || from.baseFile !== this.baseFile) return false;
    dom.className = this.look();
    return true;
  }
  destroy(dom: HTMLElement) {
    unmountRoot(dom);
  }
  ignoreEvent() {
    return true;
  }
}

class MathWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly display: boolean,
    readonly inset = "",
    readonly tint: BlockTint | null = null,
  ) {
    super();
  }
  eq(other: MathWidget) {
    return other.src === this.src && other.display === this.display && other.inset === this.inset && sameTint(other.tint, this.tint);
  }
  toDOM() {
    const el = document.createElement(this.display ? "div" : "span");
    el.className = this.display ? "cm-math-block" : "cm-math-inline";
    inset(el, this.inset);
    if (this.tint) {
      // Its changed symbols; where they can't be set apart, the formula.
      for (const tex of tintTex(this.src, this.tint.other, this.tint.cls)) {
        try {
          katex.render(tex, el, { displayMode: this.display, throwOnError: true, strict: "ignore", trust: (c) => c.command === "\\htmlClass" });
          return el;
        } catch {
          /* the next way of setting them apart */
        }
      }
      const f = el.appendChild(document.createElement("span"));
      f.className = `vc-w ${this.display ? "vc-formula " : ""}${this.tint.cls}`;
      katex.render(this.src, f, { displayMode: this.display, throwOnError: false, strict: "ignore", trust: false });
      return el;
    }
    try {
      katex.render(this.src, el, { displayMode: this.display, throwOnError: false, strict: "ignore", trust: false });
    } catch {
      el.textContent = this.src;
    }
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

const texTokenRe = /\\[a-zA-Z@]+|\\[{}\\$_^&%#()[\]]|\$\$|\$|[{}]|\^|_|[0-9]+(?:\.[0-9]+)?/g;

function applyTexTokens(builder: Range<Decoration>[], doc: EditorState["doc"], from: number, to: number) {
  builder.push(Decoration.mark({ class: "cm-math-src" }).range(from, to));
  const src = doc.sliceString(from, to);
  texTokenRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = texTokenRe.exec(src))) {
    const s = from + m.index;
    const e = s + m[0].length;
    const tok = m[0];
    let cls: string;
    if (tok === "$" || tok === "$$" || /^\\[()[\]]$/.test(tok)) cls = "cm-tex-delim";
    else if (tok.startsWith("\\") && /^[\\][a-zA-Z@]+$/.test(tok)) cls = "cm-tex-cmd";
    else if (tok.startsWith("\\")) cls = "cm-tex-esc";
    else if (tok === "{" || tok === "}") cls = "cm-tex-brace";
    else if (tok === "^" || tok === "_") cls = "cm-tex-sub";
    else cls = "cm-tex-num";
    builder.push(Decoration.mark({ class: cls }).range(s, e));
  }
}

export function activeLineSet(state: EditorState): Set<number> {
  const s = new Set<number>();
  if (state.facet(reviewing)) return s;
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let i = a; i <= b; i++) s.add(i);
  }
  return s;
}

/** Strip each line's quote / indentation prefix from a block's source. */
function dedentBlock(src: string): string {
  return src
    .split("\n")
    .map((l, i) => (i === 0 ? l : l.replace(/^[ \t]*(?:>[ \t]?)*[ \t]*/, "")))
    .join("\n");
}

const INLINE_NODES = new Set(["StrongEmphasis", "Emphasis", "Strikethrough", "InlineCode", "Link", "Escape", "HardBreak", "URL", "Autolink"]);
const MARKED: Record<string, [cls: string, mark: string]> = { StrongEmphasis: ["cm-strong", "EmphasisMark"], Emphasis: ["cm-em", "EmphasisMark"], Strikethrough: ["cm-strike", "StrikethroughMark"] };
const WIKI = /(!?)\[\[([^\[\]\n|#^]*)(#[^\[\]\n|]*)?(?:\|([^\[\]\n]*))?\]\]/g;

/** `tree`: the parse to read (tests pass a complete one; the editor reads
 *  whatever the incremental parser has so far). `found` gets the note's code
 *  blocks and what wraps them (src/codeBlocks.ts). `only`: just this
 *  top-level block (a letter typed in it changes no other). */
type Found = { fences: Fence[]; wraps: Range<BlockWrapper>[][]; /** What shows its source while the cursor touches it: from, to, from, to … */ spans: number[] };
export function buildDecorations(state: EditorState, tree: Tree = syntaxTree(state), found?: Found, only?: { from: number; to: number }): DecorationSet {
  const builder: Range<Decoration>[] = [];
  const doc = state.doc;
  const base = only?.from ?? 0;
  const text = only ? doc.sliceString(only.from, only.to) : doc.toString();
  const seen = state.field(caretSeen, false) !== false;
  const active = seen ? activeLineSet(state) : new Set<number>();
  const insetAt = (line: number) => { const { q, l } = insetOf(state, line - 1); return `${q ? `--q:${q};` : ""}${l ? `--l:${l};` : ""}`; };
  /** From the line's start when only a quote's or a list's prefix stands before the block. */
  const blockFrom = (from: number) => { const l = doc.lineAt(from); return /^[ \t>]*$/.test(doc.sliceString(l.from, from)) ? l.from : from; };
  let refs: Set<string> | null = null;
  const defined = (label: string) => (refs ??= new Set(Array.from(doc.toString().matchAll(/^ {0,3}\[([^\]\n]+)\]:/gm), (m) => m[1].toLowerCase()))).has(label.toLowerCase());
  const lineActive = (pos: number) => active.has(doc.lineAt(pos).number);
  const rangeActive = (from: number, to: number) => {
    const a = doc.lineAt(from).number;
    const b = doc.lineAt(to).number;
    for (let i = a; i <= b; i++) if (active.has(i)) return true;
    return false;
  };
  const spanActive = (from: number, to: number) => {
    found?.spans.push(from, to);
    if (!seen || state.facet(reviewing)) return false;
    for (const r of state.selection.ranges) {
      if (r.from <= to && r.to >= from) return true;
    }
    return false;
  };

  // A formula under review, against its TeX as it was (without its delimiters).
  const mathTint = (from: number, to: number): BlockTint | null => {
    const t = tintOf(state, from, to);
    const was = t?.other ? scanMath(t.other).spans[0] : undefined;
    const fence = t?.other && /^\s*(?:```|~~~)\s*math\s*\n([\s\S]*?)\n\s*(?:```|~~~)$/.exec(t.other)?.[1];
    return t && { ...t, other: was ? texForRender(was, t.other!) : (fence ?? null) };
  };

  // A formula among words: tinted when they are (a word like them), only its changed part when it was there before.
  const lineMathTint = (m: MathSpan, tex: string): BlockTint | null => {
    const cls = tintAt(state, m.from, m.to);
    if (cls === null) return null;
    const line = doc.lineAt(m.from);
    const other = tintOf(state, line.from, line.to)?.other;
    const was = other ? scanMath(other).spans : [];
    const now = math.filter((x) => x.from >= line.from && x.to <= line.to);
    const old = was.length === now.length ? texForRender(was[now.indexOf(m)]!, other!) : null;
    return { other: old === tex ? null : old, cls };
  };

  // Math first: what the viewer renders as math (scanMath), so emphasis
  // marks inside TeX (`$a_1 * b_2$`) are never hidden as markdown.
  const scan = scanMath(text);
  const math: MathSpan[] = scan.spans.map((m) => (base ? { ...m, from: m.from + base, to: m.to + base } : m));
  const code = scan.code.map(([a, b]) => [a + base, b + base]);
  const inMath = (from: number, to: number) => math.some((m) => from < m.to && to > m.from);
  // A markdown inline node that starts or ends inside a formula is TeX
  // misread as markdown; one that merely contains a formula is fine.
  const edgeInMath = (from: number, to: number) =>
    math.some((m) => (from > m.from && from < m.to) || (to > m.from && to < m.to));
  // Blocks replaced whole by a widget (an inactive table / HTML block): the
  // math inside them is rendered by that widget.
  const widgetBlocks: Array<[number, number]> = [];

  tree.iterate({
    from: only?.from,
    to: only?.to,
    enter: (node) => {
      const name = node.name;
      const nFrom = node.from;
      const nTo = node.to;

      if (INLINE_NODES.has(name) && edgeInMath(nFrom, nTo)) return false;

      if (name.startsWith("ATXHeading")) {
        const level = parseInt(name.slice("ATXHeading".length), 10);
        builder.push(Decoration.line({ class: `cm-h cm-h${level}` }).range(doc.lineAt(nFrom).from));
        if (!lineActive(nFrom)) {
          node.node.getChildren("HeaderMark").forEach((m) => {
            const l = doc.lineAt(m.from), closing = m.from > nFrom;
            const from = closing ? l.from + l.text.slice(0, m.from - l.from).trimEnd().length : m.from;
            const end = closing ? m.to : m.to + /^[ \t]*/.exec(l.text.slice(m.to - l.from))![0].length;
            if (end > from) builder.push(hideDeco.range(from, end));
          });
        }
        return;
      }

      // Setext headings: a line of text followed by `===` or `---` is a
      // heading in CommonMark; show it as the viewer will.
      if (name === "SetextHeading1" || name === "SetextHeading2") {
        const level = name === "SetextHeading1" ? 1 : 2;
        const startLine = doc.lineAt(nFrom).number;
        const endLine = doc.lineAt(nTo).number;
        for (let ln = startLine; ln < endLine; ln++) {
          builder.push(Decoration.line({ class: `cm-h cm-h${level}` }).range(doc.line(ln).from));
        }
        if (!rangeActive(nFrom, nTo)) {
          const under = doc.line(endLine);
          builder.push(Decoration.line({ class: "cm-gone" }).range(under.from));
          builder.push(hideDeco.range(under.from, under.to));
        }
        return;
      }

      const marked = MARKED[name];
      if (marked) {
        builder.push(Decoration.mark({ class: marked[0] }).range(nFrom, nTo));
        if (!spanActive(nFrom, nTo)) node.node.getChildren(marked[1]).forEach((m) => builder.push(hideDeco.range(m.from, m.to)));
        return;
      }

      // `\*` is a star; a `\` that ends a line is a line break. The backslash shows while the cursor is at it.
      if (name === "Escape" || name === "HardBreak") {
        if (!inMath(nFrom, nTo) && doc.sliceString(nFrom, nFrom + 1) === "\\" && !spanActive(nFrom, name === "Escape" ? nTo : nFrom + 1)) builder.push(hideDeco.range(nFrom, nFrom + 1));
        return;
      }

      if (name === "Entity") {
        if (!inMath(nFrom, nTo) && !spanActive(nFrom, nTo)) builder.push(Decoration.replace({ widget: new WordsWidget(doc.sliceString(nFrom, nTo), "", true) }).range(nFrom, nTo));
        return;
      }

      if (name === "InlineCode") {
        builder.push(Decoration.mark({ class: "cm-code" }).range(nFrom, nTo));
        if (!spanActive(nFrom, nTo)) {
          node.node.getChildren("CodeMark").forEach((m) => {
            builder.push(hideDeco.range(m.from, m.to));
          });
        }
        return false;
      }

      if (name === "Link") {
        const marks = node.node.getChildren("LinkMark"), shut = marks[1], label = node.node.getChild("LinkLabel");
        if (!shut || shut.from <= marks[0].to) return;
        // `[words](address)`, or `[words][name]` / `[name]` with `[name]: address` somewhere. Else just brackets.
        const to = marks.length > 2;
        if (!to && !defined(label && label.to - label.from > 2 ? doc.sliceString(label.from + 1, label.to - 1) : doc.sliceString(marks[0].to, shut.from))) return;
        if (!spanActive(nFrom, nTo)) {
          builder.push(hideDeco.range(nFrom, marks[0].to));
          builder.push(hideDeco.range(shut.from, nTo));
          builder.push(Decoration.mark({ class: "cm-link" }).range(marks[0].to, shut.from));
        } else builder.push(Decoration.mark({ class: "cm-link" }).range(nFrom, nTo));
        return;
      }
      if (name === "Autolink") {
        builder.push(Decoration.mark({ class: "cm-link" }).range(nFrom, nTo));
        if (!spanActive(nFrom, nTo)) node.node.getChildren("LinkMark").forEach((m) => builder.push(hideDeco.range(m.from, m.to)));
        return false;
      }
      if (name === "URL") {
        if (!/^(Link|Image|Autolink|LinkReference)$/.test(node.node.parent?.name ?? "")) builder.push(Decoration.mark({ class: "cm-link" }).range(nFrom, nTo));
        return;
      }

      // A quote inside a list item (`- > words`); a quote of its own is src/liveLists.ts's.
      if (name === "QuoteMark") {
        const l = doc.lineAt(nFrom), n = l.number - 1;
        if (!listLine(state, n) || insetOf(state, n).q) return;
        builder.push(Decoration.line({ class: "lp-qi" }).range(l.from));
        if (!active.has(l.number)) builder.push(hideDeco.range(nFrom, nTo + (doc.sliceString(nTo, nTo + 1) === " " ? 1 : 0)));
        return;
      }

      // The note's settings (`---` … `---` at its top): the viewer leaves them out; here they are quiet text.
      if (name === "FrontMatter") {
        for (let n = 1, end = doc.lineAt(nTo).number; n <= end; n++) builder.push(Decoration.line({ class: "cm-front" }).range(doc.line(n).from));
        widgetBlocks.push([nFrom, nTo]);
        return false;
      }

      // An HTML comment: the viewer hides it; here it stays (it's the
      // user's text) but reads as a quiet aside.
      if (name === "CommentBlock" || name === "Comment") {
        builder.push(Decoration.mark({ class: "cm-html-comment" }).range(nFrom, nTo));
        return false;
      }

      if (name === "FencedCode") {
        const f = fenceOf(doc, node.node);
        if (!f) return false;
        f.inset = insetAt(f.open);
        // ```math renders as display math in the viewer (rehype-katex); here too, until the cursor is in it.
        if (languageOf(f.info) === "math" && f.close && f.last >= f.first && !rangeActive(nFrom, nTo)) {
          const body = doc.sliceString(doc.line(f.first).from, doc.line(f.last).to);
          builder.push(Decoration.replace({ widget: new MathWidget(dedentBlock("\n" + body).trim(), true, f.inset, mathTint(f.from, f.to)), block: true }).range(f.from, f.to));
          widgetBlocks.push([f.from, f.to]);
          return false;
        }
        const typing = seen && state.selection.main.empty && lineActive(f.markAt);
        found?.fences.push(f);
        drawFence(doc, f, typing, builder);
        if (found) {
          const own: Range<BlockWrapper>[] = [];
          wrapFence(doc, f, typing, own);
          found.wraps.push(own);
        }
        return false;
      }

      // Code by its four spaces: the same panel. The spaces show (as space) only while the cursor is in it.
      if (name === "CodeBlock") {
        const a = doc.lineAt(nFrom), b = doc.lineAt(nTo), here = rangeActive(nFrom, nTo), lead = nFrom - a.from;
        for (let n = a.number; n <= b.number; n++) {
          const l = doc.line(n), p = Math.min(lead, /^[ \t>]*/.exec(l.text)![0].length);
          builder.push(Decoration.line({ class: "cm-cb" }).range(l.from));
          if (p && !here) builder.push(hideDeco.range(l.from, l.from + p));
        }
        const at = insetAt(a.number);
        if (found && b.to > a.from) found.wraps.push([BlockWrapper.create({ tagName: "div", attributes: { class: "cm-cb-panel", ...(at ? { style: at } : {}) } }).range(a.from, b.to), BlockWrapper.create({ tagName: "div", attributes: { class: "cm-cb-scroll" } }).range(a.from, b.to - 1)]);
        return false;
      }

      if (name === "Table" || name === "HTMLBlock") {
        if (!rangeActive(nFrom, nTo)) {
          const src = dedentBlock(doc.sliceString(nFrom, nTo)), from = blockFrom(nFrom);
          builder.push(Decoration.replace({ widget: new RenderedBlockWidget(src, name === "Table" ? "table" : "html", insetAt(doc.lineAt(nFrom).number), tintOf(state, nFrom, nTo)), block: true }).range(from, nTo));
          widgetBlocks.push([from, nTo]);
          return false;
        }
        return;
      }

      if (name === "HorizontalRule") {
        if (!lineActive(nFrom)) {
          builder.push(Decoration.replace({ widget: new HrWidget() }).range(nFrom, nTo));
        }
        return;
      }
    },
  });

  for (const m of math) {
    if (widgetBlocks.some(([a, b]) => m.from >= a && m.to <= b)) continue;
    if (spanActive(m.from, m.to)) {
      // The cursor is in this formula: its source, tokenised. Other formulas
      // on the same line stay rendered.
      applyTexTokens(builder, doc, m.from, m.to);
      continue;
    }
    const tex = texForRender(base ? { ...m, from: m.from - base, to: m.to - base } : m, text);
    if (m.display) {
      // A block widget only when the formula owns its lines; inside a list
      // item or a quote (`1. $$…`, `> $$…`) a display widget sits in the line.
      const from = blockFrom(m.from), line = doc.lineAt(m.from);
      const block = from === line.from && /^[ \t]*$/.test(doc.sliceString(m.to, doc.lineAt(m.to).to));
      builder.push(Decoration.replace({ widget: new MathWidget(tex, true, block ? insetAt(line.number) : "", block ? mathTint(m.from, m.to) : lineMathTint(m, tex)), block }).range(block ? from : m.from, m.to));
    } else {
      builder.push(Decoration.replace({ widget: new MathWidget(tex, false, "", lineMathTint(m, tex)) }).range(m.from, m.to));
    }
  }

  // An image renders in place of its source; with the cursor on it, its source shows and the image stays, under it.
  const drawImage = (s: number, e: number, src: string, alt: string) => {
    const on = spanActive(s, e);
    const t = tintOf(state, s, e);
    const widget = new (isPlayable(src) ? VideoWidget : ImageWidget)(src, alt, state.field(currentFileField, false) ?? null, on, t && !t.other?.includes(state.sliceDoc(s, e)) ? t.cls : null);
    builder.push(on ? Decoration.widget({ widget, side: 1 }).range(e) : Decoration.replace({ widget }).range(s, e));
  };
  // `![alt](src)`: not inside code, math or a rendered block.
  if (text.indexOf("![") !== -1) {
    const baseFile = state.field(currentFileField, false) ?? null;
    const inCode = (pos: number) => code.some(([a, b]) => pos >= a && pos < b);
    const imageRe = /!\[([^\]\n]*)\]\((<[^>\n]+>|[^)\n]+?)\)/g;
    for (let ln = doc.lineAt(base).number, end = doc.lineAt(base + text.length).number; ln <= end; ln++) {
      const line = doc.line(ln);
      if (line.text.indexOf("![") === -1) continue;
      imageRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = imageRe.exec(line.text))) {
        const s = line.from + m.index;
        const e = s + m[0].length;
        if (inCode(s) || inMath(s, e) || widgetBlocks.some(([a, b]) => s >= a && e <= b)) continue;
        const target = m[2].trim().replace(/^<|>$/g, "");
        const raw = target.replace(/\s+"[^"]*"$/, "");
        // A page beside the note (not a web address): live, as in a chat; its title is a size (`"height=640"`).
        if (isHtmlSrc(raw) && baseFile && !/^(https?|data|blob):/i.test(raw)) {
          if (!lineActive(line.from)) builder.push(Decoration.replace({ widget: new PageWidget(resolveImageSrc(baseFile, raw), m[1], /\s+"([^"]*)"$/.exec(target)?.[1]) }).range(s, e));
          continue;
        }
        drawImage(s, e, raw, m[1]);
      }
    }
  }

  // `[notes](Week 3/Lecture notes.md)`: a link in the viewer (mdPipeline.ts), not to the markdown parser.
  if (text.includes("](")) {
    for (const m of text.matchAll(SPACED_DEST_RE)) {
      const s = base + m.index, e = s + m[0].length, open = s + m[1].length - 2;
      if (m[1][0] === "!" || code.some(([a, b]) => s < b && e > a) || inMath(s, e) || widgetBlocks.some(([a, b]) => s >= a && e <= b)) continue;
      const here = spanActive(s, e);
      builder.push(Decoration.mark({ class: "cm-link" }).range(here ? s : s + 1, here ? e : open));
      if (!here) builder.push(hideDeco.range(s, s + 1), hideDeco.range(open, e));
    }
  }

  // `[[Note]]`, `[[Note|name]]`, `![[picture.png]]`, as the viewer reads them.
  if (text.includes("[[")) {
    WIKI.lastIndex = 0;
    for (let m = WIKI.exec(text); m; m = WIKI.exec(text)) {
      const s = base + m.index, e = s + m[0].length, target = m[2].trim();
      const image = !!m[1] && /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(target);
      if ((!target && !m[3]) || (!image && spanActive(s, e)) || code.some(([a, b]) => s < b && e > a) || inMath(s, e) || widgetBlocks.some(([a, b]) => s >= a && e <= b)) continue;
      if (image) {
        drawImage(s, e, target, m[4]?.trim() || target);
        continue;
      }
      const widget = new WordsWidget(m[4]?.trim() || target + (m[3] ? m[3].replace(/^#/, " › ") : "").trimEnd(), "cm-link");
      builder.push(Decoration.replace({ widget }).range(s + (m[1] ? 1 : 0), e));
    }
  }

  builder.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
  return Decoration.set(builder, true);
}

// The decoration set is kept when a selection change leaves the active
// lines the same (most cursor moves on a large file).
function eqLineSet(a: Set<number>, b: Set<number>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

/** Until he has put the cursor somewhere, the note is all drawn: no `#` on its first line because the cursor waits there. */
export const seeCaret = StateEffect.define<null>();
const caretSeen = StateField.define<boolean>({ create: () => false, update: (v, tr) => v || !!tr.selection || tr.isUserEvent("input") || tr.effects.some((e) => e.is(seeCaret)) });
/** While the mouse button is down nothing turns into its source, so the words stay under the pointer. */
const press = StateEffect.define<boolean>();
const pressed = StateField.define<boolean>({ create: () => false, update: (v, tr) => tr.effects.reduce((x, e) => (e.is(press) ? e.value : x), v) });

type Wraps = readonly RangeSet<BlockWrapper>[];
type Preview = { deco: DecorationSet; fences: readonly Fence[]; wraps: Wraps; spans: number[] };
/** Each block's wrappers are a set of their own, and the one it had when only its place moved: the editor then sees at a
 *  glance that nothing there changed. (Compared as one set, every key drew the edge of every block below it again.) */
function preview(state: EditorState, was?: Wraps, tr?: Transaction): Preview {
  const found: Found = { fences: [], wraps: [], spans: [] };
  const deco = buildDecorations(state, syntaxTree(state), found);
  if (found.wraps.length > 200) return { deco, fences: found.fences, spans: found.spans, wraps: [BlockWrapper.set(found.wraps.flat(), true)] };
  const wraps = found.wraps.map((own, i) => {
    const old = was?.length === found.wraps.length ? was[i].map(tr!.changes) : null;
    return old && sameWraps(old, own) ? old : BlockWrapper.set(own, true);
  });
  return { deco, fences: found.fences, spans: found.spans, wraps };
}
function sameWraps(set: RangeSet<BlockWrapper>, now: Range<BlockWrapper>[]): boolean {
  if (set.size !== now.length) return false;
  const it = set.iter();
  for (const r of now) {
    if (!it.value || it.from !== r.from || it.to !== r.to || !it.value.eq(r.value)) return false;
    it.next();
  }
  return true;
}
/** Which of them the cursor touches. */
function touched(spans: number[], s: EditorState): string {
  let out = "";
  for (let i = 0; i < spans.length; i += 2) if (s.selection.ranges.some((r) => r.from <= spans[i + 1] && r.to >= spans[i])) out += i + ",";
  return out;
}
/** A letter typed in a block (or taken out of it): only that block is drawn again, the rest moves along. Null when more may
 *  have changed: a mark, a line, the block's kind. */
const LETTERS = /^[\p{L}\p{N} ,.;:'"?!%&/()@+-]*$/u;
function within(was: Preview, tr: Transaction): Preview | null {
  const a = tr.startState, b = tr.state;
  if (underReview(a) || was.fences.length > 200 || a.selection.ranges.length > 1 || a.field(caretSeen) !== b.field(caretSeen) || a.field(pressed) || b.field(pressed) || tr.effects.length) return null;
  let n = 0, from = 0, to = 0, plain = true;
  tr.changes.iterChanges((fa, ta, _fb, _tb, ins) => { n++; from = fa; to = ta; plain &&= LETTERS.test(ins.toString()) && LETTERS.test(a.doc.sliceString(fa, ta)); });
  if (n !== 1 || !plain) return null;
  const at = b.selection.main, olds = syntaxTree(a), news = syntaxTree(b), delta = b.doc.length - a.doc.length;
  const line = a.doc.lineAt(from), p = line.from + /^\s*/.exec(line.text)![0].length;
  const block = (t: Tree, pos: number) => { let x = t.resolveInner(pos, 1); if (!x.parent) return null; while (x.parent?.parent) x = x.parent; return x; };
  const old = block(olds, p), now = block(news, p);
  if (!old || !now || news.length - olds.length !== delta || old.name !== now.name || old.from !== now.from || old.to + delta !== now.to || now.name === "LinkReference" || (now.name !== "DisplayMath" && a.doc.sliceString(old.from, old.to).includes("$$"))) return null;
  const lo = a.doc.lineAt(old.from).from, hi = a.doc.lineAt(old.to).to, m = a.selection.main;
  if (from < p || to > hi || m.from < lo || m.to > hi || at.from < lo || at.to > hi + delta) return null;
  if (olds.length !== a.doc.length) return null;
  if (now.name === "DisplayMath" && !/(\$\$|\\\])\s*$/.test(b.doc.sliceString(lo, hi + delta))) return null;
  // (a table right above may read this block's first line as its own)
  if (lo > 0 && a.doc.lineAt(lo - 1).text.includes("|")) return null;
  const found: Found = { fences: [], wraps: [], spans: [] }, out = (x: number, y: number) => y < lo || x > hi;
  const mine = buildDecorations(b, news, found, { from: lo, to: hi + delta });
  const deco = was.deco.update({ filterFrom: lo, filterTo: hi, filter: () => false }).map(tr.changes);
  const add: Range<Decoration>[] = [];
  mine.between(lo, hi + delta, (x, y, value) => void add.push(value.range(x, y)));
  const shift = (x: number) => (x > hi ? x + delta : x);
  const spans: number[] = [];
  for (let i = 0; i < was.spans.length; i += 2) if (out(was.spans[i], was.spans[i + 1])) spans.push(shift(was.spans[i]), shift(was.spans[i + 1]));
  const sets: RangeSet<BlockWrapper>[] = [], mineWraps = found.wraps.map((w) => BlockWrapper.set(w, true));
  let put = false;
  for (const w of was.wraps) {
    const it = w.iter();
    if (it.value && it.from > hi && !put) { sets.push(...mineWraps); put = true; }
    if (!it.value || out(it.from, it.from)) sets.push(w.map(tr.changes));
    else {
      const k = mineWraps.findIndex((x) => x.iter().from === tr.changes.mapPos(it.from, -1)), moved = w.map(tr.changes);
      if (k >= 0 && !put && sameWraps(moved, found.wraps[k])) mineWraps[k] = moved;
    }
  }
  if (!put) sets.push(...mineWraps);
  return {
    deco: deco.update({ add, sort: true }),
    fences: [...was.fences.filter((f) => f.to < lo), ...found.fences, ...was.fences.filter((f) => f.from > hi).map((f) => (delta ? { ...f, from: f.from + delta, to: f.to + delta, markAt: f.markAt + delta } : f))],
    wraps: sets,
    spans: [...spans, ...found.spans],
  };
}
const previewField = StateField.define<Preview>({
  create: (state) => preview(state),
  update: (was, tr) => {
    // The parser finished more of the document (it parses a long note in
    // the background, after the first paint): decorate what it reached —
    // without this, tables and headings past the first screenful of a
    // freshly opened long note stayed raw until the next edit.
    if (tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState)) return (tr.docChanged && within(was, tr)) || preview(tr.state, was.wraps, tr);
    // Rebuild when the underlying file changes — image widgets capture the
    // base path at construction to resolve relative srcs.
    if (tr.effects.some((e) => e.is(setCurrentFileEffect) || e.is(setShown)) || askedTurned(tr)) return preview(tr.state, was.wraps, tr);
    const down = tr.state.field(pressed), up = tr.startState.field(pressed) && !down;
    if (up || tr.state.field(caretSeen) !== tr.startState.field(caretSeen)) return down ? was : preview(tr.state, was.wraps, tr);
    if (tr.selection && !down && (!eqLineSet(activeLineSet(tr.startState), activeLineSet(tr.state)) || touched(was.spans, tr.startState) !== touched(was.spans, tr.state))) return preview(tr.state, was.wraps, tr);
    return was;
  },
  provide: (f) => [EditorView.decorations.from(f, (v) => v.deco), EditorView.blockWrappers.computeN([f], (state) => state.field(f).wraps)],
});
export const fencesIn = (state: EditorState): readonly Fence[] => state.field(previewField, false)?.fences ?? [];

/** The mouse: what is under it stays put while the button is down, and a double click takes the word the first click was on
 *  (that click may have shown a word's marks and moved the letters under the pointer). */
const mouse = ViewPlugin.fromClass(
  class {
    last: { pos: number; x: number; y: number; at: number } | null = null;
    constructor(readonly view: EditorView) {
      this.up = this.up.bind(this);
      window.addEventListener("mouseup", this.up);
      window.addEventListener("dragend", this.up);
      window.addEventListener("blur", this.up);
    }
    down(e: MouseEvent) {
      if (e.button !== 0) return;
      if (e.detail < 2) { const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY }); this.last = pos === null ? null : { pos, x: e.clientX, y: e.clientY, at: e.timeStamp }; }
      this.view.dispatch({ effects: press.of(true) });
    }
    up() {
      if (this.view.state.field(pressed)) this.view.dispatch({ effects: [press.of(false), seeCaret.of(null)] });
    }
    destroy() {
      window.removeEventListener("mouseup", this.up);
      window.removeEventListener("dragend", this.up);
      window.removeEventListener("blur", this.up);
    }
  },
  {
    eventHandlers: {
      mousedown(e) { this.down(e); },
      focus() { if (!this.view.state.field(pressed)) queueMicrotask(() => this.view.dom.isConnected && !this.view.state.field(caretSeen) && this.view.dispatch({ effects: seeCaret.of(null) })); },
    },
  },
);
const doubleClick = EditorView.mouseSelectionStyle.of((view, e) => {
  const last = view.plugin(mouse)?.last;
  if (e.button !== 0 || e.detail !== 2 || !last || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || Math.hypot(e.clientX - last.x, e.clientY - last.y) > 6) return null;
  const start = view.state.wordAt(last.pos) ?? EditorSelection.cursor(last.pos);
  return {
    update: () => false,
    get(now) {
      if (Math.hypot(now.clientX - e.clientX, now.clientY - e.clientY) < 4) return EditorSelection.single(start.from, start.to);
      const p = view.posAtCoords({ x: now.clientX, y: now.clientY }, false), w = view.state.wordAt(p) ?? EditorSelection.cursor(p);
      return w.from < start.from ? EditorSelection.single(start.to, w.from) : EditorSelection.single(start.from, Math.max(start.to, w.to));
    },
  };
});
export const livePreview: Extension = [caretSeen, pressed, previewField, mouse, doubleClick];
