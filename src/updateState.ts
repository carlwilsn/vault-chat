// The update banner as state (Native agency: it was screen-only; LaptopBuild read versions, not the banner). The
// banner (src/UpdateBanner.tsx) publishes where it stands and hands over its own actions; app/titlebar offers them:
// `update` to read, installUpdate / dismissUpdate to act, `updateChanged` to watch. (The app checks by itself; "Check for
// update", src/coreReady.ts showReady, undoes Later and checks now.)
export type UpdateSummary = { state: "idle" | "available" | "downloading" | "installing" | "error"; version?: string; /** Later was pressed for this version: it waits, the prompt is hidden. */ silenced?: true; notes?: string; downloaded?: number; total?: number | null; message?: string };
/** What a check now found; error: the updater could not be asked (what was waiting still waits). */
export type Recheck = { update: UpdateSummary; error?: string };
type Actions = { install: () => Promise<void> | void; dismiss: () => void; /** Later undone and the updater asked now; never installs. */ recheck?: () => Promise<Recheck> };

const KEY = "__vcUpdateState";
type Slot = { now: UpdateSummary; actions: Actions | null; fns: Set<(s: UpdateSummary) => void> };
function slot(): Slot {
  const g = globalThis as Record<string, unknown>;
  return ((g[KEY] as Slot | undefined) ??= { now: { state: "idle" }, actions: null, fns: new Set() });
}

export function publishUpdate(s: UpdateSummary, actions: Actions): void {
  const x = slot();
  const changed = JSON.stringify(x.now) !== JSON.stringify(s);
  x.now = s;
  x.actions = actions;
  if (changed) for (const f of [...x.fns]) f(s);
}
export const updateNow = (): UpdateSummary => slot().now;
export const updateActions = (): Actions | null => slot().actions;
export function onUpdateChanged(fn: (s: UpdateSummary) => void): () => void {
  slot().fns.add(fn);
  return () => void slot().fns.delete(fn);
}

// ---------------------------------------------------------------- Later: one version, quiet for a day

/** On this laptop, in localStorage, so it outlives the reloads interface updates make. */
export const SILENCED_KEY = "vc.updateSilenced";
export const SILENCE_MS = 24 * 60 * 60 * 1000;
type Silenced = { version: string; at: number };
// Only when storage would not take it: Later then holds until the page reloads.
let unsaved: Silenced | null = null;

export function silenceUpdate(version: string): void {
  const s: Silenced = { version, at: Date.now() };
  try {
    localStorage.setItem(SILENCED_KEY, JSON.stringify(s));
    unsaved = null;
  } catch {
    unsaved = s;
  }
}
/** Later undone, whatever version it was for. */
export function unsilenceUpdate(): void {
  unsaved = null;
  try {
    localStorage.removeItem(SILENCED_KEY);
  } catch {
    /* no storage: nothing was saved */
  }
}
/** Later was pressed for exactly this version less than a day ago. Missing or broken storage: no. */
export function updateSilenced(version: string): boolean {
  try {
    const s = unsaved ?? (JSON.parse(localStorage.getItem(SILENCED_KEY) ?? "null") as Silenced | null);
    // abs: a clock set back must not keep it quiet for longer than a day.
    return s?.version === version && typeof s.at === "number" && Math.abs(Date.now() - s.at) < SILENCE_MS;
  } catch {
    return false;
  }
}
