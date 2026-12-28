// Speak out loud: the switch on a chat that has its replies said aloud (server/speakAloud.ts makes the speech). One chat
// has it at a time. The chat itself is as always: typing and sending change nothing here. It opens no microphone;
// dictating cuts the reply it was saying. It is this module's, not a component's, so the chat may be closed; it is kept across a load, and
// the speech goes on where it was.
import { boxLinkFor, boxPost } from "./boxChat";
import { dictationState, watchDictation } from "./dictation/session";
import { vlog } from "./debugLog";
import { useStore } from "./store";
import { isPopout, windowNo } from "./windowKind";

export type AloudState = {
  /** The chat whose replies are said; null: off. */
  chat: string | null;
  /** Its sound is not there yet (or again, after a load). */
  connecting: boolean;
  /** It is audible now. */
  speaking: boolean;
  /** Why it could not be turned on. */
  error: string | null;
};
let state: AloudState = { chat: null, connecting: false, speaking: false, error: null };
const watchers = new Set<() => void>();
const set = (p: Partial<AloudState>) => {
  if (Object.entries(p).every(([k, v]) => state[k as keyof AloudState] === v)) return;
  state = { ...state, ...p };
  for (const f of [...watchers]) f();
};
export const aloud = (): AloudState => state;
export const watchAloud = (f: () => void): (() => void) => (watchers.add(f), () => void watchers.delete(f));

/** What a load keeps: the chat, its vault, and the box's name for its speech. */
type Kept = { chat: string; vault: string; id: string | null };
const KEY = `vc.aloud${windowNo > 1 ? `:window-${windowNo}` : ""}`;
let kept: Kept | null = null;
function keep(k: Kept | null): void {
  kept = k;
  try {
    if (k) localStorage.setItem(KEY, JSON.stringify(k));
    else localStorage.removeItem(KEY);
  } catch {
    /* no storage: it is off after a load */
  }
}

/** A press asks this long for a box whose voice is still starting. */
const START_MS = 40_000;
const RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000];
const DROP_MS = 5_000;
/** The box has stopped the sound well within this; until then his device is silent itself. */
const HUSH_MS = 900;
/** While he dictates the box is told so this often (server DICTATING_MS). */
const STILL_MS = 2_000;
const PLAYING_RMS = 0.004;
const QUIET_MS = 600;
/** A pause between two sentences is not the end: a press this soon after its last sound skips the reply. */
const PAUSE_MS = 1_500;

type Sound = { pc: RTCPeerConnection; el: HTMLAudioElement; an: AnalyserNode | null };
let sound: Sound | null = null;
let ctx: AudioContext | null = null;
/** The newest attempt: an older one that comes back late changes nothing. */
let attempt = 0;

async function post(path: string, body: Record<string, unknown> = {}, vault = kept?.vault ?? null) {
  const link = await boxLinkFor(vault);
  if (!link) return { ok: false as const, error: "the box is not connected", status: undefined, data: undefined };
  return boxPost(link, `/api/v1/brain/aloud/${path}`, body);
}

function close(): void {
  attempt++;
  soundedAt = -Infinity;
  const s = sound;
  sound = null;
  if (s) {
    s.el.srcObject = null;
    s.pc.close();
  }
  set({ speaking: false });
}

/** Resolves once this page may play sound: at once after a press, after a load at his next click or key at the latest. */
async function mayPlay(): Promise<void> {
  ctx ??= new AudioContext();
  const c = ctx;
  if (c.state === "running") return;
  await new Promise<void>((done) => {
    const go = () => void c.resume().catch(() => {});
    const look = () => {
      if (c.state !== "running") return;
      c.removeEventListener("statechange", look);
      for (const e of ["pointerdown", "keydown"]) document.removeEventListener(e, go, true);
      done();
    };
    c.addEventListener("statechange", look);
    for (const e of ["pointerdown", "keydown"]) document.addEventListener(e, go, true);
    go();
    look();
  });
}

async function connect(pressedAt: number | null, tries = 0): Promise<void> {
  close();
  const mine = attempt;
  const k = kept;
  if (!k) return;
  const old = () => mine !== attempt;
  set({ connecting: true });
  const fail = (why: string, status?: number) => {
    if (old()) return;
    vlog("voice aloud failed", { why, status, tries });
    // Pressed just now and it cannot: said on the button. One that was on stays on and is tried until it is back.
    if (pressedAt !== null && Date.now() - pressedAt > START_MS) return off(why);
    if (status === 404 && pressedAt !== null) return off(why);
    setTimeout(() => !old() && void connect(pressedAt, tries + 1), RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]);
  };
  try {
    await mayPlay();
    if (old()) return;
    const r = await post("start", { convId: k.chat, device: "laptop", ...(k.id ? { resume: k.id } : {}) });
    if (old()) return;
    if (r.data?.taken) return off(null); // another window has it now
    const id = r.data?.callId;
    if (!r.ok || typeof id !== "string") return fail(r.error ?? "the box did not answer", r.status);
    keep({ ...k, id });
    dictates();
    const pc = new RTCPeerConnection();
    const s: Sound = (sound = { pc, el: new Audio(), an: null });
    if (quietFor) hush();
    pc.addTransceiver("audio", { direction: "recvonly" });
    pc.ontrack = (ev) => {
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      s.el.srcObject = stream;
      void s.el.play().catch((e) => vlog("voice aloud play", { error: String(e) }));
      s.an = ctx!.createAnalyser();
      s.an.fftSize = 512;
      ctx!.createMediaStreamSource(stream).connect(s.an);
    };
    const lost = (why: string) => !old() && (vlog("voice aloud lost", { why }), void connect(null));
    pc.onconnectionstatechange = () => {
      if (old()) return;
      if (pc.connectionState === "connected") set({ connecting: false, error: null });
      else if (pc.connectionState === "failed" || pc.connectionState === "closed") lost(pc.connectionState);
      else if (pc.connectionState === "disconnected") setTimeout(() => pc.connectionState === "disconnected" && lost("disconnected"), DROP_MS);
    };
    await pc.setLocalDescription(await pc.createOffer());
    // Every address in the one offer.
    await new Promise<void>((res) => {
      if (pc.iceGatheringState === "complete") return res();
      pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && res());
      setTimeout(res, 2000);
    });
    if (old()) return;
    const ans = await post(`${id}/offer`, { sdp: pc.localDescription!.sdp, type: pc.localDescription!.type });
    if (old()) return;
    if (!ans.ok || typeof ans.data?.sdp !== "string") return fail(ans.error ?? "the box's voice did not answer", ans.status === 404 ? undefined : ans.status);
    await pc.setRemoteDescription({ type: "answer", sdp: ans.data.sdp });
    setTimeout(() => !old() && state.connecting && fail("no connection to the box's voice"), 15_000);
    watchSound();
  } catch (e) {
    fail(String((e as Error)?.message ?? e));
  }
}

function off(error: string | null): void {
  close();
  keep(null);
  set({ chat: null, connecting: false, error });
}

/** Turn it on in this chat (from another: it moves here) or off. */
export function speakAloud(chat: string, on: boolean, by: string): void {
  if (on === (state.chat === chat)) return;
  vlog("voice aloud", { on, chat, by });
  if (!on) {
    const id = kept?.id;
    if (id) void post(`${id}/end`);
    return off(null);
  }
  const vault = useStore.getState().vaultPath;
  if (!vault) return;
  if (useStore.getState().voiceError) useStore.setState({ voiceError: null });
  const was = kept;
  const live = !!was?.id && was.vault === vault && sound?.pc.connectionState === "connected";
  keep({ chat, vault, id: live ? was!.id : null });
  set({ chat, error: null });
  // The press lets this page play sound.
  void (ctx ??= new AudioContext()).resume().catch(() => {});
  if (!live) return void connect(Date.now());
  hush();
  setTimeout(() => !quietFor && loud(), HUSH_MS);
  void post(`${was!.id}/move`, { convId: chat }).then((r) => !r.ok && state.chat === chat && void connect(null));
}

/** When it was last audible (performance.now()). */
let soundedAt = -Infinity;
/** The switch's press. In the chat that speaks: while it speaks, the reply being said is skipped and it stays on; silent,
 *  it is turned off. In any other chat it is turned on there. `skipped`: which of these it was. */
export function pressAloud(chat: string, by: string): { skipped: boolean } {
  const skipped = state.chat === chat && performance.now() - soundedAt < PAUSE_MS;
  if (skipped) skipAloud(by);
  else speakAloud(chat, state.chat !== chat, by);
  return { skipped };
}
export function skipAloud(by: string): void {
  if (!kept?.id) return;
  vlog("voice aloud skip", { by });
  hush();
  setTimeout(() => !quietFor && loud(), HUSH_MS);
  void post(`${kept.id}/skip`);
}

/** Silent here at once; the box stops it meanwhile. */
function hush(): void {
  soundedAt = -Infinity;
  if (sound) sound.el.volume = 0;
  set({ speaking: false });
}
const loud = (): void => void (sound && (sound.el.volume = 1));

/** What the dictation key does to the voice, all of it: he dictates, so the reply being said is cut at once, that one only
 *  (the box: server/speakAloud.ts dictating); the ones after it are said when he is done, never over his words. */
let quietFor: { since: number; still: ReturnType<typeof setInterval> } | null = null;
function dictates(): void {
  const on = dictationState().on;
  if (on === !!quietFor || (on && !kept?.id)) return;
  const tell = (now: boolean) => kept?.id && void post(`${kept.id}/dictating`, { on: now });
  if (on) {
    hush();
    tell(true);
    quietFor = { since: Date.now(), still: setInterval(() => tell(true), STILL_MS) };
    return;
  }
  const p = quietFor!;
  clearInterval(p.still);
  setTimeout(() => {
    if (quietFor !== p) return;
    quietFor = null;
    if (dictationState().on) return dictates();
    loud();
    tell(false);
  }, Math.max(0, p.since + HUSH_MS - Date.now()));
}
watchDictation(dictates);

let timer: ReturnType<typeof setInterval> | null = null;
function watchSound(): void {
  const buf = new Float32Array(512);
  timer ??= setInterval(() => {
    if (!sound) return void (clearInterval(timer!), (timer = null));
    if (!sound.an || sound.el.volume === 0) return;
    sound.an.getFloatTimeDomainData(buf);
    const now = performance.now();
    if (Math.sqrt(buf.reduce((a, v) => a + v * v, 0) / buf.length) > PLAYING_RMS) soundedAt = now;
    set({ speaking: now - soundedAt < QUIET_MS });
  }, 100);
}
/** The speech's spectrum now, for the button's bars (0..1); null: this is off. */
export function aloudLevels(): number[] | null {
  if (!state.chat) return null;
  if (!sound?.an || !state.speaking) return [];
  const a = new Uint8Array(sound.an.frequencyBinCount);
  sound.an.getByteFrequencyData(a);
  return Array.from(a, (v) => v / 255);
}

/** At a start: on again where it was. Returns nothing to undo (the window's own life). */
export function resumeAloud(): void {
  if (isPopout || kept) return;
  try {
    const k = JSON.parse(localStorage.getItem(KEY) ?? "null") as Kept | null;
    if (typeof k?.chat !== "string" || typeof k.vault !== "string") return;
    kept = k;
  } catch {
    return;
  }
  set({ chat: kept.chat });
  void connect(null);
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function")
  window.addEventListener("pagehide", () => void (kept?.id && post(`${kept.id}/away`)));
