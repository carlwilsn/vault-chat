// The New voice's call, on any device (laptop, phone): the device
// is only a microphone and a speaker. Its audio goes to the box over WebRTC on
// the tailnet (server/voiceBrain.ts → voice-pipeline/bot.py); the box hears,
// asks the conversation's own pi agent (the voice IS the agent), and speaks
// pi's reply back as this call's audio track. Nothing here talks to a model,
// keeps a transcript or routes typed text: what Carl types goes to the chat as
// always, and the box speaks its reply into the call.
//
// Shaped like the ElevenLabs SDK's conversation object the clients already
// drive (setMicMuted, setVolume, get…ByteFrequencyData, endSession), so the
// waves, mute and end work unchanged. The mode (listening / thinking /
// speaking) is read from the audio itself: the bot's track playing is
// "speaking"; Carl having just spoken and nothing playing yet is "thinking".
// The reply plays through an <audio> element (not Web Audio), so the browser's
// echo cancellation sees it (WebView2 and Safari cancel only what they play).

import { agentActs } from "./agentStep";
export type BrainDevice = "laptop" | "phone";
export type BrainMode = "listening" | "thinking" | "speaking";

/** POST to the box; resolves with the JSON body or throws with the box's words. */
export type BrainPost = (path: string, body: Record<string, unknown>) => Promise<any>;

export type BrainOptions = {
  post: BrainPost;
  convId: string;
  device: BrainDevice;
  inputDeviceId?: string;
  outputDeviceId?: string;
  /** The box does not listen: his words are heard here and go into the text box (src/dictation/call.ts). */
  deaf?: boolean;
  /** The call's microphone is open, or another one took its place. A promise: when his words are heard from it (deaf). */
  onMic?: (mic: MediaStream) => void | Promise<void>;
  /** The microphone gives digital silence and opening it again did not help; false: it is heard again. */
  onMicDead?: (dead: boolean) => void;
  onConnect?: () => void;
  onMode?: (mode: BrainMode) => void;
  /** The call ended without endSession (the network, the box). */
  onDisconnect?: (d: { reason: string; message?: string }) => void;
  log?: (ev: string, data: Record<string, unknown>) => void;
  /** [tests] */
  deps?: Partial<BrainDeps>;
};

type BrainDeps = {
  getUserMedia: (c: MediaStreamConstraints) => Promise<MediaStream>;
  peer: () => RTCPeerConnection;
  audioContext: () => AudioContext;
  audioElement: () => HTMLAudioElement;
  now: () => number;
};

const defaultDeps = (): BrainDeps => ({
  getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
  peer: () => new RTCPeerConnection(),
  audioContext: () => new AudioContext(),
  audioElement: () => {
    const el = document.createElement("audio");
    el.autoplay = true;
    return el;
  },
  now: () => Date.now(),
});

/** Carl's mic level that counts as speech, and the bot's that counts as audible (0..1 RMS). */
export const SPEECH_RMS = 0.02;
export const PLAYING_RMS = 0.01;
/** The bot's audio quiet this long: it stopped speaking. Carl quiet this long after speaking: his turn is over. */
export const SPEAKING_HANG_MS = 400;
export const TURN_END_MS = 350;
/** "Thinking" never shows longer than this without audio (a turn that says nothing, a skipped turn). */
export const THINKING_MAX_MS = 20_000;
/** Barge-in in two stages. Here on the device: Carl's voice above this (well above the echo the browser's canceller
 *  leaves) for BARGE_MS while the reply plays DUCKS it at once (to DUCK_GAIN, -20 dB) and tells the box, which holds
 *  the reply's playhead (voice-pipeline/bot.py Hold) while its word gate decides: his words cut it (a real barge-in);
 *  a "mm-hmm", a cough or a keyboard let it go on from where it held, nothing lost. A click or a key while it is
 *  ducked is a real interruption at once. The sound comes back once he has been quiet UNDUCK_MS (the box resumes a
 *  moment later), or when the reply stops. Muting it outright stopped it on 3 of 4 coughs and mm-hmms (the bench). */
export const BARGE_RMS = 0.05;
export const BARGE_MS = 75;
export const DUCK_GAIN = 0.1;
export const UNDUCK_MS = 300;
/** Ducked by a barge-in this long while the reply still plays: the box did not take it as an interruption (or what
 *  set it off was never him: the reply's own echo, a fan under AGC), so the sound comes back and stays for the rest of
 *  that reply. */
export const DUCK_MAX_MS = 2_500;
/** How often the device's playout delay (jitter buffer + output + half the round trip) is read while the reply plays:
 *  the box counts a word heard only if it started playing HERE before the duck (heard-only record). */
export const PLAYOUT_EVERY_MS = 2_000;
/** The reply's audio arriving while its element is paused (a play() the WebView refused): asked again this often. */
export const REPLAY_EVERY_MS = 1_000;
/** How often the levels are read. */
export const TICK_MS = 25;
/** On a call whose words are heard here: "connected" waits for that, this long at most. */
const HEARD_MS = 2000;
/** No sample above this (0..1): the microphone gives nothing. A quiet room on his laptop is 5 times it at least; a dead
 *  microphone gave under 0.0002 while the reply played, 0.00003 otherwise (the recordings of 2026-12-28). */
export const NOTHING = 0.00025;
/** Nothing for this long: it is opened again, and given NOTHING_TRY_MS to be heard. Not heard: again after this, twice as
 *  long each time up to the last. */
export const NOTHING_MS = 3_000;
const NOTHING_LOOKS = 10;
export const NOTHING_TRY_MS = 1_200;
const REOPEN_MS = [10_000, 20_000, 40_000, 60_000];
/** The window his level is measured over: longer than a tick, so every sample counts. At 512 (10.7 ms read every
 *  25 ms) more than half his voice went unseen, a gap between syllables reset the barge-in clock, and the reply went
 *  silent late (replayed over the recorded questions: p90 0.36 s → 0.21 s at 2048; the same threshold and the same
 *  75 ms of voice, so a keyboard's 12 ms clicks still never count). The waves keep their own 512 analyser. */
export const LEVEL_FFT = 2048;

/** His voice, not a keyboard: the level above SPEECH_RMS in at least SPEECH_TICKS of the last SPEECH_WINDOW ticks
 *  (250 ms). Speech is loud nearly every tick; typing is short clicks (a tick or two each, 60–240 ms apart) and used to
 *  turn "thinking" on with no words at all (the roleplay: 22 s of keyboard clatter, "thinking" shown, nothing said). */
export const SPEECH_WINDOW = 10;
export const SPEECH_TICKS = 7;
/** Pure: the next window (a bit per tick, newest lowest) and whether it is his voice. */
export function voiced(bits: number, loud: boolean): { bits: number; voice: boolean } {
  const next = ((bits << 1) | (loud ? 1 : 0)) & ((1 << SPEECH_WINDOW) - 1);
  let n = 0;
  for (let b = next; b; b &= b - 1) n++;
  return { bits: next, voice: n >= SPEECH_TICKS };
}

/** A dropped connection is offered again once (on the same call: the box keeps it) before the call is given up;
 *  at most once a minute, and the new connection has this long to come up. */
export const RECONNECT_EVERY_MS = 60_000;
export const RECONNECT_MS = 10_000;

/** A move the box has not answered: asked again after MOVE_TRY_MS, a MOVE_GAP_MS apart, for MOVE_MS in all. */
export const MOVE_TRY_MS = 1_500;
export const MOVE_GAP_MS = 300;
export const MOVE_MS = 6_000;
/** A move silences the old chat's reply here at the press: the box stops it in about 75 ms, but up to 2.2 s already
 *  sent went on sounding. The sound is back once the box has answered and the track has been quiet this long: longer
 *  than a pause inside a reply (at most 0.6 s), shorter than any new reply takes (1.4 s at best). */
export const MOVE_QUIET_MS = 700;
/** Still no such quiet this long after the box's answer: the sound is back anyway, so a call never stays silent. */
export const MOVE_HUSH_MAX_MS = 4_000;

/** Pure: the call's mode from what the levels did and when. */
export function brainMode(s: { now: number; lastPlaying: number; lastSpeech: number; speechSince: number | null; thinkingSince: number | null }): BrainMode {
  if (s.now - s.lastPlaying < SPEAKING_HANG_MS) return "speaking";
  if (s.thinkingSince !== null && s.now - s.thinkingSince < THINKING_MAX_MS) return "thinking";
  return "listening";
}

function rms(a: Float32Array): number {
  let s = 0;
  for (const v of a) s += v * v;
  return Math.sqrt(s / Math.max(1, a.length));
}

export class BrainConversation {
  readonly callId: string;
  private pc: RTCPeerConnection;
  private mic: MediaStream;
  private ctx: AudioContext;
  private el: HTMLAudioElement;
  private inAn: AnalyserNode;
  /** His level, for barge-in and the call's mode (LEVEL_FFT). */
  private levelAn: AnalyserNode;
  private outAn: AnalyserNode | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ended = false;
  private mode: BrainMode = "listening";
  private lastPlaying = 0;
  private lastSpeech = 0;
  private speechSince: number | null = null;
  private thinkingSince: number | null = null;
  private muted = false;
  /** Moves asked for so far: the newest one counts. */
  private moves = 0;
  /** The chat the box last had the call in, and whether a move is unanswered. */
  private chat: string;
  private moving = false;
  /** A move silenced the old chat's reply: since when, and when the box answered (null: not yet). */
  private hush: { at: number; answeredAt: number | null } | null = null;
  private volume = 1;
  /** The box does not listen: nothing here takes his sound for a turn or an interruption (BrainOptions.deaf). */
  readonly deaf: boolean;
  /** His loudest level of the last second (deaf). */
  private peaks: { at: number; level: number }[] = [];
  /** The microphone gives nothing: since when, in how many looks. */
  private nothing: { at: number; looks: number } | null = null;
  private micDead = false;
  private reopening = false;
  private reopens = 0;
  private reopenAt = -Infinity;
  private micSource: MediaStreamAudioSourceNode | null = null;
  /** The reply is silenced here because Carl started talking over it (local barge-in). */
  private ducked = false;
  private bargeSince: number | null = null;
  /** The last SPEECH_WINDOW ticks of his level (voiced()). */
  private loudBits = 0;
  /** When the reply was silenced (barge-in), and whether a long one gave the sound back for the rest of this reply. */
  private duckedAt = 0;
  private duckHeld = false;
  /** The element's last refused play() (its message), when play() was last asked, and the gesture retry's remover. */
  private playError: string | null = null;
  private replayAt = -Infinity;
  private unGesture: (() => void) | null = null;
  /** The stretch of reply now audible: when it started, how often and how long it was silenced, whether its element
   *  was paused under it. Said once when it ends ("voice brain playback"), so a call he heard nothing of says why. */
  private stretch: { at: number; ducks: number; duckedMs: number; capped: number; pausedTicks: number } | null = null;
  /** The device's playout delay behind the box (ms), last read from the connection's stats, and when. */
  private playoutMs: number | null = null;
  private playoutAt = -Infinity;
  /** Its parts at that reading, and the receive buffer's running totals then (WebRTC only counts up). */
  private playoutParts: { bufferMs: number; outputMs: number; rttMs: number } | null = null;
  private jitterSeen = { delay: 0, count: 0 };
  /** While ducked: a click or a key here confirms the interruption (removes itself). */
  private unConfirm: (() => void) | null = null;
  /** Offering the dropped connection again (reconnect), and when that last happened. */
  private reconnecting = false;
  private reconnectAt = -Infinity;

  private constructor(
    private o: BrainOptions,
    private d: BrainDeps,
    parts: { callId: string; pc: RTCPeerConnection; mic: MediaStream; ctx: AudioContext; el: HTMLAudioElement; inAn: AnalyserNode; levelAn: AnalyserNode; deaf: boolean },
  ) {
    this.deaf = parts.deaf;
    this.callId = parts.callId;
    this.chat = o.convId;
    this.pc = parts.pc;
    this.mic = parts.mic;
    this.ctx = parts.ctx;
    this.el = parts.el;
    this.inAn = parts.inAn;
    this.levelAn = parts.levelAn;
    this.watchTrack();
  }

  /** Open the mic, start the call on the box, connect. Throws (a refused mic, the box's error) and leaves nothing open.
   *  The mic (about a second on Windows) and the box go side by side: the connection is offered with an empty sender,
   *  and the mic's track goes into it. Connected is said once both are there. */
  static async start(o: BrainOptions): Promise<BrainConversation> {
    const d = { ...defaultDeps(), ...(o.deps ?? {}) };
    const t0 = d.now();
    const steps: Record<string, number> = {};
    const step = <T>(name: string, p: Promise<T>): Promise<T> => p.then((v) => ((steps[name] = d.now() - t0), v));
    const opened = step("micMs", d.getUserMedia({
      audio: { ...(o.inputDeviceId ? { deviceId: { exact: o.inputDeviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    }));
    const heard = opened.then(o.onMic, () => {});
    let pc: RTCPeerConnection | null = null;
    let ctx: AudioContext | null = null;
    let callId: string | null = null;
    let conv: BrainConversation | null = null;
    try {
      pc = d.peer();
      const sender = pc.addTransceiver("audio", { direction: "sendrecv" }).sender;
      const offered = pc;
      let track: RTCTrackEvent | null = null;
      offered.ontrack = (ev) => (track = ev);
      const answered = (async () => {
        const call = await step("callMs", o.post("/api/v1/brain/call", { convId: o.convId, device: o.device, ...(o.deaf ? { hears: false } : {}) }));
        if (!call?.callId) throw new Error(call?.error ?? "the box did not start the call");
        callId = String(call.callId);
        await offered.setLocalDescription(await offered.createOffer());
        // All candidates in the offer (no trickle): the tailnet address is among them.
        await new Promise<void>((res) => {
          if (offered.iceGatheringState === "complete") return res();
          offered.addEventListener("icegatheringstatechange", () => offered.iceGatheringState === "complete" && res());
          setTimeout(res, 2000);
        });
        steps.iceMs = d.now() - t0;
        const ans = await o.post("/api/v1/brain/offer", { callId, sdp: offered.localDescription!.sdp, type: offered.localDescription!.type });
        if (!ans?.sdp) throw new Error(ans?.error ?? "the box's voice pipeline did not answer");
        await offered.setRemoteDescription({ sdp: ans.sdp, type: ans.type });
        steps.answerMs = d.now() - t0;
        return call;
      })();
      answered.catch(() => {});
      const mic = await opened;
      ctx = d.audioContext();
      void ctx.resume?.().catch(() => {});
      const inAn = ctx.createAnalyser();
      inAn.fftSize = 512;
      const levelAn = ctx.createAnalyser();
      levelAn.fftSize = LEVEL_FFT;
      const src = ctx.createMediaStreamSource(mic);
      src.connect(inAn);
      src.connect(levelAn);
      const el = d.audioElement();
      if (o.outputDeviceId && typeof (el as any).setSinkId === "function") await (el as any).setSinkId(o.outputDeviceId).catch(() => {});
      await sender.replaceTrack(mic.getAudioTracks()[0] ?? null);
      const call = await answered;
      // Not "connected" before his first word would be heard.
      if (call.hears === false) await Promise.race([heard, new Promise((r) => setTimeout(r, HEARD_MS))]);
      conv = new BrainConversation(o, d, { callId: String(call.callId), pc, mic, ctx, el, inAn, levelAn, deaf: call.hears === false });
      conv.wire();
      o.log?.("voice brain offer", { ms: d.now() - t0, ...steps, model: call.model ?? null });
      // What happened on the connection while the mic opened.
      if (track) pc.ontrack?.(track);
      if (pc.connectionState !== "new") pc.onconnectionstatechange?.(new Event("connectionstatechange"));
      return conv;
    } catch (e) {
      if (conv) conv.teardown();
      void opened.then((m) => m.getTracks().forEach((t) => t.stop()), () => {});
      pc?.close();
      void ctx?.close?.().catch(() => {});
      // The call the box already started (or is starting) ends with it.
      const end = () => void (callId && o.post(`/api/v1/brain/call/${encodeURIComponent(callId)}/end`, {}).catch(() => {}));
      if (callId) end();
      else setTimeout(end, 5000);
      throw e;
    }
  }

  private wire(): void {
    this.wirePeer(this.pc);
    const buf = new Float32Array(512);
    const lbuf = new Float32Array(LEVEL_FFT);
    this.timer = setInterval(() => this.tick(buf, lbuf), TICK_MS);
  }

  private wirePeer(pc: RTCPeerConnection): void {
    pc.ontrack = (ev) => {
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      this.el.srcObject = stream;
      this.playEl("track");
      const an = this.ctx.createAnalyser();
      an.fftSize = 512;
      this.ctx.createMediaStreamSource(stream).connect(an);
      this.outAn = an;
    };
    let lostAt: number | null = null;
    pc.onconnectionstatechange = () => {
      // A connection this call replaced (reconnect) closing is not the call's.
      if (pc !== this.pc) return;
      const s = pc.connectionState;
      this.o.log?.("voice brain connection", { state: s });
      if (s === "connected") {
        lostAt = null;
        if (this.reconnecting) this.o.log?.("voice brain reconnected", { ms: this.d.now() - this.reconnectAt });
        this.reconnecting = false;
        this.o.onConnect?.();
      } else if (s === "failed" || s === "closed") {
        this.lost(s);
      } else if (s === "disconnected") {
        // WebRTC often recovers a short drop by itself: give it 5 s.
        lostAt = this.d.now();
        setTimeout(() => pc === this.pc && lostAt !== null && pc.connectionState === "disconnected" && this.lost("disconnected"), 5000);
      }
    };
  }

  /** Play the reply's element; a refusal is said once (shipped) and asked again on his next click or key. */
  private playEl(why: string): void {
    let p: Promise<void> | undefined;
    try {
      p = this.el.play();
    } catch (e) {
      p = Promise.reject(e);
    }
    void p?.then(
      () => {
        if (this.playError === null) return;
        this.o.log?.("voice brain play", { ok: true, why, after: this.playError });
        this.playError = null;
      },
      (e) => {
        const error = String((e as Error)?.message ?? e).slice(0, 200);
        if (error !== this.playError) this.o.log?.("voice brain play", { error, why });
        this.playError = error;
        this.retryOnGesture();
      },
    );
  }

  private retryOnGesture(): void {
    if (this.unGesture || this.ended || typeof document === "undefined") return;
    const go = () => {
      if (agentActs()) return;
      this.unGesture?.();
      if (!this.ended) this.playEl("gesture");
    };
    document.addEventListener("pointerdown", go, true);
    document.addEventListener("keydown", go, true);
    this.unGesture = () => {
      document.removeEventListener("pointerdown", go, true);
      document.removeEventListener("keydown", go, true);
      this.unGesture = null;
    };
  }

  /** The audible stretch of reply ended: what happened to it, once. */
  private endStretch(now: number): void {
    const s = this.stretch;
    if (!s) return;
    this.stretch = null;
    const el = this.el as HTMLAudioElement & { sinkId?: string };
    this.o.log?.("voice brain playback", {
      ms: now - s.at, ducks: s.ducks, duckedMs: s.duckedMs, capped: s.capped, pausedTicks: s.pausedTicks,
      paused: el.paused ?? null, muted: el.muted ?? null, volume: el.volume, sink: el.sinkId ? "pinned" : "default",
      ctx: (this.ctx as { state?: string }).state ?? null, playError: this.playError,
      ...this.playoutParts,
    });
  }

  /** The box hears of a local barge-in at once, so a page's blocks hold still with the voice (server/voiceBrain.ts duck):
   *  on, what the voice reaches meanwhile waits; off, they go on with the voice (at once
   *  when the reply is still playing; after a moment when it went quiet, unless the box cut it). */
  private duck(on: boolean, resumed = false): void {
    void this.o.post(`/api/v1/brain/call/${encodeURIComponent(this.callId)}/duck`, { on, resumed, ...(on && this.playoutMs !== null ? { playoutMs: this.playoutMs } : {}) }).catch(() => {});
    if (on) this.listenConfirm();
    else this.unConfirm?.();
  }

  /** A click or a key while the voice is ducked: he means it, no words needed (the box cuts the held reply). */
  private listenConfirm(): void {
    if (this.unConfirm || this.ended || typeof document === "undefined") return;
    const go = (by: string) => () => {
      if (agentActs()) return;
      this.unConfirm?.();
      if (!this.ended && this.ducked) void this.o.post(`/api/v1/brain/call/${encodeURIComponent(this.callId)}/duck`, { confirm: by }).catch(() => {});
    };
    const click = go("click");
    const key = go("key");
    document.addEventListener("pointerdown", click, true);
    document.addEventListener("keydown", key, true);
    this.unConfirm = () => {
      document.removeEventListener("pointerdown", click, true);
      document.removeEventListener("keydown", key, true);
      this.unConfirm = null;
    };
  }

  /** The reply's delay from the box to his ears: the receive buffer since the last reading (the
   *  call's average hides a buffer that just grew), the output's latency, half the round trip. */
  private readPlayout(now: number): void {
    if (now - this.playoutAt < PLAYOUT_EVERY_MS || typeof this.pc.getStats !== "function") return;
    this.playoutAt = now;
    void this.pc.getStats().then((stats) => {
      let jitter = 0;
      let rtt = 0;
      stats.forEach((r: any) => {
        if (r.type === "inbound-rtp" && r.kind === "audio" && r.jitterBufferEmittedCount > 0) {
          const seen = this.jitterSeen.count < r.jitterBufferEmittedCount ? this.jitterSeen : { delay: 0, count: 0 }; // a new connection counts from 0
          jitter = ((r.jitterBufferDelay - seen.delay) / (r.jitterBufferEmittedCount - seen.count)) * 1000;
          this.jitterSeen = { delay: r.jitterBufferDelay, count: r.jitterBufferEmittedCount };
        }
        if (r.type === "candidate-pair" && r.nominated && typeof r.currentRoundTripTime === "number") rtt = r.currentRoundTripTime * 1000;
      });
      const ctx = this.ctx as AudioContext & { outputLatency?: number; baseLatency?: number };
      const out = ((ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * 1000;
      this.playoutMs = Math.round(jitter + out + rtt / 2);
      this.playoutParts = { bufferMs: Math.round(jitter), outputMs: Math.round(out), rttMs: Math.round(rtt) };
    }, () => {});
  }

  /** The element's volume: his, turned down by a barge-in, off while a move silences the old reply. */
  private applyVolume(): void {
    this.el.volume = this.hush ? 0 : this.ducked ? this.volume * DUCK_GAIN : this.volume;
  }

  private unhush(why: string): void {
    if (!this.hush) return;
    this.o.log?.("voice move hush", { ms: this.d.now() - this.hush.at, why });
    this.hush = null;
    this.applyVolume();
  }

  private tick(buf: Float32Array, lbuf: Float32Array): void {
    if (this.ended) return;
    const now = this.d.now();
    if (this.outAn) {
      this.outAn.getFloatTimeDomainData(buf);
      if (rms(buf) > PLAYING_RMS) {
        this.lastPlaying = now;
        if (!this.hush) this.thinkingSince = null;
        if (!this.stretch) {
          this.stretch = { at: now, ducks: 0, duckedMs: 0, capped: 0, pausedTicks: 0 };
          // What he waits: the last sound of his voice to the first sound of the reply, both here on his device.
          this.o.log?.("voice brain first sound", { afterVoiceMs: this.lastSpeech ? now - this.lastSpeech : null });
        }
        this.readPlayout(now);
        // The reply arrives but its element is not playing (the analyser hears the track, he hears nothing).
        if (this.el.paused === true) {
          this.stretch.pausedTicks++;
          if (now - this.replayAt >= REPLAY_EVERY_MS) {
            this.replayAt = now;
            this.playEl("audio while paused");
          }
        }
      }
    }
    if (this.stretch && now - this.lastPlaying >= SPEAKING_HANG_MS) {
      this.duckHeld = false;
      this.endStretch(now);
    }
    if (this.hush && this.hush.answeredAt !== null) {
      if (now - Math.max(this.lastPlaying, this.hush.at) >= MOVE_QUIET_MS) this.unhush("quiet");
      else if (now - this.hush.answeredAt >= MOVE_HUSH_MAX_MS) this.unhush("still playing");
    }
    // What he hears: a reply a move silenced is not playing.
    const lastHeard = this.hush ? -Infinity : this.lastPlaying;
    if (this.deaf && !this.muted) {
      this.levelAn.getFloatTimeDomainData(lbuf);
      this.peaks = [...this.peaks.filter((p) => now - p.at < 1000), { at: now, level: rms(lbuf) }];
    } else if (!this.muted) {
      this.levelAn.getFloatTimeDomainData(lbuf);
      const level = rms(lbuf);
      // Local barge-in: he talks over the reply → it ducks now and the box holds it, not when the box's stop arrives.
      const playing = now - lastHeard < SPEAKING_HANG_MS;
      if (playing && level > BARGE_RMS) {
        this.bargeSince ??= now;
        if (!this.ducked && !this.duckHeld && now - this.bargeSince >= BARGE_MS) {
          this.ducked = true;
          this.duckedAt = now;
          this.applyVolume();
          if (this.stretch) this.stretch.ducks++;
          this.o.log?.("voice brain barge-in", { level: Math.round(level * 1000) / 1000 });
          this.duck(true);
        }
      } else if (level <= BARGE_RMS) this.bargeSince = null;
      if (this.ducked) {
        if (level > SPEECH_RMS) this.lastSpeech = now;
        // The reply stopped (the box took the interruption, or holds it), or he went quiet: sound back (a held reply
        // goes on from the box a moment later). Still playing DUCK_MAX_MS later: the box didn't take it either.
        const capped = playing && now - this.duckedAt >= DUCK_MAX_MS;
        if (!playing || now - this.lastSpeech >= UNDUCK_MS || capped) {
          this.ducked = false;
          this.applyVolume();
          // Still playing: the box didn't take it (a "yeah"), the voice goes on. Quiet: maybe the box cut the reply.
          this.duck(false, playing);
          if (this.stretch) {
            this.stretch.duckedMs += now - this.duckedAt;
            if (capped) this.stretch.capped++;
          }
          if (capped) this.duckHeld = true;
        }
      }
      const v = voiced(this.loudBits, level > SPEECH_RMS);
      this.loudBits = v.bits;
      if (v.voice && (!playing || this.ducked)) {
        this.speechSince ??= now;
        this.lastSpeech = now;
        this.thinkingSince = null;
      } else if (this.speechSince !== null && now - this.lastSpeech >= TURN_END_MS) {
        // He spoke and stopped: until the reply plays, the box is working on it.
        this.speechSince = null;
        this.thinkingSince = now;
      }
    }
    if (!this.muted) this.micGives(lbuf, now);
    const m = brainMode({ now, lastPlaying: lastHeard, lastSpeech: this.lastSpeech, speechSince: this.speechSince, thinkingSince: this.thinkingSince });
    if (m !== this.mode) {
      this.mode = m;
      this.o.onMode?.(m);
    }
  }

  /** A microphone that is on and gives digital silence hears nothing and says nothing (2026-12-28: two calls, 15 and 19 s
   *  in, and the next call after each from its start). It is noticed here and opened again. */
  private micGives(buf: Float32Array, now: number): void {
    if (this.ctx.state !== "running") return void (this.nothing = null);
    if (buf.some((v) => Math.abs(v) > NOTHING)) {
      this.nothing = null;
      if (this.reopening) return;
      this.reopens = 0;
      this.reopenAt = -Infinity;
      if (this.micDead) this.setMicDead(false);
      return;
    }
    this.nothing ??= { at: now, looks: 0 };
    if (++this.nothing.looks < NOTHING_LOOKS || now - this.nothing.at < NOTHING_MS || this.reopening || now < this.reopenAt) return;
    void this.reopenMic();
  }

  private setMicDead(dead: boolean): void {
    this.micDead = dead;
    this.o.log?.(dead ? "voice mic dead" : "voice mic back", this.micFacts());
    this.o.onMicDead?.(dead);
  }

  private micFacts(track = this.mic.getAudioTracks()[0]): Record<string, unknown> {
    const s: MediaTrackSettings = track?.getSettings?.() ?? {};
    return {
      label: track?.label ?? null, muted: track?.muted ?? null, readyState: track?.readyState ?? null, enabled: track?.enabled ?? null,
      settings: { deviceId: s.deviceId?.slice(0, 12), sampleRate: s.sampleRate, channelCount: s.channelCount, echoCancellation: s.echoCancellation, noiseSuppression: s.noiseSuppression, autoGainControl: s.autoGainControl },
    };
  }

  /** What the system does to the microphone during the call. */
  private watchTrack(): void {
    const track = this.mic.getAudioTracks()[0];
    for (const what of ["mute", "unmute", "ended"]) track?.addEventListener?.(what, () => !this.ended && track === this.mic.getAudioTracks()[0] && this.o.log?.(`voice mic ${what}`, this.micFacts(track)));
  }

  /** The devices changed: a dead microphone is tried again now. */
  devicesChanged(): void {
    this.reopenAt = -Infinity;
  }

  /** The call's own microphone again, then the system's default one, and back to its own when neither is heard: one muted
   *  in Windows is heard the moment it is unmuted, with nothing to open. Its old track is stopped first: the browser hands out
   *  the same open device while one still uses it. */
  private async reopenMic(): Promise<void> {
    this.reopening = true;
    const id = this.o.inputDeviceId;
    let own = false;
    this.o.log?.("voice mic silent", { ...this.micFacts(), tries: this.reopens, forMs: this.d.now() - (this.nothing?.at ?? 0) });
    try {
      for (const way of id ? [id, undefined] : [undefined]) {
        for (const t of this.mic.getTracks()) t.stop();
        this.nothing = null;
        let error: string | null = null;
        try {
          await this.changeInputDevice({ inputDeviceId: way });
          if (way) own = true;
          await this.heardOr(NOTHING_TRY_MS);
        } catch (e) {
          error = String((e as Error)?.message || (e as Error)?.name || e).slice(0, 200);
        }
        if (this.ended) return;
        const heard = !error && (this.muted || !this.nothing);
        this.o.log?.("voice mic reopened", { heard, by: way ? "pinned" : "default", error, ...this.micFacts() });
        if (heard) return;
      }
      if (!this.micDead) {
        this.setMicDead(true);
        await this.probeRaw(id);
      }
      if (own && !this.ended && !this.muted) await this.changeInputDevice({ inputDeviceId: id }).catch((e) => this.o.log?.("voice mic reopened", { heard: false, by: "back", error: String((e as Error)?.message ?? e).slice(0, 200) }));
    } finally {
      this.reopening = false;
      this.reopenAt = this.d.now() + REOPEN_MS[Math.min(this.reopens++, REOPEN_MS.length - 1)]!;
    }
  }

  /** Resolves at the first sound from the microphone, or after `ms` (this.nothing is set then). */
  private async heardOr(ms: number): Promise<void> {
    const buf = new Float32Array(LEVEL_FFT);
    const until = this.d.now() + ms;
    // Its first moment may be the old one's, still in the analyser.
    await new Promise((r) => setTimeout(r, 100));
    do {
      if (this.ended || this.muted) return;
      this.levelAn.getFloatTimeDomainData(buf);
      if (buf.some((v) => Math.abs(v) > NOTHING)) return void (this.nothing = null);
      this.nothing ??= { at: this.d.now(), looks: 0 };
      await new Promise((r) => setTimeout(r, TICK_MS));
    } while (this.d.now() < until);
  }

  /** For the log only: does the same microphone give sound without the browser's echo and noise processing? */
  private async probeRaw(id: string | undefined): Promise<void> {
    let raw: MediaStream | null = null;
    let peak = 0;
    try {
      raw = await this.d.getUserMedia({ audio: { ...(id ? { deviceId: { exact: id } } : {}), echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const an = this.ctx.createAnalyser();
      an.fftSize = LEVEL_FFT;
      const src = this.ctx.createMediaStreamSource(raw);
      src.connect(an);
      const buf = new Float32Array(LEVEL_FFT);
      for (let i = 0; i < 40 && !this.ended; i++) {
        await new Promise((r) => setTimeout(r, TICK_MS));
        an.getFloatTimeDomainData(buf);
        for (const v of buf) peak = Math.max(peak, Math.abs(v));
      }
      src.disconnect();
      this.o.log?.("voice mic raw", { peak, ...this.micFacts(raw.getAudioTracks()[0]) });
    } catch (e) {
      this.o.log?.("voice mic raw", { error: String((e as Error)?.message ?? e).slice(0, 200) });
    } finally {
      raw?.getTracks().forEach((t) => t.stop());
    }
  }

  /** Deaf: his loudest level of the last second. */
  recentLevel(): number {
    return this.muted ? 0 : Math.max(0, ...this.peaks.map((p) => p.level));
  }

  /** When the reply was last audible to him. */
  soundedAt(): number {
    return this.hush ? Math.min(this.hush.at, this.lastPlaying) : this.lastPlaying;
  }

  /** Stop the reply being spoken: silent here at once, and the box stops it and what is left of it. */
  silence(): void {
    if (this.ended) return;
    this.hush = { at: this.d.now(), answeredAt: null };
    this.applyVolume();
    const mine = this.hush;
    void this.o.post(`/api/v1/brain/call/${encodeURIComponent(this.callId)}/hand`, { silence: true }).catch(() => {}).then(() => (mine.answeredAt = this.d.now()));
  }

  /** He is talking (nothing new is said over him), or done. */
  talking(on: boolean): void {
    void this.o.post(`/api/v1/brain/call/${encodeURIComponent(this.callId)}/hand`, { talking: on }).catch(() => {});
  }

  /** He sent a message: "thinking" until its reply sounds. */
  awaitReply(): void {
    this.thinkingSince = this.d.now();
  }

  private lost(reason: string): void {
    if (this.ended || this.reconnecting) return;
    // A blip (the network, the box's media path): offer the connection again on the same call before giving it up.
    if (this.d.now() - this.reconnectAt >= RECONNECT_EVERY_MS) {
      void this.reconnect(reason);
      return;
    }
    this.giveUp(reason);
  }

  private giveUp(reason: string): void {
    if (this.ended) return;
    this.teardown();
    this.o.onDisconnect?.({ reason: "error", message: `the call's connection ${reason}` });
  }

  /** A new connection for the same call: the mic's track, a new offer; the box swaps its media path (bot.py). */
  private async reconnect(reason: string): Promise<void> {
    this.reconnecting = true;
    this.reconnectAt = this.d.now();
    this.o.log?.("voice brain reconnect", { reason });
    const old = this.pc;
    try {
      const pc = this.d.peer();
      for (const t of this.mic.getAudioTracks()) pc.addTrack(t, this.mic);
      this.pc = pc;
      try {
        old.close();
      } catch {
        /* closed */
      }
      this.wirePeer(pc);
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise<void>((res) => {
        if (pc.iceGatheringState === "complete") return res();
        pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && res());
        setTimeout(res, 2000);
      });
      const ans = await this.o.post("/api/v1/brain/offer", { callId: this.callId, sdp: pc.localDescription!.sdp, type: pc.localDescription!.type });
      if (!ans?.sdp) throw new Error(ans?.error ?? "no answer");
      await pc.setRemoteDescription({ sdp: ans.sdp, type: ans.type });
      setTimeout(() => {
        if (this.reconnecting && pc === this.pc) {
          this.reconnecting = false;
          this.giveUp(`${reason} (it did not come back)`);
        }
      }, RECONNECT_MS);
    } catch (e) {
      this.reconnecting = false;
      this.giveUp(`${reason} (reconnect: ${String((e as Error)?.message ?? e).slice(0, 120)})`);
    }
  }

  private teardown(): void {
    this.endStretch(this.d.now());
    this.ended = true;
    this.unGesture?.();
    this.unConfirm?.();
    if (this.timer) clearInterval(this.timer);
    for (const t of this.mic.getTracks()) t.stop();
    try {
      this.pc.close();
    } catch {
      /* closed */
    }
    this.el.srcObject = null;
    void this.ctx.close?.().catch(() => {});
  }

  get isEnded(): boolean {
    return this.ended;
  }

  getMode(): BrainMode {
    return this.mode;
  }

  /** Mute: the mic's track is disabled, so nothing leaves the device (the box still speaks a result). */
  setMicMuted(muted: boolean): void {
    this.muted = muted;
    for (const t of this.mic.getAudioTracks()) t.enabled = !muted;
  }

  setVolume(o: { volume: number }): void {
    this.volume = Math.max(0, Math.min(1, o.volume));
    this.applyVolume();
  }

  /** What is audible from the reply now (its level × the element's volume): the waves, and the barge-in measure. */
  audibleVolume(): number {
    return this.getOutputVolume() * this.el.volume;
  }

  async setOutputDevice(id: string): Promise<void> {
    if (typeof (this.el as any).setSinkId === "function") await (this.el as any).setSinkId(id);
  }

  getInputByteFrequencyData(): Uint8Array {
    const a = new Uint8Array(this.inAn.frequencyBinCount);
    if (!this.muted) this.inAn.getByteFrequencyData(a);
    return a;
  }

  getOutputByteFrequencyData(): Uint8Array {
    const an = this.outAn;
    const a = new Uint8Array(an?.frequencyBinCount ?? 256);
    // Silenced by a barge-in or a move: the waves go flat with it (never waves over silence).
    if (!this.ducked && !this.hush) an?.getByteFrequencyData(a);
    return a;
  }

  getInputVolume(): number {
    const a = new Float32Array(this.inAn.fftSize);
    this.inAn.getFloatTimeDomainData(a);
    return this.muted ? 0 : rms(a);
  }

  getOutputVolume(): number {
    if (!this.outAn) return 0;
    const a = new Float32Array(this.outAn.fftSize);
    this.outAn.getFloatTimeDomainData(a);
    return rms(a);
  }

  /** The pinned mic moved (voiceMic.ts): the call's track is replaced in place, no renegotiation. */
  async changeInputDevice(o: { inputDeviceId?: string }): Promise<void> {
    const next = await this.d.getUserMedia({ audio: { ...(o.inputDeviceId ? { deviceId: { exact: o.inputDeviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const track = next.getAudioTracks()[0];
    if (!track) return;
    if (this.ended) return next.getTracks().forEach((t) => t.stop());
    track.enabled = !this.muted;
    const sender = this.pc.getSenders().find((s) => s.track?.kind === "audio");
    await sender?.replaceTrack(track);
    for (const t of this.mic.getTracks()) t.stop();
    this.mic = next;
    this.watchTrack();
    void this.o.onMic?.(next);
    this.micSource?.disconnect();
    const src = (this.micSource = this.ctx.createMediaStreamSource(next));
    src.connect(this.inAn);
    src.connect(this.levelAn);
  }

  async changeOutputDevice(o: { outputDeviceId?: string }): Promise<void> {
    if (o.outputDeviceId) await this.setOutputDevice(o.outputDeviceId);
  }

  // What the Classic client pushed into ElevenLabs' own agent has no place here: pi already has the conversation, the
  // "you" layer and the screens (server side). These stay as no-ops so shared code paths can't break a call.
  sendContextualUpdate(_text: string): void {}
  sendUserMessage(_text: string): void {
    this.o.log?.("voice brain ignored", { what: "sendUserMessage" });
  }
  sendMultimodalMessage(_m: { text?: string; fileId: string }): void {}
  async uploadFile(_blob: Blob): Promise<{ fileId: string }> {
    throw new Error("not used by the New voice (pi reads images from the conversation)");
  }

  /** The mic stream (the clients' health and pin watchers read its track). */
  micStream(): MediaStream {
    return this.mic;
  }

  /** The call speaks `convId` from now on, on the same connection. True: the box moved it. False: it cannot (it no longer
   *  has this call, or an older box): the call has to start again there. A request that is lost, slow or meets a box
   *  mid-restart is asked again for MOVE_MS and then throws: the call itself goes on. Each move has a number, so one that
   *  arrives twice or late changes nothing. The old chat's reply is silent here from the press (hush); a move that throws
   *  gives the sound back, and moving back to the chat it never left silences nothing. */
  async move(convId: string): Promise<boolean> {
    const n = ++this.moves;
    if (this.moving || convId !== this.chat) {
      this.hush = { at: this.d.now(), answeredAt: null };
      this.applyVolume();
    }
    this.moving = true;
    /** The newest move is over: only that one says where the call is. */
    const over = (at?: string) => {
      if (n !== this.moves) return;
      this.moving = false;
      if (at) this.chat = at;
      if (this.hush) this.hush.answeredAt = this.d.now();
    };
    const until = Date.now() + MOVE_MS;
    for (;;) {
      if (this.ended) return false;
      if (n !== this.moves) return true; // a newer move has it
      let late: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.o.post(`/api/v1/brain/call/${encodeURIComponent(this.callId)}/move`, { convId, n }),
          new Promise((_, no) => (late = setTimeout(() => no(new Error("no answer yet")), MOVE_TRY_MS))),
        ]);
        over(convId);
        return true;
      } catch (e) {
        const status = (e as { status?: number }).status;
        if (status && status >= 400 && status < 500) return over(), false;
        this.o.log?.("voice move again", { to: convId, n, error: String((e as Error)?.message ?? e).slice(0, 120) });
        if (Date.now() + MOVE_GAP_MS >= until) {
          over();
          if (n === this.moves) this.unhush("the box did not answer");
          throw e;
        }
      } finally {
        clearTimeout(late);
      }
      await new Promise((r) => setTimeout(r, MOVE_GAP_MS));
    }
  }

  /** End the call here and on the box. */
  async endSession(): Promise<void> {
    if (this.ended) return;
    this.teardown();
    await this.o.post(`/api/v1/brain/call/${encodeURIComponent(this.callId)}/end`, {}).catch(() => {});
  }
}

