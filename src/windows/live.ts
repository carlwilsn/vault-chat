// A window tile's life: the picture runs while the tile is on screen, its window is open and not minimized and the box
// is reached; else nothing runs and the tile says why. It looks again by itself, and starts anew when the window's
// size or its view's place changes (the last picture stays until the new one is here).
import { useStore } from "../store";
import { findWindow, type WindowRef } from "./address";
import { showWindow } from "./feed";
import { watchWindows, windowIcon, windowsNow } from "./list";
import type { OpenWindow } from "./lister";

export type Seen = { title: string; icon?: string; /** Said in place of the picture. */ line: string | null };
type Now = { title: string; program: string; live: boolean; w: number; h: number; fps: number; says?: string };

const shown = new Set<() => Now>();
const fns = new Set<() => void>();
export const windowsShown = () => [...shown].map((f) => f());
export const onWindowsShown = (fn: () => void) => (fns.add(fn), () => void fns.delete(fn));
const tell = () => [...fns].forEach((f) => f());

const SETTLE_MS = 400;
const AGAIN_MS = 3_000;
const AWAY = "Offline.";

export function followWindow(canvas: HTMLCanvasElement, ref: WindowRef, say: (s: Seen) => void): () => void {
  let id = ref.id;
  let win: OpenWindow | null = null;
  let line: string | null = null;
  let unwatch: (() => void) | null = null;
  let halt: (() => void) | null = null;
  let running = ""; // the window and size the picture is of (or is about to be: settling)
  let timer: ReturnType<typeof setTimeout> | undefined;
  let live = false;
  let fails = 0;
  let drawn: number[] = [];
  let known = ""; // the program's own name
  const name = () => known || ref.title;

  const set = (l: string | null) => {
    line = l;
    say({ title: win?.title ?? ref.title, icon: windowIcon(ref.program), line });
    tell();
  };
  const stop = () => {
    clearTimeout(timer);
    halt?.();
    halt = null;
    running = "";
    live = false;
    fails = 0;
  };
  const start = (w: OpenWindow) => {
    halt?.();
    halt = showWindow(canvas, w, ref.whole, {
      first: () => ((live = true), (fails = 0), set(null)),
      frame: () => ((drawn = drawn.filter((t) => t > performance.now() - 1000)), drawn.push(performance.now())),
      end: (e) => {
        halt = null;
        live = false;
        console.warn("[windows] the picture ended:", e.said);
        // (Once can be a window just closing or changing: the list says so in a moment.)
        fails++;
        if (e.absent) set("Showing a window needs ffmpeg on this laptop.");
        else if (fails > 1) set(`${name()} can’t be shown.`);
        timer = setTimeout(() => ((running = ""), look()), AGAIN_MS);
      },
    });
  };
  const look = () => {
    const open = windowsNow();
    if (!unwatch || !open) return;
    win = findWindow(open, ref, id);
    known = win?.name || known || (open.find((w) => w.program === ref.program)?.name ?? "");
    if (!win || win.minimized) return stop(), set(win ? `${name()} is minimized.` : `${name()} is closed.`);
    id = win.id;
    const key = [win.id, win.w, win.h, ref.whole ? "" : win.view].join();
    if (key !== running) {
      const w = win, first = !running;
      clearTimeout(timer);
      running = key;
      if (first) start(w);
      else timer = setTimeout(() => start(w), SETTLE_MS);
    }
    set(fails ? line : null);
  };
  /** On or off, by whether the app is on screen and the box is reached. */
  const turn = () => {
    const away = useStore.getState().boxChat?.reachable === false;
    const on = document.visibilityState !== "hidden" && !away;
    if (on && !unwatch) {
      unwatch = watchWindows(look);
      look();
    } else if (!on && unwatch) {
      unwatch();
      unwatch = null;
      stop();
    }
    if (away && line !== AWAY) set(AWAY);
  };
  const now = (): Now => ({ title: win?.title ?? ref.title, program: ref.program, live, w: canvas.width, h: canvas.height, fps: drawn.filter((t) => t > performance.now() - 1000).length, ...(line ? { says: line } : {}) });
  shown.add(now);
  document.addEventListener("visibilitychange", turn);
  const offStore = useStore.subscribe((s, p) => s.boxChat !== p.boxChat && turn());
  set(null);
  turn();
  return () => {
    shown.delete(now);
    document.removeEventListener("visibilitychange", turn);
    offStore();
    unwatch?.();
    unwatch = null;
    stop();
    tell();
  };
}
