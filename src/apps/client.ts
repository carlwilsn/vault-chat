// What the window knows of the vault's apps: the box's own list, followed (src/apps/bridge.ts), kept from the last time
// so the shelf is there at once. No React and nothing of the app here.
import type { Bookmark } from "../bookmarks";

export type AppInfo = {
  id: string; name: string; about: string; icon?: string; file: string | null; uses?: string[]; /** An address app (src/apps/model.ts). */ url?: string; bar?: boolean;
  on: boolean; open: number; process: number | null; kind?: string; error?: string;
  background: { clock: { every: string; do: string }[]; follow: { app: string; do: string }[] };
  last: { at: number; who: string; action: string; ok: boolean; said?: string } | null;
};
let apps: AppInfo[] = [];
const fns = new Set<() => void>();

export const appsNow = (): AppInfo[] => apps;
export const subscribeApps = (fn: () => void): (() => void) => (fns.add(fn), () => void fns.delete(fn));
export function setApps(list: AppInfo[]): void {
  if (JSON.stringify(list) === JSON.stringify(apps)) return;
  apps = list;
  for (const f of [...fns]) f();
}
/** Carl's bookmarks (server/bookmarks.ts), followed the same way. */
let marks: Bookmark[] = [];
const markFns = new Set<() => void>();
export const bookmarksNow = (): Bookmark[] => marks;
export const subscribeBookmarks = (fn: () => void): (() => void) => (markFns.add(fn), () => void markFns.delete(fn));
export function setBookmarks(list: Bookmark[]): void {
  if (JSON.stringify(list) === JSON.stringify(marks)) return;
  marks = list;
  for (const f of [...markFns]) f();
}
export const appByName = (name: string): AppInfo | null => apps.find((a) => a.name.toLowerCase() === name.trim().toLowerCase() || a.id === name) ?? null;
