// The tint on a rendered block (a table, code, a formula) whose text a Ctrl+K edit changes: only its changed cells,
// words or symbols, worked out against the same block rendered as it was (./review.ts diffMarks). Styles: App.css .vc-w.
import { diffMarks, type Mark } from "./review";

/** A block under review: its source as it was (or becomes; null: it is all new), and how it is drawn. */
export type BlockTint = { other: string | null; cls: string };

type Piece = { node: Text; at: number };

/** The block's words, rows, cells and lines apart, and the text node each is in. */
function textOf(el: Element): { text: string; pieces: Piece[] } {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const pieces: Piece[] = [];
  let text = "";
  let cell: Element | null = null;
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
    const p = n.parentElement!;
    if (p.closest(".katex") || !n.data) continue;
    const c = p.closest("td,th,li,p,pre,h1,h2,h3,h4,h5,h6");
    if (!c && !n.data.trim()) continue; // the space between tags
    // (A row is a line, its cells parted in it: the same number in another row is not this one's.)
    if (c !== cell && text) text += c && cell && c.parentElement === cell.parentElement && /^T[DH]$/.test(c.tagName) ? "\x1f" : "\n";
    cell = c;
    pieces.push({ node: n, at: text.length });
    text += n.data;
  }
  return { text, pieces };
}

/** Tint what differs between `el` and `was` (the same block as it was, rendered; null: all of it). */
export function tintBlock(el: Element, was: Element | null, cls: string): void {
  const B = textOf(el);
  const marks: Mark[] = diffMarks(was ? textOf(was).text : "", B.text, false);
  // A formula in the block, or a picture: no words of ours to tint, so the block.
  if (!marks.length) return void el.classList.add("vc-w", ...cls.split(" ").filter(Boolean));
  for (const p of [...B.pieces].reverse()) {
    const end = p.at + p.node.data.length;
    for (const m of [...marks].reverse()) {
      const from = Math.max(m.from, p.at);
      const to = Math.min(m.to, end);
      if (from >= to) continue;
      const s = document.createElement("span");
      // A tint over several pieces (code's colours): one shape, rounded at its two ends only.
      s.className = `vc-w ${cls}${m.cut ? " vc-cut" : ""}${from > m.from ? " vc-on" : ""}${to < m.to ? " vc-off" : ""}`;
      const r = document.createRange();
      r.setStart(p.node, from - p.at);
      r.setEnd(p.node, to - p.at);
      r.surroundContents(s);
    }
  }
}

/** What he selected in a rendered note stays tinted while the box is open (App.css ::highlight). Returns its off. */
export function tintSelection(text: string): (() => void) | undefined {
  const s = window.getSelection?.();
  if (!text.trim() || !s?.rangeCount || s.isCollapsed || typeof Highlight === "undefined") return;
  const r = s.getRangeAt(0).cloneRange();
  const at = r.commonAncestorContainer;
  if (!(at instanceof Element ? at : at.parentElement)?.closest(".prose-md")) return;
  const h = new Highlight(r);
  CSS.highlights.set("vc-asked", h);
  return () => void (CSS.highlights.get("vc-asked") === h && CSS.highlights.delete("vc-asked"));
}

const TEX = /\\[A-Za-z]+|\\.|\s+|[^\s]/g;

/** The formula with its changed symbols in \htmlClass (KaTeX, `trust` on for it), widest last: the caller takes the first
 *  that renders. Empty: tint the formula. */
export function tintTex(tex: string, other: string | null, cls: string): string[] {
  if (other === null) return [];
  const T = (t: string) => (t.match(TEX) ?? []).filter((x) => x.trim());
  const at: { s: number; e: number }[] = [];
  for (const m of tex.matchAll(TEX)) if (m[0].trim()) at.push({ s: m.index, e: m.index + m[0].length });
  const A = T(other);
  const B = T(tex);
  let a = 0;
  while (a < A.length && a < B.length && A[a] === B[a]) a++;
  let z = 0;
  while (z < A.length - a && z < B.length - a && A[A.length - 1 - z] === B[B.length - 1 - z]) z++;
  let lo = a;
  let hi = B.length - z;
  // Only a cut: the symbol before it.
  if (lo >= hi) lo = Math.max(0, hi - 1);
  if (hi - lo > B.length * 0.6 || hi <= lo) return [];
  const out: string[] = [];
  const wrap = (l: number, h: number) => {
    const s = at[l]!.s;
    const e = at[h - 1]!.e;
    const inner = `\\htmlClass{vc-w ${cls}}{${tex.slice(s, e)}}`;
    out.push(`${tex.slice(0, s)}${inner}${tex.slice(e)}`, `${tex.slice(0, s)}{${inner}}${tex.slice(e)}`);
  };
  wrap(lo, hi);
  // The group around it.
  let depth = 0;
  let l = lo;
  while (l > 0 && !(B[l - 1] === "{" && depth === 0)) depth += B[--l] === "}" ? 1 : B[l] === "{" ? -1 : 0;
  depth = 0;
  let h = hi;
  while (h < B.length && !(B[h] === "}" && depth === 0)) depth += B[h] === "{" ? 1 : B[h] === "}" ? -1 : 0, h++;
  if (l > 0 && h < B.length) wrap(l, h);
  return out;
}
