// The row at the foot of the files in the Soft look (src/App.tsx draws it: Apps at the left): where the file tree puts
// its + (src/plugins/filetree/Tree.tsx), at the right. Classic has no such row: null, and the + is over the tree.
import { useSyncExternalStore } from "react";

let at: HTMLElement | null = null;
const subs = new Set<() => void>();
/** The row's own ref. */
export const filesFootRef = (el: HTMLElement | null): void => {
  at = el;
  for (const f of [...subs]) f();
};
export const useFilesFoot = (): HTMLElement | null =>
  useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => at, () => null);
