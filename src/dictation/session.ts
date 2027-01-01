// Dictation: speech becomes text at the cursor, in a note being edited or a composer. The words show grey as they are
// heard; at a pause the sentence is cleaned (server/dictation.ts cleanDictation) and put in the text. One at a time, and
// never during a voice call: the call has the mic.
import { useStore } from "../store";
import { address, aheadFor } from "./askBox";
import { callTakesWords, callWordsFor } from "./call";
import { noteDictation, noteMicReady } from "./diary";
import { Hearing } from "./hearing";
import { keepReady, micState } from "./mic";
import { Passage } from "./passage";
import { composerBox, placeWithCursor, running, type Place } from "./target";

export type DictationState = {
  on: boolean;
  /** What comes in: his voice, or quiet; null: no sound yet (a microphone that was not ready takes up to 2 s to open). */
  hears: "voice" | "quiet" | null;
  /** listening; finishing: the mic is off, the last words are being cleaned. */
  phase: "listening" | "finishing" | null;
  /** What it types into (./target.ts Place). */
  kind: Place["kind"] | null;
  where: string | null;
  error: string | null;
  /** The microphone (./mic.ts): ready: open while hold to talk is on, its sound kept nowhere and sent nowhere. */
  mic: "off" | "ready" | "listening";
};
export type DictationEvent = { type: "started" | "ended" | "failed"; kind: Place["kind"] | null; where: string | null; error?: string };

/** Nothing said for this long: it ends by itself. */
const QUIET_MS = 60_000;
const watchers = new Set<() => void>();
const listeners = new Set<(e: DictationEvent) => void>();
let error: string | null = null;
let current: Session | null = null;

export const dictationState = (): DictationState => ({ on: !!current && !current.stopped, hears: current && !current.stopped ? current.hears : null, phase: current ? (current.stopped ? "finishing" : "listening") : null, kind: current?.place.kind ?? null, where: current?.place.where ?? null, error, mic: micState() });
export function watchDictation(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}
export function onDictation(fn: (e: DictationEvent) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
const changed = () => watchers.forEach((f) => f());

class Session {
  stopped = false;
  hears: DictationState["hears"] = null;
  private dead = false;
  private hearing: Hearing;
  private words: Passage;
  private quiet: ReturnType<typeof setTimeout> | undefined;
  private ended: Promise<void> | null = null;
  /** For the log: when it began, when its first word showed, how it ended. */
  private began = performance.now();
  private firstWordMs: number | null = null;
  private how: "stopped" | "cancelled" | "failed" = "stopped";

  constructor(
    readonly place: Place,
    before: Promise<void>,
  ) {
    this.hearing = new Hearing(() => address("dictation"), {
      heard: (voice) => {
        this.hears = voice ? "voice" : "quiet";
        // (A ready one's sound is there before this is made.)
        queueMicrotask(changed);
      },
      partial: (t) => {
        this.words.partial(t);
        this.awake();
      },
      sentence: (t) => this.words.sentence(t),
      failed: (why) => {
        this.how = "failed";
        this.words.keepSaying();
        fail(why, place);
        void this.stop();
      },
    });
    // A dictation still finishing has the place until its last words are in.
    this.words = new Passage(before, (dropped) => place.open({ gone: () => void this.stop(), dropped }), {
      shown: () => void (this.firstWordMs ??= Math.round(performance.now() - this.began)),
    });
    this.awake();
  }

  private awake(): void {
    clearTimeout(this.quiet);
    if (!this.stopped) this.quiet = setTimeout(() => void this.stop(), QUIET_MS);
  }

  get level(): number {
    return this.stopped ? 0 : this.hearing.level;
  }

  /** Stop listening, clean what is left, and end. `within`: what is not cleaned by then (ms) goes in as heard. */
  stop(within?: number): Promise<void> {
    if (this.ended) return this.ended;
    this.stopped = true;
    clearTimeout(this.quiet);
    changed();
    return (this.ended = (async () => {
      await this.hearing.finish();
      await this.words.finish(within);
      this.end();
    })());
  }

  /** Not a dictation after all: nothing more goes in. */
  cancel(): void {
    this.how = "cancelled";
    this.stopped = true;
    clearTimeout(this.quiet);
    this.hearing.close();
    this.ended = Promise.resolve();
    this.end();
  }

  private end(): void {
    if (this.dead) return;
    this.dead = true;
    this.words.close();
    noteDictation({ kind: this.place.kind, firstWordMs: this.firstWordMs, ...this.hearing.took, ms: Math.round(performance.now() - this.began), sentences: this.words.sentences, ended: this.how });
    if (current === this) running.now = current = null;
    changed();
    listeners.forEach((f) => f({ type: "ended", kind: this.place.kind, where: this.place.where }));
  }
}

export { after } from "./passage";

/** A failure shows where the words were going, as the talk did: that chat's bars turn red, with the reason; the title bar's for
 *  a place with none. */
function fail(why: string, place: Place): void {
  error = why;
  console.error("[dictation]", why);
  if (!useStore.getState().voiceMode) useStore.setState({ voiceError: why, voiceErrorAt: place.kind === "composer" ? composerBox(place.where) : null });
  changed();
  listeners.forEach((f) => f({ type: "failed", kind: place.kind, where: place.where, error: why }));
}

/** Why dictation can't start now, or null. */
export function dictationBlocked(): string | null {
  const s = useStore.getState();
  if (s.voiceMode || s.voiceConnecting) return "a voice call has the mic";
  if (current && !current.stopped) return "already dictating";
  if (!placeWithCursor()) return "the cursor is in no text he can type in (a note being edited, a code or text file, a composer, the Ctrl+K box)";
  return null;
}

/** Dictate at the cursor (Space held, or app/dictation's start). */
export function startDictation(): DictationState {
  const why = dictationBlocked();
  if (why) throw new Error(why);
  const place = placeWithCursor()!;
  if (error && useStore.getState().voiceError === error) useStore.setState({ voiceError: null });
  error = null;
  running.now = current = new Session(place, current ? current.stop() : Promise.resolve());
  changed();
  listeners.forEach((f) => f({ type: "started", kind: place.kind, where: place.where }));
  return dictationState();
}

/** Stop listening; resolves when the last words are in the text. */
export const stopDictation = (within?: number): Promise<void> => current?.stop(within) ?? Promise.resolve();
/** How loud he is now, 0..1. */
export const dictationLevel = (): number => current?.level ?? 0;
export const cancelDictation = (): void => current?.cancel();
/** Before a composer's message goes: what is being dictated into it is finished first (on a call: every word said up to
 *  now). `sent`: the message has gone, or not; what he says meanwhile waits for it. `within`: Session.stop. A string:
 *  why it can't go now. */
export async function finishDictationIn(chatId: string | null, within?: number): Promise<{ sent: (text: string | null) => void } | string> {
  if (current?.place.kind === "composer" && current.place.where === chatId) await current.stop(within);
  return callTakesWords(chatId) ? callWordsFor() : { sent: () => {} };
}

/** The microphone, and the next stream's address, are there before the key (./mic.ts); the answer ends it. Kept while
 *  hold to talk is on (./talk.ts). (Only the address: the transcriber hangs up on a stream that gets no sound.) */
export function keepMicReady(after?: number): () => void {
  let from: number | null = performance.now();
  aheadFor("dictation");
  return keepReady({
    called: () => useStore.getState().voiceMode || useStore.getState().voiceConnecting,
    watchCalls: (fn) => useStore.subscribe((s, was) => void ((s.voiceMode !== was.voiceMode || s.voiceConnecting !== was.voiceConnecting) && fn())),
    opened: () => {
      if (from !== null) noteMicReady(Math.round(performance.now() - from));
      from = null;
    },
    ready: () => aheadFor("dictation"),
  }, after);
}

// A call takes the mic: dictation ends, its words kept.
useStore.subscribe((s, was) => {
  if (s.voiceMode && !was.voiceMode) void stopDictation();
});
