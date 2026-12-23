// A table or a formula shows its words while the cursor is in it. Those words take the room the drawn thing had, row for row,
// so nothing under them moves, and the row he clicked stays under his pointer. (More room only when the words need it.)
import { EditorSelection, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import katex from "katex";

/** What stood: the space above the first row, each row, the space below the last. A formula is one row. */
type Stood = { top: number; rows: number[]; bottom: number };
const stood = new Map<string, Stood>();
/** The one he is in: its words change, its rows' room stays. */
let inside: { from: number; was: Stood } | null = null;

const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((es) => {
  for (const e of es) {
    const el = e.target as HTMLElement, src = srcOf.get(el), box = el.getBoundingClientRect();
    if (!src || !box.height) continue;
    const y = Array.from(el.querySelectorAll("tr"), (r) => r.getBoundingClientRect());
    stood.delete(src);
    stood.set(src, y.length ? { top: y[0]!.top - box.top, rows: y.map((r, i) => (y[i + 1]?.top ?? r.bottom) - r.top), bottom: box.bottom - y[y.length - 1]!.bottom } : { top: 0, rows: [box.height], bottom: 0 });
    if (stood.size > 400) stood.delete(stood.keys().next().value!);
  }
});
const srcOf = new WeakMap<Element, string>();
export function remember(el: HTMLElement, src: string): void {
  srcOf.set(el, src);
  ro?.observe(el);
}
export const forget = (el: HTMLElement): void => ro?.unobserve(el);

function was(src: string, from: number): Stood | null {
  const now = stood.get(src);
  if (now) inside = { from, was: now };
  return now ?? (inside?.from === from ? inside.was : null);
}
const LINE = 23.8; // (14 px at 1.7, LiveEditor's theme)
const px = (n: number) => `${Math.round(n * 100) / 100}px`;
const line = (at: number, style: string): Range<Decoration> => Decoration.line({ attributes: { style } }).range(at);
/** The words stand in the middle of their row. */
const row = (at: number, h: number, top = 0, bottom = 0) => line(at, `min-height:${px(h + top + bottom)};align-content:center;${top ? `padding-top:${px(top)};` : ""}${bottom ? `padding-bottom:${px(bottom)};` : ""}`);
/** A line that is only a mark (`|---|`, `$$`): small, it shares its neighbour's room. */
const mark = (at: number, h: number, top = 0, bottom = 0) => line(at, `font-size:${Math.min(14, Math.max(9, h * 0.7)).toFixed(1)}px;line-height:${px(h)};${top ? `padding-top:${px(top)};` : ""}${bottom ? `padding-bottom:${px(bottom)};` : ""}`);

export function calmTable(doc: Text, from: number, to: number, src: string, out: Range<Decoration>[]): void {
  const h = was(src, from), a = doc.lineAt(from).number, z = doc.lineAt(to).number;
  if (!h || h.rows.length < 1 || z <= a) return;
  const usual = h.rows[h.rows.length - 1]!, head = h.rows[0]!, thin = Math.min(LINE, Math.max(11, head - LINE));
  for (let n = a; n <= z; n++) {
    const at = doc.line(n).from, end = n === z ? h.bottom : 0;
    if (n === a) out.push(row(at, head - thin, h.top));
    else if (n === a + 1) out.push(mark(at, thin, 0, end));
    else out.push(row(at, h.rows[n - a - 1] ?? usual, 0, end));
  }
}
/** A formula or HTML on lines of its own. */
export function calmBlock(doc: Text, from: number, to: number, src: string, out: Range<Decoration>[]): void {
  const h = was(src, from);
  if (!h) return;
  const total = h.top + h.bottom + h.rows.reduce((n, r) => n + r, 0), lines = [];
  for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) lines.push(doc.line(n));
  const thin = lines.map((l) => /^\s*(?:\$\$|\\\[|\\\])\s*$/.test(l.text)), marks = thin.filter(Boolean).length;
  const each = marks ? Math.min(LINE, Math.max(11, (total - (lines.length - marks) * LINE) / marks)) : 0;
  const left = Math.max(0, total - (lines.length - marks) * LINE - marks * each) / 2;
  lines.forEach((l, i) => {
    const top = i ? 0 : left, bottom = i === lines.length - 1 ? left : 0;
    if (thin[i]) out.push(mark(l.from, each, top, bottom));
    else if (top || bottom) out.push(line(l.from, `${top ? `padding-top:${px(top)};` : ""}${bottom ? `padding-bottom:${px(bottom)};` : ""}`));
  });
}

/** The height a formula gives its line, without the formula: KaTeX's own struts. It stands before the words of one the
 *  cursor is in, so that line keeps its height and its baseline. */
const struts = new Map<string, string>();
export function strutsOf(tex: string): string {
  let s = struts.get(tex);
  if (s === undefined) {
    try {
      const all = katex.renderToString(tex, { output: "html", throwOnError: false, strict: "ignore", trust: false });
      s = (all.match(/<span class="strut" style="[^"<>]*"><\/span>/g) ?? []).join("");
    } catch {
      s = "";
    }
    if (struts.size > 400) struts.clear();
    struts.set(tex, s);
  }
  return s && `<span class="katex"><span class="katex-html"><span class="base">${s}</span></span></span>`;
}

/** A click in a drawn table goes to the words of that cell, in a drawn formula to the words of that row. */
function under(view: EditorView, e: MouseEvent): number | null {
  const t = e.target as HTMLElement, { doc } = view.state;
  const cell = t.closest?.<HTMLTableCellElement>(".cm-table th, .cm-table td"), wrap = cell?.closest<HTMLElement>(".cm-table-wrap");
  if (cell && wrap && !t.closest("a")) {
    const r = Array.from(wrap.querySelectorAll("tr")).indexOf(cell.parentElement as HTMLTableRowElement), n = doc.lineAt(view.posAtDOM(wrap)).number + (r ? r + 1 : 0);
    if (n > doc.lines) return null;
    const l = doc.line(n), bars = [...l.text.matchAll(/(?<!\\)\|/g)].map((m) => m.index), open = /^\s*(?:>\s*)*\|/.test(l.text);
    const edges = open ? bars : [-1, ...bars], from = (edges[cell.cellIndex] ?? -1) + 1, to = edges[cell.cellIndex + 1] ?? l.length;
    const words = l.text.slice(from, to), lead = words.length - words.trimStart().length, body = words.trim();
    const at = document.caretPositionFromPoint?.(e.clientX, e.clientY), plain = at && cell.contains(at.offsetNode) && at.offsetNode.nodeValue === body ? at.offset : body.length;
    return l.from + from + (body ? lead + plain : Math.min(1, words.length));
  }
  const block = t.closest?.<HTMLElement>(".cm-math-block");
  if (!block) return null;
  const from = view.posAtDOM(block), m = /^\s*(\$\$|\\\[)([\s\S]*?)(?:\$\$|\\\])/.exec(doc.sliceString(from, from + 5000));
  if (!m) return null;
  const start = from + m[0].indexOf(m[1]!) + 2, lines = m[2]!.split("\n"), box = block.getBoundingClientRect();
  let at = start;
  const spots = lines.flatMap((l) => ((at += l.length + 1), l.trim() ? [at - 1 - (l.length - l.trimEnd().length)] : []));
  return spots[Math.min(spots.length - 1, Math.max(0, Math.floor(((e.clientY - box.top) / box.height) * spots.length)))] ?? null;
}
export const clickThrough = EditorView.mouseSelectionStyle.of((view, e) => {
  let start = e.button === 0 && e.detail === 1 && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey ? under(view, e) : null;
  if (start === null) return null;
  return {
    get: (now) => EditorSelection.single(start!, Math.abs(now.clientX - e.clientX) + Math.abs(now.clientY - e.clientY) < 4 ? start! : (view.posAtCoords({ x: now.clientX, y: now.clientY }) ?? start!)),
    update: (u) => void (u.docChanged && (start = u.changes.mapPos(start!))),
  };
});
