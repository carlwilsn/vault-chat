// A line-based three-way merge, for an open file that changed on disk while its editor had typing not saved yet
// (src/liveReload.ts): `base` is the text the typing started from, `ours` the editor's buffer, `theirs` the disk.
// Changes that touch different lines merge; changes to the same or adjacent lines are a conflict (null), as git's.
// In a note (`near`), where a line is a paragraph and an agent writes beside him, it is finer: changes next to each other
// both stay, and in one line changed on both sides the words decide. Only the same words changed twice are a conflict.

type Hunk = { s: number; e: number; lines: string[] };

const lines = (t: string) => (t ? t.split(/(?<=\n)/) : []);

/** The base → other edits, as base line ranges [s, e) and what replaces them; null when too big to diff here. */
function hunks(base: string[], other: string[]): Hunk[] | null {
  let p = 0;
  while (p < base.length && p < other.length && base[p] === other[p]) p++;
  let q = 0;
  while (q < base.length - p && q < other.length - p && base[base.length - 1 - q] === other[other.length - 1 - q]) q++;
  const a = base.slice(p, base.length - q);
  const b = other.slice(p, other.length - q);
  if (!a.length && !b.length) return [];
  if ((a.length + 1) * (b.length + 1) > 4_000_000) return null;
  // Longest common subsequence of the middle (lengths from the end), then walk it into hunks.
  const w = b.length + 1;
  const L = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      L[i * w + j] = a[i] === b[j] ? L[(i + 1) * w + j + 1]! + 1 : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
  const out: Hunk[] = [];
  let i = 0, j = 0, hs = -1, hj = 0;
  const close = () => {
    if (hs >= 0) out.push({ s: p + hs, e: p + i, lines: b.slice(hj, j) });
    hs = -1;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      close();
      i++, j++;
      continue;
    }
    if (hs < 0) (hs = i), (hj = j);
    if (j < b.length && (i === a.length || L[i * w + j + 1]! >= L[(i + 1) * w + j]!)) j++;
    else i++;
  }
  close();
  return out;
}

const words = (t: string) => t.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];

/** The changes that make `cur` into `next`, each one small and by itself (in order, as places in `cur`): what is not
 *  different is not touched, so a cursor between two of them stays. */
export function edits(cur: string, next: string): { from: number; to: number; insert: string }[] {
  const C = lines(cur), out: { from: number; to: number; insert: string }[] = [];
  const at = (parts: string[]) => parts.reduce<number[]>((a, x) => (a.push(a[a.length - 1]! + x.length), a), [0]);
  const L = at(C), H = hunks(C, lines(next));
  if (!H) return [{ from: 0, to: cur.length, insert: next }].map((e) => trim(cur, e));
  for (const h of H) {
    const e = { from: L[h.s]!, to: L[h.e]!, insert: h.lines.join("") };
    const W = words(cur.slice(e.from, e.to)), w = e.to > e.from && e.insert ? hunks(W, words(e.insert)) : null;
    if (!w) out.push(trim(cur, e));
    const A = at(W);
    for (const x of w ?? []) out.push({ from: e.from + A[x.s]!, to: e.from + A[x.e]!, insert: x.lines.join("") });
  }
  return out;
}
/** One change without what is the same at its two ends. */
function trim(cur: string, e: { from: number; to: number; insert: string }) {
  let { from, to, insert } = e, a = 0;
  while (a < insert.length && from + a < to && cur[from + a] === insert[a]) a++;
  (from += a), (insert = insert.slice(a));
  let b = 0;
  while (b < insert.length && to - b > from && cur[to - 1 - b] === insert[insert.length - 1 - b]) b++;
  return { from, to: to - b, insert: insert.slice(0, insert.length - b) };
}

/** Both sides put something in at the same place: whole lines, or a new paragraph after his words, both stay. */
function both(ours: string, theirs: string): string | null {
  if (theirs.startsWith("\n") || (ours.endsWith("\n") && theirs.endsWith("\n"))) return ours + theirs;
  return ours.startsWith("\n") ? theirs + ours : null;
}

/** The merged text, or null when the two sides changed the same (or, unless `near`, adjacent) lines differently. */
export function merge3(base: string, ours: string, theirs: string, near = false): string | null {
  return weave(lines(base), lines(ours), lines(theirs), near, true);
}
function weave(B: string[], O: string[], T: string[], near: boolean, byLine: boolean): string | null {
  const [base, ours, theirs] = [B.join(""), O.join(""), T.join("")];
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const o = hunks(B, O);
  const t = hunks(B, T);
  if (!o || !t) return null;
  const all = [...o.map((h) => ({ ...h, side: 0 })), ...t.map((h) => ({ ...h, side: 1 }))].sort((x, y) => x.s - y.s || x.e - y.e);
  const out: string[] = [];
  let at = 0;
  for (let k = 0; k < all.length; ) {
    // A group: hunks whose base ranges overlap or touch.
    const group = [all[k]!];
    let end = all[k]!.e;
    const joins = (h: Hunk) => (near ? h.s < end || (h.s === end && h.e === h.s && group.some((g) => g.s === g.e && g.s === h.s)) : h.s <= end);
    for (k++; k < all.length && joins(all[k]!); k++) {
      group.push(all[k]!);
      end = Math.max(end, all[k]!.e);
    }
    const start = group[0]!.s;
    const sides = new Set(group.map((h) => h.side));
    let text: string[];
    if (sides.size === 1) {
      text = [];
      let c = start;
      for (const h of group) {
        text.push(...B.slice(c, h.s), ...h.lines);
        c = h.e;
      }
      text.push(...B.slice(c, end));
    } else {
      // Both sides changed this stretch: fine only when they made the very same change.
      const one = (side: number) => {
        const r: string[] = [];
        let c = start;
        for (const h of group) if (h.side === side) r.push(...B.slice(c, h.s), ...h.lines), (c = h.e);
        r.push(...B.slice(c, end));
        return r.join("");
      };
      const mine = one(0), other = one(1);
      const was = B.slice(start, end).join("");
      const kept = mine === other ? mine : !near ? null : !was ? both(mine, other) : byLine ? weave(words(was), words(mine), words(other), true, false) : null;
      if (kept === null) return null;
      text = [kept];
    }
    out.push(...B.slice(at, start), ...text);
    at = end;
  }
  out.push(...B.slice(at));
  return out.join("");
}
