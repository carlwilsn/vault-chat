// A `.vc` note (Carl's "one place to think and work"): a folder `Name.vc/` the app shows as one file.
//
//   Name.vc/note.md        the words: plain markdown, the only thing his typing and an agent's edits touch
//   Name.vc/style.css      how the page looks (optional; the agent writes it, the words never change)
//   Name.vc/results.jsonl  what each ```python block gave when it last ran, one line per block
//   Name.vc/results/*.png  the charts those lines name
//   Name.vc/env.txt        the packages the note's Python has (server/vc/runner.ts keeps it)
//   Name.vc/assets/        pasted or attached images
//
// Why a folder: a move, a rename, a copy or a git merge by anything (the tree, Explorer, OneDrive, git, an agent's mv)
// keeps it whole, a re-run leaves the words' diff empty, and note.md opens in any editor.
//
// This file is the pure part both sides share (the app, the box's runner): which blocks a note has, which saved result
// belongs to which block, and which results are out of date. No React, no CodeMirror, no imports.

export const VC_NOTE = "note.md";
const norm = (p: string) => p.replace(/\\/g, "/");
/** Is this the text of a `.vc` note (`…/Name.vc/note.md`)? */
export const isVc = (path: string | null | undefined): boolean => !!path && /[^/\\]\.vc[\\/]note\.md$/i.test(path);
/** `…/Name.vc/note.md` → `…/Name.vc` (any other path as it is). */
export const vcRoot = (path: string): string => (isVc(path) ? path.slice(0, -(VC_NOTE.length + 1)) : path);
/** `…/Name.vc` → `…/Name.vc/note.md` (any other path as it is): what opens. */
export const vcText = (path: string): string => (/[^/\\]\.vc$/i.test(path) ? `${path}/${VC_NOTE}` : path);

/** The vault's listing with each `.vc` folder as one file: its row is the folder's, its path the words' (so opening,
 *  saving, live reload and links work on note.md as on any note), and nothing under it is listed. */
export function collapseVc<T extends { path: string; name: string; is_dir: boolean }>(files: T[]): T[] {
  if (!files.some((f) => f.is_dir && /\.vc$/i.test(f.name))) return files;
  const whole = new Set(files.filter((f) => !f.is_dir && isVc(f.path)).map((f) => vcRoot(norm(f.path))));
  const out: T[] = [];
  for (const f of files) {
    const p = norm(f.path);
    if (f.is_dir && whole.has(p)) out.push({ ...f, path: vcText(f.path), is_dir: false });
    else if (!(/\.vc\//i.test(p) && [...whole].some((w) => p.startsWith(w + "/")))) out.push(f);
  }
  // A folder's files come after its folders: a .vc row sits with the files, by name.
  return sortRows(out);
}
function sortRows<T extends { path: string; name: string; is_dir: boolean }>(rows: T[]): T[] {
  const parent = (f: T) => { const p = norm(f.is_dir ? f.path : vcRoot(f.path)); return p.slice(0, p.lastIndexOf("/")); };
  const kids = new Map<string, T[]>();
  const all = new Set(rows.filter((r) => r.is_dir).map((r) => norm(r.path)));
  const roots: T[] = [];
  for (const r of rows) {
    const k = parent(r);
    if (all.has(k)) (kids.get(k) ?? kids.set(k, []).get(k)!).push(r);
    else roots.push(r);
  }
  const order = (l: T[]) => l.map((r, i) => ({ r, i })).sort((a, b) => Number(b.r.is_dir) - Number(a.r.is_dir) || (isVc(a.r.path) || isVc(b.r.path) ? (a.r.name.toLowerCase() < b.r.name.toLowerCase() ? -1 : a.r.name.toLowerCase() > b.r.name.toLowerCase() ? 1 : 0) : a.i - b.i)).map((x) => x.r);
  const out: T[] = [];
  const walk = (l: T[]) => { for (const r of order(l)) { out.push(r); if (r.is_dir) walk(kids.get(norm(r.path)) ?? []); } };
  walk(roots);
  return out;
}

// ---------------------------------------------------------------- blocks

export type Block = {
  /** Offsets of the whole block (its fences too) and of its code. */
  from: number; to: number; codeFrom: number; codeTo: number;
  /** 1-based line of the opening fence. */
  line: number;
  code: string;
};
const OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*(?:python|py|python3)\b([^`]*)$/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** The note's runnable blocks: closed ```python fences at the top level of the text. */
export function pythonBlocks(text: string): Block[] {
  const out: Block[] = [];
  if (text.indexOf("```") < 0 && text.indexOf("~~~") < 0) return out;
  let at = 0, n = 0;
  let open: { mark: string; from: number; codeFrom: number; line: number; py: boolean } | null = null;
  while (at <= text.length) {
    let end = text.indexOf("\n", at);
    if (end < 0) end = text.length;
    n++;
    const c = text.charCodeAt(at);
    if (c === 96 || c === 126 || c === 32) {
      const line = text.slice(at, end).replace(/\r$/, "");
      const f = FENCE.exec(line);
      if (f) {
        if (!open) open = { mark: f[1]!, from: at, codeFrom: Math.min(end + 1, text.length), line: n, py: OPEN.test(line) };
        else if (f[1]![0] === open.mark[0] && f[1]!.length >= open.mark.length && line.trim() === f[1]) {
          if (open.py) {
            let codeTo = Math.max(open.codeFrom, at - 1);
            if (codeTo > open.codeFrom && text[codeTo - 1] === "\r") codeTo--;
            out.push({ from: open.from, to: end, codeFrom: open.codeFrom, codeTo, line: open.line, code: text.slice(open.codeFrom, codeTo).replace(/\r\n/g, "\n") });
          }
          open = null;
        }
      }
    }
    at = end + 1;
  }
  return out;
}

// ---------------------------------------------------------------- results

export type Output =
  | { type: "text"; name: "stdout" | "stderr" | "result"; text: string }
  | { type: "image"; mime: string; file?: string; data?: string; w?: number; h?: number }
  | { type: "table"; columns: string[]; index: string[] | null; rows: string[][]; num: boolean[]; shape: [number, number] }
  | { type: "html"; html: string }
  | { type: "error"; name: string; message: string; lines: { line: number; text: string; block?: number }[]; trace: string; hint?: string };
export type Names = { defs: string[]; uses: string[] };
/** One line of results.jsonl. `sig`: what it ran on (its code and, through the names it reads, the blocks before it). */
export type Result = Names & { id: string; n: number; code: string; sig: string; ok: boolean; ms: number; at: string; out: Output[] };

export function parseResults(text: string): Result[] {
  const out: Result[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim() || /^[<=>]{7}/.test(l)) continue; // (a merge's marks: the lines themselves still read)
    try {
      const r = JSON.parse(l) as Result;
      if (r && typeof r.id === "string" && typeof r.code === "string" && !out.some((x) => x.id === r.id)) out.push(r);
    } catch { /* one bad line loses one result, not the note */ }
  }
  return out;
}

/** Which saved result belongs to which block (-1: none), with nothing written into the words: the same code first, in
 *  order; then, between two matched neighbours, the leftover blocks pair with the leftover results in order (a block
 *  being edited keeps its result). */
export function matchResults(codes: string[], results: { code: string; n: number }[]): number[] {
  const of = codes.map(() => -1);
  const used = new Set<number>();
  const byCode = new Map<string, number[]>();
  const sorted = results.map((_, i) => i).sort((a, b) => results[a]!.n - results[b]!.n);
  for (const i of sorted) (byCode.get(results[i]!.code) ?? byCode.set(results[i]!.code, []).get(results[i]!.code)!).push(i);
  codes.forEach((c, b) => {
    const i = byCode.get(c)?.shift();
    if (i !== undefined) { of[b] = i; used.add(i); }
  });
  const rank = new Map(sorted.map((i, k) => [i, k]));
  for (let b = 0; b < codes.length; ) {
    if (of[b] !== -1) { b++; continue; }
    let e = b;
    while (e < codes.length && of[e] === -1) e++;
    const lo = b > 0 ? rank.get(of[b - 1]!)! : -1, hi = e < codes.length ? rank.get(of[e]!)! : sorted.length;
    const free = sorted.slice(lo + 1, Math.max(lo + 1, hi)).filter((i) => !used.has(i));
    // As many blocks as results: one to one. Otherwise only blocks that still share a line with a result.
    for (let k = b; k < e; k++) {
      const pick = free.length === e - b ? free[k - b] : free.find((i) => !used.has(i) && alike(codes[k]!, results[i]!.code));
      if (pick !== undefined) { of[k] = pick; used.add(pick); }
    }
    b = e;
  }
  return of;
}
function alike(a: string, b: string): boolean {
  const lines = (s: string) => new Set(s.split("\n").map((l) => l.trim()).filter((l) => l.length > 3));
  const A = lines(a), B = lines(b);
  let same = 0;
  for (const l of A) if (B.has(l)) same++;
  return same > 0 && same * 2 >= Math.min(A.size, B.size);
}

// ---------------------------------------------------------------- out of date

/** A small stable hash (cyrb53) of text. */
export function hash(s: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
/** What a run of `code` stands on: its code and the signature of the block each name it reads came from. */
export const signature = (code: string, from: Record<string, string>): string =>
  hash(code.trim() + "\u0000" + Object.keys(from).sort().map((k) => `${k}=${from[k]}`).join(";"));

/** Each block's signature as the page stands, top to bottom: a name comes from the nearest block above that makes or
 *  changes it. A result is out of date when its own signature differs, so undoing an edit makes it current again. */
export function pageSignatures(blocks: (Names & { code: string })[]): { sigs: string[]; deps: number[][] } {
  const last = new Map<string, number>();
  const sigs: string[] = [], deps: number[][] = [];
  blocks.forEach((b, i) => {
    const from: Record<string, string> = {}, d = new Set<number>();
    for (const u of b.uses) {
      const k = last.get(u);
      if (k !== undefined) { from[u] = sigs[k]!; d.add(k); }
    }
    sigs.push(signature(b.code, from));
    deps.push([...d]);
    for (const x of b.defs) last.set(x, i);
  });
  return { sigs, deps };
}

export type Kernel = "off" | "starting" | "idle" | "busy";
/** What the box says about a note's session (GET /api/v1/vc/state). `live`: blocks running or waiting, by result id. */
export type VcState = { v: number; kernel: Kernel; python?: string; note?: string; live: Record<string, { status: "waiting" | "running"; say?: string; since?: number; out: Output[]; code: string; n: number }>; results?: Result[]; resultsV: number };
