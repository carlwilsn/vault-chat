// Files (any, open or not) just seen changing on this laptop's side: a box sync merge brought them (merged_paths), or
// the agent on the box wrote them (its file_changed). Normalized path → a count bumped on each change. Whatever shows a
// file without opening it (an inline chat page, a note's image) reads it again on a bump. A store of its own (no app
// imports) so the live editor's widgets, which run headless in tests, can follow it too.
import { create } from "zustand";

export const normChangedPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");

export const useChangedFiles = create<{ revs: Record<string, number> }>(() => ({ revs: {} }));
export const changedRev = (s: { revs: Record<string, number> }, path: string): number => s.revs[normChangedPath(path)] ?? 0;
/** `path` changed: bump it. */
export function noteChanged(path: string): void {
  const k = normChangedPath(path);
  useChangedFiles.setState((s) => ({ revs: { ...s.revs, [k]: (s.revs[k] ?? 0) + 1 } }));
}
/** Call `fn` each time `path` changes; returns the unsubscribe. */
export function onFileChanged(path: string, fn: () => void): () => void {
  let rev = changedRev(useChangedFiles.getState(), path);
  return useChangedFiles.subscribe((s) => {
    const next = changedRev(s, path);
    if (next === rev) return;
    rev = next;
    fn();
  });
}
