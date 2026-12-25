// The Ready card (src/UpdateBanner.tsx ReadyCard): the box has a newer core bundle than the window runs. Nothing swaps
// by itself any more: the follow (src/coreFollow.ts) only has the loader fetch and check it, and the bottom-right card
// says what it brings (main's commit subjects between the core running now and the offer's, the same list as the
// Landed card: GET /api/v2/core/landed/<from>/<to>), with OK (swap in now) and Later (hidden until a newer version or
// the next app start). OK acknowledges what landed (vc.landedAck = the offer's commit), so no Landed card follows
// the swap. One card at a time: a Landed card (a core that arrived without his OK, e.g. an installer's own) never
// shows beside a pending Ready card: what landed joins the Ready card's list and is acknowledged (absorbLanded).
// The loader's safe-boot fallback is untouched. As state: app/titlebar's `ready`, acceptReady, laterReady,
// readyChanged, showReady (Later undone, for the install prompt too, and the box and the updater asked now).
// After OK the window reloads into the new core with the screen as it was (src/coreSwap.ts); once it shows, the card's
// place says "Updated · what it brought" in a thin toast for UPDATED_MS (phase "updated", the same state and event),
// then goes (showUpdated).
import { BUILT_IN } from "./pluginDrafts";
import type { CoreStep } from "./coreBundle";
import { updateActions, updateNow, type Recheck, type UpdateSummary } from "./updateState";
import { LANDED_ACK_KEY, LANDED_FALLBACK, dismissLanded, landedLines, landedNow, saveLandedAck, setLandedAbsorber } from "./landed";

export type ReadySummary = {
  shown: boolean;
  /** The bundle it would run (BUILT_IN: the installed app's own core). */
  version?: string;
  /** Its main commit (what OK acknowledges), or null when unknown. */
  commit?: string | null;
  what?: string[];
  /** ready: waiting for OK; switching: OK pressed, the loader is swapping; failed: the swap did not start (error);
   *  updated: the swap landed, the thin "Updated" line shows for a moment. */
  phase?: "ready" | "switching" | "failed" | "updated";
  error?: string;
  /** The changes it brings whose slow checks failed after they were accepted (their titles): main has them, a fix
   *  follows. The card says so in one line. */
  flagged?: string[];
};

// ---------------------------------------------------------------- the card as state (as src/landed.ts)

const KEY = "__vcReadyState";
type Slot = { now: ReadySummary; fns: Set<(s: ReadySummary) => void>; later: Set<string>; flags?: () => Promise<string[] | null> };
const slot = (): Slot => ((globalThis as Record<string, unknown>)[KEY] as Slot | undefined) ?? (((globalThis as Record<string, unknown>)[KEY] = { now: { shown: false }, fns: new Set(), later: new Set() }) as Slot);

export function publishReady(s: ReadySummary): void {
  const x = slot();
  if (JSON.stringify(x.now) === JSON.stringify(s)) return;
  x.now = s;
  for (const f of [...x.fns]) f(s);
  absorbLanded();
}

const FALLBACKS = new Set([LANDED_FALLBACK, LANDED_FALLBACK.replace("is live", "is ready")]);
/** One card at a time: while a Ready card is up, a Landed card's lines join its list (what landed first, then what
 *  the offer brings) and that landing is acknowledged, so the Landed card goes. Runs whenever either card changes. */
export function absorbLanded(): void {
  const r = readyNow();
  const l = landedNow();
  if (!r.shown || !l.shown) return;
  dismissLanded();
  publishReady({ ...r, what: mergeLines(l.what ?? [], r.what ?? []) });
}
/** What landed, then what the offer brings; the plain fallback lines only when there is nothing else. */
function mergeLines(landed: readonly string[], ready: readonly string[]): string[] {
  const real = [...new Set([...landed, ...ready])].filter((x) => !FALLBACKS.has(x));
  return real.length ? real : [...ready];
}
// A Landed card about to show while a Ready card is up joins it instead (src/landed.ts checkLanded asks first).
setLandedAbsorber((what) => {
  const r = readyNow();
  if (!r.shown) return false;
  publishReady({ ...r, what: mergeLines(what, r.what ?? []) });
  return true;
});
export const readyNow = (): ReadySummary => slot().now;
export function onReadyChanged(fn: (s: ReadySummary) => void): () => void {
  slot().fns.add(fn);
  return () => void slot().fns.delete(fn);
}
/** Tests: a fresh app start (nothing put off for Later). */
export function _resetReady(): void {
  slot().later.clear();
  publishReady({ shown: false });
}

/** Later: the card goes until the box offers another version, or the app starts again (kept in memory only). */
export function laterReady(): void {
  const v = readyNow().version;
  if (v) slot().later.add(v);
  publishReady({ shown: false });
}

/** What the install prompt has to say in showReady's note, or null when there is no app update. */
function appUpdateNote(r: Recheck | null): string | null {
  if (!r) return null;
  const u = r.update;
  if (u.state === "available") return u.silenced ? `v${u.version} waits, put off with Later` : `the install prompt is up: v${u.version}`;
  if (u.state === "downloading" || u.state === "installing") return "an app update is installing now";
  if (r.error) return `could not check for an app update: ${r.error}`;
  return u.state === "error" ? `the last app update failed: ${u.message}` : null;
}

/** Show what waits (app/titlebar showReady, Settings' "Check for update"): what Later put off is offered again, both
 *  the Ready card and the app update's install prompt. The box is asked now (`look`: src/coreFollow.ts lookForCore,
 *  which fetches and checks but never swaps) and so is the updater (`recheck`: src/UpdateBanner.tsx, which never
 *  installs). Never presses OK or Install. */
export async function showReady(
  look: () => Promise<{ step: CoreStep | { kind: "none"; why: string }; error?: string } | null>,
  recheck: () => Promise<Recheck | null> = async () => null,
): Promise<{ ready: ReadySummary; update: UpdateSummary; note: string }> {
  slot().later.clear();
  const [r, app] = await Promise.all([look().catch(() => null), recheck().catch(() => null)]);
  const now = readyNow();
  const appNote = appUpdateNote(app);
  const say = (core: string | null) => ({ ready: now, update: app?.update ?? updateNow(), note: [appNote, core].filter(Boolean).join("; ") });
  if (now.shown) return say(now.phase === "switching" ? "switching to it now" : `the card is up: ${now.version === BUILT_IN ? "the installed app's own interface" : `core ${now.version}`}`);
  if (!r) return say("could not ask the box");
  if (r.step.kind === "none") return say(`could not ask the box: ${r.step.why}${r.error ? ` (${r.error})` : ""}`);
  // "Up to date" is only true when the app update has nothing to say either.
  if (appNote) return say(null);
  return say(r.step.kind === "stay" ? `up to date (${r.step.why})` : "up to date");
}

/** Two main commits are the same one (either may be abbreviated, at least 7 characters). */
export function sameCommit(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return false;
  return x === y || (Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x)));
}

/** The card goes (unless OK is swapping right now; the "Updated" line goes by itself). */
function takeDown(): ReadySummary {
  const now = readyNow();
  if (now.shown && now.phase !== "switching" && now.phase !== "updated") publishReady({ shown: false });
  return readyNow();
}

export type ReadyDeps = {
  /** The core's main commit now, or null (it can't say). */
  running: () => Promise<string | null>;
  /** Main's commit subjects in from..to, or null (no box, an older box, a commit it doesn't have). */
  subjects: (from: string, to: string) => Promise<string[] | null>;
  /** The titles of those commits whose slow checks failed after acceptance (the box's flags), or null. */
  flagged?: (from: string, to: string) => Promise<string[] | null>;
};

/** After each look at the box's offer: show the card for a new bundle, keep it for the same one, take it down when the
 *  offer is what runs again: the same main revision as the running core, or (a box bundle) one whose commits the
 *  running core has all (the box's running..offer list is empty). Never throws. */
export async function offerReady(step: CoreStep | { kind: "none"; why: string }, bakedCommit: string | null, d: ReadyDeps): Promise<ReadySummary> {
  try {
    const now = readyNow();
    // No answer (the box out of reach: the laptop asleep or offline, no box, no loader) says nothing about the offer:
    // the card stays as it is. Only the box's own answer ("stay": what runs is what it offers) takes it down.
    if (step.kind === "none") return now;
    if (step.kind !== "install" && step.kind !== "baked") return takeDown();
    const version = step.kind === "install" ? step.offer.version : BUILT_IN;
    const commit = step.kind === "install" ? step.offer.commit : bakedCommit;
    if (slot().later.has(version)) return readyNow();
    const running = await d.running().catch(() => null);
    // The card is "offered core vs running core": an offer of the main revision that runs already brings nothing.
    if (running && commit && sameCommit(running, commit)) return takeDown();
    if (now.shown && now.version === version) return now;
    const subjects = running && commit ? await d.subjects(running, commit).catch(() => null) : null;
    // A box bundle whose commits are all in the running core already (running..offer is empty): nothing to land.
    // (A switch back to the installed app's own core may be older on purpose: that one is still offered.)
    if (step.kind === "install" && subjects && !subjects.length) return takeDown();
    const what = subjects && subjects.length ? landedLines(subjects) : step.kind === "baked" ? ["Back to the installed app's own interface."] : [LANDED_FALLBACK.replace("is live", "is ready")];
    const ask = running && commit && d.flagged ? () => d.flagged!(running, commit) : null;
    slot().flags = ask ?? undefined;
    const flagged = ask ? await ask().catch(() => null) : null;
    publishReady({ shown: true, version, commit: commit ?? null, what, phase: "ready", ...(flagged?.length ? { flagged } : {}) });
    // OK's picture of the screen is drawn at once then: what it needs (the fonts) is fetched now, while the card waits.
    void import("./coreSwap").then((m) => m.warmSwapPicture()).catch(() => {});
  } catch (e) {
    console.warn("[ready] could not check:", e);
  }
  return readyNow();
}

/** The box flagged a change (core.flag): the card up asks again which of its changes are flagged. Never throws. */
export async function refreshReadyFlags(): Promise<ReadySummary> {
  const ask = slot().flags;
  const r = readyNow();
  if (!ask || !r.shown || r.phase === "updated") return r;
  const flagged = await ask().catch(() => null);
  const now = readyNow();
  if (!flagged || now.version !== r.version || !now.shown) return now;
  const { flagged: _old, ...rest } = now;
  publishReady(flagged.length ? { ...rest, flagged } : rest);
  return readyNow();
}

const store = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

/** How long OK may say "Switching…" before the card says the swap did not happen. */
export const SWITCH_TIMEOUT_MS = 30_000;

/** OK: swap in now. `swap` runs the loader (src/coreFollow.ts followCoreOnce with swap); on success the window
 *  reloads. What landed is acknowledged first, so the new page shows no Landed card; a swap that did not start puts the
 *  old acknowledgement back and the card says why. Storage is optional: a full localStorage (QuotaExceededError) only
 *  loses the acknowledgement, the swap still runs. A swap that neither reloads nor answers within SWITCH_TIMEOUT_MS
 *  leaves "Switching…" for "failed" with the reason. */
export async function acceptReady(swap: () => Promise<{ did: string; error?: string }>, timeoutMs = SWITCH_TIMEOUT_MS): Promise<ReadySummary> {
  const r = readyNow();
  if (!r.shown || r.phase === "switching" || r.phase === "updated") return r;
  okAt = wallNow();
  saveUpdated({ version: r.version ?? null, commit: r.commit ?? null, line: oneLine(r.what ?? []), at: Date.now() });
  publishReady({ ...r, phase: "switching", error: undefined });
  let prevAck: string | null = null;
  try {
    prevAck = store()?.getItem(LANDED_ACK_KEY) ?? null;
  } catch {
    prevAck = null;
  }
  if (r.commit) saveLandedAck(r.commit);
  let res: { did: string; error?: string };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    res = await Promise.race([
      swap(),
      new Promise<{ did: string; error: string }>((ok) => {
        timer = setTimeout(() => ok({ did: "failed", error: `the switch did not finish within ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
      }),
    ]);
  } catch (e) {
    res = { did: "failed", error: String((e as Error)?.message ?? e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (res.did === "swapped") return readyNow();
  saveUpdated(null);
  okAt = null;
  saveLandedAck(prevAck);
  // Nothing to swap to any more (the box switched back meanwhile): the card goes.
  if (res.did === "nothing") publishReady({ shown: false });
  else publishReady({ ...r, phase: "failed", error: res.error ?? "the loader did not take it" });
  return readyNow();
}

/** OK on the Ready card (the card, or app/titlebar acceptReady): the loader swaps in the box's core now. */
export const pressReadyOk = () => acceptReady(async () => (await import("./coreFollow")).acceptCoreNow());

/** "Show update card" (app/titlebar showReady, Settings' Check for update): Later undone, the box and the updater asked now. */
export const pressShowReady = () => showReady(async () => (await import("./coreFollow")).lookForCore(), async () => (await updateActions()?.recheck?.()) ?? null);

// ---------------------------------------------------------------- after OK: "Updated", for a moment

/** How long the "Updated" toast is up: it fades in and out over UPDATED_FADE_MS and is fully shown ~2 s between. */
export const UPDATED_FADE_MS = 250;
export const UPDATED_MS = 2_000 + 2 * UPDATED_FADE_MS;
/** The main window's sessionStorage (it survives the swap's load): what OK was pressed for. */
export const UPDATED_KEY = "vc.coreUpdated";
type UpdatedNote = { version: string | null; commit: string | null; line: string; at: number };

let okAt: number | null = null;
/** The wall clock from the page's own timer (not Date.now, which a test clock may move): OK and the restored screen are
 *  in two pages, so the span between them is measured on it. */
export const wallNow = (): number => (typeof performance !== "undefined" && performance.timeOrigin ? performance.timeOrigin + performance.now() : Date.now());
/** When OK was last pressed in this page (OK to the restored screen is measured from it), or null. */
export const okPressedAt = (): number | null => okAt;

/** The card's list as one line: its first entry, and how many more. */
export function oneLine(what: readonly string[]): string {
  const real = what.filter((x) => !FALLBACKS.has(x));
  if (!real.length) return "";
  return real.length > 1 ? `${real[0]} (+${real.length - 1} more)` : real[0]!;
}

function saveUpdated(n: UpdatedNote | null): void {
  try {
    const s = globalThis.sessionStorage;
    if (n) s?.setItem(UPDATED_KEY, JSON.stringify(n));
    else s?.removeItem(UPDATED_KEY);
  } catch {
    /* no storage: no "Updated" line after the load */
  }
}
function takeUpdated(now: number): UpdatedNote | null {
  let n: UpdatedNote | null = null;
  try {
    const raw = globalThis.sessionStorage?.getItem(UPDATED_KEY) ?? null;
    n = raw ? (JSON.parse(raw) as UpdatedNote) : null;
  } catch {
    n = null;
  }
  saveUpdated(null);
  return n && typeof n.at === "number" && Math.abs(now - n.at) <= 3 * 60_000 ? n : null;
}

/** After the swap's load (src/coreSwap.ts restoreAfterSwap, once the screen shows): when the loader runs what OK was
 *  pressed for, the card's place says "Updated" and what it brought, for UPDATED_MS. `running`: the loader's version
 *  now (null: it can't say, and nothing is claimed). Returns whether it showed. */
export async function showUpdated(running: () => Promise<string | null> = loaderRuns, ms = UPDATED_MS, now = Date.now()): Promise<boolean> {
  const n = takeUpdated(now);
  if (!n || !n.version) return false;
  const v = await running().catch(() => null);
  if (v !== n.version) return false;
  // A newer offer's card that came up meanwhile stays: it is what needs him.
  if (readyNow().shown) return false;
  const shown: ReadySummary = { shown: true, phase: "updated", version: n.version, commit: n.commit, what: n.line ? [n.line] : [] };
  publishReady(shown);
  setTimeout(() => {
    if (readyNow().phase === "updated") publishReady({ shown: false });
  }, ms);
  return true;
}
const loaderRuns = async (): Promise<string | null> => {
  const s = await (await import("./coreFollow")).coreStatus();
  return s ? s.active : null;
};
