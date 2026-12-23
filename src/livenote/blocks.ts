// What an ordinary note (`Name.md`) can do besides hold words, all of it written in plain markdown any other app reads:
//
//   ```python run            a code block that runs: only a block that says `run` ever does
//   ```python run right 45%  … with its output at the right and the words that follow beside it
//   ![label](file "left")    an image, chart, video, PDF, page … placed left, right or center, with a width
//   share(rate=0.12)         in a block: gives other notes a value or a table; use("Rates").rate reads it there, and that
//                            note says it is out of date once the value changes
//   api("weather").get(…)    in a block: a service connected by name; its key stays on the box
//   <!-- style … -->         how the page looks: ordinary CSS (src/livenote/style.ts); the words never change
//
//   Name.files/              made by the first run: results.jsonl (what each block gave, one line per block),
//                            results/*.png (its charts), env.txt (its Python packages)
//
// Everything that cannot be made again is in the note itself, so it survives whatever moves the file. Results can be made
// again by a run, so they stand beside it; the app moves them with the note, and finds them when something else moved it.
//
// `Name.vc/` (a folder shown as one file: note.md, results.jsonl, …) is the same engine in another package, kept only
// to compare the two (the benchmark's A to G).
//
// This file is the pure part both sides share (the app, the box's runner). No React, no CodeMirror, no imports.

export const VC_NOTE = "note.md";
const norm = (p: string) => p.replace(/\\/g, "/");
/** Is this the text of a `.vc` note (`…/Name.vc/note.md`)? */
export const isVc = (path: string | null | undefined): boolean => !!path && /[^/\\]\.vc[\\/]note\.md$/i.test(path);
/** `…/Name.vc/note.md` → `…/Name.vc` (any other path as it is). */
export const vcRoot = (path: string): string => (isVc(path) ? path.slice(0, -(VC_NOTE.length + 1)) : path);
/** `…/Name.vc` → `…/Name.vc/note.md` (any other path as it is): what opens. */
export const vcText = (path: string): string => (/[^/\\]\.vc$/i.test(path) ? `${path}/${VC_NOTE}` : path);

const MD = /\.(md|markdown)$/i;
export const isNote = (path: string | null | undefined): boolean => !!path && MD.test(path);
/** The folder a note's results are in: `Name.files` beside `Name.md`, a `.vc` itself. */
export const dataRoot = (path: string): string => (isVc(path) ? vcRoot(path) : path.replace(MD, "") + ".files");
/** The words' file of a note named `Name.md` or `Name.vc`. */
export const wordsOf = vcText;

/** The vault's listing with each `.vc` folder as one file: its row is the folder's, its path the words' (so opening,
 *  saving, live reload and links work on note.md as on any note), and nothing under it is listed. */
export function collapseVc<T extends { path: string; name: string; is_dir: boolean }>(files: T[]): T[] {
  if (files.some((f) => f.is_dir && f.name.endsWith(".files"))) {
    // A note's own Name.files is part of the note, not a row.
    const names = new Set(files.map((f) => norm(f.path)));
    const own = files.filter((f) => f.is_dir && f.name.endsWith(".files") && names.has(norm(f.path).slice(0, -6) + ".md") && names.has(norm(f.path) + "/results.jsonl")).map((f) => norm(f.path) + "/");
    if (own.length) files = files.filter((f) => !own.some((o) => (norm(f.path) + "/").startsWith(o)));
  }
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

/** Where something stands on the page: a side with the words beside it, or the middle; and its width in percent. */
export type Place = { side: "left" | "right" | "center"; width?: number };
/** `right`, `left 40%`, `center 60%` (an image's title, or what follows `run`). Null: any other text. */
export function placeOf(text: string | null | undefined): Place | null {
  const m = /^\s*(left|right|center)(?:\s+(\d{1,3})%?)?\s*$/i.exec((text ?? "").replace(/(^|\s)(?:height=\d+(?:px)?|file=\S+)(?=\s|$)/gi, " "));
  if (!m) return null;
  const w = m[2] ? Math.min(100, Math.max(10, Number(m[2]))) : undefined;
  return { side: m[1]!.toLowerCase() as Place["side"], ...(w ? { width: w } : {}) };
}
export const placeWords = (p: Place | null): string => (p ? `${p.side}${p.width ? ` ${p.width}%` : ""}` : "");

const RUN = /^(?:python3?|py)[ \t]+run\b[ \t]*(.*)$/i;
/** A fence's first line (after its marks): does it run, and where does its output stand. */
export function runInfo(info: string): { place: Place | null; live: boolean } | null {
  const m = RUN.exec(info.trim());
  return m ? { place: placeOf(m[1]!.replace(/\blive\b/i, " ")), live: /\blive\b/i.test(m[1]!) } : null;
}
export type Block = {
  /** Offsets of the whole block, its fence lines too. */
  from: number; to: number;
  /** 1-based line of the opening fence. */
  line: number;
  code: string;
  place: Place | null;
  /** `run live`: it runs again by itself when a file or note it read changes. */
  live: boolean;
};
const FENCE = /^([ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$/;

/** The note's runnable blocks: closed ```python run fences, in a list or a quote too. */
export function pythonBlocks(text: string): Block[] {
  const out: Block[] = [];
  if (!/(?:```|~~~)[ \t]*py(?:thon3?)?[ \t]+run\b/i.test(text)) return out;
  let at = 0, n = 0;
  let open: { pre: string; mark: string; from: number; line: number; run: ReturnType<typeof runInfo>; code: string[] } | null = null;
  const bare = (l: string, pre: string) => {
    let i = 0;
    while (i < pre.length && i < l.length && (l[i] === pre[i] || (/[ \t]/.test(l[i]!) && /[ \t]/.test(pre[i]!)))) i++;
    return l.slice(i);
  };
  while (at <= text.length) {
    let end = text.indexOf("\n", at);
    if (end < 0) end = text.length;
    n++;
    const line = text.slice(at, text[end - 1] === "\r" ? end - 1 : end), f = FENCE.exec(line);
    if (open) {
      if (f && f[2]![0] === open.mark[0] && f[2]!.length >= open.mark.length && !f[3]!.trim()) {
        if (open.run) out.push({ from: open.from, to: end, line: open.line, code: open.code.join("\n"), place: open.run.place, live: open.run.live });
        open = null;
      } else if (open.run) open.code.push(bare(line, open.pre));
    } else if (f && !(f[2]![0] === "`" && f[3]!.includes("`"))) open = { pre: f[1]!.replace(/[^>\s]/g, " "), mark: f[2]!, from: at, line: n, run: runInfo(f[3]!), code: [] };
    at = end + 1;
  }
  return out;
}

/** The page's look, written in the note itself: `<!-- style … -->` at the start of a line. Its CSS, and where it is. */
export function noteStyle(text: string): { css: string; from: number; to: number } | null {
  let i = text.indexOf("<!-- style");
  while (i > 0 && text[i - 1] !== "\n") i = text.indexOf("<!-- style", i + 1);
  const end = i < 0 ? -1 : text.indexOf("-->", i);
  if (end < 0 || !/\s/.test(text[i + 10] ?? "")) return null;
  return { css: text.slice(i + 10, end), from: i, to: end + 3 };
}

/** Does this note use any of its powers (code that runs, a look of its own, something placed)? Any other note is drawn
 *  exactly as notes always were. */
export const isLiving = (text: string): boolean =>
  /(?:```|~~~)[ \t]*py(?:thon3?)?[ \t]+run\b/i.test(text) || /\]\([^)\n]*"[^"\n]*\b(?:left|right|center)\b[^"\n]*"\)/i.test(text) || noteStyle(text) !== null;

// ---------------------------------------------------------------- results

export type Output =
  | { type: "text"; name: "stdout" | "stderr" | "result"; text: string }
  /** `narrow`: the same chart drawn again for a small place, its words as big as in the wide one. */
  | { type: "image"; mime: string; file?: string; data?: string; w?: number; h?: number; narrow?: { file?: string; data?: string; w: number; h: number } }
  | { type: "table"; columns: string[]; index: string[] | null; rows: string[][]; num: boolean[]; shape: [number, number] }
  | { type: "html"; html: string }
  | { type: "error"; name: string; message: string; lines: { line: number; text: string; block?: number }[]; trace: string; hint?: string };
export type Names = { defs: string[]; uses: string[] };
/** One line of results.jsonl. `sig`: what it ran on (its code and, through the names it reads, the blocks before it). */
export type Result = Names & { id: string; n: number; code: string; sig: string; ok: boolean; ms: number; at: string; out: Output[]; /** The notes it used (use()), and what each shared then. */ from?: Record<string, string>; /** Numbers its earlier runs said and this one no longer does (trust.ts). */ was?: string[]; /** The names it shared. */ gives?: string[] };

export function parseResults(text: string): Result[] {
  const out: Result[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim() || /^[<=>]{7}/.test(l)) continue; // (a merge's marks: the lines themselves still read)
    try {
      const r = JSON.parse(l) as Result;
      if ([r?.id, r?.code].every((x) => typeof x === "string") && !out.some((x) => x.id === r.id)) out.push(r);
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

/** How much of this note's code a set of saved results knows, 0 to 1. A block of nothing but imports says nothing about
 *  whose it is: half the notes there are begin with it. */
export function knows(codes: string[], results: { code: string }[]): number {
  const have = new Set(results.map((r) => r.code.trim())), mine = codes.filter((c) => c.split("\n").some((l) => l.trim() && !/^\s*(?:import\b|from\b|#)/.test(l)));
  return mine.length ? mine.filter((c) => have.has(c.trim())).length / mine.length : 0;
}

export type Kernel = "off" | "starting" | "idle" | "busy";
/** What the box says about a note's session (GET /api/v1/python/state). `live`: blocks running or waiting, by result id. */
export type RunState = { v: number; kernel: Kernel; python?: string; note?: string; live: Record<string, { status: "waiting" | "running"; say?: string; since?: number; out: Output[]; code: string; n: number }>; results?: Result[]; resultsV: number };
