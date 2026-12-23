// Fenced code in the live editor: a block he types straight into. Its ``` lines are never shown (the file keeps them), the
// colours are the viewer's own (highlight.js, live as he types), long lines scroll inside the panel as in the viewer.
// What a fence is comes from the markdown parse (src/livePreview.ts collects them); this file draws them and gives them
// their keys: in and out with the arrows, Enter / Tab as in a code editor, and nothing he types can break a fence.
import { Annotation, EditorSelection, EditorState, Prec, type ChangeSpec, type Extension, type Range, type Text, type TransactionSpec } from "@codemirror/state";
import { BlockWrapper, Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { common, createLowlight } from "lowlight";
import { cmKey, shortcutHint } from "./shortcuts";

export type Fence = {
  /** The opening line's start, the last line's end. */
  from: number;
  to: number;
  /** Where its marks (```) are, and what they are. */
  markAt: number;
  mark: string;
  info: string;
  /** 1-based lines: the opening one, the code (none when last < first), the closing one (0: never closed). */
  open: number;
  first: number;
  last: number;
  close: number;
  /** What stands before each line of a fence inside a list or a quote; hidden, and kept as he types. */
  prefix: string;
  /** The opening line holds nothing but the fence (not `- ```py`). */
  own: boolean;
};

export function fenceOf(doc: Text, node: SyntaxNode): Fence | null {
  const marks = node.getChildren("CodeMark");
  const m = marks[0];
  if (!m) return null; // an indented code block has no fence
  const open = doc.lineAt(m.from);
  const shut = marks.length > 1 ? doc.lineAt(marks[marks.length - 1]!.from) : null;
  // (never closed: the parse stops before the blank lines he has just made at the note's end)
  const end = shut ?? doc.lineAt(doc.length - node.to < 400 && !doc.sliceString(node.to).trim() ? doc.length : node.to);
  const before = doc.sliceString(open.from, m.from);
  return {
    from: open.from, to: end.to, markAt: m.from, mark: doc.sliceString(m.from, m.to), info: doc.sliceString(m.to, open.to).trim(),
    open: open.number, first: open.number + 1, last: shut ? shut.number - 1 : end.number, close: shut?.number ?? 0,
    prefix: before.replace(/[^>\s]/g, " "), own: /^[>\s]*$/.test(before),
  };
}
/** How much of a line is the block's prefix. */
export function prefixLength(f: Fence, text: string): number {
  let i = 0;
  while (i < f.prefix.length && i < text.length && (text[i] === f.prefix[i] || (/[ \t]/.test(text[i]!) && /[ \t]/.test(f.prefix[i]!)))) i++;
  return i;
}
export const languageOf = (info: string): string => /^[^\s{]*/.exec(info)![0].toLowerCase();

// ---------------------------------------------------------------- how it is drawn

/** The block's name in its corner (seen when the pointer or the cursor is in the block); a click changes it. */
class NameWidget extends WidgetType {
  constructor(readonly info: string) {
    super();
  }
  eq(o: NameWidget) {
    return o.info === this.info;
  }
  toDOM(view: EditorView) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cm-cb-name";
    b.textContent = this.info || "plain";
    b.title = "Change the language";
    b.setAttribute("data-offer", "app/viewer.type");
    b.addEventListener("mousedown", (e) => (e.preventDefault(), e.stopPropagation()));
    b.addEventListener("click", (e) => (e.preventDefault(), rename(view, b, this.info))); // data-offer="app/viewer.type"
    const host = document.createElement("span"); // (the editor watches its own line: only what is inside this changes)
    host.append(b);
    return host;
  }
  ignoreEvent() {
    return true;
  }
}
function rename(view: EditorView, b: HTMLElement, info: string): void {
  const i = document.createElement("input"); // data-offer="app/viewer.type"
  i.setAttribute("data-offer", "app/viewer.type");
  i.className = "cm-cb-name cm-cb-naming";
  i.value = info;
  i.spellcheck = false;
  i.size = Math.max(10, info.length + 2);
  i.setAttribute("aria-label", "Language");
  let done = false;
  const end = (keep: boolean) => {
    if (done) return;
    done = true;
    i.replaceWith(b);
    const at = view.posAtDOM(b.parentElement!);
    const next = i.value.replace(/[`\r\n]/g, "").trim();
    const line = view.state.doc.lineAt(at), m = /^(.*?)(`{3,}|~{3,})(.*)$/.exec(line.text);
    if (keep && next !== info && m) view.dispatch({ changes: { from: line.from + m[1]!.length + m[2]!.length, to: line.to, insert: next }, userEvent: "input.language" });
    view.focus();
  };
  i.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") (e.preventDefault(), end(true));
    else if (e.key === "Escape") (e.preventDefault(), end(false));
  });
  i.addEventListener("mousedown", (e) => e.stopPropagation());
  i.addEventListener("blur", () => end(true));
  b.replaceWith(i);
  i.focus();
  i.select();
}

const hide = Decoration.replace({});
const lineOf = (cls: string) => Decoration.line({ class: cls });
const FENCE = lineOf("cm-cb-fence"), CODE = lineOf("cm-cb"), CODE_END = lineOf("cm-cb cm-cb-tail"), OPEN = lineOf("cm-cb cm-cb-on cm-cb-open");
/** He is writing the first line of a block with nothing in it yet: it stands in the panel, where its code will. */
const opening = (f: Fence, typing: boolean) => typing && f.own && !f.prefix && !!f.close && f.last < f.first;

// (made once: the editor compares them on every key, and the same one is equal at a glance)
const names = new Map<string, Decoration>();
const nameOf = (info: string) => {
  let d = names.get(info);
  if (!d) {
    if (names.size > 200) names.clear();
    names.set(info, (d = Decoration.replace({ widget: new NameWidget(info) })));
  }
  return d;
};
const wrapper = (attributes: Record<string, string>) => BlockWrapper.create({ tagName: "div", attributes });
const SCROLL = wrapper({ class: "cm-cb-scroll" }), PANEL = wrapper({ class: "cm-cb-panel" }), RUNS = wrapper({ class: "cm-cb-panel cm-cb-runs" });

/** The block's decorations. `typing`: the cursor is on its opening line, which he is writing now: that line is text. */
export function drawFence(doc: Text, f: Fence, typing: boolean, out: Range<Decoration>[]): void {
  const open = doc.line(f.open);
  if (!typing) {
    if (f.own) out.push(FENCE.range(open.from));
    const at = f.own ? open.from : f.markAt;
    if (open.to > at) out.push(nameOf(f.info).range(at, open.to));
  } else if (opening(f, typing)) out.push(OPEN.range(open.from));
  for (let n = f.first; n <= f.last; n++) {
    const l = doc.line(n);
    // (an unclosed block at the very end: its empty last line cannot be wrapped, so it carries the panel's colour itself)
    out.push((!f.close && n === f.last && l.length === 0 && l.to === doc.length ? CODE_END : CODE).range(l.from));
    const p = f.prefix ? prefixLength(f, l.text) : 0;
    if (p) out.push(hide.range(l.from, l.from + p));
  }
  if (f.close) {
    const l = doc.line(f.close);
    out.push(FENCE.range(l.from));
    out.push(hide.range(l.from, l.to));
  }
}
/** The panel around it, and in it the part that scrolls sideways. */
export function wrapFence(doc: Text, f: Fence, typing: boolean, out: Range<BlockWrapper>[]): void {
  const from = (typing && !opening(f, typing)) || !f.own ? (f.first <= doc.lines ? doc.line(Math.min(f.first, doc.lines)).from : f.to) : f.from;
  // (it ends inside its last line, so what stands after the block, a result, is outside it; and as far in as it can, or the
  // editor takes the end for a changed one on every key typed in the code, and draws the closing line again)
  const last = doc.lineAt(f.to).from, to = Math.min(f.to, Math.max(last + 1, f.to - 1));
  if (to <= from) return;
  const run = /^(python|py|python3)\s+run\b/i.test(f.info);
  const indent = f.prefix.length ? `margin-left:${(f.prefix.length * 0.3).toFixed(2)}em` : "";
  out.push((indent ? wrapper({ class: `cm-cb-panel${run ? " cm-cb-runs" : ""}`, style: indent }) : run ? RUNS : PANEL).range(from, to));
  if (f.last >= f.first && (f.close || from < doc.line(f.first).from)) {
    const a = doc.line(f.first).from, b = f.close ? doc.line(f.close).from : to;
    if (b > a) out.push(SCROLL.range(a, b));
  }
}

// ---------------------------------------------------------------- colours

let low: ReturnType<typeof createLowlight> | null = null;
type Span = [from: number, to: number, cls: string];
const spans = new Map<string, Span[]>();
/** The viewer's colours for a piece of code: the same highlighter, the same classes. */
export function colours(lang: string, code: string): Span[] {
  const key = `${lang}\u0000${code}`;
  let out = spans.get(key);
  if (out) return out;
  out = [];
  low ??= createLowlight(common);
  if (lang && code.length < 60_000 && low.registered(lang)) {
    let at = 0;
    const walk = (n: { type: string; value?: string; properties?: { className?: unknown }; children?: unknown[] }) => {
      if (n.type === "text") return void (at += n.value!.length);
      const from = at;
      for (const c of n.children ?? []) walk(c as never);
      if (n.type === "element" && at > from) out!.push([from, at, ([] as string[]).concat(n.properties?.className as string[]).join(" ")]);
    };
    walk(low.highlight(lang, code) as never);
  }
  spans.set(key, out);
  if (spans.size > 300) for (const k of [...spans.keys()].slice(0, 100)) spans.delete(k);
  return out;
}
const marks = new Map<string, Decoration>();
const markOf = (cls: string) => marks.get(cls) ?? (marks.set(cls, Decoration.mark({ class: cls })), marks.get(cls)!);

function paint(view: EditorView, fences: (s: EditorState) => readonly Fence[]): DecorationSet {
  const out: Range<Decoration>[] = [], { doc } = view.state, { from, to } = view.viewport;
  for (const f of fences(view.state)) {
    if (f.to < from || f.from > to || f.last < f.first) continue;
    const lang = languageOf(f.info);
    if (!lang) continue;
    const starts: number[] = [], texts: string[] = [];
    for (let n = f.first; n <= f.last; n++) {
      const l = doc.line(n), p = f.prefix ? prefixLength(f, l.text) : 0;
      starts.push(l.from + p);
      texts.push(l.text.slice(p));
    }
    // Offsets in the code, line by line, back to places in the note.
    let k = 0, base = 0;
    const bases = texts.map((t) => ((base += t.length + 1), base - t.length - 1));
    for (const [a, b, cls] of colours(lang, texts.join("\n"))) {
      while (k > 0 && bases[k]! > a) k--;
      while (k + 1 < bases.length && bases[k + 1]! <= a) k++;
      for (let j = k; j < bases.length && bases[j]! < b; j++) {
        const s = Math.max(0, a - bases[j]!), e = Math.min(texts[j]!.length, b - bases[j]!);
        if (e > s) out.push(markOf(cls).range(starts[j]! + s, starts[j]! + e));
      }
    }
  }
  return Decoration.set(out, true);
}

// ---------------------------------------------------------------- places and keys

/** This file's own edits of a fence: the guard below lets them through. */
const ours = Annotation.define<boolean>();
type At = (s: EditorState) => readonly Fence[];
const codeStart = (doc: Text, f: Fence) => {
  const l = doc.line(f.first);
  return l.from + prefixLength(f, l.text);
};
const codeEnd = (doc: Text, f: Fence) => doc.line(f.last).to;
const hasCode = (f: Fence) => f.last >= f.first;
const around = (list: readonly Fence[], p: number) => list.find((f) => p >= f.from && p <= f.to) ?? null;
/** In the code itself (not on a fence line). */
const inCode = (doc: Text, list: readonly Fence[], p: number): Fence | null => {
  const f = around(list, p);
  if (!f || !hasCode(f)) return null;
  const n = doc.lineAt(p).number;
  return n >= f.first && n <= f.last ? f : null;
};

/** Where the cursor goes when it would land on a hidden line: on, in the direction it was going. */
function settle(doc: Text, list: readonly Fence[], p: number, old: number, click: boolean): number {
  for (let guard = 0; guard < 6; guard++) {
    const f = around(list, p);
    if (!f) return p;
    const l = doc.lineAt(p);
    if (l.number === f.open) {
      if (!f.own && p <= f.markAt) return p;
      if (doc.lineAt(old).number === f.open) return p; // he is writing this line
      if ((click || old < f.from || f.from === 0) && hasCode(f)) return codeStart(doc, f);
      if (old < f.from && !hasCode(f)) p = Math.min(doc.length, f.to + 1);
      else if (f.from === 0) return p;
      else p = f.from - 1;
      if (p === f.to) return p;
    } else if (l.number === f.close) {
      if ((click || old > f.to || f.to === doc.length) && hasCode(f)) return codeEnd(doc, f);
      if (old > f.to) p = Math.max(0, f.from - 1);
      else if (f.to === doc.length) return p;
      else p = f.to + 1;
    } else {
      const s = l.from + prefixLength(f, l.text);
      if (p >= s) return p;
      if (old !== s) return s;
      p = l.from - 1; // left out of a line's first character: the line above
    }
  }
  return p;
}
/** A selection is inside one block's code, or takes whole blocks: never half a fence. */
function whole(doc: Text, list: readonly Fence[], a: number, h: number): [number, number] {
  const lo = Math.min(a, h), hi = Math.max(a, h);
  const A = around(list, lo), B = around(list, hi);
  if (A && A === B && inCode(doc, list, lo) && inCode(doc, list, hi)) return [a, h];
  const from = A && lo > A.from && lo < A.to ? A.from : lo;
  const to = B && hi < B.to && hi > B.from ? B.to : hi;
  return a <= h ? [from, to] : [to, from];
}

/** The cursor on empty lines that end the code, under some code: how many there are, down to his. */
function blanks(doc: Text, f: Fence, p: number): number {
  if (doc.lineAt(p).number !== f.last) return 0;
  let n = f.last;
  while (n > f.first && !doc.line(n).text.slice(prefixLength(f, doc.line(n).text)).trim()) n--;
  return n === f.last ? 0 : f.last - n;
}

/** Would this change leave a fence that is no longer one (its line joined to another, half of it gone)? */
function breaks(doc: Text, f: Fence, from: number, to: number, ins: string): boolean {
  if (to < f.from || from > f.to) return false;
  if (from <= f.from && to >= f.to) return false; // the whole block
  const lineStart = (p: number) => p === 0 || doc.sliceString(p - 1, p) === "\n";
  if (!f.close && hasCode(f) && from >= doc.line(f.first).from) return false; // never closed: its code runs to the end
  if (to === f.from) return !((ins === "" ? lineStart(from) : ins.endsWith("\n")) || (from === to && ins.endsWith("\n")));
  if (from === f.to) return !(ins === "" ? to === doc.length || doc.sliceString(to, to + 1) === "\n" : ins.startsWith("\n"));
  if (doc.lineAt(from).number === f.open && doc.lineAt(to).number === f.open) return false; // its own name, being written
  if (!hasCode(f)) return true;
  const a = doc.line(f.first).from, b = codeEnd(doc, f);
  if (from >= a && to <= b) return false;
  return !(f.close > 0 && from >= a && to === b + 1 && lineStart(from) && (ins === "" ? from > a : ins.endsWith("\n")));
}

const MOD_ENTER = shortcutHint("code.out");
const LINE_COMMENT: Record<string, string> = Object.fromEntries(
  ["python py python3 bash sh shell zsh yaml yml toml r ruby rb perl makefile dockerfile ini graphql #", "sql lua haskell --", "javascript js typescript ts jsx tsx java c cpp csharp cs go rust rs swift kotlin php scss less json //", "matlab latex tex %"].flatMap((s) => {
    const w = s.split(" ");
    return w.slice(0, -1).map((l) => [l, w[w.length - 1]!]);
  }),
);
const COLON = /^(python|py|python3|yaml|yml)$/;
const unitOf = (lang: string) => (/^(python|py|python3|c|cpp|csharp|cs|java|rust|rs|php|bash|sh|)$/.test(lang) ? 4 : 2);

/** The code blocks of the live editor. `fences`: where they are in a state (livePreview.ts). */
export function codeBlocks(fences: At): Extension {
  const here = (v: EditorView): Fence | null => {
    const m = v.state.selection.main;
    const f = inCode(v.state.doc, fences(v.state), m.head);
    return f && inCode(v.state.doc, [f], m.anchor) ? f : null;
  };
  const go = (v: EditorView, p: number) => (v.dispatch({ selection: { anchor: p }, scrollIntoView: true, userEvent: "select" }), true);

  const vertical = (v: EditorView, down: boolean, extend: boolean): boolean => {
    const list = fences(v.state);
    if (!list.length) return false;
    const { doc } = v.state, m = v.state.selection.main;
    let r = v.moveVertically(m, down);
    const f = around(list, r.head);
    if (!f || inCode(doc, list, r.head)) {
      // Out of a block's last line with nothing after it: a line to go on writing on.
      const at = inCode(doc, list, m.head);
      if (!extend && m.empty && down && at && at.to === doc.length && doc.lineAt(r.head).number === doc.lineAt(m.head).number && doc.lineAt(m.head).number === at.last && r.head === m.head) return leave(v, at);
      return false;
    }
    if (extend) return false; // (the selection takes the block whole, below)
    if (doc.lineAt(m.head).number === f.open) return false;
    for (let i = 0; i < 6 && around(list, r.head) && !inCode(doc, list, r.head); i++) {
      const next = v.moveVertically(r, down);
      if (next.head === r.head) {
        const at = around(list, r.head)!;
        if (down) return leave(v, at);
        v.dispatch({ changes: { from: 0, insert: "\n" }, selection: { anchor: 0 }, userEvent: "input", scrollIntoView: true });
        return true;
      }
      r = next;
    }
    v.dispatch({ selection: EditorSelection.create([r]), scrollIntoView: true, userEvent: "select" });
    return true;
  };
  /** On below the block, on an empty line of its own (made when it is not there): what he writes there joins nothing. */
  const leave = (v: EditorView, f: Fence, gone?: { from: number; to: number }): boolean => {
    const { doc } = v.state, next = doc.lineAt(f.to).number + 1, empty = (n: number) => n > doc.lines || !doc.line(n).text.slice(prefixLength(f, doc.line(n).text)).trim();
    const pre = f.prefix.trimEnd(), end = f.close ? f.to : doc.length, shut = f.close ? "" : `\n${f.prefix}${f.mark}`;
    const more = shut + (next > doc.lines || !empty(next) ? `\n${pre}${next > doc.lines || around(fences(v.state), doc.line(next).from) ? "" : `\n${pre}`}` : empty(next + 1) ? "" : `\n${pre}`);
    const at = end - (gone ? gone.to - gone.from : 0) + shut.length + 1 + (next > doc.lines || !empty(next) ? pre.length : Math.min(pre.length, doc.line(next).length));
    v.dispatch({ changes: [...(gone ? [gone] : []), ...(more ? [{ from: end, insert: more }] : [])], selection: { anchor: at }, userEvent: more || gone ? "input" : "select", annotations: ours.of(true), scrollIntoView: true });
    return true;
  };
  /** A new line at `p`, the cursor on it. */
  const line = (v: EditorView, p: number, insert: string, at = p + insert.length) => (v.dispatch({ changes: { from: p, insert }, selection: { anchor: at }, userEvent: "input", annotations: ours.of(true), scrollIntoView: true }), true);

  const enter = (v: EditorView): boolean => {
    const { doc, selection } = v.state, m = selection.main, list = fences(v.state);
    const line = doc.lineAt(m.head);
    const typed = list.find((f) => f.open === line.number);
    if (typed && m.empty && m.head === line.to) {
      // ```python, Enter: the block is there, the cursor in it.
      if (typed.close && !hasCode(typed)) v.dispatch({ changes: { from: line.to, insert: `\n${typed.prefix}` }, selection: { anchor: line.to + 1 + typed.prefix.length }, userEvent: "input", scrollIntoView: true });
      else if (!typed.close) v.dispatch({ changes: { from: line.to, insert: `\n${typed.prefix}\n${typed.prefix}${typed.mark}` }, selection: { anchor: line.to + 1 + typed.prefix.length }, userEvent: "input", scrollIntoView: true });
      else return go(v, codeStart(doc, typed));
      return true;
    }
    const f = here(v);
    if (!f) return false;
    // Enter on the second empty line at the end: he is done here. The empty lines go, and he writes on below.
    const spare = m.empty ? blanks(doc, f, m.head) : 0;
    if (spare > 1) return leave(v, f, { from: doc.line(f.last - spare).to, to: codeEnd(doc, f) });
    const from = doc.lineAt(m.from), p = prefixLength(f, from.text), before = from.text.slice(p, m.from - from.from), lang = languageOf(f.info);
    let indent = /^[ \t]*/.exec(before)![0];
    if (/[{([]\s*$/.test(before) || (COLON.test(lang) && /:\s*(#.*)?$/.test(before) && /\S/.test(before))) indent += " ".repeat(unitOf(lang));
    const ins = `\n${f.prefix}${indent}`;
    v.dispatch({ changes: { from: m.from, to: m.to, insert: ins }, selection: { anchor: m.from + ins.length }, scrollIntoView: true, userEvent: "input" });
    return true;
  };

  const backspace = (v: EditorView): boolean => {
    const { doc, selection } = v.state, m = selection.main, list = fences(v.state);
    if (!m.empty || !list.length) return false;
    const line = doc.lineAt(m.head), f = here(v);
    if (f) {
      const p = line.from + prefixLength(f, line.text);
      if (m.head > p) {
        const before = doc.sliceString(p, m.head);
        if (!/^ +$/.test(before)) return false;
        const unit = unitOf(languageOf(f.info)), n = before.length % unit || unit;
        v.dispatch({ changes: { from: m.head - n, to: m.head }, userEvent: "delete.backward", scrollIntoView: true });
        return true;
      }
      if (line.number > f.first) {
        v.dispatch({ changes: { from: line.from - 1, to: p }, userEvent: "delete.backward", scrollIntoView: true });
        return true;
      }
      if (f.first === f.last && line.to === p) v.dispatch({ changes: { from: f.own ? f.from : f.markAt, to: f.to }, selection: { anchor: f.own ? f.from : f.markAt }, userEvent: "delete.backward", scrollIntoView: true });
      return true; // at the start of code: nothing to join it to
    }
    // The opening line he is writing: its last ` takes the closing line that came with it.
    const own = list.find((x) => x.open === line.number);
    if (own && own.close && !hasCode(own) && m.head === own.markAt + own.mark.length && line.to === m.head) {
      v.dispatch({ changes: [{ from: m.head - 1, to: m.head }, { from: own.to - (doc.line(own.close).length + 1), to: own.to }], userEvent: "delete.backward", annotations: ours.of(true) });
      return true;
    }
    const above = m.head === line.from ? list.find((x) => x.to === line.from - 1) : null;
    if (!above || !hasCode(above)) return !!above;
    const end = codeEnd(doc, above);
    if (line.length === 0 && line.number < doc.lines) v.dispatch({ changes: { from: line.from - 1, to: line.from }, selection: { anchor: end }, userEvent: "delete.backward", scrollIntoView: true });
    else go(v, end);
    return true;
  };
  const del = (v: EditorView): boolean => {
    const { doc, selection } = v.state, m = selection.main, list = fences(v.state);
    if (!m.empty || !list.length) return false;
    const line = doc.lineAt(m.head), f = here(v);
    if (m.head !== line.to) return false;
    if (f) {
      if (line.number >= f.last) return true;
      const next = doc.line(line.number + 1);
      v.dispatch({ changes: { from: line.to, to: next.from + prefixLength(f, next.text) }, userEvent: "delete.forward" });
      return true;
    }
    const below = list.find((x) => x.from === line.to + 1 && x.own);
    if (!below || !hasCode(below)) return !!below;
    if (line.length === 0) v.dispatch({ changes: { from: line.from, to: line.to + 1 }, selection: { anchor: codeStart(doc, below) - 1 }, userEvent: "delete.forward", scrollIntoView: true });
    else go(v, codeStart(doc, below));
    return true;
  };

  /** Tab in code: spaces to the next stop; on selected lines or at a line's start, the whole line moves. */
  const tab = (v: EditorView, back: boolean): boolean => {
    const f = here(v);
    if (!f) return false;
    const { doc, selection } = v.state, m = selection.main, unit = unitOf(languageOf(f.info));
    const one = doc.lineAt(m.from), p0 = one.from + prefixLength(f, one.text);
    if (!back && m.empty) {
      const n = unit - ((m.head - p0) % unit);
      v.dispatch({ changes: { from: m.head, insert: " ".repeat(n) }, selection: { anchor: m.head + n }, userEvent: "input.indent", scrollIntoView: true });
      return true;
    }
    const changes: ChangeSpec[] = [];
    for (let n = one.number; n <= doc.lineAt(m.to).number; n++) {
      const l = doc.line(n), p = l.from + prefixLength(f, l.text);
      if (n > one.number && l.from === m.to) break;
      if (!back) l.to > p && changes.push({ from: p, insert: " ".repeat(unit) });
      else {
        const lead = /^( *|\t)/.exec(doc.sliceString(p, l.to))![0].length;
        if (lead) changes.push({ from: p, to: p + Math.min(unit, lead) });
      }
    }
    if (changes.length) v.dispatch({ changes, userEvent: back ? "delete.dedent" : "input.indent" });
    return true;
  };
  const comment = (v: EditorView): boolean => {
    const f = here(v);
    if (!f) return false;
    const sign = LINE_COMMENT[languageOf(f.info)];
    if (!sign) return true;
    const { doc, selection } = v.state, m = selection.main, lines: { at: number; text: string }[] = [];
    for (let n = doc.lineAt(m.from).number; n <= doc.lineAt(m.to).number; n++) {
      const l = doc.line(n), p = prefixLength(f, l.text);
      if (l.text.slice(p).trim()) lines.push({ at: l.from + p, text: l.text.slice(p) });
    }
    const on = lines.every((l) => l.text.trimStart().startsWith(sign));
    const lead = Math.min(...lines.map((l) => l.text.length - l.text.trimStart().length));
    const changes = lines.map((l) => {
      const at = l.at + l.text.length - l.text.trimStart().length;
      return on ? { from: at, to: at + sign.length + (l.text.trimStart()[sign.length] === " " ? 1 : 0) } : { from: l.at + lead, insert: `${sign} ` };
    });
    v.dispatch({ changes, userEvent: "input.comment" });
    return true;
  };

  const plugin = ViewPlugin.define(
    (view) => ({
      deco: paint(view, fences),
      was: fences(view.state),
      update(u: ViewUpdate) {
        const now = fences(u.state);
        // Typing in the words: the colours only move.
        let words = u.docChanged && !u.viewportChanged && now.length === this.was.length;
        if (words) u.changes.iterChangedRanges((_a, _b, from, to) => (words &&= !now.some((f) => from <= f.to && to >= f.from)), true);
        if (words) this.deco = this.deco.map(u.changes);
        else if (u.docChanged || u.viewportChanged || now !== this.was) this.deco = now.length || this.was.length ? paint(u.view, fences) : Decoration.none;
        this.was = now;
      },
    }),
    { decorations: (p: { deco: DecorationSet }) => p.deco },
  );

  // The block he is in has its edge drawn, and on an empty line at its end the way out is said.
  const ON = Decoration.line({ class: "cm-cb-on" }), OUT = ["Mod-Enter", "Enter"].map((k) => Decoration.line({ class: "cm-cb-on", attributes: { "data-out": `${k === "Enter" ? "Enter again" : MOD_ENTER} writes on below` } }));
  const mark = (s: EditorState) => {
    const m = s.selection.main, f = inCode(s.doc, fences(s), m.head);
    if (!f) return Decoration.none;
    const n = m.empty ? blanks(s.doc, f, m.head) : 0;
    return Decoration.set((n ? OUT[Math.min(n, 2) - 1]! : ON).range(s.doc.lineAt(m.head).from));
  };
  const inside = ViewPlugin.define(
    (view) => ({ deco: mark(view.state), update(u: ViewUpdate) { if (u.docChanged || u.selectionSet || fences(u.state) !== fences(u.startState)) this.deco = mark(u.state); } }),
    { decorations: (p: { deco: DecorationSet }) => p.deco },
  );

  return [
    plugin,
    inside,
    // Never on a hidden line, never half a fence.
    EditorState.transactionFilter.of((tr) => {
      const list = fences(tr.startState);
      if (!tr.docChanged) {
        if (!tr.selection || !list.length) return tr;
        const { doc } = tr.startState, old = tr.startState.selection.main.head, click = tr.isUserEvent("select.pointer");
        let moved = false;
        const ranges = tr.selection.ranges.map((r) => {
          if (r.empty) {
            const p = settle(doc, list, r.head, old, click);
            if (p === r.head) return r;
            moved = true;
            return EditorSelection.cursor(p, r.assoc);
          }
          const [a, h] = whole(doc, list, r.anchor, r.head);
          if (a === r.anchor && h === r.head) return r;
          moved = true;
          return EditorSelection.range(a, h);
        });
        return moved ? [tr, { selection: EditorSelection.create(ranges, tr.selection.mainIndex) }] : tr;
      }
      if (!list.length || tr.annotation(ours) || !(tr.isUserEvent("input") || tr.isUserEvent("delete") || tr.isUserEvent("move"))) return tr;
      const { doc } = tr.startState;
      let bad = false;
      // "Delete line" in code takes the line break before it; the opening line's own stays.
      let line: TransactionSpec | null = null;
      if (tr.isUserEvent("delete.line")) {
        tr.changes.iterChangedRanges((from, to) => {
          const f = list.find((x) => hasCode(x) && from === doc.line(x.open).to && to <= codeEnd(doc, x));
          if (f) line = { changes: { from: from + 1, to: to < codeEnd(doc, f) ? to + 1 : to }, selection: { anchor: from + 1 }, userEvent: "delete.line", annotations: ours.of(true) };
        });
        if (line) return line;
      }
      const longer = new Map<Fence, string>();
      let out: Fence | null = null;
      tr.changes.iterChanges((from, to, _a, toB, ins) => {
        const text = ins.toString();
        for (const f of list) if (breaks(doc, f, from, to, text)) bad = true;
        // Code that holds a fence of its own: the block's fences grow past it. ``` on the last line alone: he is done.
        const f = inCode(doc, list, from);
        if (bad || !f || !f.close || !/[`~]/.test(text)) return;
        const end = tr.changes.mapPos(codeEnd(doc, f), 1);
        const body = tr.newDoc.sliceString(tr.changes.mapPos(doc.line(f.first).from, -1), end).split("\n").map((l) => l.slice(prefixLength(f, l)));
        const c = f.mark[0]!, shut = body.filter((l) => new RegExp(`^ {0,3}\\${c}{${f.mark.length},}[ \\t]*$`).test(l));
        if (!shut.length) return;
        if (tr.isUserEvent("input.type") && shut.length === 1 && body.length > 1 && body[body.length - 1] === shut[0] && toB === end) out = f;
        else longer.set(f, c.repeat(Math.max(...shut.map((l) => l.trim().length)) + 1));
      });
      if (bad) return [];
      if (out) {
        const f = out as Fence, last = doc.line(f.last), changes = { from: last.from - 1, to: last.to };
        const after = f.to - (last.length + 1) + 1;
        return { changes: f.to === doc.length ? [changes, { from: f.to, insert: "\n" }] : changes, selection: { anchor: after }, userEvent: "input", scrollIntoView: true };
      }
      if (!longer.size) return tr;
      const more: ChangeSpec[] = [];
      for (const [f, mark] of longer) {
        const shut = doc.line(f.close), at = shut.from + shut.text.indexOf(f.mark[0]!);
        more.push({ from: f.markAt, to: f.markAt + f.mark.length, insert: mark }, { from: at, to: shut.to, insert: mark });
      }
      return [tr, { changes: more.map((c) => { const x = c as { from: number; to: number; insert: string }; return { from: tr.changes.mapPos(x.from, 1), to: tr.changes.mapPos(x.to, 1), insert: x.insert }; }), sequential: true } satisfies TransactionSpec];
    }),
    // The third ` of a new fence brings its closing line, so the note below never turns into code while he types.
    EditorView.inputHandler.of((view, from, to, text) => {
      if ((text !== "`" && text !== "~") || from !== to || view.state.selection.ranges.length > 1) return false;
      const { doc } = view.state, line = doc.lineAt(from), list = fences(view.state);
      if (from !== line.to) return false;
      const m = /^([\s>]*(?:(?:[-*+]|\d+[.)])\s+)?)(``|~~)$/.exec(line.text);
      if (m && m[2]![0] === text && !around(list, from)) {
        const mark = text.repeat(3), pre = m[1]!.replace(/[^>\s]/g, " ");
        view.dispatch({ changes: { from, insert: `${text}\n${pre}${mark}` }, selection: { anchor: from + 1 }, userEvent: "input.type", scrollIntoView: true });
        return true;
      }
      // ```code``` on one line was no fence after all: the closing line goes again.
      const f = list.find((x) => x.open === line.number);
      if (f && f.close && !hasCode(f) && f.info && text === "`") {
        view.dispatch({ changes: [{ from, insert: text }, { from: line.to, to: f.to }], selection: { anchor: from + 1 }, userEvent: "input.type", annotations: ours.of(true) });
        return true;
      }
      return false;
    }),
    EditorView.domEventHandlers({
      // Typing over a selection that takes a block: the browser would edit the hidden lines its own way.
      beforeinput: (e, view) => {
        const m = view.state.selection.main;
        if (e.inputType !== "insertText" || !e.data || m.empty || !fences(view.state).some((f) => f.from < m.to && f.to > m.from && !(m.from >= f.from && m.to <= f.to))) return false;
        e.preventDefault();
        view.dispatch(view.state.replaceSelection(e.data), { userEvent: "input.type", scrollIntoView: true });
        return true;
      },
      mousedown: (e, view) => {
        if (e.button !== 0 || e.shiftKey) return false;
        const list = fences(view.state), { doc } = view.state;
        const f = list[list.length - 1];
        // Under a block that ends the note: a line to write on. In a block with no line yet: its first.
        if (f && f.to === doc.length && e.target === view.contentDOM && e.clientY > (view.contentDOM.lastElementChild?.getBoundingClientRect().bottom ?? Infinity)) {
          e.preventDefault();
          view.focus();
          return leave(view, f);
        }
        const panel = (e.target as HTMLElement).closest?.(".cm-cb-panel");
        const g = panel ? around(list, view.posAtDOM(panel)) : null;
        // In the gap above or under the box, where there is no line of words to click on: one is made.
        if (g && g.close && g.own) {
          const box = panel!.getBoundingClientRect(), gap = parseFloat(getComputedStyle(panel!, "::before").top) || 0;
          const above = e.clientY < box.top + gap && (g.from === 0 || around(list, g.from - 1)), under = e.clientY > box.bottom - gap && (g.to === doc.length || around(list, g.to + 1));
          if (above || under) {
            e.preventDefault();
            view.focus();
            return above ? line(view, g.from, `${g.prefix.trimEnd()}\n`, g.from + g.prefix.trimEnd().length) : leave(view, g);
          }
        }
        if (g && g.close && !hasCode(g)) {
          e.preventDefault();
          const at = doc.line(g.open).to;
          view.focus();
          view.dispatch({ changes: { from: at, insert: `\n${g.prefix}` }, selection: { anchor: at + 1 + g.prefix.length }, userEvent: "input" });
          return true;
        }
        return false;
      },
    }),
    // Inside a list or a quote: what is pasted takes the block's prefix, what is copied leaves it.
    EditorView.clipboardInputFilter.of((text, state) => {
      const f = inCode(state.doc, fences(state), state.selection.main.from);
      return f?.prefix ? text.replace(/\n/g, `\n${f.prefix}`) : text;
    }),
    EditorView.clipboardOutputFilter.of((text, state) => {
      const m = state.selection.main, f = inCode(state.doc, fences(state), m.from);
      return f?.prefix && inCode(state.doc, [f], m.to) ? text.split("\n").map((l, i) => (i ? l.slice(prefixLength(f, l)) : l)).join("\n") : text;
    }),
    Prec.high(
      keymap.of([
        { key: "ArrowDown", run: (v) => vertical(v, true, false) },
        { key: "ArrowUp", run: (v) => vertical(v, false, false) },
        { key: "Enter", run: enter },
        { key: cmKey("code.out"), run: (v) => { const f = here(v); return f ? leave(v, f) : false; } },
        { key: "Backspace", run: backspace },
        { key: "Delete", run: del },
        // By word: only at a block's edge is it anything else than in any text.
        { key: "Mod-Backspace", mac: "Alt-Backspace", run: (v) => { const p = v.state.selection.main.head, l = v.state.doc.lineAt(p), f = here(v); return p === l.from + (f ? prefixLength(f, l.text) : 0) && backspace(v); } },
        { key: "Mod-Delete", mac: "Alt-Delete", run: del },
        { key: "Tab", run: (v) => tab(v, false), shift: (v) => tab(v, true) },
        { key: "Mod-/", run: comment },
        {
          key: "Mod-a",
          run: (v) => {
            const f = here(v), m = v.state.selection.main;
            if (!f) return false;
            const a = codeStart(v.state.doc, f), b = codeEnd(v.state.doc, f);
            if (a === b || (m.from <= a && m.to >= b)) return false; // again: the whole note
            v.dispatch({ selection: { anchor: a, head: b }, userEvent: "select" });
            return true;
          },
        },
      ]),
    ),
  ];
}
