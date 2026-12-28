// A voice call that sends when Carl does (the setting voiceSend): what he says goes live into the text box of the chat
// voice is in, as dictation does (./passage.ts, the same grey words and the same cleaning), and stays there until he
// sends it. There is no limit on how long he talks or pauses. The call's one microphone is heard here (./hearing.ts); the
// box gets the same sound and does not listen to it. His words (never a sound, an "mm-hmm" or the voice's own echo) and
// his sending stop the reply being spoken.
import { useStore } from "../store";
import { address } from "./askBox";
import { ChatPlace, loadDrafts } from "./chatPlace";
import { onEdited } from "./composerText";
import { Hearing } from "./hearing";
import { onlyHums, overReply, withoutEcho, withoutNoise } from "./heardWords";
import { Passage } from "./passage";

/** What the call gives this (src/voiceCall.ts). */
export type CallPort = {
  /** The chat voice is in. */
  chat(): string;
  /** When the reply was last audible (performance.now(); -Infinity: not yet). */
  soundedAt(): number;
  /** What the voice has said of its last reply. */
  said(): string;
  /** His level now (0..1). */
  level(): number;
  /** Stop the reply being spoken, here and on the box. */
  silence(why: string): void;
  /** He is talking now, or is done: nothing new is said over him. */
  talking(on: boolean): void;
  /** He sent a message. */
  sent(): void;
  /** For the call's record on the box (voice-pipeline/tape.py). */
  record(ev: string, fields?: Record<string, unknown>): void;
  log(ev: string, data: Record<string, unknown>): void;
};

/** What is still uncleaned this long after he sent goes as heard. */
const SEND_CLEAN_MS = 1000;
/** Words that begin this soon after the reply was audible may be its echo. */
const ECHO_MS = 1200;
/** Louder than the echo the browser's canceller leaves (src/voiceBrainClient.ts BARGE_RMS). */
const LOUD_RMS = 0.05;
/** Words that come with nothing heard for this long are not him talking now. */
const HEARD_MS = 1500;
/** The box is told again that he is talking, at most this often. */
const TALKING_EVERY_MS = 800;
const EDIT_MS = 600;
export const NOT_HEARD = "Your last words are still being transcribed. Send again in a moment.";

/** The words of one message, in one chat. */
type Part = { chat: string; words: Passage; place: ChatPlace | null };

class CallWords {
  private hearing: Hearing;
  private now: Part;
  /** Per chat, when its last part is all in the text and sent. */
  private done = new Map<string, Promise<unknown>>();
  /** One cut at a time. */
  private turn: Promise<unknown> = Promise.resolve();
  private over: { reply: boolean; loud: boolean; took: boolean } | null = null;
  private toldAt = -Infinity;
  /** The last partial of the sentence being said, and what of it is his. */
  private last: { raw: string; words: string } | null = null;
  private offs: (() => void)[];
  private editing: ReturnType<typeof setTimeout> | undefined;
  private ended = false;

  constructor(
    stream: MediaStream,
    readonly port: CallPort,
  ) {
    this.now = this.part(port.chat());
    this.hearing = new Hearing(
      () => address("call"),
      {
        partial: (t) => this.now.words.partial(this.his(t, false)),
        sentence: (t) => this.now.words.sentence(this.his(t, true)),
        failed: (why) => port.log("voice words failed", { why }),
      },
      { stream, opened: (again) => (port.record("stt.open"), port.log("voice words open", { again })) },
    );
    this.offs = [
      useStore.subscribe((s, was) => {
        if (s.voiceChatId !== was.voiceChatId && s.voiceChatId && !this.ended) void this.move();
      }),
      onEdited((key, text) => {
        if (this.composer === undefined || key !== (this.composer ?? "")) return;
        clearTimeout(this.editing);
        this.editing = setTimeout(() => port.record("edit", { text }), EDIT_MS);
      }),
    ];
  }

  get hears(): Promise<void> {
    return this.hearing.hears;
  }
  get composer(): string | null | undefined {
    return this.now.place?.composer;
  }
  get chat(): string {
    return this.now.chat;
  }

  private part(chat: string, after: Promise<unknown> = this.done.get(chat) ?? Promise.resolve()): Part {
    const p: Part = {
      chat,
      place: null,
      words: new Passage(
        after,
        async (dropped) => {
          await loadDrafts();
          return (p.place = new ChatPlace(chat, dropped));
        },
        { cleaned: (c) => this.port.record("clean", { before: c.before, heard: c.heard, text: c.text ?? c.heard, ...(c.text === null ? { asHeard: true } : {}) }) },
      ),
    };
    return p;
  }

  /** A transcript's words that are his. The transcriber says a sentence it has not ended again and again, with no new
   *  word and even with no sound: that is not him talking. */
  private his(raw: string, final: boolean): string {
    if (raw) this.port.record(final ? "final" : "partial", { text: raw });
    if (!final && this.last?.raw === raw) return this.last.words;
    const words = this.mine(raw, final);
    this.last = final ? null : { raw, words };
    return words;
  }

  private mine(raw: string, final: boolean): string {
    const t = performance.now();
    const sounded = t - this.port.soundedAt() < ECHO_MS;
    const o = (this.over ??= { reply: sounded, loud: false, took: false });
    if (final) this.over = null;
    // A reply that began after his sentence did may be heard in it too.
    o.reply ||= sounded;
    o.loud ||= this.port.level() > LOUD_RMS;
    let words = withoutNoise(raw);
    if (o.reply && !o.took) words = withoutEcho(words, this.port.said(), o.loud);
    if (!words || onlyHums(words)) return "";
    if (o.reply && !o.took) {
      const what = overReply(words);
      if (what === "listening") return "";
      // One word may be a cough heard as one: not shown until the next one comes, or it stands alone as a sentence.
      if (what === "one") return final ? words : "";
      o.took = true;
      if (sounded) this.port.silence("words");
    }
    if (!final && t - this.toldAt > TALKING_EVERY_MS && this.hearing.heardWithin(HEARD_MS)) {
      this.toldAt = t;
      this.port.talking(true);
    }
    return words;
  }

  /** The words said up to now are one part, `next` begins the one after it. */
  private split(next: (old: Part, done: Promise<void>) => Part, within?: number): Promise<{ old: Part; done: Promise<void> } | null> {
    const run = this.turn.then(async () => {
      let out: { old: Part; done: Promise<void> } | null = null;
      await this.hearing.cut((heard) => {
        if (!heard && !this.ended) return;
        const old = this.now;
        this.over = null;
        const done = old.words.finish(within);
        this.now = next(old, done);
        out = { old, done };
      });
      return out;
    });
    this.turn = run.catch(() => {});
    return run;
  }

  /** Voice went to another chat: what he said before stays in the box where he said it. */
  private async move(): Promise<void> {
    while (!this.ended && this.port.chat() !== this.now.chat) {
      await this.split((old, done) => {
        this.done.set(old.chat, Promise.all([this.done.get(old.chat), done]));
        return this.part(this.port.chat());
      });
    }
  }

  /** He sent: all he said is in the text when this resolves. */
  async send(): Promise<{ sent: (text: string | null) => void } | string> {
    const t0 = performance.now();
    if (t0 - this.port.soundedAt() < 400) this.port.silence("sent");
    let sent!: (text: string | null) => void;
    const gone = new Promise<void>((r) => (sent = (text) => {
      if (text !== null) {
        this.port.record("sent", { text, chat: cut?.old.chat });
        this.port.sent();
      }
      r();
    }));
    const cut = await this.split((old, done) => {
      const after = Promise.all([this.done.get(old.chat), done, gone]);
      this.done.set(old.chat, after);
      return this.part(old.chat, after);
    }, SEND_CLEAN_MS);
    if (!cut) return NOT_HEARD;
    await cut.done;
    this.port.talking(false);
    this.port.log("voice words sent", { ms: Math.round(performance.now() - t0) });
    return { sent };
  }

  listenTo(stream: MediaStream): void {
    this.hearing.listenTo(stream);
  }

  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.offs.forEach((f) => f());
    // The words said last are waited for; the call itself is over at once.
    await this.turn;
    await this.hearing.cut(() => {});
    this.hearing.close();
    await Promise.all([this.now.words.finish(), ...this.done.values()]);
  }
}

let call: CallWords | null = null;

/** The call's microphone is open: his words go into the text box from now on. Resolves when it is being heard. */
export function hearCall(stream: MediaStream, port: CallPort): Promise<void> {
  void call?.end();
  call = new CallWords(stream, port);
  return call.hears;
}
export const callMic = (stream: MediaStream): void => call?.listenTo(stream);
/** The call is over: his last words are kept in the text box. */
export function endCallWords(): Promise<void> {
  const c = call;
  call = null;
  return c?.end() ?? Promise.resolve();
}
/** Whether a call's words go into this composer (its chat; null: the chat panel's). */
export const callTakesWords = (composer: string | null): boolean => !!call && call.composer === composer;
export const callWordsFor = (): Promise<{ sent: (text: string | null) => void } | string> => call!.send();
/** What the agent reads (app/voice): where his words go now. */
export const callWords = (): { chat: string; onScreen: boolean } | null => (call ? { chat: call.chat, onScreen: call.composer !== undefined } : null);
