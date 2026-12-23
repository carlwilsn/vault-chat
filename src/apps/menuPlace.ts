// Where the app menu stands. The app has one place; the mockup offers all five (preview/scenarios/disk.ts).
import { useSyncExternalStore } from "react";

export const MENU_PLACES = { corner: "Button, bottom left", shelf: "Shelf under the files", tabs: "Files and Apps tabs", strip: "Strip of icons", titlebar: "Button in the title bar" } as const;
export type MenuPlace = keyof typeof MENU_PLACES;
let now: MenuPlace = (() => { try { const v = localStorage.getItem("vc-app-menu") as MenuPlace; return v in MENU_PLACES ? v : "corner"; } catch { return "corner"; } })();
const fns = new Set<() => void>();
export const menuPlace = () => now;
export function setMenuPlace(p: MenuPlace): void {
  now = p;
  try { localStorage.setItem("vc-app-menu", p); } catch { /* none */ }
  for (const f of fns) f();
}
export const useMenuPlace = () => useSyncExternalStore((f) => (fns.add(f), () => void fns.delete(f)), menuPlace, menuPlace);
