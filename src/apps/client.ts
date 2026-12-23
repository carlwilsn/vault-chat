// What the window knows of the vault's apps: the box's own list, followed (src/apps/bridge.ts), kept from the last time
// so the shelf is there at once. No React and nothing of the app here, so the note editor's headless tests can load it.
import { appName } from "./model";

export type AppInfo = {
  id: string; name: string; about: string; icon?: string; height?: number; file: string | null; opens: string[]; uses?: { name: string; allowed: boolean; asks?: boolean }[];
  on: boolean; open: number; process: number | null; kind?: string; error?: string;
  background: { clock: { every: string; do: string }[]; follow: { app: string; do: string }[] };
  last: { at: number; who: string; action: string; ok: boolean; said?: string } | null;
};
let apps: AppInfo[] = [];
let known = false;
const fns = new Set<() => void>();
let settle = () => {};
const first = new Promise<void>((r) => (settle = r));

export const appsNow = (): AppInfo[] => apps;
export const subscribeApps = (fn: () => void): (() => void) => (fns.add(fn), () => void fns.delete(fn));
/** The box has said which apps there are (or has not within 3 s). */
export const appsKnown = (): Promise<void> => (known ? Promise.resolve() : Promise.race([first, new Promise<void>((r) => setTimeout(r, 3000))]));
export function setApps(list: AppInfo[], fromBox = true): void {
  if (fromBox) (known = true), settle();
  if (JSON.stringify(list) === JSON.stringify(apps)) return;
  apps = list;
  for (const f of [...fns]) f();
}
/** The app that opens this file of Carl's, by its ending; null: none (an app's own files are not opened this way). */
export function openerOf(path: string): AppInfo | null {
  if (!apps.length || appName(path)) return null;
  const e = /\.[a-z0-9]+$/i.exec(path)?.[0].toLowerCase();
  return (e && apps.find((a) => a.opens.includes(e))) || null;
}
export const appByName = (name: string): AppInfo | null => apps.find((a) => a.name.toLowerCase() === name.trim().toLowerCase() || a.id === name) ?? null;
