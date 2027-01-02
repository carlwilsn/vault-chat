// The screen across "Install & restart" (src/UpdateBanner.tsx): an install ends the app's process, and with it the
// sessionStorage an interface swap keeps the screen in (src/coreSwap.ts). So just before the installer runs, the same
// record goes into IndexedDB, written through to the disk, with where the window was; the next launch puts the window
// back before it shows and the screen back under the splash (Carl 01-01: after v0.10.27 the window was no longer
// maximized, and the panels, widths and view / edit were the defaults).
// Main window only. Small on purpose: every launch runs takeRestart.
import type { SwapState } from "./coreSwap";

export type WindowPlace = { maximized: boolean; x: number; y: number; width: number; height: number };
export type RestartRecord = { at: number; screen: SwapState; window: WindowPlace | null };

/** An installer's run and the new start take under a minute; a record older than this is a later launch's: a fresh start. */
export const RESTART_MAX_MS = 15 * 60_000;
/** Keeping the screen never holds an install up longer than this, nor looking for a record the launch. */
const KEEP_MAX_MS = 5000;
const LOOK_MAX_MS = 1000;
/** The splash stays over a screen being put back for at most this. */
const COVER_MAX_MS = 6000;

const DB = "vc-restart";
function db<T>(use: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((done, fail) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => void open.result.createObjectStore("s");
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const d = open.result;
      // strict: "complete" means it is on the disk. The installer ends this process the moment after.
      const tx = d.transaction("s", "readwrite", { durability: "strict" });
      const r = use(tx.objectStore("s"));
      tx.oncomplete = () => (d.close(), done(r.result));
      tx.onerror = tx.onabort = () => (d.close(), fail(tx.error));
    };
  });
}
const within = <T>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

async function windowNow(): Promise<WindowPlace | null> {
  try {
    const w = (await import("@tauri-apps/api/window")).getCurrentWindow();
    const [maximized, minimized, at, size] = await Promise.all([w.isMaximized(), w.isMinimized(), w.outerPosition(), w.innerSize()]);
    return minimized ? null : { maximized, x: at.x, y: at.y, width: size.width, height: size.height };
  } catch {
    return null;
  }
}

/** Just before the installer runs: keep the window and the screen. Never throws, never holds the install up. */
export async function keepForRestart(): Promise<boolean> {
  if (Date.now() > 0) return false; // LAB ONLY: nothing is kept, as today
  try {
    const keep = async () => {
      const [window, screen] = await Promise.all([windowNow(), import("./coreSwap").then((m) => m.restartState())]);
      const rec: RestartRecord = { at: Date.now(), screen, window };
      await db((s) => s.put(rec, "restart"));
      return true;
    };
    return (await within(keep(), KEEP_MAX_MS)) ?? false;
  } catch (e) {
    console.warn("[restart] the screen was not kept:", e);
    return false;
  }
}

/** The window where it was, on a monitor that is still there. */
export async function placeWindow(p: WindowPlace): Promise<void> {
  const { getCurrentWindow, availableMonitors, currentMonitor, PhysicalPosition, PhysicalSize } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  // The window's middle: a maximized one reaches a few pixels past its monitor's edges.
  const cx = p.x + p.width / 2, cy = p.y + p.height / 2;
  const on = (await availableMonitors()).find((m) => cx >= m.position.x && cx < m.position.x + m.size.width && cy >= m.position.y && cy < m.position.y + m.size.height);
  if (p.maximized) {
    const now = await currentMonitor();
    if (on && now && (on.position.x !== now.position.x || on.position.y !== now.position.y)) await w.setPosition(new PhysicalPosition(on.position.x + 60, on.position.y + 60));
    await w.maximize();
    return;
  }
  if (!on) return;
  // (An installed app from before 2027-01 may not let the page set the size: its place alone, then.)
  await w.setSize(new PhysicalSize(p.width, p.height)).catch(() => {});
  await w.setPosition(new PhysicalPosition(p.x, p.y));
}

export type Restarting = {
  /** The window is where it was (or there is nothing to put back): it may show. */
  placed: Promise<unknown>;
  /** The screen is back: the splash may go. */
  restored: Promise<unknown>;
};

/** At launch: when an install just ended the last run, put its window and screen back, once. */
export function takeRestart(): Restarting {
  const record = (async (): Promise<RestartRecord | null> => {
    const rec = (await within(db((s) => s.get("restart") as IDBRequest<RestartRecord | undefined>), LOOK_MAX_MS)) ?? null;
    if (!rec) return null;
    await db((s) => s.delete("restart"));
    return Math.abs(Date.now() - rec.at) <= RESTART_MAX_MS && rec.screen ? rec : null;
  })().catch(() => null);
  const placed = record.then((r) => (r?.window ? within(placeWindow(r.window), LOOK_MAX_MS) : null)).catch((e) => console.warn("[restart] the window was not put back:", e));
  const restored = placed.then(async () => {
    const r = await record;
    if (r) await within(import("./coreSwap").then((m) => m.restoreAfterSwap(r.screen)), COVER_MAX_MS);
  }).catch((e) => console.warn("[restart] the screen was not put back:", e));
  return { placed, restored };
}
