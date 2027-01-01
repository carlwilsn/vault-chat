// The microphone dictation hears with. Opening one takes 1.6 to 2 s on Carl's laptop (logs/voice.jsonl, micMs), and what
// is said meanwhile is lost. So while hold to talk is on and vault-chat is the window he is in, one stays ready
// (keepReady): the last PRE_MS of its sound are in memory here, overwritten all the time, and go nowhere. A dictation takes it at the key press, those
// PRE_MS first, and gives it back at its end. A voice call has a microphone of its own: this one is closed for it.
import { listAudioDevices } from "../voiceMic";

export const RATE = 16000;
const PIECE_MS = 50;
const LOADS = 3;
/** From before the press of Space: a dictation starts HOLD_MS (./hold.ts) after it. */
const PRE_MS = 400;
/** He is in another window, or has not touched this one: closed after this. (An open microphone keeps Windows awake.) */
const AWAY_MS = 15_000;
const IDLE_MS = 5 * 60_000;
/** The app starts first. */
const START_MS = 1500;
const LOOK_MS = 1000;
/** Looks with no sound at all, not even a quiet room's, before a ready microphone is opened again (and after one failed);
 *  twice as many each time up to the last: it may be muted. Looks, not a clock: a page that stood still still has its sound coming. */
const DEAF = 3;
const DEAF_MAX = 60;
/** The highest sample of a microphone that gives nothing (src/voiceBrainClient.ts: under 0.0002 of full). */
const NOTHING = 6;

const WORKLET = `registerProcessor("vc-dictation", class extends AudioWorkletProcessor {
  constructor() { super(); this.b = new Int16Array(${(RATE * PIECE_MS) / 1000}); this.n = 0; }
  process(inputs) {
    const x = inputs[0][0];
    if (x) for (let i = 0; i < x.length; i++) {
      this.b[this.n++] = Math.max(-1, Math.min(1, x[i])) * 32767;
      if (this.n === this.b.length) { this.port.postMessage(this.b.slice().buffer); this.n = 0; }
    }
    return true;
  }
});`;

/** What hears the sound did not load: not the microphone's fault. */
export class NoEar extends Error {}

/** A microphone's sound in pieces of 50 ms. Made ready while the microphone opens: what it gives before that is lost. */
export class Ear {
  readonly audio: AudioContext;
  private node: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private stream: MediaStream | null = null;
  private closed = false;
  readonly ready: Promise<void>;

  /** `alone`: it does not run on the speakers' clock, so they are not opened (or kept awake) for it. */
  constructor(sound: (b: ArrayBuffer) => void, alone = false) {
    const audio = (this.audio = new AudioContext({ sampleRate: RATE, ...(alone ? { sinkId: { type: "none" } } : {}) } as AudioContextOptions));
    this.ready = this.load().then(() => {
      if (this.closed) return;
      this.node = new AudioWorkletNode(audio, "vc-dictation", { numberOfOutputs: 0 });
      this.node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => !this.closed && sound(e.data);
      if (this.stream) this.hear(this.stream);
    });
    this.ready.catch(() => {});
  }

  /** The browser fails to load it now and then ("Unable to load a worklet's module", twice on a busy box on 2026-12-28):
   *  asked again, up to LOADS times. */
  private async load(): Promise<void> {
    for (let n = 1; ; n++) {
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
      try {
        return await this.audio.audioWorklet.addModule(url);
      } catch (e) {
        if (n === LOADS || this.closed) throw new NoEar((e as Error)?.message ?? String(e));
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  }

  hear(stream: MediaStream): void {
    this.stream = stream;
    if (this.closed || !this.node) return;
    this.source?.disconnect();
    this.source = this.audio.createMediaStreamSource(stream);
    this.source.connect(this.node);
  }

  close(): void {
    this.closed = true;
    void this.audio.close().catch(() => {});
  }
}

export type MicOn = {
  sound(b: ArrayBuffer): void;
  /** It could not be opened, or went away. */
  failed(e: unknown): void;
};
export type Taken = { open: Promise<void>; release(): void };
type Mic = { ear: Ear; stream: MediaStream | null; open: Promise<void>; input: string | null };

let mic: Mic | null = null;
/** The dictation that has it. */
let holder: MicOn | null = null;
/** The last PRE_MS, while nobody has it. */
let before: ArrayBuffer[] = [];
/** Why it is kept ready (null: it is not). */
export type KeepMic = {
  /** A voice call has the microphone, or is about to. */
  called(): boolean;
  watchCalls(fn: () => void): () => void;
  /** It is open. */
  opened?(): void;
  /** About once a second while it is ready. */
  ready(): void;
};
let keeping: KeepMic | null = null;
/** The system's microphone may be another one now. */
let moved = false;
let silent = 0;
let deaf = DEAF;
let awaySince: number | null = null;
let touchedAt = 0;
let asking = false;
/** The system's microphone is none to keep ready (until the devices change, or he comes back). */
let not = false;
/** One that failed is not opened again before. */
let againAt = 0;
const watchers = new Set<() => void>();
let told = "off";

export const micState = (): "off" | "ready" | "listening" => (holder ? "listening" : mic?.stream ? "ready" : "off");
export function watchMic(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}
function tell(): void {
  if (told === (told = micState())) return;
  watchers.forEach((f) => f());
}

function heard(b: ArrayBuffer): void {
  if (new Int16Array(b).some((x) => x > NOTHING || x < -NOTHING)) {
    silent = againAt = 0;
    deaf = DEAF;
  }
  if (holder) return holder.sound(b);
  before.push(b);
  if (before.length > PRE_MS / PIECE_MS) before.shift();
}

/** The system's microphone; null: he has not allowed one yet (it has no name then), or has none. */
async function systemInput(): Promise<string | null> {
  const d = ((await listAudioDevices().catch(() => null)) ?? []).filter((x) => x.kind === "audioinput");
  const x = d.find((y) => y.deviceId === "default") ?? d[0];
  return x?.label ? `${x.label}|${x.groupId ?? ""}` : null;
}
/** Bluetooth headphones play in telephone quality for as long as their microphone is open: that one is never kept ready. */
const keepable = (input: string | null): input is string => !!input && !/bluetooth|hands-?free/i.test(input);

function open(): Mic {
  const m: Mic = (mic = { ear: new Ear((b) => m === mic && heard(b), true), stream: null, open: Promise.resolve(), input: null });
  silent = 0;
  m.open = (async () => {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("this device has no microphone");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (m !== mic) return stream.getTracks().forEach((t) => t.stop());
    m.stream = stream;
    stream.getAudioTracks()[0]!.onended = () => gone(m, new Error("the microphone went away"));
    void systemInput().then((i) => (m.input ??= i));
    m.ear.hear(stream);
    await m.ear.ready;
    if (m === mic) keeping?.opened?.();
    tell();
  })();
  m.open.catch((e) => gone(m, e));
  return m;
}

function shut(): void {
  const m = mic;
  mic = null;
  before = [];
  m?.stream?.getTracks().forEach((t) => {
    t.onended = null;
    t.stop();
  });
  m?.ear.close();
  tell();
}

function gone(m: Mic, e: unknown): void {
  if (m !== mic) return;
  const h = holder;
  holder = null;
  againAt = performance.now() + deaf * LOOK_MS;
  deaf = Math.min(deaf * 2, DEAF_MAX);
  shut();
  h?.failed(e);
}

/** A dictation starts: it gets the sound from just before now on. One that is still taking in its last word ends there. */
export function takeMic(on: MicOn): Taken {
  // A ready one that gives nothing: a new one, as he would get without it.
  if (mic?.stream && !holder && silent >= 2) shut();
  const had = before;
  before = [];
  holder = on;
  void mic?.ear.audio.resume?.().catch(() => {});
  const m = mic ?? open();
  had.forEach((b) => on.sound(b));
  tell();
  return {
    open: m.open,
    release: () => {
      if (holder !== on) return;
      holder = null;
      silent = 0;
      not = false;
      if (!wanted() || !keepable(m.input)) shut();
      tell();
      look();
    },
  };
}

/** He is in the window, or was a moment ago, and no call has the microphone. */
function wanted(): boolean {
  if (!keeping || keeping.called()) return false;
  const now = performance.now();
  // The document's own answer: while the agent works in the app, the page is told it has the focus (src/appDrive.ts).
  if (!document.hidden && Document.prototype.hasFocus.call(document)) awaySince = null;
  else awaySince ??= now;
  return (awaySince === null || now - awaySince < AWAY_MS) && now - touchedAt < IDLE_MS;
}

/** Open it when it should be ready, close it when not. */
function look(tick = false): void {
  const want = wanted();
  if (holder) return;
  if (!want) return void (mic && shut());
  if (tick && mic?.stream) {
    keeping!.ready();
    if (mic.ear.audio.state === "suspended") silent = 0;
    else if (++silent >= deaf) {
      deaf = Math.min(deaf * 2, DEAF_MAX);
      shut();
    }
  }
  if (asking || (mic ? !moved : not || awaySince !== null || performance.now() < againAt)) return;
  asking = true;
  void systemInput().then((input) => {
    asking = false;
    if (holder || !wanted()) return;
    if (mic && moved && mic.input !== input) shut();
    moved = false;
    if (mic || awaySince !== null) return;
    if (keepable(input)) open().input = input;
    else not = true;
  });
}

/** Keep one ready from now on (`after` ms: the app starts first), while he is in the window; the answer ends it. */
export function keepReady(as: KeepMic, after = START_MS): () => void {
  const again = () => {
    not = false;
    look();
  };
  // Blurred to a frame inside the page, the document still has the focus: asked, not taken from the event.
  const left = () => look();
  const touched = () => {
    touchedAt = performance.now();
    if (mic?.ear.audio.state === "suspended") void mic.ear.audio.resume().catch(() => {});
    if (!mic) look();
  };
  let change: ReturnType<typeof setTimeout> | undefined;
  const devices = () => {
    clearTimeout(change);
    change = setTimeout(() => {
      moved = true;
      againAt = 0;
      again();
    }, 500);
  };
  const inputs = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
  const start = setTimeout(() => {
    keeping = as;
    touched();
  }, after);
  const looking = setInterval(() => look(true), LOOK_MS);
  for (const t of inputs) window.addEventListener(t, touched, { capture: true, passive: true });
  window.addEventListener("focus", again);
  window.addEventListener("blur", left);
  document.addEventListener("visibilitychange", left);
  navigator.mediaDevices?.addEventListener?.("devicechange", devices);
  // A call opens its own: this one is closed before it does.
  const off = as.watchCalls(() => look());
  return () => {
    keeping = null;
    moved = not = false;
    againAt = 0;
    deaf = DEAF;
    off();
    clearTimeout(start);
    clearTimeout(change);
    clearInterval(looking);
    for (const t of inputs) window.removeEventListener(t, touched, { capture: true });
    window.removeEventListener("focus", again);
    window.removeEventListener("blur", left);
    document.removeEventListener("visibilitychange", left);
    navigator.mediaDevices?.removeEventListener?.("devicechange", devices);
    look();
  };
}
