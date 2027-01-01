// The laptop's voice call. The voice is the conversation's own agent: the box hears (its pipeline: Silero, Smart Turn,
// ElevenLabs Scribe), pi answers in the conversation, the box speaks (ElevenLabs Flash) — server/voiceBrain.ts and
// voice-pipeline/bot.py. This module starts and ends the call (src/voiceBrainClient.ts carries the audio), keeps the
// store's voice state, and gives the waves their levels.
import { useStore } from "./store";
import { onVlog, vlog as debugVlog } from "./debugLog";
import { VoiceLogShipper } from "./voiceShip";
import { MicPin, canPickOutput, deviceLists, listAudioDevices } from "./voiceMic";
import { BrainConversation, type BrainPost } from "./voiceBrainClient";
import { MAIN_ID } from "./threads";
import { setting } from "./settings";
import { callMic, endCallWords, hearCall } from "./dictation/call";
import { claudeSignedIn } from "./claudeAuth";
import { askVoiceSignIn, claudeSignedInNow, readClaudeHealth } from "./claudeAuthLive";

/** The voice's diagnostics: the local trail, and the box (voiceShip.ts: <state>/logs/voice.jsonl). */
const ship = new VoiceLogShipper({ device: "laptop" });
function vlog(tag: string, data?: unknown): void {
  debugVlog(tag, data);
  ship.add(tag, data);
}
onVlog((tag, data) => {
  if (tag.startsWith("console.") && typeof data === "string" && data.startsWith("[voice]")) ship.add("voice console", { level: tag.slice(8), line: data });
});
// Legacy agent settings are inert. Leave unrelated local preferences and history untouched.

/** [tests] The laptop's voice-log shipper. */
export function voiceShipperForTests(): VoiceLogShipper {
  return ship;
}

/** What the live call needs from its conversation object (BrainConversation; the preview's scripted stand-in). */
type Conv = {
  setMicMuted(muted: boolean): void;
  setVolume(o: { volume: number }): void;
  getInputByteFrequencyData(): Uint8Array;
  getOutputByteFrequencyData(): Uint8Array;
  endSession(): Promise<void>;
  /** Speak another chat on the same connection (BrainConversation.move); absent or false: the box did not move it. */
  move?(convId: string): Promise<boolean>;
};

/** How long a press waits for the box's voice to be up before it says so. */
export const READY_WAIT_MS = 40_000;

let active: Conv | null = null;
/** This start's number: only the newest call's close may clear the call's state. */
let liveCall = 0;
const micPin = new MicPin({ list: listAudioDevices, log: (ev, data) => vlog(ev, data) });
const outPin = new MicPin({ list: listAudioDevices, log: (ev, data) => vlog(ev, data), kind: "audiooutput" });

function isMicProblem(e: unknown): boolean {
  const n = (e as { name?: string })?.name ?? "";
  return n === "NotAllowedError" || n === "NotFoundError" || n === "NotReadableError" || /microphone|getUserMedia|permission/i.test(String((e as Error)?.message ?? e));
}

/** The microphone gives nothing though it is open: said as a refused one is. */
const MIC_DEAD = "Microphone access denied or unavailable. Check Windows Settings → Privacy → Microphone, and the system's default input device.";

/** A device came or went during a call: logged, and a dead microphone is tried again. */
let devicesTold: ReturnType<typeof setTimeout> | undefined;
function onDevices(): void {
  clearTimeout(devicesTold);
  devicesTold = setTimeout(() => {
    if (!active) return;
    live()?.devicesChanged();
    void micPin.devices().then((devs) => devs && vlog("voice devices changed", deviceLists(devs)));
  }, 500);
}
const watchDevices = (on: boolean): void => void globalThis.navigator?.mediaDevices?.[on ? "addEventListener" : "removeEventListener"]?.("devicechange", onDevices);

function reportVoiceError(message: string, chat = useStore.getState().voiceChatId): void {
  console.error("[voice] voice start failed:", message);
  // The bars of the chat it was in turn red (src/plugins/voice/Controls.tsx) until the next start attempt or a successful connect.
  useStore.setState({ voiceError: message, voiceErrorAt: chat, voiceMode: false, voiceMicMuted: false, voiceMicDead: null, voiceChatId: null });
  useStore.getState().setVoiceConnecting(false);
}

/** The chat pressed last while the call connects: it moves there once it is live. */
let wanted: string | null = null;
function goWanted(): void {
  if (!active || !wanted || useStore.getState().voiceConnecting) return;
  const to = wanted;
  wanted = null;
  void moveVoiceTo(to, "pressed while connecting");
}

const live = (): BrainConversation | null => (active instanceof BrainConversation ? active : null);

/** What the voice has said in its chat of the reply now playing, and the one before (an echo comes a moment later). */
function saidNow(): string {
  const s = useStore.getState();
  const c = s.conversations.find((x) => x.id === s.voiceChatId);
  const last = [...(c?.messages ?? [])].reverse().find((m) => m.role === "assistant" && !!(m as { caption?: unknown }).caption);
  return `${last?.content ?? ""} ${c?.saying?.text ?? ""}`;
}

/** What was heard, cleaned, edited and sent, for the call's record on the box (it keeps the call's sound itself). */
function callRecord(post: BrainPost): (callId: string | null, ev: string, fields?: Record<string, unknown>) => void {
  let queue: Record<string, unknown>[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  return (callId, ev, fields) => {
    queue.push({ at: Date.now() / 1000, ev, ...fields });
    timer ??= setTimeout(() => {
      timer = null;
      const id = callId ?? live()?.callId;
      if (!id) return;
      const events = queue;
      queue = [];
      void post(`/api/v1/brain/call/${encodeURIComponent(id)}/tape`, { events }).catch(() => {});
    }, 500);
  };
}

/** Start a call on `convId` (left out: Main, the title bar's own conversation, whichever chat is open). Errors end it with one
 *  plain line. */
export async function startVoiceCall(convId?: string): Promise<void> {
  if (active) return;
  const myCall = ++liveCall;
  wanted = null;
  // From the press: every step's end, said when it connects ("voice connected"), so a slow start says where it was.
  const startedAt = Date.now();
  const steps: Record<string, number> = {};
  const step = (name: string) => void (steps[name] = Date.now() - startedAt);
  const state = useStore.getState();
  const chat = convId ?? MAIN_ID;
  useStore.setState({ voiceChatId: chat });
  // Ended (or ended and started again) while it started: this attempt touches nothing any more.
  const cancelled = () => myCall !== liveCall || !useStore.getState().voiceMode;
  useStore.getState().setVoiceConnecting(true);
  const { boxLinkFor, boxPost, boxGet } = await import("./boxChat");
  const link = await boxLinkFor(state.vaultPath);
  if (cancelled()) return;
  if (!link) {
    reportVoiceError("Connect your box to talk — voice runs on the box (Settings → Box).");
    return;
  }
  // The voice IS the agent, so it needs the Claude sign-in like a typed turn
  // does. Not a red error: the mic has no room for a prompt, so the cockpit
  // draws the sentence and the button where the waves would have been
  // (src/claudeAuthLive.ts askVoiceSignIn, src/plugins/voice/Controls.tsx).
  // Known already (this laptop holds the sign-in): the call does not wait for the box's whole health, which took most
  // of 8.6 s on 2026-12-25 right after an update. It is read beside the call, and a refused sign-in still ends it.
  step("linkMs");
  const signedOut = () => {
    useStore.setState({ voiceMode: false, voiceError: null });
    useStore.getState().setVoiceConnecting(false);
    askVoiceSignIn(true);
  };
  const health = readClaudeHealth();
  const askReady = () => boxGet(link, "/api/v1/brain/engine", 8000).catch(() => null);
  let firstReady: Promise<any> | null = askReady();
  if (claudeSignedInNow() !== true) {
    const read = await health;
    if (cancelled()) return;
    if (!claudeSignedIn(state.serviceKeys.claudeCode, read)) return signedOut();
  } else {
    void health.then(() => {
      if (claudeSignedInNow() !== false || cancelled()) return;
      void endVoiceCall("not signed in to Claude").finally(signedOut);
    });
  }
  step("signInMs");
  // A busy box answers late, and one that just updated itself has its voice back some seconds later: neither is a
  // refusal (2026-12-22: a slow answer was reported as "not ready"). Connecting shows meanwhile.
  const askedAt = Date.now();
  let readiness: any = null;
  let asked = 0;
  for (;;) {
    asked++;
    readiness = await (firstReady ?? askReady());
    firstReady = null;
    if (cancelled()) return;
    if (readiness?.pipeline || readiness?.error || Date.now() - askedAt >= READY_WAIT_MS) break;
    await new Promise((r) => setTimeout(r, 500));
    if (cancelled()) return;
  }
  const readyMs = Date.now() - askedAt;
  step("readyMs");
  if (readyMs > 1000) vlog("voice brain ready wait", { ms: readyMs, asked, answered: !!readiness, pipeline: !!readiness?.pipeline });
  if (!readiness?.pipeline || readiness.error) {
    reportVoiceError(readiness?.error || (readiness ? "The box’s voice did not start (voice-pipeline.log on the box says why)." : "The box did not answer. Try again in a moment."));
    return; // Refuse BEFORE microphone access, including enumeration.
  }
  ship.post = async (body) => {
    const r = await boxPost(link, "/api/v1/board/log", body);
    if (!r.ok) throw new Error(r.error ?? "not sent");
  };
  ship.installPageHide();
  useStore.setState({ voiceNotice: null });
  // The voice is a setting on the box (src/settingsRecords.ts): the call speaks with it; nothing to send from here.
  const post: BrainPost = async (path, body) => {
    // No call opens on the box for a cancelled start (it would replace the one started after it).
    if (path === "/api/v1/brain/call" && cancelled()) throw new Error("cancelled");
    const r = await boxPost(link, path, body);
    if (!r.ok) throw Object.assign(new Error(r.error ?? "the box did not answer"), { status: r.status });
    return r.data;
  };
  try {
    const listed = await micPin.devices();
    const micId = await micPin.atStart(listed);
    const outId = canPickOutput() ? await outPin.atStart(listed) : (outPin.reset(), undefined);
    step("devicesMs");
    if (cancelled()) return; // Ended while the devices were read: no microphone opens.
    // His words go into the text box and he sends them (setting voiceSend); an older box does not know this way and
    // listens itself: then nothing is heard here. So does the box while the chat is popped out: its text box is in the
    // other window.
    const deaf = setting("voiceSend") !== "auto" && !useStore.getState().popoutOpen;
    let hearing = false;
    const record = callRecord(post);
    const conv: BrainConversation = await BrainConversation.start({
      post,
      deaf,
      onMic: (mic) => {
        if (!deaf || cancelled()) return;
        if (hearing) return callMic(mic);
        hearing = true;
        return hearCall(mic, {
          chat: () => useStore.getState().voiceChatId ?? chat,
          soundedAt: () => performance.now() - Date.now() + (live()?.soundedAt() ?? -Infinity),
          said: () => saidNow(),
          level: () => live()?.recentLevel() ?? 0,
          silence: (why) => {
            vlog("voice brain silenced", { why });
            live()?.silence();
          },
          talking: (on) => live()?.talking(on),
          sent: () => live()?.awaitReply(),
          record: (ev, fields) => record(live()?.callId ?? null, ev, fields),
          log: (ev, data) => vlog(ev, data),
        });
      },
      convId: chat,
      device: "laptop",
      ...(micId ? { inputDeviceId: micId } : {}),
      ...(outId ? { outputDeviceId: outId } : {}),
      log: (ev, data) => vlog(ev, data),
      onConnect: () => {
        if (cancelled()) return;
        vlog("voice connected", { transport: "brain", connectMs: Date.now() - startedAt, ...steps });
        useStore.setState({ voiceError: null });
        useStore.getState().setVoiceConnecting(false);
        useStore.getState().setVoiceListening(true);
        useStore.getState().setVoiceSpeaking(false);
        useStore.getState().setVoiceThinking(false);
        goWanted();
      },
      onMode: (mode) => {
        if (cancelled()) return;
        useStore.getState().setVoiceListening(mode === "listening");
        useStore.getState().setVoiceSpeaking(mode === "speaking");
        useStore.getState().setVoiceThinking(mode === "thinking");
      },
      onMicDead: (dead) => !cancelled() && useStore.setState({ voiceMicDead: dead ? MIC_DEAD : null }),
      onDisconnect: (d) => {
        vlog("voice closed", { transport: "brain", reason: d.reason, message: d.message, afterMs: Date.now() - startedAt });
        if (active !== conv || myCall !== liveCall) return;
        const at = useStore.getState().voiceChatId;
        void endVoiceCall("connection lost").finally(() => reportVoiceError(`Voice dropped: ${d.message ?? d.reason}.`, at));
      },
    });
    if (cancelled()) {
      // Ended while it connected.
      await conv.endSession().catch(() => {});
      return;
    }
    active = conv;
    watchDevices(true);
    if (deaf && !conv.deaf) void endCallWords();
    // A mute asked for while it connected (Mute, Ctrl+Shift+M, app/voice mute, the text box): applied now.
    if (useStore.getState().voiceMicMuted) setVoiceMicMuted(true);
    goWanted();
  } catch (e) {
    if (cancelled()) return;
    console.error("[voice] the voice did not start:", e);
    active = null;
    const msg = (e as Error)?.message ?? String(e);
    if (isMicProblem(e)) {
      reportVoiceError(`Microphone access denied or unavailable: ${msg}. Check Windows Settings → Privacy → Microphone, and the system's default input device.`);
      return;
    }
    reportVoiceError(`The voice couldn't start: ${msg}.`);
  }
}

/** Ends the call. `by` says who ended it, in the log. Nothing on a layout change calls this: the call is this
 *  module's, not a component's. */
export async function endVoiceCall(by = "app"): Promise<void> {
  if (active) vlog("voice end", { by });
  const conv = active;
  watchDevices(false);
  void endCallWords();
  active = null;
  liveCall++;
  if (conv) {
    try {
      conv.setMicMuted(true);
    } catch {
      /* */
    }
  }
  useStore.setState({ voiceMode: false, voiceMicMuted: false, voiceMicDead: null, voiceChatId: null });
  useStore.getState().setVoiceListening(false);
  useStore.getState().setVoiceSpeaking(false);
  useStore.getState().setVoiceThinking(false);
  useStore.getState().setVoiceConnecting(false);
  if (!conv) return;
  try {
    await conv.endSession();
  } catch (e) {
    console.warn("[voice] end session failed:", e);
  }
}

/** The second press of a double press is not an end. */
const DOUBLE_PRESS_MS = 300;
let startedAt = -Infinity;

/** Ctrl+D (and a press where voice is): start a call, or end it, live or still connecting. */
export function toggleVoice(by: string = "toggle", convId?: string): void {
  const who = typeof by === "string" ? by : "toggle";
  if (isVoiceCallPending() && performance.now() - startedAt < DOUBLE_PRESS_MS) {
    vlog("voice toggle ignored", { why: "double press", by: who });
    return;
  }
  if (!useStore.getState().voiceMode) {
    // Known to be signed out: the prompt, with nothing started. Not known yet
    // (no box answer and no token here), startVoiceCall asks properly.
    if (claudeSignedInNow() === false) {
      vlog("voice start refused", { why: "not signed in to Claude", by: who });
      askVoiceSignIn(true);
      return;
    }
    askVoiceSignIn(false);
    vlog("voice start", { by: who });
    startedAt = performance.now();
    useStore.setState({ voiceMode: true, voiceError: null, voiceMicMuted: false });
    void startVoiceCall(convId);
  } else {
    void endVoiceCall(who);
  }
}

export function isVoiceSessionActive(): boolean {
  return active !== null;
}

/** A call was started and is not live yet (reading the box, opening the mic, connecting). */
export function isVoiceCallPending(): boolean {
  return active === null && useStore.getState().voiceMode;
}

/** The mute toggle (the composer's Mute button, Ctrl+Shift+M): no audio leaves the laptop while the voice can still
 *  speak a result; unmuting is instant. While the call connects it is kept as the wish and applied on connect. No
 *  call at all: nothing. */
export function toggleVoiceMute(): boolean {
  if (!active && !isVoiceCallPending()) return false;
  const next = !useStore.getState().voiceMicMuted;
  setVoiceMicMuted(next);
  vlog("voice mute", { on: next, by: "carl" });
  return true;
}

export function setVoiceMicMuted(muted: boolean): void {
  if (!active) {
    // Connecting: the wish, applied when it connects (startVoiceCall).
    if (isVoiceCallPending()) useStore.setState({ voiceMicMuted: muted });
    return;
  }
  try {
    active.setMicMuted(muted);
    useStore.setState({ voiceMicMuted: muted });
  } catch (e) {
    console.warn("[voice] setMicMuted failed:", e);
  }
}

/** The text panel silences the reply while he types (and brings it back when he sends). */
export function setVoiceOutputMuted(muted: boolean): void {
  try {
    active?.setVolume({ volume: muted ? 0 : 1 });
  } catch (e) {
    console.warn("[voice] setVolume failed:", e);
  }
}

/** Voice into this chat (its dim bars, app/voice move): with no call, a call starts there; a live call moves there on
 *  the box with no new connection (server/voiceBrain.ts moveCall), or, when the box does not have it, ends and starts
 *  again there. While a call connects it is kept, and done when the call is live. */
export async function moveVoiceTo(convId: string, by = "move voice here"): Promise<void> {
  const s = useStore.getState();
  if (!s.voiceMode) return toggleVoice(by, convId);
  wanted = null;
  if (s.voiceChatId === convId) return;
  const conv = active;
  if (!conv) {
    vlog("voice move kept", { why: "connecting", to: convId, by });
    wanted = convId;
    return;
  }
  vlog("voice move", { from: s.voiceChatId, to: convId, by });
  // Shown at once, so a press right after goes by where he just put it.
  useStore.setState({ voiceChatId: convId });
  const moved = await (conv.move?.(convId) ?? Promise.resolve(false)).catch(() => null);
  if (moved || active !== conv || useStore.getState().voiceChatId !== convId) return;
  if (moved === null) {
    // No answer in time: the call goes on where it was, never cut for it. (If the box did hear it, this takes it back.)
    vlog("voice move gave up", { to: convId, back: s.voiceChatId });
    useStore.setState({ voiceChatId: s.voiceChatId, voiceNotice: "The box did not answer, so the voice stayed where it was." });
    if (s.voiceChatId) void conv.move?.(s.voiceChatId).catch(() => {});
    return;
  }
  // The box cannot move it (it no longer has this call, or an older box): the same call again, on that chat.
  vlog("voice move by restart", { to: convId });
  await endVoiceCall(by);
  toggleVoice(by, convId);
}

/** A press on a place's glyph (the title bar's is Main's, each chat's its own): where voice is, the call ends, connecting
 *  or live; anywhere else voice comes there (moveVoiceTo). */
export function pressVoice(convId: string, by: string): void {
  const s = useStore.getState();
  if (s.voiceMode && s.voiceChatId === convId) return toggleVoice(by);
  void moveVoiceTo(convId, by);
}

/** A typed line during a call: the same kind of turn as a spoken one, a message to the conversation; the voice says
 *  the reply. */
export function sendVoiceUserText(text: string): boolean {
  const trimmed = text.trim();
  if (!active || !trimmed) return false;
  void import("./boxChat").then(({ boxSend }) => boxSend({ text: trimmed, convId: voiceChat() }));
  return true;
}

/** A typed line with an image (the panel's capture): a message with the image attached. */
export async function sendVoiceUserMultimodal(text: string, imageDataUrl: string): Promise<boolean> {
  if (!active) return false;
  const { boxSend } = await import("./boxChat");
  return boxSend({ text: text.trim(), attachments: [{ imageDataUrl }], convId: voiceChat() });
}

/** The chat the call speaks (where a typed line to the voice goes). */
function voiceChat(): string | null {
  return useStore.getState().voiceChatId ?? MAIN_ID;
}

/**
 * One frame of the voice waves' raw levels (0..1 per bar): the reply's output while the voice speaks, else his mic
 * (flat while muted: a muted mic is honestly silent). The chat popout gets these from the main window (sync.ts).
 */
export function voiceBarLevels(n: number): number[] {
  const s = useStore.getState();
  if (!active) return new Array(n).fill(0);
  if (s.voiceSpeaking) {
    const out = bins(active.getOutputByteFrequencyData(), n);
    if (out.reduce((a, b) => a + b, 0) > 0.05) return out;
  }
  return s.voiceMicMuted ? new Array(n).fill(0) : bins(active.getInputByteFrequencyData(), n);
}

function bins(data: Uint8Array, n: number): number[] {
  const out: number[] = [];
  const per = Math.max(1, Math.floor(data.length / n));
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < per; j++) sum += data[i * per + j] ?? 0;
    out.push(sum / per / 255);
  }
  return out;
}

/** [preview harness] Run the live-call UI against a scripted conversation (the preview has no mic or box): levels,
 *  mute, end. Null ends it. */
export function adoptVoiceSessionForPreview(conv: unknown): void {
  if (conv) {
    active = conv as Conv;
    const s = useStore.getState();
    useStore.setState({ voiceMode: true, voiceMicMuted: false, voiceChatId: s.voiceChatId ?? MAIN_ID });
    useStore.getState().setVoiceConnecting(false);
  } else {
    active = null;
    useStore.setState({ voiceMode: false, voiceMicMuted: false, voiceChatId: null });
  }
}
