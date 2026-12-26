// The theme and the look the window's first frame is painted in, before the box's settings arrive (src/settings.ts). index.html has
// the same lookup inline (it runs before any module): keep the two in step.
//
// Kept twice: in sessionStorage (its own quota, and it survives the reload of a core swap, src/coreSwap.ts) and in
// localStorage (it survives a restart). A full localStorage (the box-log replica once filled it) used to lose the
// copy, and a light-theme window then painted its first frame dark: the flash on every core swap.
import { LOOKS, THEMES } from "./settingsRecords";

export type Theme = (typeof THEMES)[number];
export const isTheme = (t: unknown): t is Theme => (THEMES as readonly unknown[]).includes(t);
/** sessionStorage key; index.html reads it by name. */
export const THEME_SESSION = "vc.theme";
/** localStorage key (the setting's old home); index.html reads it by name. */
export const THEME_LOCAL = "vault_chat_theme";

export type Look = (typeof LOOKS)[number];
export const isLook = (l: unknown): l is Look => (LOOKS as readonly unknown[]).includes(l);
/** The look's two copies, as the theme's; index.html reads both by name. */
export const LOOK_SESSION = "vc.look";
export const LOOK_LOCAL = "vault_chat_look";

/** This window's own copy, else the laptop's, else `none`. Never throws. */
function first<T>(session: string, local: string, is: (v: unknown) => v is T, none: T): T {
  try {
    const s = globalThis.sessionStorage?.getItem(session);
    if (is(s)) return s;
  } catch {
    /* no session storage */
  }
  try {
    const l = globalThis.localStorage?.getItem(local);
    if (is(l)) return l;
  } catch {
    /* no local storage */
  }
  return none;
}
/** Both copies; either may be full (the session copy carries a swap). Never throws. */
function keep(session: string, local: string, v: string): void {
  try {
    globalThis.sessionStorage?.setItem(session, v);
  } catch {
    /* full or absent */
  }
  try {
    globalThis.localStorage?.setItem(local, v);
  } catch {
    /* full or absent */
  }
}

/** The theme to paint first, else graphite; the look, else classic. */
export const firstPaintTheme = (): Theme => first(THEME_SESSION, THEME_LOCAL, isTheme, "graphite");
export const firstPaintLook = (): Look => first(LOOK_SESSION, LOOK_LOCAL, isLook, "classic");
/** Keep them for the next first frame. */
export const keepTheme = (t: Theme): void => keep(THEME_SESSION, THEME_LOCAL, t);
export const keepLook = (l: Look): void => keep(LOOK_SESSION, LOOK_LOCAL, l);

/** `<html data-look="soft">`, or no attribute at all: Classic is the app with nothing added. */
export function showLook(l: Look, root: HTMLElement = document.documentElement): void {
  if (l === "soft") root.dataset.look = l;
  else delete root.dataset.look;
}
