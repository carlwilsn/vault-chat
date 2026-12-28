// A page in the viewer read aloud (the voice's action "read"; src/pageRead.ts is its side in the page): its sentences go to
// the box once (server/speakAloud.ts `read`), and as the voice reaches each one the page shows it: marked, in view, the
// book's page turned. At the end of a file the book's next one is opened in its place, and read on.
import { vlog } from "./debugLog";
import { likeness, norm } from "./scrollTarget";
import { relToVault } from "./paneLayout";
import { useStore } from "./store";
import { paneKey, webPaneHandle } from "./webPane";

/** How far it is, as the box says: sentence `i` of `n` (-1: not begun; n: the end). */
export type Reading = { path: string; i: number; n: number; text?: string };
type Lines = { lines: string[]; title?: string; next?: string; error?: string };

let now: Reading | null = null;
/** The sentence it is at, or was when he cut in ("that sentence"). */
let last: { path: string; text: string } | null = null;
const subs = new Set<() => void>();
export const readingNow = (): boolean => !!now;
export const watchReading = (f: () => void): (() => void) => (subs.add(f), () => void subs.delete(f));

const panes = (): { key: string; file: string }[] => {
  const s = useStore.getState();
  const all = s.panes.length >= 2 ? s.panes.map((p) => ({ key: paneKey(p.id), file: p.file })) : [{ key: paneKey(null), file: s.currentFile }];
  return all.filter((p): p is { key: string; file: string } => !!p.file && /\.html?$/i.test(p.file) && !!webPaneHandle(p.key)?.drive);
};
const pages = (path?: string) => panes().filter((p) => !path || rel(p.file) === rel(path) || p.file.replace(/\\/g, "/").endsWith(`/${path.replace(/^\/+/, "")}`));
const ask = async (key: string, op: unknown) => {
  const r = (await webPaneHandle(key)?.drive?.(op as never)) as (Record<string, unknown> & { error?: string }) | undefined;
  if (!r) throw new Error("the page is not open");
  if (r.error) throw new Error(r.error);
  return r;
};
/** The open page meant: the one named, else the one being read, else the only one. */
function pageOf(path?: string): { key: string; file: string } {
  const found = pages(path ?? now?.path ?? last?.path);
  const all = found.length || path ? found : panes();
  if (all.length === 1 || (all.length && path)) return all[0]!;
  throw new Error(all.length ? `which page: ${all.map((p) => rel(p.file)).join(", ")}` : path ? `${path} is not open in the viewer as a page: open it first (box:workspace openInPane, in a free spot), then read` : "no page is open in the viewer");
}

/** The sentence it says to begin with: its own words, else the likest. */
function startAt(lines: string[], from?: string): number {
  if (!from?.trim()) return 0;
  const q = norm(from);
  const same = lines.findIndex((l) => norm(l) === q);
  if (same >= 0) return same;
  const within = lines.findIndex((l) => norm(l).includes(q) || (norm(l).length > 12 && q.includes(norm(l))));
  if (within >= 0) return within;
  const best = lines.map((l, i) => ({ i, s: likeness(norm(l), q) })).sort((a, b) => b.s - a.s)[0];
  if (best && best.s > 0.5) return best.i;
  throw new Error(`no sentence of the page reads "${from.slice(0, 120)}"`);
}

/** Its path as the agent and the box know it (the laptop's own is another). */
const rel = (file: string) => relToVault(useStore.getState().vaultPath, file);

export type Post = (body: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }>;
let post: Post | null = null;
/** The voice's way to the box (src/speakAloud.ts), while it is on. */
export const readsThrough = (p: Post): void => void (post = p);

export async function readPage(a: { path?: string; from?: string }): Promise<Record<string, unknown>> {
  if (!post) throw new Error("Speak out loud is off");
  const p = pageOf(a.path);
  const r = (await ask(p.key, { op: "lines" })) as unknown as Lines;
  if (!r.lines?.length) throw new Error("there is no text to read on that page");
  const from = startAt(r.lines, a.from);
  const sent = await post({ path: rel(p.file), title: r.title ?? "", lines: r.lines, from });
  if (!sent.ok) throw new Error(sent.error ?? "the box did not take it");
  vlog("voice reads", { path: p.file, from, lines: r.lines.length });
  return { reading: rel(p.file), from: r.lines[from], sentences: r.lines.length - from, note: "It is read from here to its end by itself, the page following. Write nothing after this." };
}

/** Marked on his screen at once; the file is a worker's to change. */
export async function markInPage(a: { path?: string; text?: string }): Promise<Record<string, unknown>> {
  const p = pageOf(a.path);
  const text = a.text?.trim() || (last && last.path === rel(p.file) ? last.text : "");
  if (!text) throw new Error("which sentence: text");
  const r = await ask(p.key, { op: "mark", text });
  return { marked: r.marked, path: rel(p.file), note: "On his screen only. To keep it, a worker wraps the sentence in <mark>…</mark> in the file." };
}

export type Pointed = { path: string; text: string };
let marks = "";
/** The box's word on the sentence he cut in on ("that sentence"), and one to highlight now, at his words. */
export function pointedAt(id: string, that: Pointed | null, mark: (Pointed & { n: number }) | null): void {
  if (that) last = { path: that.path, text: that.text };
  const key = mark ? `${id} ${mark.n}` : "";
  if (!mark || key === marks) return;
  marks = key;
  void markInPage(mark).catch((e) => vlog("voice reads: not highlighted", { error: String(e) }));
}

/** The box's word, as each sentence is heard. */
let shown = "";
export function readingAt(r: Reading | null): void {
  const was = now;
  now = r && r.i < r.n ? r : null;
  if (!!was !== !!now) for (const f of subs) f();
  if (!r) return void (shown = "");
  const id = `${r.path} ${r.i}`;
  if (id === shown) return;
  shown = id;
  const p = pages(r.path)[0];
  if (r.i >= r.n) return void (p && turnFile(p).catch((e) => vlog("voice reads: next file", { error: String(e) })));
  if (r.i < 0 || !r.text) return;
  last = { path: r.path, text: r.text };
  if (p) void ask(p.key, { op: "reading", i: r.i, text: r.text }).catch((e) => vlog("voice reads: not shown", { error: String(e) }));
}
/** Off, or another page: nothing of it is marked as being read. */
export function readingOff(): void {
  const path = now?.path ?? last?.path;
  readingAt(null);
  last = null;
  for (const p of path ? pages(path) : []) void ask(p.key, { op: "reading" }).catch(() => {});
}

/** The end of a file: the book's next one takes its place and is read on; the last one: nothing stays marked. */
async function turnFile(p: { key: string; file: string }): Promise<void> {
  await ask(p.key, { op: "reading" });
  const r = await ask(p.key, { op: "nextFile" });
  if (!r.went) return;
  for (let i = 0; i < 60; i++) {
    await new Promise((f) => setTimeout(f, 100));
    const q = panes().find((x) => x.key === p.key && x.file !== p.file);
    if (!q || !((await ask(q.key, { op: "lines" }).catch(() => null)) as Lines | null)?.lines?.length) continue;
    return void (await readPage({ path: q.file }));
  }
}
