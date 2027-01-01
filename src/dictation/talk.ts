// Hold to talk, on or off (Alt+Space, or app/dictation's holdToTalk), hands-free (Space tapped twice, or its handsFree),
// and what the voice's bars show of it (src/plugins/voice/Controls.tsx).
import { useSyncExternalStore } from "react";
import { dictationLevel, dictationState, keepMicReady, startDictation, stopDictation, watchDictation } from "./session";
import { composerBox, placeWithCursor } from "./target";

/** muted: it waits for Space (the microphone is ready, its sound kept nowhere: ./mic.ts); opening: Space is held, but no
 *  sound comes in yet; quiet: the microphone is heard, and he is silent; hearing: his voice. */
export type TalkState = "off" | "muted" | "opening" | "quiet" | "hearing";
export type Talk = { state: TalkState; handsFree: boolean };

/** Kept over a reload (the interface swapping itself), not over a start of the app. */
const KEPT = "vc-hold-to-talk";
const store = () => globalThis.sessionStorage as Storage | undefined;
let on = (() => {
  try {
    return store()?.getItem(KEPT) === "1";
  } catch {
    return false;
  }
})();
let free = false;
const watchers = new Set<() => void>();
const changed = () => watchers.forEach((f) => f());
// However it ended, the next one is held again.
watchDictation(() => {
  if (!dictationState().on) free = false;
});

export const talkOn = (): boolean => on;
export const handsFree = (): boolean => free;
/** (A dictation the agent started shows too: the microphone is open.) */
export function talkState(): TalkState {
  const d = dictationState();
  return d.on ? (d.hears === "voice" ? "hearing" : (d.hears ?? "opening")) : on ? "muted" : "off";
}
/** How loud he is, 0..1 (0: silent, or not heard). */
export const talkLevel = dictationLevel;

/** `next` left out: the other. Off also ends what is being dictated, wherever it goes; its last words are kept (`within`: ./session.ts stop). */
export function setTalk(next = !on, within?: number): TalkState {
  if (next !== on) {
    on = next;
    try {
      store()?.setItem(KEPT, on ? "1" : "0");
    } catch {
      /* no storage: on until the reload */
    }
    changed();
  }
  if (!on) void stopDictation(within);
  return talkState();
}
/** Listen with nothing held, where the cursor is, or stop that (it stays on, waiting for Space). */
export function setHandsFree(next: boolean): TalkState {
  if (!next) {
    if (free) void stopDictation();
    return talkState();
  }
  if (!dictationState().on) startDictation();
  free = true;
  if (on) changed();
  else setTalk(true);
  return talkState();
}
export function watchTalk(fn: () => void): () => void {
  watchers.add(fn);
  const off = watchDictation(fn);
  return () => {
    watchers.delete(fn);
    off();
  };
}
/** The microphone is ready for as long as it is on; the answer ends that. */
export function keepTalkReady(): () => void {
  let off: (() => void) | null = null;
  const look = (after?: number) => {
    if (on && !off) off = keepMicReady(after);
    else if (!on && off) {
      off();
      off = null;
    }
  };
  look();
  const turned = () => look(0);
  watchers.add(turned);
  return () => {
    watchers.delete(turned);
    off?.();
  };
}
const key = () => `${talkState()} ${free}`;
const OFF = "off false";
const parsed = (k: string): Talk => ({ state: k.split(" ")[0] as TalkState, handsFree: k.endsWith("true") });

/** The composer his words go into, or would at the cursor (./target.ts composerBox); null: none (a note, a file, the
 *  Ctrl+K box, no text at all). */
function talkBox(): string | null {
  const d = dictationState();
  const p = d.on ? d : placeWithCursor();
  return p?.kind === "composer" ? composerBox(p.where) : null;
}
export function watchTalkBox(fn: () => void): () => void {
  // The cursor is in neither text between leaving one and entering the next.
  const soon = () => void setTimeout(fn);
  const off = watchTalk(fn);
  const doc = globalThis.document;
  doc?.addEventListener("focusin", soon);
  doc?.addEventListener("focusout", soon);
  return () => {
    off();
    doc?.removeEventListener("focusin", soon);
    doc?.removeEventListener("focusout", soon);
  };
}
/** The talk as one place's bars show it: off while `mine` says the words' composer is not this place's. `watch` tells
 *  of all that `mine` goes by (watchTalkBox, and more). */
export function useTalkWhere(watch: (fn: () => void) => () => void, mine: (box: string | null) => boolean): Talk {
  const now = () => (talkState() !== "off" && mine(talkBox()) ? key() : OFF);
  return parsed(useSyncExternalStore(watch, now, now));
}
