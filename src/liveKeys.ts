// The live editor's keys that belong to no list, quote (liveLists.ts) or code block (codeBlocks.ts): tables' cells, Tab in
// ordinary text, a rule under a paragraph, `$$` with its closing pair, and marks typed over a selection.
import { EditorSelection, Prec, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { indentLess, indentMore, insertTab } from "@codemirror/commands";
import type { SyntaxNode } from "@lezer/common";
import { cellsOf } from "./livePreview";

function inside(s: EditorState, pos: number, names: string[]): SyntaxNode | null {
  const l = s.doc.lineAt(pos), first = l.from + /^[ \t>]*/.exec(l.text)![0].length;
  for (const p of [pos, first]) for (const side of [-1, 1] as const)
    for (let n: SyntaxNode | null = syntaxTree(s).resolveInner(p, side); n; n = n.parent) if (names.includes(n.name) && n.from <= Math.max(pos, first) && n.to >= l.from) return n;
  return null;
}
const RAW = ["HTMLBlock", "CommentBlock", "DisplayMath", "FrontMatter", "CodeBlock", "FencedCode"];

/** The table the cursor is in, by lines: its header's number, its last row's, and the cursor's. */
function tableAt(s: EditorState) {
  const m = s.selection.main, n = inside(s, m.head, ["Table"]);
  if (!n || s.doc.lineAt(m.anchor).number !== s.doc.lineAt(m.head).number) return null;
  const head = s.doc.lineAt(n.from), pre = /^[ \t>]*/.exec(s.doc.line(head.number + 1).text)![0];
  return { head: head.number, last: s.doc.lineAt(n.to).number, line: s.doc.lineAt(m.head), pre, cols: cellsOf(head.text.slice(n.from - head.from)).length };
}
const go = (v: EditorView, anchor: number, head = anchor) => (v.dispatch({ selection: { anchor, head }, scrollIntoView: true, userEvent: "select" }), true);
function addRow(v: EditorView, after: number, pre: string, cols: number) {
  const l = v.state.doc.line(after);
  v.dispatch({ changes: { from: l.to, insert: `\n${pre}|${"  |".repeat(cols)}` }, selection: { anchor: l.to + 1 + pre.length + 2 }, userEvent: "input", scrollIntoView: true });
  return true;
}
/** Enter in a table: a row under this one. On an empty last row: out of the table, the row gone. */
function enterRow(v: EditorView): boolean {
  const t = tableAt(v.state), m = v.state.selection.main;
  if (!t || (t.line.number === t.head && m.head <= t.line.from + (/^[ \t>]*/.exec(t.line.text)![0].length))) return false;
  const { doc } = v.state;
  if (t.line.number === t.last && t.last > t.head + 1 && !/[^|\s>]/.test(t.line.text)) {
    const under = t.last < doc.lines && !doc.line(t.last + 1).text.trim(), pre = t.pre.trimEnd();
    // (a line right under a table is a row of it: an empty one stands between)
    v.dispatch(under ? { changes: { from: t.line.from, to: t.line.to + 1 }, selection: { anchor: t.line.from }, userEvent: "input", scrollIntoView: true } : { changes: { from: t.line.from, to: t.line.to, insert: `${pre}\n${pre}` }, selection: { anchor: t.line.from + pre.length * 2 + 1 }, userEvent: "input", scrollIntoView: true });
    return true;
  }
  return addRow(v, Math.max(t.line.number, t.head + 1), t.pre, t.cols);
}
function step(v: EditorView, dir: 1 | -1): boolean {
  const t = tableAt(v.state);
  if (!t) return false;
  const { doc } = v.state, head = v.state.selection.main.head;
  const all: [number, number][] = [];
  for (let n = t.head; n <= t.last; n++) if (n !== t.head + 1) cellsOf(doc.line(n).text).forEach(([a, b]) => all.push([doc.line(n).from + a, doc.line(n).from + b]));
  if (dir > 0) {
    const next = all.find(([a]) => a > head);
    return next ? go(v, next[0], next[1]) : addRow(v, t.last, t.pre, t.cols);
  }
  const at = all.filter(([a]) => a <= v.state.selection.main.from), now = at.pop(), before = at.pop() ?? now;
  return before ? go(v, before[0], before[1]) : true;
}
/** Alt+Up/Down in a table: only among its rows (its header and the line under it stay). */
const row = (dir: 1 | -1) => (v: EditorView): boolean => {
  const t = tableAt(v.state);
  if (!t) return false;
  const to = t.line.number + dir;
  return t.line.number < t.head + 2 || to < t.head + 2 || to > t.last;
};

/** Tab in ordinary text does nothing: four spaces before a paragraph would make it code. */
const tab = (v: EditorView): boolean => step(v, 1) || (inside(v.state, v.state.selection.main.from, RAW) ? (v.state.selection.main.empty ? insertTab4(v) : indentMore(v)) : true);
const insertTab4 = (v: EditorView) => (v.state.facet(EditorView.editable) ? (v.dispatch(v.state.replaceSelection("    "), { userEvent: "input", scrollIntoView: true }), true) : insertTab(v));
const untab = (v: EditorView): boolean => step(v, -1) || (indentLess(v), true);

/** `---` under a line of text is a rule, as it looks while he types it: not that line's heading. */
function rule(v: EditorView): boolean {
  const m = v.state.selection.main, l = v.state.doc.lineAt(m.head);
  if (!m.empty || m.head !== l.to || !/^ {0,3}-{3,}$/.test(l.text) || !inside(v.state, m.head, ["SetextHeading2"])) return false;
  v.dispatch({ changes: [{ from: l.from, insert: "\n" }, { from: l.to, insert: "\n" }], selection: { anchor: l.to + 2 }, userEvent: "input", scrollIntoView: true });
  return true;
}
/** Between `$$` and its closing `$$`: a line of its own. */
function enterMath(v: EditorView): boolean {
  const m = v.state.selection.main, l = v.state.doc.lineAt(m.head), pre = /^([ \t>]*)\$\$\$\$[ \t]*$/.exec(l.text)?.[1];
  if (pre === undefined || !m.empty || m.head !== l.from + pre.length + 2) return false;
  v.dispatch({ changes: { from: m.head, insert: `\n${pre}\n${pre}` }, selection: { anchor: m.head + 1 + pre.length }, userEvent: "input", scrollIntoView: true });
  return true;
}
function unpairMath(v: EditorView): boolean {
  const m = v.state.selection.main;
  if (!m.empty || v.state.sliceDoc(m.head - 2, m.head + 3).trimEnd() !== "$$$$") return false;
  v.dispatch({ changes: { from: m.head - 1, to: m.head + 2 }, userEvent: "delete.backward" });
  return true;
}
/** `$$` on an empty line brings its closing pair: alone it would turn every formula under it inside out. */
const math = EditorView.inputHandler.of((v, from, to, text) => {
  if (text !== "$" || from !== to || v.state.selection.ranges.length > 1) return false;
  const { doc } = v.state, l = doc.lineAt(from), before = l.text.slice(0, from - l.from), after = l.text.slice(from - l.from);
  if (inside(v.state, from, ["FencedCode", "CodeBlock", "FrontMatter"])) return false;
  if (/^[ \t>]*\$\$.+/.test(before + after) && /^\${1,2}[ \t]*$/.test(after) && before.trim() !== "$$") return go(v, from + 1);
  if (!/^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?\$$/.test(before) || after.trim()) return false;
  const next = l.number < doc.lines ? doc.line(l.number + 1) : null;
  if (inside(v.state, Math.max(0, l.from - 1), ["DisplayMath"]) && next && /^[ \t>]*\$\$[ \t]*$/.test(next.text)) {
    v.dispatch({ changes: { from: l.from, to: next.from }, selection: { anchor: l.from + next.text.length }, userEvent: "input", scrollIntoView: true });
    return true;
  }
  if (inside(v.state, from, ["DisplayMath"])) return false;
  v.dispatch({ changes: { from, insert: "$$$" }, selection: { anchor: from + 1 }, userEvent: "input.type", scrollIntoView: true });
  return true;
});
/** A mark typed over selected words goes around them. */
const wrap = EditorView.inputHandler.of((v, from, to, text) => {
  const s = v.state;
  if (from === to || !/^[*_`~$[]$/.test(text) || s.selection.ranges.length > 1 || s.doc.lineAt(from).to < to || inside(s, from, RAW)) return false;
  v.dispatch({ changes: [{ from, insert: text }, { from: to, insert: text === "[" ? "]" : text }], selection: EditorSelection.range(from + 1, to + 1), userEvent: "input", scrollIntoView: true });
  return true;
});

export const liveKeys: Extension = [
  math, wrap,
  Prec.high(keymap.of([
    { key: "Enter", run: (v) => enterRow(v) || rule(v) || enterMath(v) }, { key: "Backspace", run: unpairMath },
    { key: "Alt-ArrowUp", run: row(-1) }, { key: "Alt-ArrowDown", run: row(1) }, // "list.move"
  ])),
  // After the lists' and the code's own Tab.
  keymap.of([{ key: "Tab", run: tab, shift: untab }]),
];
