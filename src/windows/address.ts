// A tile can show another program's window, live (./WindowTile.tsx). The tile's `file` (as a web page's is its address)
// then names that window: its program, its handle, whether all of it is wanted or only its view, and its title. Only a
// window Carl or the agent named gets one.
import type { OpenWindow } from "./lister";

export type WindowRef = { program: string; id: string; whole: boolean; title: string };

export const isWindowTile = (f: string | null | undefined): f is string => !!f && f.startsWith("window:");
/** A tile's content that is no file: a web page or a window. */
export const isNoFile = (f: string): boolean => /^(https?:\/\/|window:)/i.test(f);

export function windowTile(w: Pick<OpenWindow, "program" | "id" | "title">, whole = false): string {
  return `window:${w.program}/${w.id}${whole ? "w" : ""}/${w.title.replace(/[%\\/]/g, encodeURIComponent)}`;
}
export function windowOf(f: string | null | undefined): WindowRef | null {
  const m = /^window:([^/]*)\/(\d+\.\d+)(w?)\/([^/]*)$/.exec(f ?? "");
  return m && { program: m[1]!, id: m[2]!, whole: !!m[3], title: m[4]!.replace(/%(25|2F|5C)/gi, decodeURIComponent) };
}

/** The window a tile names, among those open: that very one while it is open (`id`: where it was last found), whatever
 *  its title says by now; once it closed, the same program's window with the same title, when there is just one. */
export function findWindow(open: readonly OpenWindow[], ref: WindowRef, id = ref.id): OpenWindow | null {
  const mine = open.filter((w) => w.program === ref.program);
  const same = mine.filter((w) => w.title === ref.title);
  return mine.find((w) => w.id === id) ?? (same.length === 1 ? same[0]! : null);
}

/** The window meant by what someone calls it: its title or program, whole or a part of it, or #handle. More than one, or
 *  none: null. */
export function namedWindow(open: readonly OpenWindow[], said: string): OpenWindow | null {
  const q = said.trim().toLowerCase();
  if (!q) return null;
  if (q.startsWith("#")) return open.find((w) => w.id.split(".")[0] === q.slice(1)) ?? null;
  const by = (ok: (w: OpenWindow) => boolean) => open.filter(ok);
  for (const hits of [by((w) => w.title.toLowerCase() === q), by((w) => [w.name, w.program].some((n) => n.toLowerCase() === q)), by((w) => [w.title, w.name, w.program].some((n) => n.toLowerCase().includes(q)))])
    if (hits.length) return hits.length === 1 ? hits[0]! : null;
  return null;
}
