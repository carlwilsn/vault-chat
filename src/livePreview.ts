// The live editor's in-place preview (CodeMirror decorations): headings,
// emphasis, links, lists, quotes, code, rules, images, tables, HTML blocks
// and math render where they are written, and turn back into source where
// the cursor is. A code block is the exception: it is edited as it looks, and its
// ``` lines are never shown (src/codeBlocks.ts).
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
import { EditorState, RangeSet, StateEffect, StateField, Facet } from "@codemirror/state";
import type { Range, Transaction } from "@codemirror/state";
import { BlockWrapper, EditorView, Decoration, WidgetType } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import type { Tree } from "@lezer/common";
import { invoke } from "@tauri-apps/api/core";
import katex from "katex";
import { scanMath, texForRender, type MathSpan } from "./mdMath";
import { localPathFromUrl, safeUrl } from "./mdPipeline";
import { markdownHtml } from "./mdHtml";
import { isHtmlSrc } from "./inlineHtml";
import { isLiving, noteStyle, placeOf, type Place } from "./livenote/blocks";
import { canSit, guestOf, heightOf, pageGuest, pageKey, sit, stand, type Drawn } from "./livenote/guests";
import { calmBlock, calmTable, forget, remember, strutsOf } from "./calmSource";
import { applyPlace, beside } from "./livenote/place";
import { drawFence, fenceOf, languageOf, wrapFence, type Fence } from "./codeBlocks";
import { changedRev, onFileChanged, useChangedFiles } from "./changedFiles";

const hideDeco = Decoration.replace({});

let values: typeof import("./livenote/values") | null = null;
/** A rendered fragment of markdown (a table, an HTML block), through the viewer's pipeline. Block quote / list
 *  prefixes on its lines go first. */
class RenderedBlockWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly kind: "table" | "html",
  ) {
    super();
  }
  eq(other: RenderedBlockWidget) {
    return other.src === this.src && other.kind === this.kind;
  }
  private end = () => {};
  private gone = false;
  destroy(wrap: HTMLElement) { this.gone = true; this.end(); forget(wrap); }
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
    if (this.kind === "table") wrap.querySelectorAll("table").forEach((t) => t.classList.add("cm-table"));
    const fill = (n: number) => { // (a page just opened is drawn before the editor knows whose it is)
      const f = view.state.field(currentFileField, false);
      if (f && values) this.end = values.fillMarks(wrap, f); // at once: its raw {{words}} are never seen
      else if (f) void import("./livenote/values").then((m) => { values = m; if (!this.gone) this.end = m.fillMarks(wrap, f); }); // (the store with it: not for a headless read of this file)
      else if (n) { const t = setTimeout(() => fill(n - 1), 50); this.end = () => clearTimeout(t); }
    };
    fill(20);
    remember(wrap, this.src);
    return wrap;
  }
  ignoreEvent() {
    return false;
  }
}

class PageStyleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-ln-style";
    el.textContent = "Page style";
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: view.posAtDOM(el) + 4 }, userEvent: "select.pointer" }); // in it: it opens
      view.focus();
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-bullet";
    el.textContent = "•";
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
function resolveImageSrc(baseFile: string, rel: string): string {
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

function imageBlobUrl(resolved: string): Promise<string> {
  const rev = changedRev(useChangedFiles.getState(), resolved);
  const hit = imageBlobCache.get(resolved);
  if (hit && hit.rev === rev) return hit.url;
  const url = (async () => {
    const bytes = await invoke<number[]>("read_binary_file", { path: resolved });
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

/** Pictures' own sizes, once seen: drawn again, one takes its room before it has loaded. */
const imageSizes = new Map<string, [number, number]>();

const samePlace = (a: Place | null, b: Place | null) => a?.side === b?.side && a?.width === b?.width;

/** Each drawn image widget's follow of its file's changes (stopped in destroy). */
const imageWatches = new WeakMap<HTMLElement, () => void>();

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly baseFile: string | null,
    readonly place: Place | null = null,
  ) {
    super();
  }
  eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt && other.baseFile === this.baseFile && samePlace(other.place, this.place);
  }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-image-widget";
    applyPlace(wrap, this.place);
    const img = document.createElement("img");
    img.alt = this.alt;
    // The file it shows (LookAtScreen names the images in view by it).
    img.setAttribute("data-src", this.src);
    wrap.appendChild(img);
    const fallback = () => {
      const el = document.createElement("span");
      el.className = "cm-image-fallback";
      el.textContent = `[image not found: ${this.alt || this.src}]`;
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
    const seen = imageSizes.get(resolved);
    if (seen) [img.width, img.height] = seen;
    const load = () => {
      const mine = ++gen;
      // Not where the link points (something else than the app moved the note): the vault's file of that name, as in the view.
      const elsewhere = async (err: unknown) => {
        const { findVaultFileByTail } = await import("./linkNav"); // (the store with it: only when it is needed)
        const byName = findVaultFileByTail(localPathFromUrl(this.src));
        return byName && byName !== resolved ? imageBlobUrl(byName) : Promise.reject<string>(err);
      };
      imageBlobUrl(resolved).catch(elsewhere).then(
        (url) => {
          if (mine !== gen) return;
          img.onload = () => (imageSizes.set(resolved, [img.naturalWidth, img.naturalHeight]), img.removeAttribute("width"), img.removeAttribute("height"));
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

/** What else `![label](…)` may show (videos, PDFs, tables, notes: src/livenote/editor.ts); null: an image or a live page,
 *  as below. */
export const embedFacet = Facet.define<(src: string, alt: string, title: string | undefined, file: string | null) => WidgetType | null>();

/** A vault .html in image syntax: the live page a chat shows (InlineHtmlFrame's NotePageEmbed, a React root of its own
 *  in the widget). eq() keeps one frame across rebuilds (typing elsewhere, a cursor move), so the page keeps its state;
 *  its own clicks and keys stay its own (ignoreEvent). */
const pageRoots = new WeakMap<HTMLElement, Drawn>();
class PageWidget extends WidgetType {
  constructor(
    readonly path: string,
    readonly alt: string,
    readonly sizeHint: string | undefined,
    readonly place: Place | null = null,
  ) {
    super();
  }
  eq(other: PageWidget) {
    return other.path === this.path && other.alt === this.alt && other.sizeHint === this.sizeHint && samePlace(other.place, this.place);
  }
  get estimatedHeight() {
    return beside(this.place) ? 0 : heightOf(pageKey(this.path)) ?? -1;
  }
  /** Another size, label or place of the same page: the page itself stays as it is. */
  updateDOM(wrap: HTMLElement, _view: EditorView, from: WidgetType) {
    const root = pageRoots.get(wrap) ?? guestOf(wrap);
    if (!root?.show || !(from instanceof PageWidget) || from.path !== this.path) return false;
    applyPlace(wrap, this.place);
    root.show(this.alt, this.sizeHint);
    return true;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-page-widget";
    applyPlace(wrap, this.place);
    if (canSit()) {
      wrap.classList.add("cm-ln-seat");
      sit(view, wrap, pageKey(this.path), 60, pageGuest(this.path, this.alt, this.sizeHint), (d) => d.show?.(this.alt, this.sizeHint));
    } else pageRoots.set(wrap, pageGuest(this.path, this.alt, this.sizeHint)(wrap));
    return wrap;
  }
  destroy(dom: HTMLElement) {
    if (dom.classList.contains("cm-ln-seat")) return stand(dom);
    pageRoots.get(dom)?.end();
    pageRoots.delete(dom);
  }
  ignoreEvent() {
    return true;
  }
}

class MathWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly display: boolean,
  ) {
    super();
  }
  eq(other: MathWidget) {
    return other.src === this.src && other.display === this.display;
  }
  toDOM() {
    const el = document.createElement(this.display ? "div" : "span");
    el.className = this.display ? "cm-math-block" : "cm-math-inline";
    try {
      katex.render(this.src, el, { displayMode: this.display, throwOnError: false, strict: "ignore", trust: false });
    } catch {
      el.textContent = this.src;
    }
    if (this.display) remember(el, this.src);
    return el;
  }
  destroy(el: HTMLElement) {
    if (this.display) forget(el);
  }
  ignoreEvent() {
    return false;
  }
}

/** Before the words of a formula the cursor is in: the height the formula gave its line. */
class StrutWidget extends WidgetType {
  constructor(readonly html: string) {
    super();
  }
  eq(o: StrutWidget) {
    return o.html === this.html;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-tex-strut";
    el.innerHTML = this.html;
    return el;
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

const INLINE_NODES = new Set(["StrongEmphasis", "Emphasis", "InlineCode", "Link"]);

/** `tree`: the parse to read (tests pass a complete one; the editor reads
 *  whatever the incremental parser has so far). `found`: gets the note's code
 *  blocks and what wraps them (src/codeBlocks.ts). */
type Embed = { at: number; widget: WidgetType; place: Place | null };
type Found = { fences: Fence[]; wraps: Range<BlockWrapper>[][]; embeds?: Embed[]; /** What a line showed before this change. */ had?: (from: number, to: number) => Embed | undefined };
export function buildDecorations(state: EditorState, tree: Tree = syntaxTree(state), found?: Found): DecorationSet {
  const builder: Range<Decoration>[] = [];
  const doc = state.doc;
  const text = doc.toString();
  const active = activeLineSet(state);
  const lineActive = (pos: number) => active.has(doc.lineAt(pos).number);
  const rangeActive = (from: number, to: number) => {
    const a = doc.lineAt(from).number;
    const b = doc.lineAt(to).number;
    for (let i = a; i <= b; i++) if (active.has(i)) return true;
    return false;
  };
  const spanActive = (from: number, to: number) => {
    for (const r of state.selection.ranges) {
      if (r.from <= to && r.to >= from) return true;
    }
    return false;
  };

  // Math first: what the viewer renders as math (scanMath), so emphasis
  // marks inside TeX (`$a_1 * b_2$`) are never hidden as markdown.
  const math: MathSpan[] = scanMath(text).spans;
  const inMath = (from: number, to: number) => math.some((m) => from < m.to && to > m.from);
  // A markdown inline node that starts or ends inside a formula is TeX
  // misread as markdown; one that merely contains a formula is fine.
  const edgeInMath = (from: number, to: number) =>
    math.some((m) => (from > m.from && from < m.to) || (to > m.from && to < m.to));
  // Blocks replaced whole by a widget (an inactive table / HTML block): the
  // math inside them is rendered by that widget.
  const widgetBlocks: Array<[number, number]> = [];

  tree.iterate({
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
            const next = doc.sliceString(m.to, m.to + 1);
            const end = next === " " ? m.to + 1 : m.to;
            if (end > m.from) builder.push(hideDeco.range(m.from, end));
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
        if (lineActive(doc.line(endLine).from)) return;
        for (let ln = startLine; ln < endLine; ln++) {
          builder.push(Decoration.line({ class: `cm-h cm-h${level}` }).range(doc.line(ln).from));
        }
        return;
      }

      if (name === "StrongEmphasis" || name === "Emphasis") {
        const cls = name === "StrongEmphasis" ? "cm-strong" : "cm-em";
        builder.push(Decoration.mark({ class: cls }).range(nFrom, nTo));
        if (!spanActive(nFrom, nTo)) {
          node.node.getChildren("EmphasisMark").forEach((m) => {
            builder.push(hideDeco.range(m.from, m.to));
          });
        }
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
        if (!spanActive(nFrom, nTo)) {
          const src = doc.sliceString(nFrom, nTo);
          const m = /^\[([^\]]*)\]\(([^)]*)\)$/.exec(src);
          if (m && m[1].length > 0) {
            builder.push(hideDeco.range(nFrom, nFrom + 1));
            const closeBracket = nFrom + 1 + m[1].length;
            builder.push(hideDeco.range(closeBracket, nTo));
            builder.push(Decoration.mark({ class: "cm-link" }).range(nFrom + 1, closeBracket));
          }
        } else {
          builder.push(Decoration.mark({ class: "cm-link" }).range(nFrom, nTo));
        }
        return;
      }

      if (name === "Blockquote") {
        const startLine = doc.lineAt(nFrom).number;
        const endLine = doc.lineAt(nTo).number;
        for (let ln = startLine; ln <= endLine; ln++) {
          builder.push(Decoration.line({ class: "cm-quote" }).range(doc.line(ln).from));
        }
        return;
      }

      if (name === "ListMark") {
        const mark = doc.sliceString(nFrom, nTo);
        if (/^[-*+]$/.test(mark) && !spanActive(nFrom, nTo)) {
          builder.push(Decoration.replace({ widget: new BulletWidget() }).range(nFrom, nTo));
        } else {
          builder.push(Decoration.mark({ class: "cm-list-mark" }).range(nFrom, nTo));
        }
        return;
      }

      // An HTML comment: the viewer hides it; here it stays (it's the
      // user's text) but reads as a quiet aside.
      if (name === "CommentBlock" || name === "Comment") {
        // The page's own look (`<!-- style … -->`): one quiet word until the cursor is in it.
        // (a note opens with its cursor at the very start: that is not in it yet)
        const l = doc.lineAt(nFrom), e = doc.lineAt(nTo), opened = nFrom === 0 && state.selection.ranges.length === 1 && state.selection.main.empty && state.selection.main.head === 0;
        if (name === "CommentBlock" && l.from === nFrom && (opened || !rangeActive(nFrom, nTo)) && noteStyle(doc.sliceString(nFrom, nTo))) {
          builder.push(Decoration.replace({ widget: new PageStyleWidget(), block: true }).range(l.from, e.to));
          widgetBlocks.push([l.from, e.to]);
          return false;
        }
        builder.push(Decoration.mark({ class: "cm-html-comment" }).range(nFrom, nTo));
        return false;
      }

      if (name === "FencedCode") {
        const f = fenceOf(doc, node.node);
        if (!f) return false;
        // ```math renders as display math in the viewer (rehype-katex); here too, until the cursor is in it.
        if (languageOf(f.info) === "math" && f.close && f.last >= f.first && !rangeActive(nFrom, nTo)) {
          const body = doc.sliceString(doc.line(f.first).from, doc.line(f.last).to);
          builder.push(Decoration.replace({ widget: new MathWidget(dedentBlock("\n" + body).trim(), true), block: true }).range(f.from, f.to));
          widgetBlocks.push([f.from, f.to]);
          return false;
        }
        const typing = state.selection.main.empty && lineActive(f.markAt);
        found?.fences.push(f);
        drawFence(doc, f, typing, builder);
        if (found) {
          const own: Range<BlockWrapper>[] = [];
          wrapFence(doc, f, typing, own);
          found.wraps.push(own);
        }
        return false;
      }

      if (name === "Table" || name === "HTMLBlock") {
        if (!rangeActive(nFrom, nTo)) {
          const src = dedentBlock(doc.sliceString(nFrom, nTo));
          builder.push(
            Decoration.replace({
              widget: new RenderedBlockWidget(src, name === "Table" ? "table" : "html"),
              block: true,
            }).range(nFrom, nTo),
          );
          widgetBlocks.push([nFrom, nTo]);
          return false;
        }
        (name === "Table" ? calmTable : calmBlock)(doc, nFrom, nTo, dedentBlock(doc.sliceString(nFrom, nTo)), builder);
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

  // A block widget only when the formula owns its lines; inside a list
  // item or a quote (`1. $$…`, `> $$…`) a display widget sits in the line.
  const ownLines = (m: MathSpan) => /^[ \t]*$/.test(doc.sliceString(doc.lineAt(m.from).from, m.from)) && /^[ \t]*$/.test(doc.sliceString(m.to, doc.lineAt(m.to).to));
  for (const m of math) {
    if (widgetBlocks.some(([a, b]) => m.from >= a && m.to <= b)) continue;
    if (spanActive(m.from, m.to)) {
      // The cursor is in this formula: its source, tokenised. Other formulas
      // on the same line stay rendered.
      applyTexTokens(builder, doc, m.from, m.to);
      if (!m.display) {
        const strut = strutsOf(texForRender(m, text));
        if (strut) builder.push(Decoration.widget({ widget: new StrutWidget(strut), side: -1 }).range(m.from));
      } else if (ownLines(m)) calmBlock(doc, m.from, m.to, texForRender(m, text), builder);
      continue;
    }
    const tex = texForRender(m, text);
    if (m.display) {
      const block = ownLines(m);
      builder.push(Decoration.replace({ widget: new MathWidget(tex, true), block }).range(m.from, m.to));
    } else {
      builder.push(Decoration.replace({ widget: new MathWidget(tex, false) }).range(m.from, m.to));
    }
  }

  // Image widgets — `![alt](src)` renders in place (the widget drops when
  // the cursor is on its line). Not inside code, math or a rendered block.
  if (text.indexOf("![") !== -1) {
    const baseFile = state.field(currentFileField, false) ?? null;
    const embeds = state.facet(embedFacet);
    const code = scanMath(text).code;
    const inCode = (pos: number) => code.some(([a, b]) => pos >= a && pos < b);
    // In a note that uses its powers, a picture or a page on a line of its own stays drawn while the cursor is on that line:
    // the line's words come out above it, and what is below stays below. It follows the words once he leaves them.
    const living = isLiving(text);
    const stay = (line: { from: number; to: number }, e: Embed) => {
      found?.embeds?.push(e);
      const on = lineActive(line.from);
      builder.push(Decoration.line({ class: `cm-ln-embed-line${on ? "" : " cm-ln-shut"}${beside(e.place) ? " cm-ln-aside" : ""}` }).range(line.from));
      if (!on) builder.push(hideDeco.range(line.from, line.to));
      builder.push(Decoration.widget({ widget: e.widget, side: 1 }).range(line.to));
    };
    const imageRe = /!\[([^\]\n]*)\]\((<[^>\n]+>|[^)\n]+?)\)/g;
    for (let ln = 1; ln <= doc.lines; ln++) {
      const line = doc.line(ln);
      if (line.text.indexOf("![") === -1) continue;
      const on = lineActive(line.from), had = living && on ? found?.had?.(line.from, line.to) : undefined;
      if (had) stay(line, { ...had, at: line.from });
      if (had || (on && !living)) continue;
      imageRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = imageRe.exec(line.text))) {
        const s = line.from + m.index;
        const e = s + m[0].length;
        if (inCode(s) || inMath(s, e) || widgetBlocks.some(([a, b]) => s >= a && e <= b)) continue;
        const target = m[2].trim().replace(/^<|>$/g, "");
        const raw = target.replace(/\s+"[^"]*"$/, "");
        // A page beside the note (not a web address): live, as in a chat; its title is a size (`"height=640"`).
        const title = /\s+"([^"]*)"$/.exec(target)?.[1];
        const alone = line.text.trim() === m[0];
        const place = alone ? placeOf(title) : null;
        const own = embeds.length ? embeds[0]!(raw, m[1], title, baseFile) : null;
        if (on && !alone) continue;
        const widget =
          own ??
          (isHtmlSrc(raw) && baseFile && !/^(https?|data|blob):/i.test(raw)
            ? new PageWidget(resolveImageSrc(baseFile, raw), m[1], place ? /height=\d+/.exec(title!)?.[0] : title, place)
            : new ImageWidget(raw, m[1], baseFile, place));
        if (living && alone) {
          stay(line, { at: line.from, widget, place });
          continue;
        }
        // At a side: the line itself takes no height, the words after it start beside it.
        if (beside(place)) builder.push(Decoration.line({ class: "cm-ln-aside" }).range(line.from));
        builder.push(Decoration.replace({ widget }).range(s, e));
      }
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

type Wraps = readonly RangeSet<BlockWrapper>[];
type Preview = { deco: DecorationSet; fences: readonly Fence[]; wraps: Wraps; embeds: readonly Embed[] };
/** Each block's wrappers are a set of their own, and the one it had when only its place moved: the editor then sees at a
 *  glance that nothing there changed. (Compared as one set, every key drew the edge of every block below it again.) */
function preview(state: EditorState, last?: Preview, tr?: Transaction): Preview {
  const was = last?.wraps;
  // (its place changed by the buttons over it: that shows at once)
  const kept = !tr || tr.isUserEvent("input.place") || !last!.embeds.length ? [] : last!.embeds.map((e) => ({ ...e, at: tr.changes.mapPos(e.at, -1) }));
  const found = { fences: [] as Fence[], wraps: [] as Range<BlockWrapper>[][], embeds: [] as Embed[], had: (from: number, to: number) => kept.find((e) => e.at >= from && e.at <= to) };
  const deco = buildDecorations(state, syntaxTree(state), found);
  if (found.wraps.length > 200) return { deco, fences: found.fences, embeds: found.embeds, wraps: [BlockWrapper.set(found.wraps.flat(), true)] };
  const wraps = found.wraps.map((own, i) => {
    const old = was?.length === found.wraps.length ? was[i]!.map(tr!.changes) : null;
    return old && sameWraps(old, own) ? old : BlockWrapper.set(own, true);
  });
  return { deco, fences: found.fences, embeds: found.embeds, wraps };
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
export const livePreviewField = StateField.define<Preview>({
  create: (state) => preview(state),
  update: (was, tr) => {
    if (tr.docChanged) return preview(tr.state, was, tr);
    // The parser finished more of the document (it parses a long note in
    // the background, after the first paint): decorate what it reached —
    // without this, tables and headings past the first screenful of a
    // freshly opened long note stayed raw until the next edit.
    if (syntaxTree(tr.state) !== syntaxTree(tr.startState)) return preview(tr.state, was, tr);
    // Rebuild when the underlying file changes — image widgets capture the
    // base path at construction to resolve relative srcs.
    for (const e of tr.effects) {
      if (e.is(setCurrentFileEffect)) return preview(tr.state, was, tr);
    }
    if (tr.selection) {
      const prev = activeLineSet(tr.startState);
      const next = activeLineSet(tr.state);
      const start = (s: EditorState) => s.selection.main.head === 0; // (at the very start, a page's style stays shut)
      if (!eqLineSet(prev, next) || (start(tr.startState) !== start(tr.state) && tr.state.sliceDoc(0, 4) === "<!--")) return preview(tr.state, was, tr);
    }
    return was;
  },
  provide: (f) => [EditorView.decorations.from(f, (v) => v.deco), EditorView.blockWrappers.computeN([f], (state) => state.field(f).wraps)],
});
export const fencesIn = (state: EditorState): readonly Fence[] => state.field(livePreviewField, false)?.fences ?? [];
