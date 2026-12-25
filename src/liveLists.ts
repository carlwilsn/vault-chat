// Lists in the live editor: bullets, numbers and checkboxes are drawn in one column with their text in the next (App.css,
// `.lp-*`, matched to the viewer's `.note-flow` rules), and the keys work on items, not on characters: an item moves with
// what is under it, numbers stay in order, the caret never sits in the hidden marker. The text stays plain markdown.
// Quotes are here too: a quote is a bar beside its lines (`--q` bars), its `>` hidden like a marker, and a list in it is a
// list like any other. Everything below works on the lines without their quote (`Meta.q`), which `commit` puts back.
import { EditorState, EditorSelection, Prec, StateField, RangeSet, Transaction } from "@codemirror/state";
import type { Extension, Range, StateCommand } from "@codemirror/state";
import { EditorView, Decoration, WidgetType, keymap } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { redo, undo } from "@codemirror/commands";

const LI = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(?:\[([ xX])\](?:[ \t]+|$))?/;
const HR = /^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/;
const NOT_LAZY = /^[ \t]*(#{1,6}\s|>|```|~~~|\||<|\$\$|\\\[|([-*_])([ \t]*\2){2,}[ \t]*$)/;
const CODE = new Set(["FencedCode", "HTMLBlock", "CommentBlock", "DisplayMath", "FrontMatter"]);
const col = (s: string) => { let c = 0; for (const ch of s) c = ch === "\t" ? c + 4 - (c % 4) : c + 1; return c; };
const lead = (s: string) => /^[ \t]*/.exec(s)![0];
const sp = (n: number) => " ".repeat(Math.max(0, n));

type Info = { kind: "li" | "cont" | "code"; depth: number; indent: number; cs: number; owner: number; mark: string; task: string | null; content: number; done: boolean; /** Lines of one quote, or of none. */ g: number };
/** A line: is it code (`fence`: src/codeBlocks.ts draws it), how deep it is quoted, and the `> ` that says so. */
type Meta = { code: boolean; fence?: boolean; d: number; q: string };
const PLAIN: Meta = { code: false, d: 0, q: "" };
/** A new line in the same quote as `m`. */
const like = (m: Meta | undefined): Meta => (m?.d ? { code: false, d: m.d, q: /\s$/.test(m.q) ? m.q : m.q ? m.q + " " : "> ".repeat(m.d) } : PLAIN);
const blankLike = (m: Meta | undefined): Meta => (m?.d ? { ...like(m), q: like(m).q.trimEnd() } : PLAIN);
export function parseLists(lines: string[], meta: Meta[]): (Info | null)[] {
  const out: (Info | null)[] = [];
  let stack: { i: number; info: Info }[] = [], blank = true, g = 0;
  lines.forEach((t, i) => {
    if (i && (meta[i]?.d ?? 0) !== (meta[i - 1]?.d ?? 0)) { stack = []; blank = true; g++; }
    const ind = lead(t), c = col(ind);
    if (!t.trim()) { out.push(null); blank = true; return; }
    if (meta[i]?.code) {
      while (stack.length && c < stack[stack.length - 1].info.content && !meta[i - 1]?.code) stack.pop();
      const top = stack[stack.length - 1];
      out.push(top ? { ...top.info, kind: "code", cs: 0, owner: top.i } : null);
      blank = false; return;
    }
    const m = LI.exec(t);
    if (m && !HR.test(t) && (/^([-*+]|1[.)])$/.test(m[2]) || blank || stack.length || i === 0) && (stack.length || c < 4)) {
      while (stack.length && c < stack[stack.length - 1].info.content) stack.pop();
      if (!stack.length && c >= 4 && !out.some(Boolean)) { out.push(null); return; }
      const gap = m[3].length > 4 ? 1 : m[3].length;
      const info: Info = { kind: "li", depth: stack.length, indent: c, cs: m[0].length, owner: i, mark: m[2], task: m[4] ?? null, content: c + m[2].length + gap, done: /x/i.test(m[4] ?? ""), g };
      stack.push({ i, info }); out.push(info); blank = false; return;
    }
    if (stack.length && (blank ? c >= stack[0].info.content : !NOT_LAZY.test(t) || c >= stack[0].info.content)) {
      if (blank) while (c < stack[stack.length - 1].info.content) stack.pop();
      const top = stack[stack.length - 1];
      out.push({ ...top.info, kind: "cont", cs: ind.length, owner: top.i });
      blank = false;
    } else { stack = []; out.push(null); blank = NOT_LAZY.test(t); }
  });
  return out;
}

type Model = { lines: string[]; meta: Meta[]; I: (Info | null)[]; tree: unknown };
const cache = new WeakMap<object, Model>();
const quoted = (d: number) => new RegExp(`^(?:[ \\t]{0,3}>[ \\t]?){1,${d}}`);
function model(s: EditorState): Model {
  const tree = syntaxTree(s), hit = cache.get(s.doc);
  if (hit && hit.tree === tree) return hit;
  const lines = s.doc.toString().split("\n"), meta = lines.map(() => PLAIN);
  // Quotes of the note itself; one inside a list item is drawn by livePreview.ts.
  let own = 0;
  tree.iterate({
    enter: (n) => {
      const code = CODE.has(n.name), quote = n.name === "Blockquote" && (!n.node.parent?.parent || (own > 0 && n.node.parent.name === "Blockquote"));
      if (quote) own++;
      if (!code && !quote) return;
      for (let a = s.doc.lineAt(n.from).number - 1, b = s.doc.lineAt(n.to).number - 1; a <= b; a++) {
        if (quote) meta[a] = { code: false, d: own, q: "" };
        else meta[a] = { ...meta[a], code: true, fence: n.name === "FencedCode" };
      }
      if (code) return false;
    },
    leave: (n) => { if (n.name === "Blockquote" && (!n.node.parent?.parent || (own > 1 && n.node.parent.name === "Blockquote"))) own--; },
  });
  meta.forEach((m, i) => { if (!m.d) return; m.q = quoted(m.d).exec(lines[i])?.[0] ?? ""; lines[i] = lines[i].slice(m.q.length); });
  const m = { lines, meta, I: parseLists(lines, meta), tree };
  cache.set(s.doc, m); return m;
}
/** The list line `line` (0-based) is part of: its item's marker and where its text starts. Null outside lists. */
export const listLine = (s: EditorState, line: number) => model(s).I[line] ?? null;
/** How far in a block on this line stands: `--q` quotes, `--l` list columns. */
export const insetOf = (s: EditorState, line: number) => { const m = model(s), n = m.I[line]; return { q: m.meta[line]?.d ?? 0, l: n ? n.depth + 1 : 0 }; };
/** A position's line: `b` is where its own text begins (after the quote's `> `), `t` that text. */
const at = (s: EditorState, pos: number) => { const l = s.doc.lineAt(pos), i = l.number - 1, m = model(s), q = m.meta[i] ?? PLAIN; return { l, i, info: m.I[i], q, b: l.from + q.q.length, t: m.lines[i] ?? l.text }; };

/** Last line of item i with everything under it. */
function endOf(I: (Info | null)[], lines: string[], i: number) {
  const d = I[i]!.depth; let last = i;
  for (let j = i + 1; j < I.length; j++) {
    const n = I[j];
    if (!n) { if (lines[j].trim()) break; continue; }
    if (n.g !== I[i]!.g) break;
    if (n.kind === "li" ? n.depth <= d : n.depth < d || (n.depth === d && n.owner !== i)) break;
    last = j;
  }
  return last;
}
const prevSib = (I: (Info | null)[], i: number) => { const d = I[i]!.depth; for (let j = i - 1; j >= 0; j--) { const n = I[j]; if (n && n.g !== I[i]!.g) return -1; if (n?.kind !== "li") continue; if (n.depth === d) return linked(I, j, i) ? j : -1; if (n.depth < d) return -1; } return -1; };
const nextSib = (I: (Info | null)[], lines: string[], i: number) => { let j = endOf(I, lines, i) + 1; while (j < I.length && !lines[j].trim()) j++; return I[j]?.kind === "li" && I[j]!.g === I[i]!.g && I[j]!.depth === I[i]!.depth ? j : -1; };
/** No ordinary paragraph between two items. */
let curLines: string[] = [];
function linked(I: (Info | null)[], a: number, b: number) { for (let j = a; j < b; j++) if (!I[j] && curLines[j]?.trim()) return false; return true; }
const parentOf = (I: (Info | null)[], i: number) => { const d = I[i]!.depth; for (let j = i - 1; j >= 0 && (!I[j] || I[j]!.g === I[i]!.g); j--) if (I[j]?.kind === "li" && I[j]!.depth < d) return j; return -1; };
function reindent(L: string[], a: number, b: number, d: number) { for (let j = a; j <= b; j++) if (L[j].trim()) { const w = lead(L[j]); L[j] = sp(col(w) + d) + L[j].slice(w.length); } }

/** The number each ordered item has (its list's first, then one more each); from `a` to `b`. `first`: lines that begin a
 *  new list at 1 (so does one right under its item's words: markdown reads any other number there as words). A list that says 1. 1. 1. (or 0. 0. 0.) means it: `same`. */
function numbers(I: (Info | null)[], lines: string[], a: number, b: number, first?: Set<number>) {
  const out: { j: number; n: number; is: string; same: boolean }[] = [];
  let seen: ({ n: number; delim: string; run: { j: number; n: number; is: string; same: boolean }[] } | null)[] = [], g = -1;
  for (let j = a; j <= b; j++) {
    const n = I[j];
    if (!n && lines[j]?.trim()) seen = [];
    if (n && n.g !== g) { seen = []; g = n.g; }
    if (n?.kind !== "li") continue;
    seen.length = n.depth + 1;
    const m = /^(\d+)([.)])$/.exec(n.mark);
    if (!m) { seen[n.depth] = null; continue; }
    const p = seen[n.depth], on = p && p.delim === m[2], x = { j, n: on ? p.n + 1 : first?.has(j) || (I[j - 1] && I[j - 1]!.kind !== "code" && I[j - 1]!.depth < n.depth) ? 1 : +m[1], is: m[1], same: false }, run = on ? p.run : [];
    run.push(x); out.push(x);
    if (run.length > 2 && run.every((r) => r.is === run[0].is)) run.forEach((r) => (r.same = true)); else if (run[0].same) run.forEach((r) => (r.same = false));
    seen[n.depth] = { n: x.n, delim: m[2], run };
  }
  return out;
}
/** An item left too far in (what was between it and its parent is gone) comes back to where markdown still reads an item. */
function mend(L: string[], M: Meta[], near: number) {
  let I = parseLists(L, M); const top = I[near]?.owner ?? near, end = I[top]?.kind === "li" ? endOf(I, L, top) : near;
  for (let j = near; j <= end; j++) {
    const n = I[j]; if (n?.kind !== "li") continue;
    const p = I[parentOf(I, j)]; if (!p || n.indent - p.content < 4) continue;
    reindent(L, j, endOf(I, L, j), p.indent + Math.max(4, p.content - p.indent) - n.indent); I = parseLists(L, M);
  }
  return I;
}
/** Ordered items count up from their list's first number. */
function renumber(L: string[], M: Meta[], near: number, first = new Set<number>()) {
  const I = mend(L, M, near); curLines = L;
  let a = near, b = near;
  while (a > 0 && (I[a - 1] || !L[a - 1].trim())) a--;
  while (b < L.length - 1 && (I[b + 1] || !L[b + 1].trim())) b++;
  for (const { j, n, is, same } of numbers(I, L, a, b, first)) if (!same && String(n) !== is) { const w = lead(L[j]).length; L[j] = L[j].slice(0, w) + n + L[j].slice(w + is.length); }
}
/** The one stretch in which `y` differs from `x`, which stands at `from`. */
function between(from: number, x: string, y: string) {
  let p = 0, q = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) p++;
  while (q < x.length - p && q < y.length - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q++;
  return { from: from + p, to: from + x.length - q, insert: y.slice(p, y.length - q) };
}
/** Swap the document's lines for L (and their quotes) with the smallest changes; sel: [line, columns from that line's end]. */
function commit(s: EditorState, dispatch: (t: Transaction) => void, bare: string[], M: Meta[], sel: { a: [number, number]; h: [number, number] }, ev = "input") {
  const old = s.doc.toString().split("\n"), L = bare.map((t, i) => (M[i]?.q ?? "") + t), changes: { from: number; to: number; insert: string }[] = [];
  const one = (from: number, x: string, y: string) => { if (x !== y) changes.push(between(from, x, y)); };
  if (old.length === L.length) { let o = 0; old.forEach((t, i) => { one(o, t, L[i]); o += t.length + 1; }); }
  else {
    // Lines came or went in one place: the lines around it are compared one by one, so only what changed does.
    let p = 0, q = 0; const n = Math.min(old.length, L.length);
    while (p < n && old[p] === L[p]) p++;
    while (q < n - p && old[old.length - 1 - q] === L[L.length - 1 - q]) q++;
    const from = old.slice(0, p).reduce((o, t) => o + t.length + 1, 0);
    const x = old.slice(p, old.length - q).join("\n"), y = L.slice(p, L.length - q).join("\n");
    if (p + q === old.length) changes.push(p === old.length ? { from: s.doc.length, to: s.doc.length, insert: "\n" + y } : { from, to: from, insert: y + "\n" });
    else if (p + q === L.length) changes.push(q ? { from, to: from + x.length + 1, insert: "" } : { from: Math.max(0, from - 1), to: s.doc.length, insert: "" });
    else one(from, x, y);
  }
  const pos = ([l, e]: [number, number]) => { let o = 0; for (let i = 0; i < l; i++) o += L[i].length + 1; return o + Math.max(0, L[l].length - e); };
  dispatch(s.update({ changes, selection: EditorSelection.range(pos(sel.a), pos(sel.h)), userEvent: ev, scrollIntoView: true }));
}
const endSel = (s: EditorState) => { const r = s.selection.main, f = (p: number): [number, number] => { const l = s.doc.lineAt(p); return [l.number - 1, l.to - p]; }; return { a: f(r.anchor), h: f(r.head) }; };

const enter = (view: EditorView): boolean => {
  if (!view.state.selection.main.empty) {
    if (!at(view.state, view.state.selection.main.from).info) return false;
    view.dispatch(view.state.replaceSelection(""), { userEvent: "delete.selection" });
  }
  const s = view.state, pos0 = s.selection.main.head, { i, info, q, b, t } = at(s, pos0);
  if (!info) return enterQuote(view);
  if (info.kind === "code") return false;
  const { lines, meta, I } = model(s); curLines = lines;
  const L = lines.slice(), C = meta.slice(), own = I[info.owner]!, k = Math.max(info.cs, pos0 - b), line = like(q);
  const head = (n: Info) => sp(n.indent) + n.mark + " " + (n.task != null ? "[ ] " : "");
  const kid = I[i + 1]?.kind === "li" && I[i + 1]!.depth === info.depth + 1;
  if (info.kind === "li" && !t.slice(info.cs).trim() && !kid) {
    if (info.depth > 0) {
      const p = I[parentOf(I, i)]!; L[i] = head(p); renumber(L, C, i);
      commit(s, view.dispatch.bind(view), L, C, { a: [i, 0], h: [i, 0] }); return true;
    }
    const gap = i > 0 && lines[i - 1].trim();
    L.splice(i, 1, ...(gap ? ["", ""] : [""])); C.splice(i, 1, ...(gap ? [blankLike(q), line] : [line]));
    const c = gap ? i + 1 : i;
    commit(s, view.dispatch.bind(view), L, C, { a: [c, 0], h: [c, 0] }); return true;
  }
  if (info.kind === "li" && k === info.cs && t.slice(info.cs).trim()) {
    L.splice(i, 0, head(own)); C.splice(i, 0, line); renumber(L, C, i);
    const e = t.length - k; commit(s, view.dispatch.bind(view), L, C, { a: [i + 1, e], h: [i + 1, e] }); return true;
  }
  const left = t.slice(0, k).replace(/[ \t]+$/, ""), right = t.slice(k).replace(/^[ \t]+/, "");
  const into = kid && !right ? I[i + 1]! : own;
  L.splice(i, 1, left.length < info.cs ? t.slice(0, info.cs) : left, head(into) + right); C.splice(i, 1, q, line);
  renumber(L, C, i, into !== own ? new Set([i + 1]) : undefined);
  commit(s, view.dispatch.bind(view), L, C, { a: [i + 1, right.length], h: [i + 1, right.length] }); return true;
};

/** Enter in quoted text: the next line is quoted too; on an empty one, the quote is done (one level of it). */
function enterQuote(view: EditorView): boolean {
  const s = view.state, r = s.selection.main, { l, i, q, b, t } = at(s, r.head), { meta } = model(s);
  if (!q.d || q.code) return false;
  if (r.empty && !t.trim() && q.q) {
    const up = q.q.replace(/>[ \t]?$/, ""), sep = i > 0 && meta[i - 1].d >= q.d && model(s).lines[i - 1].trim() ? up.trimEnd() + "\n" : "";
    view.dispatch({ changes: { from: l.from, to: l.to, insert: sep + up }, selection: { anchor: l.from + sep.length + up.length }, userEvent: "input", scrollIntoView: true });
    return true;
  }
  const ins = "\n" + like(q).q, from = Math.max(b, r.from);
  view.dispatch({ changes: { from, to: Math.max(from, r.to), insert: ins }, selection: { anchor: from + ins.length }, userEvent: "input", scrollIntoView: true });
  return true;
}

const shiftEnter: StateCommand = ({ state: s, dispatch }) => {
  const { info, q } = at(s, s.selection.main.from); if (!(info || q.d) || q.code) return false;
  dispatch(s.update(s.replaceSelection("\n" + like(q).q + sp(info?.content ?? 0)), { userEvent: "input", scrollIntoView: true })); return true;
};

function outdent(L: string[], C: Meta[], i: number) { const I = parseLists(L, C); curLines = L; const p = parentOf(I, i); if (p < 0) return false; reindent(L, i, endOf(I, L, i), I[p]!.indent - I[i]!.indent); return true; }
function indent(L: string[], C: Meta[], i: number, first: Set<number>) {
  const I = parseLists(L, C); curLines = L; const p = prevSib(I, i); if (p < 0) return false;
  let kid = -1; for (let j = p + 1; j < i; j++) if (I[j]?.kind === "li" && I[j]!.depth === I[p]!.depth + 1) { kid = j; break; }
  const to = kid >= 0 ? I[kid]!.indent : I[p]!.indent + Math.max(4, I[p]!.content - I[p]!.indent);
  if (kid < 0) first.add(i);
  reindent(L, i, endOf(I, L, i), to - I[i]!.indent); return true;
}
const tab = (dir: 1 | -1): StateCommand => ({ state: s, dispatch }) => {
  const r = s.selection.main, { lines, meta, I } = model(s);
  let a = s.doc.lineAt(r.from).number - 1, b = s.doc.lineAt(r.to).number - 1;
  if (b > a && s.doc.line(b + 1).from === r.to) b--;
  const tops: number[] = [];
  for (let j = a; j <= b; j++) { const o = I[j]?.owner; if (o == null || I[j]!.kind === "code" || tops.includes(o)) continue; if (!tops.some((t) => o > t && o <= endOf(I, lines, t))) tops.push(o); }
  if (!tops.length) return false;
  const L = lines.slice(), first = new Set<number>(); let did = false;
  for (const t of dir > 0 ? tops : tops) did = (dir > 0 ? indent(L, meta, t, first) : outdent(L, meta, t)) || did;
  if (did) { renumber(L, meta, tops[0], first); commit(s, dispatch, L, meta, endSel(s), dir > 0 ? "input.indent" : "delete.dedent"); }
  return true;
};

const backspace: StateCommand = ({ state: s, dispatch }) => {
  const r = s.selection.main; if (!r.empty) return false;
  const { l, i, info, q, b, t } = at(s, r.head); if (q.code || r.head - b > (info?.cs ?? 0) || (!info && !q.q)) return false;
  const { lines, meta, I } = model(s); curLines = lines; const L = lines.slice(), C = meta.slice();
  if (!info) {
    // The start of a quoted line: onto the line above it in the quote, or out of the quote (one level of it).
    const join = i > 0 && meta[i - 1].d >= q.d && !meta[i - 1].code, up = q.q.replace(/>[ \t]?$/, "");
    dispatch(s.update({ changes: join ? { from: l.from - 1, to: b } : { from: l.from + up.length, to: b }, userEvent: "delete.backward", scrollIntoView: true })); return true;
  }
  if (info.kind === "cont") {
    if (!i) return false;
    dispatch(s.update({ changes: { from: l.from - 1, to: b + info.cs }, userEvent: "delete.backward", scrollIntoView: true })); return true;
  }
  const rest = t.slice(info.cs), e = rest.length;
  if (!rest.trim()) {
    if (i > 0 && meta[i - 1].d === q.d && !meta[i - 1].code) { L.splice(i, 1); C.splice(i, 1); renumber(L, C, i - 1); commit(s, dispatch, L, C, { a: [i - 1, 0], h: [i - 1, 0] }, "delete.backward"); }
    else { L[i] = ""; commit(s, dispatch, L, C, { a: [i, 0], h: [i, 0] }, "delete.backward"); }
    return true;
  }
  if (info.depth > 0) { outdent(L, C, i); renumber(L, C, i); commit(s, dispatch, L, C, { a: [i, e], h: [i, e] }, "delete.dedent"); return true; }
  const end = endOf(I, lines, i), kid = I.findIndex((n, j) => j > i && j <= end && n?.kind === "li");
  if (kid > 0) reindent(L, i + 1, end, -I[kid]!.indent);
  L[i] = rest; let c = i;
  const nx = kid > 0 ? kid : end + 1;
  if (I[nx]?.kind === "li" && /\d/.test(I[nx]!.mark) && nx === i + 1) { L.splice(i + 1, 0, ""); C.splice(i + 1, 0, blankLike(q)); }
  if (i > 0 && lines[i - 1].trim() && meta[i - 1].d === q.d) { L.splice(i, 0, ""); C.splice(i, 0, blankLike(q)); c++; }
  commit(s, dispatch, L, C, { a: [c, e], h: [c, e] }, "delete.backward"); return true;
};
const del: StateCommand = ({ state: s, dispatch }) => {
  const r = s.selection.main, { l, i, info, q, t } = at(s, r.head); if (!r.empty || r.head !== l.to || q.code || l.number === s.doc.lines) return false;
  const { lines, meta, I } = model(s), n = I[i + 1], nq = meta[i + 1], next = s.doc.line(l.number + 1); if (nq.code) return false;
  const hash = /^#{1,6}[ \t]+/.exec(lines[i + 1].slice(n?.cs ?? 0))?.[0].length ?? 0;
  if (!info && !t.trim() && lines[i + 1].trim()) { // an empty line goes, what is under it stays what it is
    if (!n && !nq.d && !hash) return false;
    dispatch(s.update({ changes: { from: l.from, to: l.to + 1 }, selection: { anchor: l.from + nq.q.length + (n?.cs ?? 0) }, userEvent: "delete.forward", scrollIntoView: true })); return true;
  }
  if (!info || !n) {
    // Its text joins this line without what made it an item, a quote or a heading.
    const to = next.from + nq.q.length + (n?.cs ?? 0) + (t.trim() ? hash : 0); if (to === next.from) return false;
    dispatch(s.update({ changes: { from: l.to, to }, userEvent: "delete.forward", scrollIntoView: true })); return true;
  }
  const L = lines.slice(), C = meta.slice(), tail = lines[i + 1].slice(n.cs);
  L.splice(i, 2, t + tail); C.splice(i + 1, 1); renumber(L, C, i);
  commit(s, dispatch, L, C, { a: [i, tail.length], h: [i, tail.length] }, "delete.forward"); return true;
};
const move = (dir: 1 | -1): StateCommand => ({ state: s, dispatch }) => {
  const o = at(s, s.selection.main.head).info; if (!o || o.kind === "code") return false;
  const { lines, meta, I } = model(s); curLines = lines; const i = o.owner, j = dir < 0 ? prevSib(I, i) : nextSib(I, lines, i);
  // (bullets and numbers one after the other are two lists: an item stays in its own)
  if (j < 0 || /\d/.test(I[i]!.mark) !== /\d/.test(I[j]!.mark)) return true;
  const a = Math.min(i, j), m = Math.max(i, j), ae = endOf(I, lines, a), me = endOf(I, lines, m);
  const swap = <T,>(x: T[]) => [...x.slice(0, a), ...x.slice(m, me + 1), ...x.slice(ae + 1, m), ...x.slice(a, ae + 1), ...x.slice(me + 1)];
  const L = swap(lines), C = swap(meta), d = dir < 0 ? a - m : me - ae, sel = endSel(s);
  const n0 = /^\d+/.exec(I[a]!.mark), f = /^\d+/.exec(I[m]!.mark);
  if (n0 && f) L[a] = L[a].replace(/^([ \t]*)\d+/, "$1" + n0[0]);
  renumber(L, C, a); commit(s, dispatch, L, C, { a: [sel.a[0] + d, sel.a[1]], h: [sel.h[0] + d, sel.h[1]] }, "move.line"); return true;
};
function flip(view: EditorView, i: number) {
  const n = model(view.state).I[i], l = view.state.doc.line(i + 1); if (n?.kind !== "li" || n.task == null) return;
  const p = l.from + l.text.indexOf("[", model(view.state).meta[i].q.length + n.indent + n.mark.length) + 1;
  view.dispatch({ changes: { from: p, to: p + 1, insert: n.done ? " " : "x" }, userEvent: "input.tick" });
}
const tickKey = (view: EditorView) => {
  const s = view.state, { info, q, b, t } = at(s, s.selection.main.head);
  if (q.code) return false;
  if (info) {
    const o = info.owner; if (model(s).I[o]!.task != null) { flip(view, o); return true; }
    const at0 = at(s, s.doc.line(o + 1).from).b + model(s).I[o]!.cs;
    view.dispatch({ changes: { from: at0, insert: "[ ] " }, userEvent: "input" }); return true;
  }
  if (!t.trim() || /^[ \t]*[#>|`~]/.test(t)) return false;
  view.dispatch({ changes: { from: b + lead(t).length, insert: "- [ ] " }, userEvent: "input" }); return true;
};
const left = (extend: boolean): StateCommand => ({ state: s, dispatch }) => {
  const r = s.selection.main, { l, info, q, b } = at(s, r.head), start = b + (info?.cs ?? 0); if (q.code || start === l.from || r.head > start || (!extend && !r.empty)) return false;
  const p = Math.max(0, l.from - 1); if (!l.from) return true;
  dispatch(s.update({ selection: extend ? EditorSelection.range(r.anchor, p) : EditorSelection.cursor(p), scrollIntoView: true, userEvent: "select" })); return true;
};

class Mark extends WidgetType {
  constructor(readonly kind: "box" | "dot" | "num", readonly text: string, readonly on: boolean, readonly depth: number) { super(); }
  eq(o: Mark) { return o.kind === this.kind && o.text === this.text && o.on === this.on && o.depth === this.depth; }
  toDOM(view: EditorView) {
    const el = document.createElement("span"); el.className = `lp-mk lp-${this.kind} lp-l${this.depth % 3}`;
    if (this.kind === "num") el.textContent = this.text;
    else el.innerHTML = this.kind === "dot" ? "<i></i>" : '<b role="checkbox" data-offer-exempt="a markdown checkbox (a GFM task box): ticking writes the file, which the agent edits as a file"></b>';
    if (this.kind === "box") {
      const b = el.firstElementChild as HTMLElement; b.setAttribute("aria-checked", String(this.on));
      if (this.on) el.classList.add("lp-on");
      b.addEventListener("mousedown", (e) => { if (e.button) return; e.preventDefault(); e.stopPropagation(); flip(view, view.state.doc.lineAt(view.posAtDOM(el)).number - 1); });
    }
    return el;
  }
  updateDOM(el: HTMLElement, _view: EditorView, from: Mark) {
    if (this.kind !== "box" || from.kind !== "box") return false;
    el.className = `lp-mk lp-box lp-l${this.depth % 3}${this.on ? " lp-on" : ""}`; el.firstElementChild!.setAttribute("aria-checked", String(this.on)); return true;
  }
  ignoreEvent(e: Event) { return this.kind === "box" && e.type === "mousedown" && !!(e.target as Element).closest?.("b"); }
}
const hide = Decoration.replace({});
/** (made once: the same one is equal at a glance) */
const looks = new Map<string, Decoration>();
const look = (cls: string, style: string) => { const k = cls + "|" + style; let d = looks.get(k); if (!d) looks.set(k, (d = Decoration.line({ class: cls, attributes: { style } }))); return d; };
function build(s: EditorState) {
  const { I, meta, lines } = model(s), all: Range<Decoration>[] = [], atoms: Range<Decoration>[] = [];
  const num = new Map(numbers(I, lines, 0, I.length - 1).map((x) => [x.j, x.n]));
  let from = 0;
  I.forEach((n, i) => {
    const m = meta[i], start = from, b = start + m.q.length; from = b + lines[i].length + 1;
    if (m.fence) return;
    const item = n && !m.code ? n : null;
    if (item || m.d) all.push(look([m.d ? "lp-q" : "", item ? (item.kind === "li" ? "lp-li" : "lp-lc") : "", item && I[i + 1]?.kind === "cont" ? "lp-more" : "", item?.done ? "lp-done" : ""].filter(Boolean).join(" "), `${m.d ? `--q:${m.d};` : ""}${item ? `--d:${item.depth}` : ""}`).range(start));
    if (m.q) { const r = hide.range(start, b); all.push(r); atoms.push(r); }
    if (!item?.cs) return;
    const w = item.kind === "li" ? Decoration.replace({ widget: new Mark(item.task != null ? "box" : /\d/.test(item.mark) ? "num" : "dot", num.has(i) ? num.get(i) + item.mark.slice(-1) : "", item.done, item.depth) }) : hide;
    const r = w.range(b, b + item.cs); all.push(r); atoms.push(r);
  });
  return { deco: Decoration.set(all, true), atoms: RangeSet.of(atoms, true) };
}
/** What a line's text says about the lines around it: while that stays, a letter typed in it changes no list and no quote. */
const says = (line: string) => { const q = /^(?:[ \t]{0,3}>[ \t]?)*/.exec(line)![0], t = line.slice(q.length), m = LI.exec(t); return `${q}|${m ? m[0] : lead(t)}|${!t.trim()}|${HR.test(t)}|${NOT_LAZY.test(t)}|${(t.match(/\$\$|\\[[\]]|-->|<[!/a-z]|```|~~~|^[ \t]*[-=:|]/gi) ?? []).join()}`; };
function quiet(tr: Transaction): boolean {
  let one = true, k = 0; const a = tr.startState.doc, b = tr.newDoc;
  if (a.lines !== b.lines || syntaxTree(tr.state).length - syntaxTree(tr.startState).length !== b.length - a.length) return false;
  tr.changes.iterChanges((fa, ta, fb) => { const x = a.lineAt(fa), y = b.lineAt(fb); one &&= !k++ && ta <= x.to && x.length > 0 && says(x.text) === says(y.text) && fa - x.from >= PREFIX.exec(x.text)![0].length; });
  return one && k === 1;
}
const field = StateField.define<{ deco: DecorationSet; atoms: RangeSet<Decoration> }>({
  create: build,
  update: (v, tr) => (tr.docChanged && quiet(tr) ? { deco: v.deco.map(tr.changes), atoms: v.atoms.map(tr.changes) } : tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? build(tr.state) : v),
  provide: (f) => [EditorView.decorations.from(f, (v) => v.deco), EditorView.atomicRanges.of((v) => v.state.field(f).atoms)],
});
const PREFIX = /^(?:[ \t]{0,3}>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(?:\[[ xX]\](?:[ \t]+|$))?|$))?/;
/** The caret never sits in or before a marker. */
const clamp = EditorState.transactionFilter.of((tr) => {
  // (after a change, the changed note is read only when the caret came to stand where a marker may be)
  if (tr.docChanged ? !tr.newSelection.ranges.some((r) => { const l = tr.newDoc.lineAt(r.head); return r.head - l.from < PREFIX.exec(l.text)![0].length; }) : !tr.selection) return tr;
  const s = tr.docChanged ? tr.state : tr.startState; let moved = false;
  const fix = (p: number, other: number) => {
    const { l, info, q, b } = at(s, p), c = b + (q.code ? 0 : (info?.cs ?? 0)); if (q.fence || c === l.from) return p;
    if (p >= c || (p === l.from && other !== p && s.doc.lineAt(other).number !== l.number)) return p;
    moved = true; return c;
  };
  const rs = tr.newSelection.ranges.map((r) => EditorSelection.range(fix(r.anchor, r.head), fix(r.head, r.anchor), r.goalColumn, r.bidiLevel ?? undefined));
  return moved ? [tr, { selection: EditorSelection.create(rs, tr.newSelection.mainIndex), sequential: true }] : tr;
});
/** Lines' quotes and code by their text alone (no parse of the changed text yet); L loses its quotes. */
function plainMeta(L: string[]): Meta[] {
  let f = false;
  return L.map((t, i) => {
    const q = f ? "" : /^(?:[ \t]{0,3}>[ \t]?)*/.exec(t)![0]; L[i] = t.slice(q.length);
    const x = /^[ \t>]*(```|~~~)/.test(t), code = f || x; if (x) f = !f;
    return { code, d: (q.match(/>/g) ?? []).length, q };
  });
}
/** Deleting or cutting numbered lines closes the gap in the numbers. */
const close = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !(tr.isUserEvent("delete") && !tr.isUserEvent("delete.dedent"))) return tr;
  let near = -1, oa = 0, ob = 0; const od = tr.startState.doc; tr.changes.iterChangedRanges((x, y, c) => { oa = od.lineAt(x).number - 1; ob = od.lineAt(y).number - 1; near = tr.newDoc.lineAt(c).number - 1; });
  const old = tr.newDoc.toString().split("\n"), L = old.slice();
  if (tr.newDoc.lines >= tr.startState.doc.lines) return tr;
  const M = plainMeta(L), I = parseLists(L, M);
  // A list that lost its first line starts where it used to.
  const first = new Map<number, number>(), was = model(tr.startState).I;
  for (const j of [near, near + 1]) {
    const n = I[j]; curLines = L; if (n?.kind !== "li" || !/\d/.test(n.mark) || prevSib(I, j) >= 0) continue;
    for (let q = oa; q <= ob; q++) { const w = was[q]; if (w?.kind === "li" && /\d/.test(w.mark) && w.depth === n.depth) { first.set(j, parseInt(w.mark)); break; } }
  }
  first.forEach((n, j) => { L[j] = L[j].replace(/^([ \t]*)\d+/, "$1" + n); });
  renumber(L, M, near);
  L.forEach((t, i) => (L[i] = M[i].q + t));
  const changes: { from: number; to: number; insert: string }[] = []; let o = 0;
  old.forEach((t, i) => { if (t !== L[i]) changes.push(between(o, t, L[i])); o += t.length + 1; });
  return changes.length ? [tr, { changes, sequential: true }] : tr;
});
const typed = EditorView.inputHandler.of((view, from, to, text) => {
  if (from !== to) return false;
  if (text !== " ") {
    // A box whose space is gone (`- [ ]`): the first letter would undo it.
    const { info, b, l } = at(view.state, from);
    if (info?.kind !== "li" || info.task == null || from !== l.to || from !== b + info.cs || /\s$/.test(l.text)) return false;
    view.dispatch({ changes: { from, insert: " " + text }, selection: { anchor: from + 1 + text.length }, userEvent: "input.type", scrollIntoView: true }); return true;
  }
  const { b, q } = at(view.state, from), m = /^([ \t]*)(?:([-*+]|\d+[.)])[ \t]+)?\[ ?\]$/.exec(view.state.doc.sliceString(b, Math.max(b, from)));
  if (!m || q.code || (m[2] && /\[ \]$/.test(m[0]))) return false;
  const ins = `${m[1]}${m[2] ?? "-"} [ ] `;
  view.dispatch({ changes: { from: b, to: from, insert: ins }, selection: { anchor: b + ins.length }, userEvent: "input" }); return true;
});
const paste = EditorView.domEventHandlers({
  paste(e, view) {
    const raw = e.clipboardData?.getData("text/plain")?.replace(/\r\n?/g, "\n").replace(/\n+$/, ""); const s = view.state, r = s.selection.main;
    const { i, info, q, b, t: own } = at(s, r.from); if (!raw || !info || info.kind !== "li") return false;
    const P = raw.split("\n"), some = P.some((t) => LI.test(t)); if (P.some((t) => !t.trim() || NOT_LAZY.test(t)) || (P.length < 2 && !some)) return false;
    if (P.length < 2 && own.slice(info.cs).trim()) return false;
    e.preventDefault();
    const base = Math.min(...P.map((t) => col(lead(t)))), hd = info.mark + " " + (info.task != null ? "[ ] " : "");
    const empty = !own.slice(info.cs).trim(), tail = s.doc.sliceString(r.to, s.doc.lineAt(r.to).to);
    const made = P.map((t) => sp(info.indent + col(lead(t)) - base) + (LI.test(t) ? t.trimStart() : hd + t.trimStart()));
    const before = s.doc.sliceString(b, r.from), first = empty ? made[0] : before + P[0].replace(LI, "").trimStart();
    const { lines, meta } = model(s), last = s.doc.lineAt(r.to).number - 1;
    const add = [first, ...made.slice(1)]; add[add.length - 1] += tail;
    const L = [...lines.slice(0, i), ...add, ...lines.slice(last + 1)], C = [...meta.slice(0, i), ...add.map(() => like(q)), ...meta.slice(last + 1)];
    renumber(L, C, i); const at1: [number, number] = [i + add.length - 1, tail.length];
    commit(s, view.dispatch.bind(view), L, C, { a: at1, h: at1 }, "input.paste"); return true;
  },
});
/** Copying from an item's text across lines takes its marker along. */
const copy = EditorView.clipboardOutputFilter.of((text, s) => {
  const r = s.selection.main; if (r.empty || s.selection.ranges.length > 1) return text;
  const { l, info, q, b } = at(s, r.from), start = b + (info?.kind === "li" ? info.cs : 0); return !q.code && r.from === start && r.to > l.to ? s.doc.sliceString(l.from, start) + text : text;
});
/** Lines pasted into a quote are quoted. */
const pasteQuoted = EditorView.clipboardInputFilter.of((text, s) => { const { q } = at(s, s.selection.main.from); return q.d && !q.fence ? text.replace(/\r\n?/g, "\n").replace(/\n/g, "\n" + like(q).q) : text; });
/** Undo and redo put the cursor back as it was recorded, which may be in front of a marker the change brought: out of it. */
const settled = (run: StateCommand): StateCommand => (v) => {
  if (!run(v)) return false;
  const s = (v as unknown as { state: EditorState }).state, tr = s.update({ selection: s.selection, annotations: Transaction.addToHistory.of(false) });
  if (!tr.newSelection.eq(s.selection)) v.dispatch(tr);
  return true;
};
export const liveLists: Extension = [
  field, clamp, close, typed, Prec.high(paste), pasteQuoted, copy,
  Prec.highest(keymap.of([
    { key: "Enter", run: enter, shift: shiftEnter as any }, { key: "Backspace", run: backspace as any }, { key: "Delete", run: del as any }, { key: "Mod-Backspace", mac: "Alt-Backspace", run: backspace as any }, { key: "Mod-Delete", mac: "Alt-Delete", run: del as any },
    { key: "Tab", run: tab(1) as any, shift: tab(-1) as any }, { key: "Alt-ArrowUp", run: move(-1) as any }, { key: "Alt-ArrowDown", run: move(1) as any }, // "list.move"
    { key: "Mod-z", run: settled(undo) as any, preventDefault: true }, { key: "Mod-y", run: settled(redo) as any, preventDefault: true }, { key: "Mod-Shift-z", run: settled(redo) as any, preventDefault: true }, // "note.undo"
    { key: "Mod-Enter", run: tickKey }, { key: "ArrowLeft", run: left(false) as any, shift: left(true) as any }, { key: "Mod-ArrowLeft", run: left(false) as any, shift: left(true) as any },
  ])),
];
