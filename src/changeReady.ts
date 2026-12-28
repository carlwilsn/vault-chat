// What keeps a landed change safe in this app's windows (src/changeFlow.ts; records and rules in src/pluginDrafts.ts).
// There is no Try step: a change lands when the one gate passes it (a keep record) and runs here from the record. Not a
// plugin itself, so a change can never break what undoes it.
//
// - After a keep, the kept copy is watched for KEEP_WATCH_MS: when it throws, fails to load or makes typing slow (within
//   KEEP_TYPING_MS of the keep), it switches back by itself (a switch record by "auto" naming the kept version, so two
//   windows switch once); the chat says why (server/changeNotices.ts autoUndone). Nothing listens to typing unless a
//   keep is under watch.
// - Switch back is the undo: a record (another switch redoes it).
// - After a core swap (src/coreFollow.ts) the window says plainly what runs now.
// - app/changes (PluginRead / PluginAct): what happened last, and switchBack.
import { useStore } from "./store";
import { postPluginChange, supervisorChangesNow } from "./pluginSupervisorApp";
import { APP_PLUGINS } from "./appPlugins";
import { isMigrationId } from "./migrations";
import { CORE_NAME, CORE_PART } from "./coreBundle";
import { UNDO_CHORD, plainWhy } from "./changeFlow";
import { BUILT_IN, KEEP_SETTLE_MS, KEEP_SLOW_KEYS, KEEP_TYPING_MS, KEEP_WATCH_MS, landing, slowAfterKeep, watchedKeep, type ChangeRecord } from "./pluginDrafts";

export const CHANGES_PLUGIN = { id: "app/changes", name: "Changes" } as const;

/** A plugin's change records (the supervisor's). */
export function changesOf(plugin: string): readonly ChangeRecord[] {
  return supervisorChangesNow(plugin);
}

/** After a switch of the core: the loader runs what is in effect now (src/coreFollow.ts); tests replace it. */
type CoreActs = { followNow: () => Promise<unknown> };
let coreActs: CoreActs = { followNow: async () => (await import("./coreFollow")).followCoreNow() };
/** Tests: the loader's side. */
export function _setCoreActs(a: CoreActs): void {
  coreActs = a;
}
const coreFollowNow = (plugin: string) => {
  if (plugin === CORE_PART) void coreActs.followNow().catch((e) => console.warn("[core] follow failed:", e));
};

// ---------------------------------------------------------------- what happened last (app/changes' `last`)

export type Outcome = { plugin: string; name: string; text: string; ok: boolean; at: number; /** the auto-revert record it tells of */ seq?: number };
let outcome: Outcome | null = null;
function say(o: Outcome | null): void {
  outcome = o;
}
export const clearOutcome = () => {
  if (outcome?.seq) markSeen(outcome.seq);
  say(null);
};
export const lastOutcome = () => outcome;

const appName = (id: string) => APP_PLUGINS.find((p) => p.id === id)?.name ?? id.replace(/^app\//, "");
const nameOf = (plugin: string) => (plugin === CORE_PART ? CORE_NAME : plugin.startsWith("app/") ? appName(plugin) : isMigrationId(plugin) ? `Data: ${plugin.slice(8)}` : plugin.split("/").pop() ?? plugin);

// ---------------------------------------------------------------- the undo

/** A word on a change: the box's route. */
const post = (body: Parameters<typeof postPluginChange>[0]): Promise<{ ok: boolean; text: string }> => postPluginChange(body);

/** Switch back: the copy the last keep replaced runs again (a record; undo is another switch). */
export async function switchBack(plugin: string, by = "carl"): Promise<{ ok: boolean; text: string }> {
  const r = await post({ plugin, change: "switch", by });
  if (r.ok) coreFollowNow(plugin);
  say({ plugin, name: nameOf(plugin), text: r.ok ? r.text : `Not switched: ${r.text}`, ok: r.ok, at: Date.now() });
  return r;
}

/** Whether the plugin has a kept change Switch back can undo (the newest keep/switch record). */
export function canSwitchBack(plugin: string): boolean {
  const l = landing(changesOf(plugin));
  return !!l && (l.from ?? BUILT_IN) !== l.version;
}

// ---------------------------------------------------------------- after a keep: switching back by itself

/** Every part that can have a kept change here: the core. */
const slotIds = (): string[] => [CORE_PART];
/** Every plugin a change can apply to here: the dead-man's switch watches them. */
export const changeablePlugins = (): string[] => [...new Set(slotIds())];

/** The core this window runs (the native loader's active bundle) and since when. A core the gate kept on the box runs
 *  here only after Carl's OK on the Ready card swaps it in (src/coreFollow.ts): until then this window runs another
 *  core, so nothing here may judge the kept one or switch it back (a laptop waking from sleep with the old core open
 *  once undid a kept core that never ran). Null until the loader answers, and in a browser (no loader). */
let coreHere: { version: string; since: number } | null = null;
export function setCoreHere(v: { version: string; since: number } | null): void {
  coreHere = v;
}
/** Ask the loader once which core this window runs (src/changeSafety.ts startChangeSafety). */
export async function learnCoreHere(since = Date.now()): Promise<void> {
  const s = await (await import("./coreFollow")).coreStatus().catch(() => null);
  if (s?.active) coreHere = { version: s.active, since };
}
/** The cores that came through a whole dead-man's watch on this laptop (src/changeSafety.ts appliedUnderWatch), kept
 *  across reloads and launches. A reload of a proven core is not a new change: watching it again for ten minutes undid,
 *  on 2026-11-28, a core that had run for five hours, because an unrelated page froze after a reload. The loader's
 *  own "proven" (it said ready once) is not enough: a core can say ready and still hang a minute later. */
const PROVEN_KEY = "vc.coreProvenHere";
const PROVEN_MAX = 20;
let provenHere: string[] | null = null;
function provenList(): string[] {
  if (provenHere) return provenHere;
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(PROVEN_KEY) ?? "[]");
    provenHere = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    provenHere = [];
  }
  return provenHere;
}
export function coreProvenHere(version: string): boolean {
  return provenList().includes(version);
}
export function markCoreProvenHere(version: string): void {
  const l = provenList();
  if (l.includes(version)) return;
  l.push(version);
  if (l.length > PROVEN_MAX) l.splice(0, l.length - PROVEN_MAX);
  try {
    globalThis.localStorage?.setItem(PROVEN_KEY, JSON.stringify(l));
  } catch {
    /* no storage: proven for this window only */
  }
}
/** Tests: forget the proven cores (memory and storage). */
export function _resetCoreProven(): void {
  provenHere = null;
  try {
    globalThis.localStorage?.removeItem(PROVEN_KEY);
  } catch {
    /* none */
  }
}
/** When this window began running `version` of `plugin`, kept at `at`: a part other than the core runs from the record at
 *  once (the keep), the core from the later of the keep and this window's start, and a core this window does not run never (null). */
export function runsSince(plugin: string, version: string, at: number): number | null {
  if (plugin !== CORE_PART) return at;
  return coreHere?.version === version ? Math.max(at, coreHere.since) : null;
}

/** The keeps under watch now (src/pluginDrafts.ts watchedKeep): plugin, kept version, when the watch ends. */
export function keepsUnderWatch(now = Date.now()): { plugin: string; version: string; until: number }[] {
  const out: { plugin: string; version: string; until: number }[] = [];
  for (const plugin of slotIds()) {
    const k = watchedKeep(changesOf(plugin), now);
    const from = k ? runsSince(plugin, k.version, k.at) : null;
    if (k && from !== null) out.push({ plugin, version: k.version, until: from + KEEP_WATCH_MS });
  }
  return out;
}

const revertDone = new Set<string>();
/**
 * A kept copy failed (threw, did not load, slowed typing) while its keep is under watch: switch back by itself, a record
 * by "auto" with why, and say it. `version`: the copy that failed (null: whichever is kept). Whether it switched.
 */
export function autoRevert(plugin: string, version: string | null, why: string): boolean {
  const k = watchedKeep(changesOf(plugin), Date.now());
  if (!k || (version !== null && k.version !== version)) return false;
  const key = `${plugin}\u0000${k.seq}`;
  if (revertDone.has(key)) return true;
  revertDone.add(key);
  const short = why.split("\n")[0]!.slice(0, 200);
  say({ plugin, name: nameOf(plugin), text: `Switched back by itself: ${short}`, ok: false, at: Date.now() });
  void post({ plugin, change: "switch", version: k.version, by: "auto", reason: short }).then((r) => {
    if (r.ok) coreFollowNow(plugin);
    // Another window switched it first ("already switched"): the same outcome.
    if (!r.ok && !/already switched/.test(r.text)) {
      // Plain words for Carl (no versions); the details go to the log. Never a red developer alert.
      console.warn(`[changes] ${plugin}: wanted to switch back by itself (${short}) but the box said: ${r.text}`);
      return say({ plugin, name: nameOf(plugin), text: `Couldn't undo it by itself (${plainWhy(short)}). ${UNDO_CHORD} undoes it.`, ok: false, at: Date.now() });
    }
    // The record this tells of: dismissing it here dismisses it in every window.
    const rec = changesOf(plugin).filter((c) => c.change === "switch" && c.by === "auto" && c.seq > k.seq).pop();
    if (rec && outcome?.plugin === plugin && !outcome.seq) say({ ...outcome, seq: rec.seq });
  });
  return true;
}

const SEEN_KEY = "vc.changeSeen:";
const seenVault = () => useStore.getState().vaultPath;
const seenSeq = (): number => {
  try {
    const v = seenVault();
    return Number(v ? globalThis.localStorage?.getItem(SEEN_KEY + v) : 0) || 0;
  } catch {
    return 0;
  }
};
function markSeen(seq: number): void {
  try {
    const v = seenVault();
    if (v && seq > seenSeq()) globalThis.localStorage?.setItem(SEEN_KEY + v, String(seq));
  } catch {
    /* no storage: it shows again next start */
  }
}

/** A switch back by itself this window did not see happen (another window, before a restart): `last` says it. */
export function noticeAutoSwitch(now = Date.now()): void {
  if (outcome) return;
  const seen = seenSeq();
  let best: { plugin: string; seq: number; reason: string | null; at: number } | null = null;
  for (const plugin of changeablePlugins())
    for (const c of changesOf(plugin))
      if (c.change === "switch" && c.by === "auto" && c.seq > seen && now - c.at <= KEEP_WATCH_MS && (!best || c.seq > best.seq)) best = { plugin, seq: c.seq, reason: c.reason, at: c.at };
  if (best) say({ plugin: best.plugin, name: nameOf(best.plugin), text: `Switched back by itself${best.reason ? `: ${best.reason}` : ""}`, ok: false, at: best.at, seq: best.seq });
}

// ---------------------------------------------------------------- typing while a keep is watched

/** Keystrokes per box (its data-perf-target: "composer", "ctrl-k"), and the medians before this core (undefined: not
 *  known yet, nothing is judged; a box missing in it: never measured here). */
type TypingWatch = { off: () => void; samples: Map<string, number[]>; until: number; layout: string; before?: Record<string, number> };
let typing: TypingWatch | null = null;

declare const __APP_REVISION__: string;
/** How fast typing was here before this core: the medians of the last other one Carl typed enough in (server/perfLog.ts typingBefore). */
let typingBefore = async (): Promise<Record<string, number>> => {
  const { boxGet, boxLinkFor } = await import("./boxChat");
  const link = await boxLinkFor(useStore.getState().vaultPath);
  const r = link ? await boxGet(link, `/api/v1/laptop-perf?before=${typeof __APP_REVISION__ === "string" ? __APP_REVISION__ : ""}`) : null;
  return r?.typing ?? {};
};
/** Tests replace it. */
export function _setTypingBefore(fn: typeof typingBefore): void {
  typingBefore = fn;
}

/** What the screen holds that changes typing speed (the open files and how big, the split, full-screen chat): typing is
 *  only compared like with like, so a slowdown after Carl opens a 600-page PDF is not blamed on a change. */
export function layoutKey(): string {
  const s = useStore.getState() as unknown as { panes?: { file: string; content?: string }[]; splitDirection?: unknown; chatFullscreen?: unknown; rightCollapsed?: unknown };
  return JSON.stringify([(s.panes ?? []).map((p) => [p.file, Math.round((p.content?.length ?? 0) / 50_000)]), s.splitDirection ?? null, !!s.chatFullscreen, !!s.rightCollapsed]);
}

/** The keeps whose typing is still judged: applied less than KEEP_TYPING_MS ago (the watch for throwing stays longer). */
export function keepsForTyping(now = Date.now()): { plugin: string; version: string; until: number }[] {
  return keepsUnderWatch(now).flatMap((k) => (k.until - KEEP_WATCH_MS + KEEP_TYPING_MS > now ? [{ ...k, until: k.until - KEEP_WATCH_MS + KEEP_TYPING_MS }] : []));
}

/** Measure composer / Ctrl+K keystroke-to-paint only while a keep is under watch (nothing is listening otherwise).
 *  Called again when the records change. */
export function watchTyping(): void {
  const keeps = keepsForTyping();
  if (!keeps.length) {
    typing?.off();
    typing = null;
    return;
  }
  const until = Math.max(...keeps.map((k) => k.until));
  if (typing) {
    typing.until = until;
    return;
  }
  if (typeof window === "undefined" || typeof window.addEventListener !== "function" || typeof requestAnimationFrame !== "function") return;
  const samples = new Map<string, number[]>();
  const onInput = (e: Event) => {
    const t = e.target as Element | null;
    const box = t && typeof t.closest === "function" ? t.closest('[data-perf-target="composer"], [data-perf-target="ctrl-k"]')?.getAttribute("data-perf-target") : null;
    if (!box) return;
    if (document.hidden) return; // a hidden window's frames are throttled: not typing speed
    if (typing && Date.now() > typing.until) return void watchTyping(); // the watch ended: stop listening
    if (typing && Date.now() < typing.until - KEEP_TYPING_MS + KEEP_SETTLE_MS) return; // still loading
    // Another layout than the samples were taken in (a file opened, the split changed): start over, like with like.
    const lk = layoutKey();
    if (typing && typing.layout !== lk) {
      typing.layout = lk;
      samples.clear();
    }
    const t0 = performance.now();
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!typing || typing.layout !== lk) return; // the screen changed while this key painted: not like with like
        const mine = samples.get(box) ?? [];
        samples.set(box, mine);
        mine.push(performance.now() - t0);
        if (mine.length > KEEP_SLOW_KEYS) mine.shift();
        const before = typing.before?.[box] ?? null;
        const slow = typing.before ? slowAfterKeep(mine, before) : null;
        if (!slow) return;
        samples.clear();
        const ms = `median ${Math.round(slow.median)} ms a key, ${before === null ? "" : `${Math.round(before)} ms before it, `}the limit is ${Math.round(slow.limit)} ms`;
        for (const k of keepsForTyping()) autoRevert(k.plugin, k.version, `typing got slow after it was kept (${ms})`);
      }),
    );
  };
  window.addEventListener("input", onInput, true);
  const watch: TypingWatch = { samples, until, layout: layoutKey(), off: () => window.removeEventListener("input", onInput, true) };
  typing = watch;
  void typingBefore().catch(() => ({})).then((b) => (watch.before = b));
}

// ---------------------------------------------------------------- after a core swap

let swapChecked = false;
/** Once per page: a core swap just loaded this window, so say plainly what runs now (src/coreFollow.ts
 *  checkSwapOutcome): the new frontend, or why it could not switch. Tests replace the check. */
let swapCheck = async (): Promise<{ ok: boolean; text: string } | null> => (await import("./coreFollow")).checkSwapOutcome();
export function _setSwapCheck(fn: typeof swapCheck): void {
  swapChecked = false;
  swapCheck = fn;
}
function checkCoreSwap(): void {
  if (swapChecked) return;
  swapChecked = true;
  void swapCheck()
    .then((r) => {
      if (!r) return;
      console.info(`[core] after the swap: ${r.text}`);
      say({ plugin: CORE_PART, name: CORE_NAME, text: r.text, ok: r.ok, at: Date.now() });
    })
    .catch((e) => console.warn("[core] could not say what runs after the swap:", e));
}

/** Start (the app's ChangeKeeper calls it once). */
export function startChangeReady(): void {
  checkCoreSwap();
  watchTyping();
}

// ---------------------------------------------------------------- the offers (PluginRead / PluginAct)

export function changeOffers() {
  return {
    state: {
      last: { description: "What happened last to a landed change here: switched back (by Carl, or by itself and why), or what runs after a core swap.", read: () => outcome },
    },
    actions: {
      switchBack: {
        description: "Switch a part back to the copy its last keep replaced (the undo; another switch redoes it).",
        args: { type: "object", properties: { plugin: { type: "string" } }, required: ["plugin"], additionalProperties: false },
        run: async (a: Record<string, unknown>) => switchBack(String(a.plugin ?? ""), "agent"),
      },
    },
  };
}

/** Tests: forget what this module holds. */
export function _resetChangeReady(): void {
  typing?.off();
  typing = null;
  outcome = null;
  revertDone.clear();
}
