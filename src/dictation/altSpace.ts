// Alt+Space on Windows: it never comes to the page (the window's own menu takes it, seen in the real app on 2026-12-31),
// so the native shell claims it while the window is in use and says so (src-tauri/src/alt_space.rs). Elsewhere the page
// gets it as any key.
import { emit, listen } from "@tauri-apps/api/event";
import { windowNo } from "../windowKind";

const WINDOWS = typeof navigator !== "undefined" && /Windows NT/.test(navigator.userAgent);
/** ready; waiting: not claimed yet; why it could not be claimed (another program has it); null: no answer, an app from before this. */
let said: string | null = WINDOWS ? null : "ready";
const watchers = new Set<() => void>();

export const altSpaceReady = (): boolean => said === "ready";
/** For the agent: app/dictation's holdToTalk.key. */
export const altSpaceState = (): string =>
  said === "ready"
    ? "ready"
    : said === null
      ? "no answer from the native app (one from before Alt+Space): until it updates, Win+Alt dictates"
      : said === "waiting"
        ? "the native app has not claimed Alt+Space yet (it does when a vault-chat window is in use): until then, Win+Alt dictates"
        : `taken by another program (${said}): meanwhile Win+Alt dictates`;
export function watchAltSpace(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

/** `pressed`: Alt+Space, in this window. */
export function hearAltSpace(pressed: () => void): () => void {
  if (!WINDOWS) return () => {};
  const mine = windowNo > 1 ? `win-${windowNo}` : "main";
  const offs = [
    listen<string>("alt-space", (e) => e.payload === mine && pressed()),
    listen<string>("alt-space-key", (e) => {
      said = e.payload;
      watchers.forEach((f) => f());
    }),
  ];
  void Promise.all(offs).then(() => emit("alt-space-ask")).catch(() => {});
  return () => offs.forEach((off) => void off.then((f) => f()).catch(() => {}));
}
