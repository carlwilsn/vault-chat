// Dictation: speech becomes text at the cursor, in a note being edited or a composer. The words show grey as they are
// heard; at a pause the sentence is cleaned (server/dictation.ts cleanDictation) and put in the text. One at a time, and
// never during a voice call: the call has the mic.
import { useStore } from "../store";
import { answerWithin, noteDictation } from "./diary";
import { Hearing } from "./hearing";
import { correction, placeWithCursor, turnOnly, type Place, type Target } from "./target";

export type DictationState = {
  on: boolean;
  /** listening; finishing: the mic is off, the last words are being cleaned. */
  phase: "listening" | "finishing" | null;
  /** "note" (where: its path) or "composer" (where: its chat, null: the chat panel's). */
  kind: Place["kind"] | null;
  where: string | null;
  error: string | null;
};
export type DictationEvent = { type: "started" | "ended" | "failed"; kind: Place["kind"] | null; where: string | null; error?: string };

/** Tapped on and nothing said for this long: it ends by itself. */
const QUIET_MS = 60_000;
/** The box gives up on a cleaning at 2 s; past this the box itself is not answering. */
const CLEAN_MS = 2300;
/** A sentence longer than this is not sent again for the next one's cleaning. */
const BEFORE_MAX = 600;

const watchers = new Set<() => void>();
const listeners = new Set<(e: DictationEvent) => void>();
let error: string | null = null;
let current: Session | null = null;

export const dictationState = (): DictationState => ({ on: !!current && !current.stopped, phase: current ? (current.stopped ? "finishing" : "listening") : null, kind: current?.place.kind ?? null, where: current?.place.where ?? null, error });
export function watchDictation(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}
export function onDictation(fn: (e: DictationEvent) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
const changed = () => watchers.forEach((f) => f());

async function box(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { boxLinkFor, boxPost } = await import("../boxChat");
  const link = await boxLinkFor(useStore.getState().vaultPath);
  if (!link) throw new Error("connect your box to dictate");
  const r = await boxPost(link, `/api/v1/dictation/${path}`, body);
  if (!r.ok) throw Object.assign(new Error(r.error ?? "the box did not answer"), { unreachable: r.network });
  return r.data ?? {};
}

/** The next stream's address, asked for as each dictation starts: it is good for 15 minutes, and a dictation that has one
 *  hears its first word sooner. */
let ahead: { url: Promise<string>; at: number } | null = null;
const AHEAD_MS = 14 * 60_000;
function address(): Promise<string> {
  const ask = () => box("listen", {}).then((r) => String(r.url));
  const had = ahead && Date.now() - ahead.at < AHEAD_MS ? ahead.url.catch(ask) : ask();
  const next = ask();
  next.catch(() => {});
  ahead = { url: next, at: Date.now() };
  return had;
}

const clean = (before: string, heard: string): Promise<string> =>
  answerWithin(() => box("clean", { before, heard }).then((r) => String(r.text ?? "")), CLEAN_MS);

class Session {
  stopped = false;
  private dead = false;
  private target: Target | null = null;
  private hearing: Hearing;
  /** Sentences heard and not in the text yet, oldest first, and the one being said. */
  private heard: string[] = [];
  private saying = "";
  /** The last of `heard` is only the start of a correction ("No, wait."): it is cleaned with what comes next. */
  private turning = false;
  private cleaning: Promise<void> = Promise.resolve();
  private quiet: ReturnType<typeof setTimeout> | undefined;
  private ended: Promise<void> | null = null;
  /** For the log: when it began, when its first word showed, how many sentences came, how it ended. */
  private began = performance.now();
  private firstWordMs: number | null = null;
  private sentences = 0;
  private how: "stopped" | "cancelled" | "failed" = "stopped";

  constructor(
    readonly place: Place,
    before: Promise<void>,
  ) {
    this.hearing = new Hearing(address, {
      partial: (t) => {
        this.saying = t;
        this.awake();
        this.draw();
      },
      sentence: (t) => {
        this.saying = "";
        this.take(t);
      },
      failed: (why) => {
        this.how = "failed";
        this.keepSaying();
        fail(why, place);
        void this.stop();
      },
    });
    // A dictation still finishing has the place until its last words are in.
    this.cleaning = before.then(() => {
      if (this.dead) return;
      this.target = place.open({
        gone: () => void this.stop(),
        dropped: () => {
          this.heard = [];
          this.saying = "";
          this.turning = false;
        },
      });
      this.draw();
    });
    this.awake();
  }

  private awake(): void {
    clearTimeout(this.quiet);
    if (!this.stopped) this.quiet = setTimeout(() => void this.stop(), QUIET_MS);
  }

  private draw(): void {
    const words = [...this.heard, this.saying].filter(Boolean).join(" ");
    this.target?.grey(words);
    if (words && this.target) this.firstWordMs ??= Math.round(performance.now() - this.began);
  }

  /** What was being said when the stream ended without its last word on it. */
  private keepSaying(): void {
    const t = this.saying;
    this.saying = "";
    if (t) this.take(t);
  }

  private take(sentence: string): void {
    this.sentences++;
    if (this.turning) sentence = `${this.heard.pop()} ${sentence}`;
    this.heard.push(sentence);
    this.draw();
    this.turning = !this.stopped && turnOnly(sentence);
    if (!this.turning) this.clean(sentence);
  }

  private clean(sentence: string): void {
    this.cleaning = this.cleaning.then(() => this.settle(sentence));
  }

  private async settle(sentence: string): Promise<void> {
    const t = this.target;
    if (this.dead || !t || this.heard[0] !== sentence) return;
    // A sentence he has edited is sent as it was dictated: what he typed stays here.
    const prev = t.last() ?? t.edited();
    const before = prev && prev.length <= BEFORE_MAX ? prev : "";
    // Not cleaned (slow, refused, no key): the words as heard.
    const text = await clean(before, sentence).catch(() => null);
    if (this.dead || this.heard[0] !== sentence) return;
    this.heard.shift();
    const rest = before && text !== null ? after(text, before) : text;
    if (text === null) t.put(sentence);
    else if (rest !== null) rest && t.put(rest);
    // The correction reaches into the sentence before, unless he has edited that one.
    else if (t.last() === before) t.replaceLast(text);
    else {
      // He has edited it: only the words the correction replaces change, when they still stand there as dictated.
      const c = t.edited() === before ? correction(before, text) : null;
      if (c && t.fixEdited(c.was, c.now)) c.rest && t.put(c.rest);
      else t.put(sentence);
    }
    this.draw();
  }

  /** Stop listening, clean what is left, and end. */
  stop(): Promise<void> {
    if (this.ended) return this.ended;
    this.stopped = true;
    clearTimeout(this.quiet);
    changed();
    return (this.ended = (async () => {
      await this.hearing.finish();
      this.keepSaying();
      if (this.turning) this.clean(this.heard[this.heard.length - 1]!);
      this.turning = false;
      await this.cleaning;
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
    this.target?.close();
    noteDictation({ kind: this.place.kind, firstWordMs: this.firstWordMs, ms: Math.round(performance.now() - this.began), sentences: this.sentences, ended: this.how });
    if (current === this) current = null;
    changed();
    listeners.forEach((f) => f({ type: "ended", kind: this.place.kind, where: this.place.where }));
  }
}

/** What `text` adds after `before`, or null when it changed `before`. */
export function after(text: string, before: string): string | null {
  if (!text.startsWith(before)) return null;
  const rest = text.slice(before.length);
  return /^[\p{L}\p{N}]/u.test(rest) && /[\p{L}\p{N}]$/u.test(before) ? null : rest.trim();
}

/** A failure shows where the voice's do: the title bar's waves turn red, with the reason. */
function fail(why: string, place: Place): void {
  error = why;
  console.error("[dictation]", why);
  if (!useStore.getState().voiceMode) useStore.setState({ voiceError: why });
  changed();
  listeners.forEach((f) => f({ type: "failed", kind: place.kind, where: place.where, error: why }));
}

/** Why dictation can't start now, or null. */
export function dictationBlocked(): string | null {
  const s = useStore.getState();
  if (s.voiceMode || s.voiceConnecting) return "a voice call has the mic";
  if (current && !current.stopped) return "already dictating";
  if (!placeWithCursor()) return "the cursor is not in a note being edited or a composer";
  return null;
}

/** Dictate at the cursor (Win+Alt, or app/dictation's start). */
export function startDictation(): DictationState {
  const why = dictationBlocked();
  if (why) throw new Error(why);
  const place = placeWithCursor()!;
  if (error && useStore.getState().voiceError === error) useStore.setState({ voiceError: null });
  error = null;
  current = new Session(place, current ? current.stop() : Promise.resolve());
  changed();
  listeners.forEach((f) => f({ type: "started", kind: place.kind, where: place.where }));
  return dictationState();
}

/** Stop listening; resolves when the last words are in the text. */
export const stopDictation = (): Promise<void> => current?.stop() ?? Promise.resolve();
export const cancelDictation = (): void => current?.cancel();
/** Before a composer's message goes: its dictation is finished first. */
export async function finishDictationIn(chatId: string | null): Promise<void> {
  if (current?.place.kind === "composer" && current.place.where === chatId) await current.stop();
}

// A call takes the mic: dictation ends, its words kept.
useStore.subscribe((s, was) => {
  if (s.voiceMode && !was.voiceMode) void stopDictation();
});
