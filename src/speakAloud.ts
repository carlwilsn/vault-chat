// Speak out loud: the switch on a chat that has its replies said aloud (server/speakAloud.ts makes the speech). One chat
// has it at a time, and only while it is open on screen: closed, it is off (./chatOnScreen.ts). The chat itself is as always:
// its replies show as they are said (./readAlong.ts). He cuts in with Stop or Esc, by starting to dictate, or by sending a
// message (cutIn): silence at once, and the turn ends. It opens no microphone. It is kept across a load, and the speech
// goes on where it was.
import { useSyncExternalStore } from "react";
import { boxGet, boxLinkFor, boxPost } from "./boxChat";
import { dictationState, onDictation, watchDictation } from "./dictation/session";
import { chatOnScreen, whenClosed } from "./chatOnScreen";
import { vlog } from "./debugLog";
import { checkVoice, named, reached, readAlong, saying, showAll, watchAlong, type Along } from "./readAlong";
import { relToVault } from "./paneLayout";
import { useStore } from "./store";
import type { ViewTarget } from "./viewTarget";
import { voiceAt } from "./voiceMark";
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

/** The chat is watched while it is on. */
let watched: { chat: string; off: () => void } | null = null;
function watchChat(chat: string | null, loading = false): void {
  if (watched?.chat === chat) return;
  watched?.off();
  watched = null;
  if (chat) watched = { chat, off: whenClosed(chat, () => state.chat === chat && speakAloud(chat, false, "closed"), loading) };
}

/** The sentence of a file the voice is at (box:voice say): open in the viewer, it is marked there and the view follows. */
type Said = { path: string; text: string; at: ViewTarget };
let more = false;
let spot = "";
function fileAt(f: Said | null, left: boolean): void {
  if (left !== more) {
    more = left;
    for (const w of [...watchers]) w();
  }
  const now = f ? `${f.path} ${JSON.stringify(f.at)} ${f.text}` : "";
  if (now === spot) return;
  spot = now;
  page = f && /^https?:/i.test(f.path) ? f.path : null;
  gone();
  void voiceAt(f && openFile(f.path), f && f.at);
}
/** The web page being said; he left it (a link, another page, its tile closed): it is not said on. */
let page: string | null = null;
function gone(): void {
  if (page && !openFile(page)) (page = null), cutIn(state.chat, "page left");
}
useStore.subscribe((s, was) => page && (s.panes !== was.panes || s.currentFile !== was.currentFile) && gone());
/** The file's own path in the viewer; null: it is not open there. */
function openFile(rel: string): string | null {
  const s = useStore.getState();
  const files = s.panes.length >= 2 ? s.panes.map((p) => p.file) : [s.currentFile];
  return files.find((p) => !!p && (p === rel || relToVault(s.vaultPath, p) === rel)) ?? null;
}

/** The box's word on how far each reply is said, as it changes; `later`: how long after the box the sound is heard here. */
let later = 250;
let following: string | null = null;
async function follow(id: string, chat: string, vault: string): Promise<void> {
  if (following === `${id} ${chat}`) return;
  const mine = (following = `${id} ${chat}`);
  readAlong(chat);
  let v = -1;
  let drawn = -1;
  let broken: number | undefined;
  while (following === mine) {
    const link = await boxLinkFor(vault);
    const r = link && following === mine ? await boxGet(link, `/api/v1/brain/aloud/${id}/at?after=${v}`, 30_000).catch(() => null) : null;
    if (following !== mine) return;
    const d = r as { v?: number; replies?: Along[]; file?: Said | null; more?: boolean; broken?: number } | null;
    if (typeof d?.v !== "number") {
      // How far it is is not known: nothing is held back for it.
      showAll();
      await new Promise((f) => setTimeout(f, 400));
      continue;
    }
    // (At a load there is no telling yet: what he saw stays.)
    if (v >= 0) named(d.replies ?? []);
    const at = (v = d.v);
    // It broke off there: a new connection, for his next message.
    if (broken !== undefined && d.broken !== broken && sound) void connect(null);
    broken = d.broken;
    setTimeout(() => {
      if (following !== mine || at < drawn) return;
      drawn = at;
      reached(d.replies ?? []);
      fileAt(d.file ?? null, !!d.more);
      if (!d.file && !d.more && !d.replies?.length) void voiceAt(null);
    }, later);
  }
}
function unfollow(): void {
  following = null;
  fileAt(null, false);
  void voiceAt(null);
  readAlong(null);
}

/** A press asks this long for a box whose voice is still starting. */
const START_MS = 40_000;
const RETRY_MS = [500, 1_000, 2_000, 4_000];
const DROP_MS = 5_000;
/** The box has stopped the sound well within this; until then his device is silent itself. */
const HUSH_MS = 900;
/** While he dictates the box is told so this often (server DICTATING_MS). */
const STILL_MS = 2_000;
const PLAYING_RMS = 0.004;
const QUIET_MS = 600;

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
  if (!hears) {
    watchDictation(dictates);
    // Words of his that were lost are a line in the chat, not only red bars.
    onDictation((e) => e.type === "failed" && e.kind === "composer" && kept?.id && void post(`${kept.id}/missed`));
    hears = true;
  }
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
    void follow(id, k.chat, k.vault);
    dictates();
    const pc = new RTCPeerConnection();
    const s: Sound = (sound = { pc, el: new Audio(), an: null });
    if (quietFor) hush();
    pc.addTransceiver("audio", { direction: "recvonly" });
    was = { delay: 0, n: 0 };
    deaf = { ...deaf, packets: 0, s: 0 };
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
  unfollow();
  watchChat(null);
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
  if (!vault || chatOnScreen(chat) === false) return;
  if (useStore.getState().voiceError) useStore.setState({ voiceError: null });
  const was = kept;
  const live = !!was?.id && was.vault === vault && sound?.pc.connectionState === "connected";
  keep({ chat, vault, id: live ? was!.id : null });
  set({ chat, error: null });
  watchChat(chat);
  // The press lets this page play sound.
  void (ctx ??= new AudioContext()).resume().catch(() => {});
  if (!live) return void connect(Date.now());
  hush();
  setTimeout(() => !quietFor && loud(), HUSH_MS);
  unfollow();
  void post(`${was!.id}/move`, { convId: chat }).then((r) => {
    if (state.chat !== chat) return;
    if (r.ok) void follow(was!.id!, chat, vault);
    else void connect(null);
  });
}

/** When it was last audible (performance.now()). */
let soundedAt = -Infinity;
/** The switch's press: on in this chat (from another: it moves here), or off. */
export const pressAloud = (chat: string, by: string): void => speakAloud(chat, state.chat !== chat, by);

/** He cuts in on this chat's voice (Stop, Esc, a message sent; dictating: below): silent at once, and the box ends the
 *  turn. False: this chat is not read aloud. */
export function cutIn(chat: string | null, by: string): boolean {
  if (!chat || state.chat !== chat) return false;
  if (!sayingNow(chat)) return true;
  vlog("voice aloud cut", { by });
  hush();
  setTimeout(() => !quietFor && loud(), HUSH_MS);
  if (kept?.id) void post(`${kept.id}/cut`);
  return true;
}
/** This chat's voice is saying a reply, or has one to say: Stop shows and Esc works. */
const sayingNow = (chat: string | null): boolean => !!chat && state.chat === chat && (state.speaking || saying(chat) || more);
export const useSaying = (chat: string | null): boolean =>
  useSyncExternalStore((f) => {
    const offs = [watchAloud(f), watchAlong(f)];
    return () => offs.forEach((o) => o());
  }, () => sayingNow(chat), () => false);
export const isSaying = sayingNow;

/** Silent here at once; the box stops it meanwhile. */
function hush(): void {
  if (sound) sound.el.volume = 0;
  set({ speaking: false });
  void voiceAt(null);
}
const loud = (): void => void (sound && (sound.el.volume = 1));

/** What the dictation key does to the voice, all of it: he dictates, so he cuts in (the box: server/speakAloud.ts
 *  dictating), and nothing is said over his words. */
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
let hears = false;

/** The voice's word times are this inexact: a word is drawn as it is heard, or just after, never before. */
const MARGIN_MS = 130;
/** How long the sound takes here to be heard: the browser's buffer, then the speaker's. */
let was = { delay: 0, n: 0 };
/** The sound comes in and none of it is played here (his speaker, or the browser's sound, hangs): asked each second. Then
 *  a new connection, which starts the sound anew; twice in a row, it is off and says so. */
const DEAF_S = 5;
let deaf = { packets: 0, s: 0, times: 0 };
function playsNothing(packets: number, played: number): void {
  const stuck = packets > deaf.packets && played === was.n;
  if (played > was.n) deaf.times = 0;
  deaf = { ...deaf, packets, s: stuck ? deaf.s + 1 : 0 };
  if (deaf.s < DEAF_S) return;
  deaf = { packets: 0, s: 0, times: deaf.times + 1 };
  vlog("voice aloud plays nothing", { times: deaf.times });
  if (deaf.times < 2) return void connect(null);
  deaf.times = 0;
  if (kept?.id) void post(`${kept.id}/end`);
  off("no sound plays on this computer");
}
async function askLater(pc: RTCPeerConnection): Promise<void> {
  for (const s of (await pc.getStats()).values()) {
    if (s.type !== "inbound-rtp" || pc !== sound?.pc) continue;
    playsNothing(s.packetsReceived as number, s.jitterBufferEmittedCount as number);
    if (s.jitterBufferEmittedCount > 0) {
      const now = { delay: s.jitterBufferDelay as number, n: s.jitterBufferEmittedCount as number };
      if (now.n > was.n) later = MARGIN_MS + Math.min(600, Math.round(((now.delay - was.delay) / (now.n - was.n) + (ctx?.outputLatency || 0)) * 1000));
      was = now;
    }
  }
}
let timer: ReturnType<typeof setInterval> | null = null;
let ticks = 0;
function watchSound(): void {
  const buf = new Float32Array(512);
  timer ??= setInterval(() => {
    if (!state.chat) return void (clearInterval(timer!), (timer = null));
    const failed = (): void => void (checkVoice(soundedAt) && vlog("voice aloud silent: text shown", {}));
    if (!sound) return failed();
    if (++ticks % 10 === 0) void askLater(sound.pc).catch(() => {});
    if (!sound.an || sound.el.volume === 0) return failed();
    sound.an.getFloatTimeDomainData(buf);
    const now = performance.now();
    if (Math.sqrt(buf.reduce((a, v) => a + v * v, 0) / buf.length) > PLAYING_RMS) soundedAt = now;
    set({ speaking: now - soundedAt < QUIET_MS });
    failed();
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

/** Esc is Stop also with the caret nowhere (he clicked in the chat); a text, a dialog or anything that took the key keeps it. */
if (typeof window !== "undefined" && typeof window.addEventListener === "function")
  window.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement | null;
    if (e.key !== "Escape" || e.defaultPrevented || !sayingNow(state.chat) || t?.closest?.("input, textarea, [contenteditable], .cm-editor, [role=dialog], [role=menu]") || document.querySelector("[role=dialog], [role=menu]")) return;
    e.preventDefault();
    cutIn(state.chat, "esc");
  });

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
  watchChat(kept.chat, true);
  void connect(null);
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function")
  window.addEventListener("pagehide", () => void (kept?.id && post(`${kept.id}/away`)));
