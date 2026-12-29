// What a Ctrl+K edit changes, worked out in code (no DOM; the box, both editors and the box's ProposeEdit share it):
//  - fitScope: what Carl selected is what the agent may change (nothing selected: it adds at the cursor), unless his words ask for more or name other text;
//  - changesOf: the proposals as separate changes, a long replacement split per paragraph, so each has its own Before / After;
//  - rebase: the same changes on the file as it is now, or null when what they change is gone;
//  - diffMarks: which words of a change to tint.

/** One change: `old` (at from..to of the file) becomes `neu`; `off`: drawn as it was (Before). */
export type Change = { from: number; to: number; old: string; neu: string; off?: boolean };
/** The open file, his selection (from === to: the cursor), and what he asked (all he has asked in the box, a line each). */
export type Doc = { text: string; from: number; to: number; ask?: string; /** What the draft changed in it (offsets of `text`): the box's own words, never his. */ mine?: { from: number; to: number }[]; /** The same of a draft he accepted, when the box goes on from it. */ took?: { from: number; to: number }[]; /** Another file open in the viewer, that his words named: nothing is selected in it, and any of it may change. */ whole?: boolean };
export type Edit = { from: number; to: number; newText: string; wider?: string };

export const SELECT_FIRST = "Select the text you want changed.";

export const shownText = (c: Change): string => (c.off ? c.old : c.neu);
export const otherText = (c: Change): string => (c.off ? c.neu : c.old);

const lineStart = (t: string, at: number): number => (at > 0 ? t.lastIndexOf("\n", at - 1) + 1 : 0);
/** Where the line `at` is on ends, its newline included. */
const lineEnd = (t: string, at: number): number => {
  const nl = t.indexOf("\n", at);
  return nl < 0 ? t.length : nl + 1;
};

/** What an ask may change, as the agent is told it; fitScope below holds it to it. */
export const SCOPE_RULE =
  "With text selected, an edit stays inside it, unless his words clearly ask for more (\"organize this file\", \"add it at the end\"; not \"this\", \"these\", \"each line\"). " +
  "With nothing selected, his words say where: when they name the text, by what it is, what it says, its place or its order (\"delete the first check\", \"tick the train one\", \"fix the typo in the heading\", \"organize this file\"), change exactly that, taking the plain reading of a loose name; when they ask for new text, it goes at his cursor, or where they say. " +
  "Whenever the edit is not in his selection or new text at his cursor, pass ProposeEdit the words of his that say so, exactly as he wrote them (now, or earlier in this box when he goes on about the same text), as wider; not for text your draft already put there or changed. " +
  `Only when he asks to change existing text, nothing is selected, and nothing he says or has said here tells you which ("fix this", "make it shorter"), propose nothing and answer exactly: "${SELECT_FIRST}"`;

const said = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
/** `wider`: the words the agent goes by; they must be in what he asked. */
const asksWider = (doc: Doc, wider?: string) => !!wider && said(wider).length > 2 && said(doc.ask ?? "").includes(said(wider));

/** The edit cut down to what the selection allows (text it repeats around the selection left out), or null: it reaches further. */
export function fitScope(doc: Doc, e: Edit): Edit | null {
  const t = doc.text;
  if (doc.whole || asksWider(doc, e.wider)) return e;
  // (Its last line may be taken with its newline.)
  if ([...(doc.mine ?? []), ...(doc.took ?? [])].some((m) => e.from >= m.from && (e.to <= m.to || (e.to === m.to + 1 && t[m.to] === "\n" && (!e.newText || e.newText.endsWith("\n")))))) return e;
  if (doc.from !== doc.to && !t.slice(0, doc.from).trim() && !t.slice(doc.to).trim()) return e;
  const old = t.slice(e.from, e.to);
  if (doc.from === doc.to) {
    // Only new text, on the cursor's line or right beside it: what was there stays, in order.
    const lo = lineStart(t, doc.from);
    const hi = lineEnd(t, doc.from);
    let pre = 0;
    while (pre < old.length && old[pre] === e.newText[pre]) pre++;
    let post = 0;
    while (post < old.length && old[old.length - 1 - post] === e.newText[e.newText.length - 1 - post]) post++;
    const least = old.length - post;
    if (least > pre || e.newText.length <= old.length) return null;
    const at = Math.max(least, Math.min(pre, doc.from - e.from));
    if (e.from + at < lo || e.from + at > hi) return null;
    return { from: e.from + at, to: e.from + at, newText: e.newText.slice(at, e.newText.length - (old.length - at)) };
  }
  const end = t[doc.to] === "\n" ? doc.to + 1 : doc.to;
  let { from, to, newText } = e;
  if (from < doc.from) {
    const lead = t.slice(from, doc.from);
    if (to < doc.from || !newText.startsWith(lead)) return null;
    newText = newText.slice(lead.length);
    from = doc.from;
  }
  if (to > end) {
    const tail = t.slice(end, to);
    if (from > end || !newText.endsWith(tail)) return null;
    newText = newText.slice(0, newText.length - tail.length);
    to = end;
  }
  return { from, to, newText };
}

// ---- blocks -------------------------------------------------------------------------------------------------------

type Block = { s: number; c: string; gap: string; kind: string };

const LIST = /^\s*(?:[-*+]|\d+[.)])\s/;

/** The text's blocks, each with the newline and blank lines after it: in prose a paragraph, heading, list item, table,
 *  fence or formula; in code every line. */
function blocksOf(text: string, prose: boolean): Block[] {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const out: Block[] = [];
  let at = 0;
  let i = 0;
  const blank = (l: string) => !l.trim();
  while (i < lines.length) {
    const first = lines[i]!;
    let j = i;
    let kind = "p";
    if (!blank(first)) {
      j = i + 1;
      const fence = /^\s*(`{3,}|~{3,})/.exec(first)?.[1];
      if (!prose) kind = "line";
      else if (fence) {
        kind = "fence";
        while (j < lines.length && !lines[j++]!.trim().startsWith(fence));
      } else if (/^\s*\$\$/.test(first)) {
        kind = "math";
        if (!/^\s*\$\$.*\S.*\$\$\s*$/.test(first)) while (j < lines.length && !/\$\$\s*$/.test(lines[j++]!));
      } else if (/^\s*\|/.test(first)) {
        kind = "table";
        while (j < lines.length && /^\s*\|/.test(lines[j]!)) j++;
      } else if (!/^#{1,6}\s/.test(first)) {
        while (j < lines.length && !blank(lines[j]!) && !LIST.test(lines[j]!) && !/^\s*(#{1,6}\s|`{3,}|~{3,}|\$\$|\|)/.test(lines[j]!)) j++;
      }
    }
    let g = j;
    while (g < lines.length && blank(lines[g]!)) g++;
    const body = lines.slice(i, j).join("");
    const c = body.replace(/\n$/, "");
    const gap = body.slice(c.length) + lines.slice(j, g).join("");
    out.push({ s: at, c, gap, kind });
    at += c.length + gap.length;
    i = g;
  }
  return out;
}

const words = (t: string): Set<string> => new Set(t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

function alike(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return (2 * n) / (a.size + b.size);
}

/** A block that is only a picture. */
const PICTURE = /^\s*(?:!\[[^\]]*\]\([^)]*\)|!\[\[[^\]]+\]\]|<img\b[^>]*>)\s*$/;

/** Blocks x0..x1 of the old text became y0..y1 of the new; `big`: one change, whatever the counts. */
type Run = { x0: number; x1: number; y0: number; y1: number; big: boolean };

/** What lies between the blocks both have. A picture that went is a run of its own; two runs of unequal length with one
 *  unchanged block between them are one (not where blocks only went: that shows there, and nothing else is changed). */
function runs(A: Block[], B: Block[], join = true): Run[] {
  let lo = 0;
  while (lo < A.length && lo < B.length && A[lo]!.c === B[lo]!.c) lo++;
  let ea = A.length;
  let eb = B.length;
  while (ea > lo && eb > lo && A[ea - 1]!.c === B[eb - 1]!.c) ea--, eb--;
  const n = ea - lo;
  const m = eb - lo;
  // (Past this many it is one long change.)
  const small = n * m <= 400_000;
  const L = Array.from({ length: small ? n + 1 : 0 }, () => new Uint16Array(m + 1));
  if (small) for (let x = n - 1; x >= 0; x--) for (let y = m - 1; y >= 0; y--) L[x]![y] = A[lo + x]!.c === B[lo + y]!.c ? L[x + 1]![y + 1]! + 1 : Math.max(L[x + 1]![y]!, L[x]![y + 1]!);
  const out: Run[] = [];
  const text = (b: Block[]) => words(b.map((v) => v.c).join("\n"));
  const add = (x0: number, x1: number, y0: number, y1: number): void => {
    if (x0 === x1 && y0 === y1) return;
    const pic = B.slice(y0, y1).some((b) => PICTURE.test(b.c)) ? -1 : A.slice(x0, x1).findIndex((a) => PICTURE.test(a.c));
    if (pic >= 0 && x1 - x0 + y1 - y0 > 1) {
      const at = x0 + pic;
      // The new blocks go to the side of the picture they read like.
      const [before, after] = [text(A.slice(x0, at)), text(A.slice(at + 1, x1))];
      let k = at > x0 ? y1 : y0;
      if (at > x0 && at + 1 < x1) {
        let best = -1;
        for (let c = y0; c <= y1; c++) {
          const v = alike(before, text(B.slice(y0, c))) + alike(after, text(B.slice(c, y1)));
          if (v > best) (best = v), (k = c);
        }
      }
      add(x0, at, y0, k);
      out.push({ x0: at, x1: at + 1, y0: k, y1: k, big: false });
      return add(at + 1, x1, k, y1);
    }
    const p = out[out.length - 1];
    const big = x1 - x0 !== y1 - y0;
    if (join && big && p?.big && y0 < y1 && p.y0 < p.y1 && x0 - p.x1 === 1 && y0 - p.y1 === 1) (p.x1 = x1), (p.y1 = y1);
    else out.push({ x0, x1, y0, y1, big });
  };
  if (!small) add(lo, ea, lo, eb);
  let x = 0;
  let y = 0;
  let [fx, fy] = [0, 0];
  while (small && (x < n || y < m)) {
    if (x < n && y < m && A[lo + x]!.c === B[lo + y]!.c) {
      add(lo + fx, lo + x, lo + fy, lo + y);
      [fx, fy] = [++x, ++y];
    } else if (y < m && (x >= n || L[x]![y + 1]! >= L[x + 1]![y]!)) y++;
    else x++;
  }
  if (small) add(lo + fx, ea, lo + fy, eb);
  return out;
}

/** Old text to new, as changes at offsets of the old text (`join`: near ones as one, for him to look at). */
function refine(old: string, neu: string, prose: boolean, join = true): Change[] {
  const A = blocksOf(old, prose);
  const B = blocksOf(neu, prose);
  const ops: Change[] = [];
  const at = (k: number) => (k < A.length ? A[k]!.s : old.length);
  const whole = (b: Block[]) => b.map((v) => v.c + v.gap).join("");
  let i = 0;
  let j = 0;
  /** One block to one, its blank lines only when they differ too. */
  const pair = (a: Block, b: Block) => {
    const g = a.gap !== b.gap;
    if (a.c !== b.c) ops.push({ from: a.s, to: a.s + a.c.length + (g ? a.gap.length : 0), old: a.c + (g ? a.gap : ""), neu: b.c + (g ? b.gap : "") });
    else if (g) ops.push({ from: a.s + a.c.length, to: a.s + a.c.length + a.gap.length, old: a.gap, neu: b.gap });
  };
  for (const r of [...runs(A, B, join), { x0: A.length, x1: A.length, y0: B.length, y1: B.length, big: false }]) {
    while (i < r.x0) pair(A[i++]!, B[j++]!);
    if (!r.big && r.x1 - r.x0 === r.y1 - r.y0) while (i < r.x1) pair(A[i++]!, B[j++]!);
    else ops.push({ from: at(r.x0), to: at(r.x1), old: old.slice(at(r.x0), at(r.x1)), neu: whole(B.slice(r.y0, r.y1)) });
    i = r.x1;
    j = r.y1;
  }
  const space = (o: Change) => !o.old.trim() && !o.neu.trim();
  const out: Change[] = [];
  for (const op of ops) {
    const last = out[out.length - 1];
    // Only the blank lines around a block changed: part of the change beside it. In code, touching lines are one change.
    if (last && last.to === op.from && (space(last) || space(op) || !prose)) {
      out[out.length - 1] = { from: last.from, to: op.to, old: last.old + op.old, neu: last.neu + op.neu };
    } else out.push(op);
  }
  // A final newline the model left out is not a change.
  return out.filter((o) => !(space(o) && o.to === old.length && old) && o.old !== o.neu);
}

/** The proposals (offsets of `base`) as changes to review, in file order. */
export function changesOf(base: string, edits: Edit[], prose: boolean): Change[] {
  const groups: { from: number; to: number; edits: Edit[] }[] = [];
  for (const e of [...edits].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const whole = !e.newText || e.newText.endsWith("\n");
    const from = lineStart(base, e.from);
    const to = whole && from === e.from && (e.to === base.length || lineStart(base, e.to) === e.to) ? e.to : lineEnd(base, e.to > e.from && lineStart(base, e.to) === e.to ? e.to - 1 : e.to);
    const last = groups[groups.length - 1];
    if (last && from < last.to) {
      // Two proposals on one line: one change. The same text proposed twice: the later one.
      const before = last.edits[last.edits.length - 1]!;
      if (e.from < before.to) last.edits.pop();
      last.edits.push(e);
      last.to = Math.max(last.to, to);
    } else groups.push({ from, to, edits: [e] });
  }
  return groups.flatMap((g) => {
    let neu = "";
    let at = g.from;
    for (const e of g.edits) {
      neu += base.slice(at, e.from) + e.newText;
      at = e.to;
    }
    neu += base.slice(at, g.to);
    return refine(base.slice(g.from, g.to), neu, prose).map((c) => ({ ...c, from: c.from + g.from, to: c.to + g.from }));
  });
}

/** `text` with the changes in it. */
export const applied = (text: string, changes: Change[]): string => [...changes].reverse().reduce((t, c) => t.slice(0, c.from) + c.neu + t.slice(c.to), text);

/** The draft after `edits` (offsets of `draft`, the note `base` with the changes so far), as changes of the note. */
export function redraft(base: string, draft: string, edits: Edit[], prose: boolean): Change[] {
  if (draft === base) return changesOf(base, edits, prose);
  const now = applied(draft, changesOf(draft, edits, prose));
  return now === base ? [] : refine(base, now, prose);
}

/** The one place two versions of a file differ: a..end of `was` became a..(end + by) of `now`. */
function moved(was: string, now: string): { a: number; end: number; by: number } {
  let a = 0;
  const max = Math.min(was.length, now.length);
  while (a < max && was[a] === now[a]) a++;
  let b = 0;
  while (b < max - a && was[was.length - 1 - b] === now[now.length - 1 - b]) b++;
  return { a, end: was.length - b, by: now.length - was.length };
}

/** Where from..to of `was` is in `now`, by the lines that changed: a change around it, or on both sides, is none of it;
 *  what came in at its edges, or in the place of its words, is. */
export function rangesNow(was: string, now: string, ranges: { from: number; to: number }[]): { from: number; to: number }[] {
  if (was === now) return ranges;
  const cs = refine(was, now, false, false);
  // (What it leaves out: a blank line's spaces, the last newline.)
  if (applied(was, cs) !== now) {
    const { a, end, by } = moved(was, now);
    cs.splice(0, cs.length, { from: a, to: end, old: was.slice(a, end), neu: now.slice(a, end + by) });
  }
  const at = (p: number, end: boolean): number => {
    let by = 0;
    for (const c of cs) {
      const m = moved(c.old, c.neu);
      const [a, z] = [c.from + m.a, c.from + m.end];
      if (end ? p < a || (p === a && a < z) : p <= a) break;
      if (p < z) return end ? z + by + m.by : a + by;
      by += m.by;
    }
    return p + by;
  };
  return ranges.map((r) => {
    const from = at(r.from, false);
    return { from, to: Math.max(from, at(r.to, true)) };
  });
}

/** What he asked about, in the file as it is now. */
export function docNow(doc: Doc, now: string): Doc {
  const [at, ...took] = rangesNow(doc.text, now, [doc, ...(doc.took ?? [])]);
  return { ...doc, text: now, from: at!.from, to: at!.to, ...(doc.took ? { took } : {}) };
}

/** Change `c` with the same edit made to its old and new text, at a..end of the file: he wrote in the paragraph, beside
 *  the words that change. Null: on them, or touching them. */
function beside(c: Change, a: number, end: number, by: number, now: string): Change | null {
  if (a < c.from || end > c.to) return null;
  const least = Math.min(c.old.length, c.neu.length);
  let pre = 0;
  while (pre < least && c.old[pre] === c.neu[pre]) pre++;
  let post = 0;
  while (post < least - pre && c.old[c.old.length - 1 - post] === c.neu[c.neu.length - 1 - post]) post++;
  // Whole words.
  while (pre > 0 && !/\s/.test(c.old[pre - 1]!)) pre--;
  while (post > 0 && !/\s/.test(c.old[c.old.length - post]!)) post--;
  const put = now.slice(a, end + by);
  const [x, y] = [a - c.from, end - c.from];
  const tail = c.neu.length - c.old.length;
  if (y < pre) return { ...c, to: c.to + by, old: c.old.slice(0, x) + put + c.old.slice(y), neu: c.neu.slice(0, x) + put + c.neu.slice(y) };
  if (x > c.old.length - post) return { ...c, to: c.to + by, old: c.old.slice(0, x) + put + c.old.slice(y), neu: c.neu.slice(0, x + tail) + put + c.neu.slice(y + tail) };
  return null;
}

/** Change `c`, met by what changed since `was` (a..end of it), found again by its text: where that stands now, once; new
 *  text after the line it followed, else after what was written there. "there": the file has it already. Null: it is gone. */
function again(c: Change, was: string, now: string, a: number, put: number): Change | "there" | null {
  const once = (t: string) => (t.trim() && was.indexOf(t) === was.lastIndexOf(t) && now.indexOf(t) >= 0 && now.indexOf(t) === now.lastIndexOf(t) ? now.indexOf(t) : -1);
  if (c.old) {
    const from = once(c.old);
    return from < 0 ? null : { ...c, from, to: from + c.old.length };
  }
  if (now.slice(lineStart(now, a), lineEnd(now, put)).includes(c.neu.trim())) return "there";
  const above = was.slice(lineStart(was, Math.max(0, c.from - 1)), c.from);
  const at = once(above);
  const from = at < 0 ? put : at + above.length;
  return ownLine(c, { ...c, from, to: from }, was, now);
}

/** New text that was a line of its own stays one (he wrote on the line it was to go on). */
function ownLine(c: Change, moved: Change, was: string, now: string): Change {
  if (c.old || lineStart(was, c.from) !== c.from || lineStart(now, moved.from) === moved.from) return moved;
  const from = lineEnd(now, moved.from);
  return { ...moved, from, to: from, neu: now[from - 1] === "\n" ? c.neu : "\n" + c.neu };
}

/** The changes on the file as it is now (it changed since `was`), without those it already has; or null: what one changes is gone. */
export function rebase(changes: Change[], was: string, now: string): Change[] | null {
  if (was === now) return changes;
  const { a, end, by } = moved(was, now);
  const out: Change[] = [];
  for (const c of changes) {
    if (c.to < a || (c.to === a && c.from < c.to)) out.push(c);
    else if (c.from >= end && (c.from > a || c.from < c.to)) out.push(ownLine(c, { ...c, from: c.from + by, to: c.to + by }, was, now));
    else {
      const both = beside(c, a, end, by, now) ?? again(c, was, now, a, end + by);
      if (!both) return null;
      if (both !== "there") out.push(both);
    }
  }
  out.sort((x, y) => x.from - y.from);
  return out.every((c, i) => now.slice(c.from, c.to) === c.old && (!i || out[i - 1]!.to <= c.from)) ? out : null;
}

/** The last change of the run `i` is in: no text between them. */
export function runEnd(changes: Change[], base: string, i: number): number {
  while (changes[i + 1] && !base.slice(changes[i]!.to, changes[i + 1]!.from).trim()) i++;
  return i;
}

/** Where each change sits in the text as shown. */
export function shownAt(changes: Change[]): { from: number; to: number }[] {
  let by = 0;
  return changes.map((c) => {
    const from = c.from + by;
    const len = shownText(c).length;
    by += len - (c.to - c.from);
    return { from, to: from + len };
  });
}

// ---- which words changed --------------------------------------------------------------------------------------------

/** `cut`: nothing new here, words went from between these two (`ghost`: what went, at `at`). */
export type Mark = { from: number; to: number; cut?: { at: number; ghost: string } };

/** `l`: its line; `look`: what that line starts with (its bullet, its #s); `to`: the word it was, or -1. */
type Tok = { s: number; e: number; t: string; m: 0 | 1 | 2; l: number; look: string; to: number; ghost?: string };
const PROSE = /(?:\$\$[^$]+\$\$|\$[^$\n]+\$|\S)+/g;
const CODE = /[\p{L}\p{N}_.]+|[^\s\x1f]/gu;
const toks = (t: string, re: RegExp): Tok[] => [...t.matchAll(re)].map((m) => ({ s: m.index, e: m.index + m[0].length, t: m[0], m: 0 as const, l: 0, look: "", to: -1 }));

const PAIR = /(\*\*\*|\*\*|\*|___|__|_|~~|==)(?![\s*_])([^]*?[^\s])\1|<(\w+)\b[^>]*>[^]*?<\/\3>|\[[^\]]*\]\([^)\s]*\)/g;

/** Words inside bold, a link, … (written only at its first and last word) carry it, so putting it on or off changes each of them. */
function styled(text: string, W: Tok[]): Tok[] {
  const walk = (from: number, to: number) => {
    for (const m of text.slice(from, to).matchAll(PAIR)) {
      const s = from + m.index;
      const e = s + m[0].length;
      const by = m[1] ?? (m[3] ? m[0].slice(0, m[0].indexOf(">") + 1) : m[0].slice(m[0].lastIndexOf("](")));
      // (A lone * or _ in or between words is no markup.)
      if (m[1] && (/[\p{L}\p{N}]/u.test(text[s - 1] ?? "") || /[\p{L}\p{N}]/u.test(text[e] ?? ""))) continue;
      for (const w of W) if (w.s >= s && w.e <= e) w.t += `\0${by}`;
      const open = m[1]?.length ?? (m[3] ? by.length : 1);
      walk(s + open, e - (m[1]?.length ?? (m[3] ? m[3].length + 3 : by.length)));
    }
  };
  walk(0, text.length);
  return W;
}

/** A word without its markup. */
const bare = (t: string) => t.replace(/\0[^]*$/, "").replace(/<[^>]*>|\]\([^)]*\)|[*_~=[\]]/g, "");

/** The markup a line starts with (its bullet, its #s): never tinted. */
export const LEAD = /^[ \t]*(?:>[ \t]?)*(?:(?:[-*+]|\d+[.)]|#{1,6})[ \t]+)?(?:\[[ xX]\][ \t]+)?/;

function wholeMarks(text: string, prose: boolean): Mark[] {
  const out: Mark[] = [];
  let at = 0;
  for (const l of text.split(prose ? "\n" : /[\n\x1f]/)) {
    const lead = (prose ? LEAD : /^\s*/).exec(l)![0].length;
    const body = l.slice(lead).trimEnd().length;
    if (body) out.push({ from: at + lead, to: at + lead + body });
    at += l.length + 1;
  }
  return out;
}

/** Which blocks of the old text the blocks of the new one come from: the same text; else the one it reads most like; else
 *  the one it is a piece of, or that is a piece of it (a paragraph cut in two, a sentence made a list, two joined). */
function origins(A: Block[], B: Block[]): { a: number; b: number }[] {
  if (A.length === 1 && B.length === 1) return [{ a: 0, b: 0 }];
  const out: { a: number; b: number }[] = [];
  const [freeA, freeB] = [new Set(A.keys()), new Set(B.keys())];
  const link = (a: number, b: number) => (out.push({ a, b }), freeA.delete(a), freeB.delete(b));
  for (const b of [...freeB]) {
    const a = [...freeA].find((k) => A[k]!.c === B[b]!.c);
    if (a !== undefined) link(a, b);
  }
  const text = (v: Block) => words(v.kind === "p" ? v.c.replace(LEAD, "") : v.c);
  const [Wa, Wb] = [A.map(text), B.map(text)];
  const like = [...freeB].flatMap((b) => [...freeA].map((a) => ({ a, b, v: alike(Wa[a]!, Wb[b]!) }))).filter((x) => x.v > 0.4);
  for (const { a, b } of like.sort((x, y) => y.v - x.v || Math.abs(x.a - x.b) - Math.abs(y.a - y.b))) if (freeA.has(a) && freeB.has(b)) link(a, b);
  /** The one of `all` that has most of `w`. */
  const within = (w: Set<string>, all: Set<string>[]) => {
    let [at, best] = [-1, 0.6];
    all.forEach((o, k) => {
      const v = [...w].filter((x) => o.has(x)).length / w.size;
      if (v >= best && (at < 0 || v > best)) [at, best] = [k, v];
    });
    return at;
  };
  // (Not from a block that is still there as it was.)
  const same = new Set(out.filter((o) => A[o.a]!.c === B[o.b]!.c).flatMap((o) => [`a${o.a}`, `b${o.b}`]));
  const [fromA, fromB] = [Wa.map((w, k) => (same.has(`a${k}`) ? new Set<string>() : w)), Wb.map((w, k) => (same.has(`b${k}`) ? new Set<string>() : w))];
  for (const b of [...freeB]) {
    const a = within(Wb[b]!, fromA);
    if (a >= 0) link(a, b);
  }
  for (const a of [...freeA]) {
    const b = within(Wa[a]!, fromB);
    if (b >= 0) link(a, b);
  }
  return out;
}

const filled = (t: string, prose: boolean) => blocksOf(t, prose).filter((b) => b.c.trim());

/** Each block of `text` and what it was in `other` (null: new). */
export function blockPairs(other: string, text: string): { from: number; to: number; other: string | null }[] {
  const A = filled(other, true);
  const B = filled(text, true);
  const from = origins(A, B);
  return B.map((b, k) => {
    const its = from.filter((o) => o.b === k).map((o) => A[o.a]!);
    return { from: b.s, to: b.s + b.c.length, other: (its.find((a) => a.kind === b.kind) ?? its[0])?.c ?? null };
  });
}

/** The words of `text` to tint, given what it was (or becomes): the changed ones; a reworded phrase as one; a line when
 *  most of it changed, or it became another kind of line; the words on either side of a cut. */
export function diffMarks(other: string, text: string, prose: boolean): Mark[] {
  if (!other.trim()) return wholeMarks(text, prose);
  if (other === text) return [];
  const out = prose ? proseMarks(other, text) : codeMarks(other, text);
  // Only put in another order, or only blank lines and marks that draw nothing: all of it.
  return out.length || other.trim() === text.trim() ? out : wholeMarks(text, prose);
}

/** What a line starts with, the same for every way to write it (2. and 3., - and *). */
const lookOf = (l: string): string => (/^\s*\|/.test(l) ? "|" : (/[^\s]/.test(LEAD.exec(l)![0]) ? LEAD.exec(l)![0] : "").replace(/\d+[.)]/, "1.").replace(/[*+](?=[ \t])/, "-").replace(/\t/g, "    ").replace("X", "x").trimEnd());

/** A block's words, each with its line; the marks a line starts with are none of them. */
function wordsOf(b: Block, line: number): Tok[] {
  const W = styled(b.c, toks(b.c, PROSE));
  if (b.kind !== "p") return W.map((w) => ({ ...w, s: w.s + b.s, e: w.e + b.s, l: line, look: b.kind }));
  const lines: { s: number; body: number; look: string }[] = [];
  let at = 0;
  for (const l of b.c.split("\n")) {
    lines.push({ s: at, body: at + LEAD.exec(l)![0].length, look: lookOf(l) });
    at += l.length + 1;
  }
  return W.flatMap((w) => {
    let k = lines.length - 1;
    while (lines[k]!.s > w.s) k--;
    const { body, look } = lines[k]!;
    return w.e <= body ? [] : [{ ...w, s: Math.max(w.s, body) + b.s, e: w.e + b.s, l: line + k, look }];
  });
}

const shift = (m: Mark, by: number): Mark => ({ from: m.from + by, to: m.to + by, ...(m.cut ? { cut: { ...m.cut, at: m.cut.at + by } } : {}) });

function proseMarks(other: string, text: string): Mark[] {
  const A = filled(other, true);
  const B = filled(text, true);
  const links = origins(A, B);
  const out: Mark[] = [];
  const done = new Set<number>();
  B.forEach((b, k) => {
    if (done.has(k)) return;
    // Everything the block shares its text with, there and here: compared as one, so a word that only came to stand in
    // another line is no new word.
    const [xs, ys] = [new Set<number>(), new Set([k])];
    for (let n = 0; n !== xs.size + ys.size; ) {
      n = xs.size + ys.size;
      for (const o of links) if (xs.has(o.a) || ys.has(o.b)) xs.add(o.a), ys.add(o.b);
    }
    ys.forEach((y) => done.add(y));
    if (!xs.size) return void out.push(...wholeMarks(b.c, true).map((m) => shift(m, b.s)));
    const [was, now] = [[...xs].sort((x, y) => x - y).map((x) => A[x]!), [...ys].sort((x, y) => x - y).map((y) => B[y]!)];
    if (was.length === 1 && now.length === 1 && was[0]!.c === now[0]!.c) return;
    if (now.length === 1 && now[0]!.kind === "fence" && was.length === 1 && was[0]!.kind === "fence") return void out.push(...codeMarks(was[0]!.c, b.c).map((m) => shift(m, b.s)));
    const all = (v: Block[]) => {
      let line = 0;
      return v.flatMap((x) => {
        const W = wordsOf(x, line);
        line += x.c.split("\n").length;
        return W;
      });
    };
    out.push(...tokMarks(other, text, all(was), all(now), true));
  });
  // Blocks went, and nothing else changed: the words on either side.
  if (!out.length) {
    const to = A.map((_, x) => links.find((o) => o.a === x)?.b);
    to.forEach((y, x) => {
      if (y !== undefined) return;
      const [l, r] = [to[x - 1], to.slice(x).find((v) => v !== undefined)];
      const ends = [l === undefined ? undefined : wordsOf(B[l]!, 0).pop(), r === undefined ? undefined : wordsOf(B[r]!, 0)[0]];
      for (const w of ends) if (w && !out.some((m) => m.from === w.s)) out.push({ from: w.s, to: w.e, cut: { at: w.s, ghost: "" } });
    });
  }
  return out.sort((a, b) => a.from - b.from);
}

/** Code, and the rows of a table: line by line, so the same word or sign in the next line is not taken for this one's. */
function codeMarks(other: string, text: string): Mark[] {
  const A = filled(other, false);
  const B = filled(text, false);
  const W = B.map((b) => words(b.c));
  const out: Mark[] = [];
  const line = (a: Block | undefined, b: Block) => {
    if (a?.c === b.c) return;
    const marks = a ? tokMarks(a.c, b.c, toks(a.c, CODE), toks(b.c, CODE), false) : [];
    out.push(...(marks.length ? marks : wholeMarks(b.c, false)).map((m) => shift(m, b.s)));
  };
  const gaps: number[] = [];
  for (const r of runs(A, B)) {
    const [n, m] = [r.x1 - r.x0, r.y1 - r.y0];
    if (!m) gaps.push(r.y0);
    if (n === m) {
      for (let k = 0; k < n; k++) line(A[r.x0 + k], B[r.y0 + k]!);
      continue;
    }
    // Which of the old lines each new one was, in their order.
    const small = n * m <= 40_000;
    const V = A.slice(r.x0, r.x1).map((a) => words(a.c));
    const v = (x: number, y: number) => (A[r.x0 + x]!.c === B[r.y0 + y]!.c ? 2 : Math.max(0, alike(V[x]!, W[r.y0 + y]!) - 0.4));
    const L = Array.from({ length: small ? n + 1 : 0 }, () => new Float64Array(m + 1));
    if (small) for (let x = n - 1; x >= 0; x--) for (let y = m - 1; y >= 0; y--) L[x]![y] = Math.max(L[x + 1]![y]!, L[x]![y + 1]!, v(x, y) && v(x, y) + L[x + 1]![y + 1]!);
    let x = 0;
    for (let y = 0; y < m; y++) {
      if (small) while (x < n && L[x + 1]![y]! >= L[x]![y]!) x++;
      line(small && x < n && L[x]![y]! > L[x]![y + 1]! ? A[r.x0 + x++] : undefined, B[r.y0 + y]!);
    }
  }
  // Lines went, and nothing else changed: the words on either side.
  if (!out.length)
    for (const y of gaps) {
      const [l, r] = [B[y - 1], B[y]].map((b) => b && toks(b.c, CODE).map((w) => shift({ from: w.s, to: w.e, cut: { at: w.s, ghost: "" } }, b.s)));
      for (const m of [l?.[l.length - 1], r?.[0]]) if (m && m.from !== out[out.length - 1]?.from) out.push(m);
    }
  return out;
}

/** The words `W` of `text`, set against the words `A` of `other`. */
function tokMarks(other: string, text: string, A: Tok[], W: Tok[], prose: boolean): Mark[] {
  // The same words, only their formatting changed: exactly those, however many.
  const look = prose && A.length === W.length && A.every((a, i) => bare(a.t) === bare(W[i]!.t)) && W.some((w, i) => bare(w.t) && w.t !== A[i]!.t);
  if (A.length * W.length > 6_000_000) return wholeMarks(text, prose);
  const L = Array.from({ length: A.length + 1 }, () => new Uint16Array(W.length + 1));
  for (let x = A.length - 1; x >= 0; x--) for (let y = W.length - 1; y >= 0; y--) L[x]![y] = A[x]!.t === W[y]!.t ? L[x + 1]![y + 1]! + 1 : Math.max(L[x + 1]![y]!, L[x]![y + 1]!);
  const cuts: [number, string][] = [];
  const starts = (a: Tok) => a.l !== A[A.indexOf(a) - 1]?.l;
  const ends = (a: Tok) => a.l !== A[A.indexOf(a) + 1]?.l;
  let gone: Tok[] = [];
  let fresh = false;
  const flush = (y: number) => {
    // (A whole line that went takes nothing from the lines around it.)
    if (gone.length && !fresh && !(prose && gone.length < A.length && starts(gone[0]!) && ends(gone[gone.length - 1]!))) cuts.push([y, other.slice(gone[0]!.s, gone[gone.length - 1]!.e)]);
    gone = [];
    fresh = false;
  };
  let x = 0;
  let y = 0;
  if (look) W.forEach((w, i) => ((w.m = w.t === A[i]!.t ? 0 : 1), (w.to = i)));
  else while (x < A.length || y < W.length) {
    if (x < A.length && y < W.length && A[x]!.t === W[y]!.t) {
      flush(y);
      W[y++]!.to = x++;
    } else if (y < W.length && (x >= A.length || L[x]![y + 1]! >= L[x + 1]![y]!)) {
      W[y++]!.m = 1;
      fresh = true;
    } else gone.push(A[x++]!);
  }
  flush(y);
  if (prose) {
    // His words, in another kind of line now (a sentence made a bullet, a heading): changed, as bold is.
    for (const w of W) if (w.to >= 0 && A[w.to]!.look !== w.look) w.m = 1;
    const kept = new Map<number, number>();
    for (const w of W) if (w.to >= 0) kept.set(A[w.to]!.l, (kept.get(A[w.to]!.l) ?? 0) + 1);
    const had = new Map<number, number>();
    for (const a of A) had.set(a.l, (had.get(a.l) ?? 0) + 1);
    const taken = !look && A.length > W.filter((w) => w.to >= 0).length;
    for (let z = 0; z < W.length; ) {
      let e = z;
      while (e < W.length && W[e]!.l === W[z]!.l) e++;
      const line = W.slice(z, e);
      z = e;
      let p = -9;
      if (taken)
        line.forEach((w, k) => {
          if (!w.m) return;
          if (k - p > 1 && k - p <= 4) for (let u = p + 1; u < k; u++) line[u]!.m = 1;
          p = k;
        });
      // Most of it: the line. Not where a line of his is all still there, with more beside it.
      const whole = line.some((w) => w.to >= 0 && kept.get(A[w.to]!.l) === had.get(A[w.to]!.l));
      if (!look && !whole && line.filter((w) => w.m).length > line.length * 0.5) for (const w of line) w.m = 1;
    }
    // A paragraph cut in two, or two made one: the words on either side.
    const parted = (t: string, a: Tok, b: Tok) => /\n[ \t]*\n/.test(t.slice(a.e, b.s));
    for (let z = 1; z < W.length; z++) {
      const [l, r] = [W[z - 1]!, W[z]!];
      if (l.m === 1 || r.m === 1 || l.look || r.look || l.to < 0 || r.to !== l.to + 1) continue;
      if (parted(text, l, r) !== parted(other, A[l.to]!, A[r.to]!)) l.m = r.m = 2;
    }
  }
  for (const [p, ghost] of cuts) {
    const l = W[p - 1];
    const r = W[p];
    if (l?.m === 1 && r?.m === 1) continue;
    // One word from a changed one: part of that phrase.
    const joins = (w: Tok | undefined, next: Tok | undefined) => prose && w && !w.m && next?.m === 1 && !text.slice(Math.min(w.s, next.s), Math.max(w.e, next.e)).includes("\n");
    if (joins(r, W[p + 1])) {
      r!.m = 1;
      continue;
    }
    if (joins(l, W[p - 2])) {
      l!.m = 1;
      continue;
    }
    if (r) r.ghost = ghost;
    for (const w of [l, r]) if (w && !w.m) w.m = 2;
  }
  const out: Mark[] = [];
  for (let z = 0; z < W.length; z++) {
    if (!W[z]!.m) continue;
    let e = z;
    let cut: Mark["cut"];
    const between = (k: number) => text.slice(W[k]!.e, W[k + 1]!.s).replace("\x1f", "\n");
    while (e + 1 < W.length && W[e + 1]!.m && !between(e).includes("\n") && (W[e + 1]!.ghost || W[e]!.m === W[e + 1]!.m)) {
      e++;
      if (W[e]!.ghost) cut = { at: W[e]!.s, ghost: W[e]!.ghost! };
    }
    const onlyCut = W.slice(z, e + 1).every((w) => w.m === 2);
    out.push({ from: W[z]!.s, to: W[e]!.e, ...(onlyCut ? { cut: cut ?? { at: W[z]!.s, ghost: "" } } : {}) });
    z = e;
  }
  return out;
}
