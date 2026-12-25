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

const RATE = 16000;
/** What the mic still takes in after a stop: the end of the last word. */
const TAIL_MS = 150;
/** After a stop the transcriber is waited for while it still answers: this long with no answer, and never longer than
 *  LAST_MAX_MS. */
const LAST_MS = 2500;
const LAST_MAX_MS = 10_000;
/** The silence each end is sent with (0.4 s): Scribe hangs up, its last words unsent, on an end with under 0.3 s of sound. */
const END_BYTES = RATE * 0.4 * 2;
const OPEN_MS = 8000;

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

export class Hearing {
  private stream: MediaStream | null = null;
  private audio: AudioContext | null = null;
  private ws: WebSocket | null = null;
  private waiting: ArrayBuffer[] = [];
  private dead = false;
  /** Told of each answer after a stop; `sentence`: it ends one. */
  private finishing: ((sentence: boolean) => void) | null = null;
  private opened: Promise<void>;

  constructor(
    private readonly address: () => Promise<string>,
    private readonly on: HearingOn,
  ) {
    this.opened = this.open();
    this.opened.catch((e) => this.fail(e));
    this.mic().catch((e) => this.fail(e, true));
  }

  private async mic(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("this device has no microphone");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (this.dead) return stream.getTracks().forEach((t) => t.stop());
    this.stream = stream;
    stream.getAudioTracks()[0]!.onended = () => this.fail(new Error("the microphone went away"), true);
    const audio = (this.audio = new AudioContext({ sampleRate: RATE }));
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    try {
      await audio.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (this.dead) return;
    const node = new AudioWorkletNode(audio, "vc-dictation", { numberOfOutputs: 0 });
    node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => this.send(e.data);
    audio.createMediaStreamSource(stream).connect(node);
  }

  private async open(): Promise<void> {
    const url = await this.address();
    if (this.dead) return;
    const ws = (this.ws = new WebSocket(url));
    ws.onmessage = (e) => this.message(JSON.parse(String(e.data)) as { message_type?: string; text?: string; error?: string });
    await new Promise<void>((ok, no) => {
      const t = setTimeout(() => no(new Error("the transcriber did not answer")), OPEN_MS);
      ws.onopen = () => (clearTimeout(t), ok());
      ws.onclose = () => (clearTimeout(t), no(new Error("the transcriber hung up")), this.fail(new Error("the transcriber hung up")));
    });
    for (const b of this.waiting.splice(0)) this.send(b);
  }

  private send(b: ArrayBuffer, commit = false): void {
    if (this.dead) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return void this.waiting.push(b);
    this.ws.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: base64(b), ...(commit ? { commit: true } : {}) }));
  }

  private message(m: { message_type?: string; text?: string; error?: string }): void {
    if (this.dead) return;
    const text = (m.text ?? "").trim();
    if (m.message_type === "partial_transcript") {
      if (text) this.on.partial(text);
      this.finishing?.(false);
    } else if (m.message_type === "committed_transcript") {
      if (text) this.on.sentence(text);
      this.finishing?.(true);
    } else if (m.error || /error|exceeded|throttled|limit/.test(m.message_type ?? "")) {
      // Asked to finish with nothing left to hear: that is the end, not a failure.
      if (this.finishing) this.finishing(true);
      else this.fail(new Error(`the transcriber stopped (${m.message_type})`));
    }
  }

  private fail(e: unknown, mic = false): void {
    if (this.dead) return;
    this.close();
    const why = (e as Error)?.message || String(e);
    this.on.failed(mic ? `Microphone access denied or unavailable: ${why}. Check Windows Settings → Privacy → Microphone, and the system's default input device.` : `Dictation stopped: ${why}.`);
  }

  /** Stop listening; resolves when the last words are in (or have taken too long). */
  async finish(): Promise<void> {
    await new Promise((r) => setTimeout(r, TAIL_MS));
    this.micOff();
    if (this.dead) return;
    await this.opened.catch(() => {});
    if (this.dead) return;
    // Two ends are asked for. A sentence a pause had just ended may answer first, so the last words are sure to be in
    // only with the second answer.
    const answered = await new Promise<boolean>((ok) => {
      let ends = 0;
      let quiet = setTimeout(() => ok(false), LAST_MS);
      const most = setTimeout(() => ok(false), LAST_MAX_MS);
      const done = (all: boolean) => (clearTimeout(quiet), clearTimeout(most), ok(all));
      this.finishing = (sentence) => {
        if (this.dead || (sentence && ++ends === 2)) return done(true);
        clearTimeout(quiet);
        quiet = setTimeout(() => done(false), LAST_MS);
      };
      this.send(new ArrayBuffer(END_BYTES), true);
      this.send(new ArrayBuffer(END_BYTES), true);
    });
    if (answered) this.close();
    else this.fail(new Error("the transcriber did not send the last words"));
  }

  private micOff(): void {
    this.stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    this.stream = null;
    void this.audio?.close().catch(() => {});
    this.audio = null;
  }

  close(): void {
    this.dead = true;
    this.finishing?.(true);
    this.micOff();
    this.waiting = [];
    this.ws?.close();
  }
}
