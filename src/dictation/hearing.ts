// The mic, and the live transcription it goes to (ElevenLabs Scribe v3 Live, opened with a single-use address from the box:
// server/dictation.ts). The mic is opened first and what it hears waits for the stream, so the first word is not lost.
export type HearingOn = {
  /** The words so far of the sentence being said. */
  partial(text: string): void;
  /** The sentence ended (a pause, or `finish`): its words. */
  sentence(text: string): void;
  /** The mic or the stream failed; nothing more is heard. */
  failed(why: string): void;
};

/** A voice call's hearing: it listens for the whole call, on the call's own microphone. */
export type KeepOn = {
  /** The call's microphone (its tracks are the call's to stop). */
  stream: MediaStream;
  /** The stream opened, or opened again after it was lost. */
  opened?(again: boolean): void;
};

const RATE = 16000;
/** What the mic still takes in after a stop: the end of the last word. */
const TAIL_MS = 150;
/** Silent this long, he had finished: the transcriber's partial words are all of them (they come some 0.3 s behind). */
const DONE_MS = 700;
/** After a stop the transcriber is waited for while it still answers: this long with no answer, and never longer than
 *  LAST_MAX_MS. */
const LAST_MS = 2500;
const LAST_MAX_MS = 10_000;
/** The silence each end is sent with (0.4 s): Scribe hangs up, its last words unsent, on an end with under 0.3 s of sound. */
const END_BYTES = RATE * 0.4 * 2;
const OPEN_MS = 8000;
/** On a call: a lost stream is opened again after this, longer each time up to the last. */
const AGAIN_MS = [200, 500, 1000, 2000, 4000];
/** On a call: what the transcriber has not answered for is kept, so a lost stream loses no word. A sentence's answer
 *  comes after PAUSE of silence: the sound before that is answered for. At most KEEP_MAX pieces (50 ms each: 10 min). */
const PAUSE_MS = 400;
const PAUSE_PIECES = 9;
const KEEP_MAX = 12_000;
/** A piece above this level (0..1) may be his voice. Only for waiting less: with nothing since the last answer, there is
 *  nothing to wait for. */
const SOUND_RMS = 0.008;
/** Asked for the words so far while he talks: they are parted at the next gap between two words (30 ms of quiet), or at the
 *  quietest place of this many pieces (0.5 s). By the sound itself, not by when it came: on a busy laptop the pieces come
 *  late, in bunches. */
const GAP_MAX = 10;
const GAP = RATE * 0.03;
/** Asked for the words so far, the transcriber silent for this long: it is asked again, on a new stream, and given twice
 *  as long (it may be slow, not gone). */
const CUT_MS = 1500;
/** The second end's answer comes right behind the first one's (40 ms, measured); not waited for longer than this. */
const SECOND_MS = 800;
/** Looks, half a second apart, with no sound at all from the microphone, not even silence, before it is opened again. */
const DEAF = 4;
/** This long after, an answer with no words may still be to such an end. */
const STALE_MS = 3000;
const LOADS = 3;
/** A microphone open this long that gave no sound at all, not even silence, was not working. */
const MUTE_MS = 1000;

const WORKLET = `registerProcessor("vc-dictation", class extends AudioWorkletProcessor {
  constructor() { super(); this.b = new Int16Array(${RATE / 20}); this.n = 0; }
  process(inputs) {
    const x = inputs[0][0];
    if (x) for (let i = 0; i < x.length; i++) {
      this.b[this.n++] = Math.max(-1, Math.min(1, x[i])) * 32767;
      if (this.n === this.b.length) { this.port.postMessage(this.b.slice().buffer); this.n = 0; }
    }
    return true;
  }
});`;

const base64 = (b: ArrayBuffer): string => {
  let s = "";
  for (const x of new Uint8Array(b)) s += String.fromCharCode(x);
  return btoa(s);
};

const level = (b: ArrayBuffer): number => {
  const x = new Int16Array(b);
  let sum = 0;
  for (const v of x) sum += (v / 32768) ** 2;
  return Math.sqrt(sum / Math.max(1, x.length));
};

/** The middle of the first gap in `x`, or of its quietest place (`quiet`: whether it is one). */
function gapIn(x: Int16Array<ArrayBuffer>): { at: number; quiet: boolean } {
  let best = { at: x.length, level: Infinity };
  for (let a = 0; a + GAP <= x.length; a += GAP / 6) {
    const l = level(x.slice(a, a + GAP).buffer);
    if (l < best.level) best = { at: a + GAP / 2, level: l };
    if (l <= SOUND_RMS) break;
  }
  return { at: best.at, quiet: best.level <= SOUND_RMS };
}

/** `next` without the words it begins with that `prev` ended with (two or more). */
export function withoutRepeat(prev: string, next: string): string {
  const w = (t: string) => t.split(/\s+/).filter(Boolean);
  const plain = (x: string[]) => x.map((t) => t.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "")).join(" ");
  const [a, b] = [w(prev), w(next)];
  for (let k = Math.min(a.length, b.length); k >= 2; k--) if (plain(a.slice(-k)) === plain(b.slice(0, k))) return b.slice(k).join(" ");
  return next;
}

/** A piece of sound not answered for yet; `end`: the words before it were asked for here. */
type Kept = { b: ArrayBuffer; at: number; quiet: boolean; end?: boolean };

export class Hearing {
  private stream: MediaStream | null = null;
  private audio: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private ws: WebSocket | null = null;
  private waiting: ArrayBuffer[] = [];
  private dead = false;
  /** Told of each answer after a stop; `sentence`: it ends one, `empty`: with no words. */
  private finishing: ((sentence: boolean, empty?: boolean) => void) | null = null;
  private opened: Promise<void>;
  /** The microphone's sound comes in from now on (or it failed). */
  readonly hears: Promise<void>;
  /** On a call: the sound not answered for, whether the stream is up, how often it failed in a row. */
  private kept: Kept[] = [];
  private up = false;
  private fails = 0;
  private everUp = false;
  private sounding = false;
  private soundAt = -Infinity;
  /** It has words of a sentence it has not ended. */
  private midway = false;
  /** While the gap between two words is looked for: what came since, not sent on yet. */
  private held: Int16Array<ArrayBuffer> | null = null;
  private gap: (() => void) | null = null;
  private answeredAt = 0;
  /** The last sentence; `again`: the same, on a new stream, which may hear the end of it once more. */
  private lastSaid = "";
  private again = "";
  /** Until then an empty answer may be to an end asked for before. */
  private staleTill = 0;
  /** From the start: until the microphone was open, until its first sound was in. */
  readonly took: { micMs: number | null; soundMs: number | null } = { micMs: null, soundMs: null };
  private readonly began = performance.now();
  private silentLooks = 0;
  private watching: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly address: () => Promise<string>,
    private readonly on: HearingOn,
    private readonly keep: KeepOn | null = null,
  ) {
    this.opened = keep ? Promise.resolve() : this.open();
    if (keep) void this.openAgain();
    this.opened.catch((e) => this.fail(e));
    this.hears = this.mic(keep?.stream).catch((e) => this.fail(e, true));
    if (keep) this.watch();
  }

  /** On a call: the sound comes in pieces all the time, silence too. None for DEAF looks: the audio device or its renderer
   *  failed, and it is opened again. (Looks, not a clock: a page that stood still for a while still has its pieces coming.) */
  private watch(): void {
    this.watching = setInterval(() => {
      if (!this.stream || ++this.silentLooks < DEAF) return;
      this.silentLooks = 0;
      void this.audio?.close().catch(() => {});
      this.audio = this.node = this.source = null;
      this.mic(this.stream).catch(() => {});
    }, 500);
  }

  private async mic(given?: MediaStream): Promise<void> {
    if (!given && !navigator.mediaDevices?.getUserMedia) throw new Error("this device has no microphone");
    // Once the key is dealt with: making it can hold the page for half a second, and a voice that is speaking stops first.
    if (!given) await null;
    // What hears the sound is made ready while the microphone opens: what an open microphone gives before it is lost.
    const audio = (this.audio = new AudioContext({ sampleRate: RATE }));
    const ready = this.listener(audio);
    ready.catch(() => {});
    const stream = given ?? (await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }));
    if (this.dead) return given ? undefined : stream.getTracks().forEach((t) => t.stop());
    this.stream = stream;
    this.took.micMs ??= Math.round(performance.now() - this.began);
    if (!given) stream.getAudioTracks()[0]!.onended = () => this.fail(new Error("the microphone went away"), true);
    await ready.catch((e) => this.audio === audio && this.fail(e));
    if (this.dead || this.audio !== audio) return;
    const node = (this.node = new AudioWorkletNode(audio, "vc-dictation", { numberOfOutputs: 0 }));
    node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => this.sound(e.data);
    this.listenTo(this.stream);
  }

  /** What hears the sound, loaded into `audio`. The browser fails to load it now and then ("Unable to load a worklet's
   *  module", twice on a busy box on 2026-12-28): asked again, up to LOADS times. */
  private async listener(audio: AudioContext): Promise<void> {
    for (let n = 1; ; n++) {
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
      try {
        return await audio.audioWorklet.addModule(url);
      } catch (e) {
        if (n === LOADS || this.dead || this.audio !== audio) throw e;
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  }

  /** The call took another microphone. */
  listenTo(stream: MediaStream): void {
    this.stream = stream;
    if (!this.audio || !this.node) return;
    this.source?.disconnect();
    this.source = this.audio.createMediaStreamSource(stream);
    this.source.connect(this.node);
  }

  /** Something that may be his voice was heard in the last `ms`. */
  heardWithin(ms: number): boolean {
    return performance.now() - this.soundAt < ms;
  }

  /** A piece from the microphone. */
  sound(b: ArrayBuffer): void {
    this.silentLooks = 0;
    this.took.soundMs ??= Math.round(performance.now() - this.began);
    this.sounding = level(b) > SOUND_RMS;
    if (this.sounding) this.soundAt = performance.now();
    if (!this.held) return this.send(b);
    const all = new Int16Array(this.held.length + b.byteLength / 2);
    all.set(this.held);
    all.set(new Int16Array(b), this.held.length);
    this.held = all;
    if (all.length >= (GAP_MAX * RATE) / 20 || gapIn(all).quiet) this.gap?.();
  }

  private async open(): Promise<void> {
    const url = await this.address();
    if (this.dead) return;
    const ws = (this.ws = new WebSocket(url));
    ws.onmessage = (e) => ws === this.ws && this.message(JSON.parse(String(e.data)) as { message_type?: string; text?: string; error?: string });
    await new Promise<void>((ok, no) => {
      const t = setTimeout(() => no(new Error("the transcriber did not answer")), OPEN_MS);
      ws.onopen = () => (clearTimeout(t), ok());
      ws.onclose = () => (clearTimeout(t), no(new Error("the transcriber hung up")), ws === this.ws && this.lost(new Error("the transcriber hung up")));
    });
    if (this.keep) {
      this.up = true;
      this.keep.opened?.(this.everUp);
      this.again = this.lastSaid;
      this.everUp = true;
      for (const k of this.kept) this.give(k.b, k.end);
    }
    for (const b of this.waiting.splice(0)) this.send(b);
  }

  /** On a call: open the stream, however often it takes; the sound waits in `kept`. */
  private async openAgain(): Promise<void> {
    clearTimeout(this.retry);
    try {
      await this.open();
    } catch (e) {
      this.lost(e);
    }
  }

  private lost(e: unknown): void {
    if (this.dead) return;
    if (!this.keep) return this.fail(e);
    const ws = this.ws;
    this.ws = null;
    this.up = false;
    ws?.close();
    clearTimeout(this.retry);
    this.retry = setTimeout(() => void this.openAgain(), AGAIN_MS[Math.min(this.fails++, AGAIN_MS.length - 1)]);
  }

  private give(b: ArrayBuffer, commit = false): void {
    this.ws!.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: base64(b), ...(commit ? { commit: true } : {}) }));
  }

  private send(b: ArrayBuffer, commit = false): void {
    if (this.dead) return;
    if (this.keep) {
      this.kept.push({ b, at: performance.now(), quiet: level(b) <= SOUND_RMS, ...(commit ? { end: true } : {}) });
      if (this.kept.length > KEEP_MAX) this.kept.shift();
      if (this.up && this.ws?.readyState === WebSocket.OPEN) this.give(b, commit);
      return;
    }
    if (this.ws?.readyState !== WebSocket.OPEN) return void this.waiting.push(b);
    this.give(b, commit);
  }

  /** How much of `kept` a sentence's answer is for: up to the pause that ended it (the first one: he may have gone on
   *  since, and paused again), or by the clock in a room that is never quiet. */
  private answered(): number {
    const end = this.kept.findIndex((k) => k.end);
    const all = end < 0 ? this.kept.length : end;
    let quiet = 0;
    for (let i = this.kept.findIndex((k) => !k.quiet); i >= 0 && i < all; i++) {
      quiet = this.kept[i]!.quiet ? quiet + 1 : 0;
      if (quiet === PAUSE_PIECES) return i + 1;
    }
    const n = this.kept.findIndex((k) => k.at > this.answeredAt - PAUSE_MS);
    return Math.min(all, n < 0 ? all : n);
  }

  private message(m: { message_type?: string; text?: string; error?: string }): void {
    if (this.dead) return;
    let text = (m.text ?? "").trim();
    if (this.again && text) text = withoutRepeat(this.again, text);
    if (m.message_type === "partial_transcript") {
      this.midway = !!text;
      if (text) this.on.partial(text);
      this.finishing?.(false);
    } else if (m.message_type === "committed_transcript") {
      this.fails = 0;
      this.midway = false;
      this.answeredAt = performance.now();
      if (this.keep) {
        // The answer to an end asked for with nothing said since says nothing about the sound after it.
        if (m.text?.trim() || this.answeredAt > this.staleTill) this.kept.splice(0, this.answered());
        if (m.text?.trim()) {
          this.lastSaid = m.text;
          this.again = "";
        }
      }
      if (text) this.on.sentence(text);
      this.finishing?.(true, !m.text?.trim());
    } else if (m.error || /error|exceeded|throttled|limit/.test(m.message_type ?? "")) {
      // Asked to finish with nothing left to hear: that is the end, not a failure.
      if (this.finishing && !this.keep) this.finishing(true, true);
      else this.lost(new Error(`the transcriber stopped (${m.message_type})`));
    }
  }

  private fail(e: unknown, mic = false): void {
    if (this.dead) return;
    this.close();
    const why = (e as Error)?.message || String(e);
    this.on.failed(mic ? `Microphone access denied or unavailable: ${why}. Check Windows Settings → Privacy → Microphone, and the system's default input device.` : `Dictation stopped: ${why}.`);
  }

  /** On a call: `done` is called when every word said up to now is in `sentence`, at that very answer; listening goes on,
   *  and what is said meanwhile comes after it. `done(false)`: the transcriber could not be reached in LAST_MAX_MS; what
   *  it had not heard is kept and comes later. One at a time. */
  async cut(done: (heard: boolean) => void): Promise<void> {
    await new Promise((r) => setTimeout(r, TAIL_MS));
    let after = new Int16Array(0);
    if (this.sounding && !this.dead) {
      this.held = new Int16Array(0);
      await new Promise<void>((r) => {
        this.gap = r;
        setTimeout(r, GAP_MAX * 100); // the microphone gives nothing
      });
      const held = this.held;
      this.held = this.gap = null;
      const { at } = gapIn(held);
      if (at) this.send(held.slice(0, at).buffer);
      after = held.slice(at);
    }
    // Not a sound since the last sentence came back: all of it is in. (Unless it still has one open: left so, it says that
    // one again after the send, for as long as nothing is heard: 34 s on 2026-12-28.)
    if (this.dead || (this.up && !after.length && !this.midway && this.kept.every((k) => k.quiet))) return done(true);
    await new Promise<void>((ok) => {
      let ends = 0;
      let patience = CUT_MS;
      const over = (heard: boolean) => {
        clearTimeout(quiet);
        clearTimeout(most);
        this.finishing = null;
        this.staleTill = performance.now() + STALE_MS;
        if (heard) this.kept.splice(0, this.kept.map((k) => !!k.end).lastIndexOf(true) + 1);
        else this.kept = this.kept.filter((k) => !k.end);
        done(heard);
        ok();
      };
      // It says nothing: asked again on a new stream, with the sound it has not answered for (lost, open).
      const silent = () => {
        ends = 0;
        if (this.up) this.lost(new Error("the transcriber did not answer"));
        quiet = setTimeout(silent, (patience *= 2));
      };
      let quiet = setTimeout(silent, patience);
      const most = setTimeout(() => over(false), LAST_MAX_MS);
      // Two ends are asked for: the second one's answer has no words, and with it all are in. Sentences that pauses ended
      // may be answered first.
      this.finishing = (sentence, empty) => {
        if (sentence) ends++;
        if (this.dead || (ends >= 2 && sentence && empty)) return over(true);
        clearTimeout(quiet);
        quiet = ends >= 2 ? setTimeout(() => over(true), SECOND_MS) : setTimeout(silent, patience);
      };
      this.send(new ArrayBuffer(END_BYTES), true);
      this.send(new ArrayBuffer(END_BYTES), true);
      if (after.length) this.send(after.buffer);
    });
  }

  /** Stop listening; resolves when the last words are in (or have taken too long). */
  async finish(quick = false): Promise<void> {
    // He has been silent for a while and its words are in: they are taken as they stand.
    if (quick && !this.dead && !this.heardWithin(DONE_MS)) {
      this.micOff();
      return this.close();
    }
    await new Promise((r) => setTimeout(r, TAIL_MS));
    this.micOff();
    if (this.dead) return;
    const { micMs, soundMs } = this.took;
    if (micMs !== null && soundMs === null && performance.now() - this.began - micMs > MUTE_MS) return this.fail(new Error("no sound came from it"), true);
    await this.opened.catch(() => {});
    if (this.dead) return;
    // Two ends are asked for: the second one's answer has no words, and with it all are in. Sentences that pauses ended
    // may be answered first, more than one when the transcriber is behind.
    const answered = await new Promise<boolean>((ok) => {
      let ends = 0;
      let quiet = setTimeout(() => ok(false), LAST_MS);
      const most = setTimeout(() => ok(false), LAST_MAX_MS);
      const done = (all: boolean) => (clearTimeout(quiet), clearTimeout(most), ok(all));
      this.finishing = (sentence, empty) => {
        if (sentence) ends++;
        if (this.dead || (ends >= 2 && sentence && empty)) return done(true);
        clearTimeout(quiet);
        quiet = ends >= 2 ? setTimeout(() => done(true), SECOND_MS) : setTimeout(() => done(false), LAST_MS);
      };
      this.send(new ArrayBuffer(END_BYTES), true);
      this.send(new ArrayBuffer(END_BYTES), true);
    });
    if (answered) this.close();
    else this.fail(new Error("the transcriber did not send the last words"));
  }

  private micOff(): void {
    // A call's microphone is the call's.
    if (!this.keep) this.stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    this.stream = null;
    void this.audio?.close().catch(() => {});
    this.audio = null;
    this.node = null;
  }

  close(): void {
    this.dead = true;
    clearTimeout(this.retry);
    clearInterval(this.watching);
    this.finishing?.(true);
    this.micOff();
    this.waiting = [];
    this.kept = [];
    this.ws?.close();
  }
}
