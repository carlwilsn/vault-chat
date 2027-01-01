// Voice with one brain. The call's ears and mouth are a
// box-hosted Pipecat pipeline (voice-pipeline/bot.py: WebRTC from the device
// over the tailnet, Silero VAD + Smart Turn v3, ElevenLabs STT and TTS called
// outbound); its brain is the conversation's own pi agent. Nothing is public:
// the pipeline reaches this server on loopback only.
//
//   device ──WebRTC (tailnet)──▶ bot.py ──STT──▶ "Carl said X"
//        POST /v1/chat/completions (loopback, the call's token)
//          → engine.message(convId, X): a turn of THE conversation, on the
//            talker model while the call is live; pi's text deltas stream
//            back as completion chunks, cut into speakable sentences.
//   Anything else the conversation says during the call (a typed turn, a
//   background agent's report turn) streams to the pipeline's speak channel
//   (GET /api/v1/brain/call/<id>/speak, SSE) and is spoken the same way.
//
// One record: every line, typed or spoken, is a turn of the pi session; the
// pipeline keeps no memory of its own (it sends only Carl's newest words).
// Slow work goes to the Agent tool in background mode and comes back as a
// turn of the conversation; the waiting-on line reads meta.subagents.
//
// Routes:
//   POST /api/v1/brain/call            {convId, device}         → {callId, model}         (any authorised client)
//   POST /api/v1/brain/offer           {callId, sdp, type}      → {sdp, type, pc_id}      (proxied to the pipeline)
//   POST /api/v1/brain/call/<id>/end                            → {ok}
//   POST /api/v1/brain/call/<id>/move  {convId}                  → {ok, convId} (voice moves to that chat)
//   GET  /api/v1/brain/calls                                    → the live calls (diagnostics)
//   POST /v1/chat/completions          OpenAI-compatible, SSE   (loopback + the call's token only)
//   GET  /api/v1/brain/call/<id>/speak SSE {text, turn}        (loopback + the call's token only)
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { voiceProvider } from "./voiceProvider";
import type { IncomingMessage, ServerResponse } from "node:http";
import { OPEN_MARK, PAGE_MARK, Speakable, isCuePiece, toSpeech } from "./speakable";
import { isCommentary } from "../src/convlog/commentary";
import { speechReady } from "./speakMath";
import { aloudNow, aloudRoute, endAloud } from "./speakAloud";

export type BrainEngine = {
  message(b: { convId?: string | null; text?: string; context?: string; source?: string; via?: string; client?: string; clientMsgId?: string; continues?: boolean; unqueue?: string }): Promise<Record<string, unknown> | null>;
  setTalker(convId: string, t: { model: string; rules: string; thinking?: string } | null): void;
  /** Which engine this conversation's turns run on ("pi", "claude"): the talker model follows it. */
  tap(convId: string, fn: (ev: any) => void): () => void;
  isRunning(convId: string): boolean;
  interrupt(convId: string, byUser: boolean): Promise<boolean>;
  /** A page reads this chat aloud now (vc.speak.follow). */
  spokenNow?(convId: string): boolean;
  /** A page reads this chat aloud for `ms` more (0: no longer): its turns answer without thinking first. */
  setSpoken?(convId: string, ms: number): void;
  /** A field of the conversation a voice keeps current (voiceCall: a call speaks this chat; voiceCue: its voice reached
   *  a page's block): what a page that follows the chat reads (src/pageChat.ts). */
  voiceNote?(convId: string, patch: Record<string, unknown>): void;
  /** A voice is saying the reply: captions as it goes, its record when it ends (server/engine/engine.ts said). */
  said?(convId: string, b: { add?: string; ms?: number; end?: "done" | "cut"; text?: string; after?: string }): void;
  /** This chat's replies are read aloud (server/speakAloud.ts): the agent is told how to write them. Nothing else changes. */
  setAloud?(convId: string, cut: ((by: "stop" | "dictation" | "send") => void) | null): void;
  /** He cuts in: silent at once, the turn ends (it calls the `cut` above). */
  cutIn?(convId: string, by: "stop" | "dictation" | "send"): Promise<void>;
  /** How far he heard the replies he cut; what he was not told of. */
  heardTo?(convId: string, cuts: { after: string | null; head: string; ink: number; text: string; whole: string }[], missed: string | null, file?: { path: string; heard: string; next: string } | null): Promise<void>;
  /** A line of the app's in the chat. */
  tellHim?(convId: string, text: string): Promise<void>;
  /** A place written into the reply (server/inlinePlace.ts) is shown. Why not, or null. */
  showPlace?(convId: string, place: Record<string, unknown>): Promise<string | null>;
  /** Told to the agent in front of his next message. */
  tellNext?(convId: string, text: string): void;
  /** He heard no word of the reply to this line of his: the chat drops it, the agent is told. */
  unheard?(convId: string, after: string): void;
  /** The voice was turned off, went to another chat or broke off (lost: he sees a line) in the middle of a reply or a file. */
  voiceLeft?(convId: string, heard: string, file: { path: string; heard: string; next: string } | null, lost: boolean): void;
  /** The reply points at a vault file (a link to it) and the voice has reached it: open it on his screen. */
  open?(convId: string, target: string, device: Device): void;
  /** Stop the running turn and the work started since `since` (his previous line; server/engine stopWork). */
  stopWork?(convId: string, since?: number, stopped?: string[]): Promise<number>;
  /** What a voice on the conversation waits on (the waiting line's inputs). */
  /** Warm start: the chat's Claude Code session up now, ahead of its turn (`first`: his first line of a chat not made yet). */
  prepare?(convId: string, first?: string): Promise<void>;
};

export type BrainDeps = {
  vault: string;
  engine: () => Promise<BrainEngine>;
  /** The box's ElevenLabs key (the key store); never logged. */
  elKey: () => string | null;
  /** The ElevenLabs voice's voice id (used only when the call speaks with ElevenLabs). */
  voiceId: () => string;
  /** Whether the ElevenLabs voice plugin is on (server/voiceProvider.ts); absent: on. */
  elevenlabsPluginOn?: () => boolean;
  /** The local voice's packages ready in the pipeline's environment (installing them the first time); absent: ready. */
  localVoiceReady?: () => { ready: boolean; error: string | null };
  /** The voice Carl picked (the ElevenLabs voice plugin's panel): every device's calls speak with it. */
  setVoiceId?: (id: string) => void;
  /** Where the pipeline listens (loopback). */
  botUrl: string;
  /** This server, as the pipeline reaches it (loopback). */
  selfUrl: string;
  /** Where brain.jsonl goes (one line per spoken turn: the latency figures). */
  logDir: string | null;
  /** The box's state folder (legacy engine preferences are ignored: there is one voice). */
  stateDir?: string | null;
  pipelineReady?: () => Promise<boolean>;
  pipelineState?: () => { wanted: boolean; running: boolean; settingUp: boolean; error: string | null; failure?: unknown };
};

/** A whole utterance that means "stop what you're doing" (never a sentence that merely contains "stop"). */
// "Stop" / "never mind" as he says it: the line opens with it (after a filler: "actually, never mind that", "nah forget it",
// "no, wait, stop") and it is the clause, ending there or before a pause or a new clause ("never mind, I found it",
// "stop, I got it", "never mind I found it"). Never when it takes an object ("never mind the second part, do the
// first", "stop the timer", "cancel my 3pm") or isn't at the start ("I don't mind", "don't stop").
const STOP_FILLER = String.raw`(?:(?:actually|oh|ok(?:ay)?|nah|no|nope|wait|um+|uh+|hey|so|right|alright|well|sorry)[,.!]?\s+)*`;
const STOP_PHRASE = String.raw`(?:stop(?: (?:it|that|now))?|never ?mind(?: (?:that|it))?|cancel(?: (?:it|that))?|forget (?:it|that|about it)|scratch that|don'?t bother|(?:you can|please) stop(?: now)?|no need|don'?t worry about it)`;
const STOP_END = String.raw`(?:$|[,.!;?\u2014\u2013-]|\s+(?:i|i'm|i've|i'll|we|thanks|thank you)\b)`;
export const STOP_RE = new RegExp(String.raw`^\s*` + STOP_FILLER + STOP_PHRASE + String.raw`(?:,?\s*please)?\s*` + STOP_END, "i");

/** The same words again within this long, with no new line from Carl in the pipeline's context, are the pipeline
 * re-asking, never a second turn. A new line with the same words is Carl asking again (he didn't catch it): answered. */
export const REASK_MS = 10_000;

async function pipelineUp(d: BrainDeps): Promise<boolean> {
  // Status is observation only: never spawn or probe a foreign/default voice listener.
  if (d.pipelineState) return d.pipelineState().running && (d.pipelineReady ? await d.pipelineReady() : true);
  if (process.env.VC_VOICE_PIPELINE === "off") return false;
  try {
    const r = await fetch(`${d.botUrl}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}
/**
 * The talker: a fast model for turns while a call is live (the conversation's own
 * model does the background work). Claude Code names its models itself, so this
 * is one of its aliases — the fast one, since a spoken reply wants little.
 */
export const talkerModel = (): string => process.env.VC_CLAUDE_VOICE_TALKER_MODEL || "haiku";
/** The talker's thinking (pi's levels: off, minimal, low, medium, high): a spoken reply wants little. */
export const talkerThinking = (): string => "off";

type Device = "laptop" | "phone";
const DEVICES: Device[] = ["laptop", "phone"];

/** What pi is told once, in front of the call's first turn (it stays in the session). */
export function voiceCallRules(device: Device): string {
  const where = device === "phone" ? "his phone" : "his laptop";
  // One reply: the voice reads it aloud (server/speakable.ts), and the chat shows exactly those words as they are spoken
  // (captions), with what is shown rather than said (a table, an image, a block) at the word that introduces it. A light
  // nudge on length, the one rule a live call needs (slow work goes to the Agent tool, so the voice never goes quiet),
  // and what a cut-off means.
  return `[A voice call is live on ${where}: your replies are read aloud, and the chat shows only the words spoken, as they are spoken. Write spoken prose: no headings, bullet lists or LaTeX (say a formula in words). Something better seen than heard (a table, an image, a short code block) goes right after the sentence that introduces it ("here's the comparison:"): it is never read aloud, and shows in the chat as your voice says that sentence's last word. A link to a vault file ([page 12 of the lecture notes](Lectures/L7.pdf#page=12)) opens it on his laptop as your voice says it. Keep them short: two or three spoken sentences answer what he asked (offer more, don't give it); when he is thinking aloud rather than asking, a line at most. A lookup in his notes is one Lookup {query} call (it finds and reads together); independent calls go at once, not one after another. Anything that takes more than a few seconds goes to the Agent tool in background mode (it notifies you when it completes or fails), and so does a long change to a file (rebuilding a PDF, a sheet, many edits): say in a line that you've sent it and carry on; when it reports back, tell him the result. A quick write you make yourself (one file, a short script you then run) is fine: your own shell steps stop after 20 s, so run anything longer in the background. Never end on a promise ("I'll check why", "opening it now"): make the call first, then say what it showed. You get his words as text and hear nothing: never say how the call sounds. When he cuts you off, you are told what he heard: what you had not said yet was not said, so treat it as never said.]`;
}

// ---------------------------------------------------------------- calls

type Sink = {
  res: ServerResponse;
  id: string;
  sent: number;
  t0: number;
  tFirst: number | null;
  tDelta: number | null;
  deltas: number;
  text: string;
  created: number;
  done: boolean;
  utt: number;
  current: () => boolean;
  /** What reaches the voice is noted as said here (the call's `spoken`: the captions are exactly the text sent). */
  sentTo?: (text: string) => void;
  /** An opener ("Yo.", "Okay, cool."): its reply waits until then in `queued`, so the rest of his line can still come. */
  holdUntil?: number;
  queued?: string[];
  flushT?: NodeJS.Timeout;
  /** The turn ended while its reply was still held: the response ends when it is written. */
  endAfter?: boolean;
};

type Call = {
  id: string;
  token: Buffer;
  vault: string;
  /** The server it runs in (a call that follows Carl to another thread re-taps with these). */
  deps: BrainDeps;
  /** The talker's thinking level (kept for a follow). */
  thinking: string;
  convId: string;
  device: Device;
  /** Whether the call listens to him. False: his device puts his words in the text box and he sends them (the setting
   *  voiceSend); the call only speaks. */
  hears: boolean;
  model: string;
  startedAt: number;
  /** The completion request now answering (the pipeline's LLM call for what Carl just said). */
  sink: Sink | null;
  /** The rest of an interrupted reply is not spoken (until the next request or the turn's end). */
  dropping: boolean;
  /** The running turn is this call's to speak: its own lines, a typed line on its own device, its work's results.
   *  A reply to something typed on another surface is that surface's (one context, each surface its own exchange). */
  ownTurn: boolean;
  /** Text since the last cut (spoken form), one per turn. */
  speak: Speakable;
  /** The pipeline's speak channel(s). */
  channels: Set<ServerResponse>;
  /** A line went out on the speak channel since its last interrupt (revokeSpeech: only then is there one to stop). */
  channelSaid: boolean;
  untap: () => void;
  engine: BrainEngine;
  turns: number;
  /** The turn now speaking (counts pi's turns on the call): the speak channel's pieces of one result share it, so the
   *  pipeline waits for a gap once, at the result's start, then says its pieces back to back. */
  utt: number;
  /** The last words sent to pi, and when (the same words again at once are a re-ask, not a new turn). */
  lastText: { text: string; at: number; lines: number; endedAt?: number } | null;
  /** Its last request or speak-channel activity (a call whose pipeline died without ending it is reaped). */
  lastActive: number;
  /** A barge-in stopped the turn that was talking: the next request waits for it to end. */
  stopping: Promise<unknown> | null;
  /** His line was cut off by more of his own words before anything was said (a pause mid-thought ended the turn):
   *  what that turn says is held, not spoken — if he went on, it answered half a thought and is dropped (the chat keeps
   *  it); if no words follow (a noise cut it), it is said after HOLD_MS. Only the turn running at the cut (`utt`). */
  held: { utt: number; pieces: string[]; timer: NodeJS.Timeout } | null;
  /** The text now streaming answers his newest words: false from a steer until pi delivers it (what comes before is
   *  the answer to the words he went on from). */
  armed: boolean;
  /** He asked not to be told the answers ("don't spoil it"): every line of his carries that, until he lifts it. */
  noSpoil: boolean;
  /** His last line, sent as a steer pi has not delivered yet: the rest of it (after a pause) is joined to it, one line. */
  steer: { clientId: string; text: string } | null;
  /** The assistant message streaming now: its sentences, said at its end unless it calls a tool (then it was
   *  progress commentary, never said). */
  msg?: Msg | null;
  /** A page's blocks waiting for the voice to reach them: cue id → the block's place in the reply and its utterance. The
   *  pipeline posts the cue when the first word after it starts playing (voice-pipeline/bot.py CueTrack); a barge-in
   *  drops them. */
  cues: Map<number, { utt: number; at: number; page: number; show?: string; open?: string }>;
  /** What the captions show or open at a word, not said: `at` the words of `spoken` before it (sentToVoice). */
  visuals: Visual[];
  /** Captions: the words of `spoken` where the reply now playing starts, how many the voice has played (the pipeline's
   *  count since the last cut), how many of them the chat has, and whether the reply is all written. */
  replyFrom: number;
  played: number;
  captioned: number;
  replyEnded: boolean;
  /** Replies begun while an earlier one is still to be heard: where each starts in `spoken`, and his line it answers. */
  nextReplies: { from: number; line: string | null }[];
  /** His line the reply now playing answers. */
  replyLine: string | null;
  cueSeq: number;
  /** A page's blocks (a fenced JSON block, vc.speak.follow) in the reply now playing, in order: the k-th is drawn
   *  when the voice reaches it (the conversation's voiceCue). */
  pageBlocks: number;
  /** What was spoken of the reply now playing (the pipeline's cut report says how many of its words he heard). */
  spoken: string;
  /** He cut the voice off: what he heard of that reply, for his next line's context. */
  cutNote: string | null;
  /** The newest move his device asked for (moveCall). */
  moveN: number;
  /** His device silenced the voice because he started talking over it (its local barge-in): a page's blocks hold still
   *  too (cues reached meanwhile wait in `heldCues`) until the device gives the sound back or the box takes the interruption. */
  ducked: number | null;
  heldCues: { n: number; at: number | null }[];
};

/** The assistant message streaming now: its pieces not yet said; `live` once it is clearly a reply (it is said as it
 *  streams from then on); `commentary` once it called a tool (never said). */
type Msg = { pieces: string[]; commentary: boolean; live?: boolean; deltas?: number };

/** A reply to words he went on from is held this long for his next words before it is said after all. */
export const HOLD_MS = 2_500;
/** The reply to an opener ("Yo.", "Okay, cool.", "Hmm.": three words or fewer, no question) starts this long after
 *  his line at the earliest — the rest of what he is saying usually follows (the roleplay: "Yo." got "Hey Carl, what
 *  do you need?" spoken 1.7 s in, cut by the rest of his line). */
export const OPENER_MS = 700;
export const isOpener = (text: string): boolean => {
  const t = text.trim();
  return !!t && t.split(/\s+/).length <= 3 && !/\?\s*$/.test(t) && !STOP_RE.test(t);
};
/** A line cut off mid-sentence: it ends on a dash, or on a word that cannot end one (and, or, the, of, to, a…). It waits
 *  this long for its rest on top of the ~1 s the turn model already waited (2.5 s on a cold long chat was silence). */
export const UNFINISHED_MS = 1_500;
export const isUnfinished = (text: string): boolean => {
  const t = text.trim();
  if (!t || /[.!?]["')\]]*$/.test(t)) return false;
  return /[-\u2013\u2014]$/.test(t) || /\b(?:and|or|but|so|the|a|an|of|to|in|on|with|for|that|which|then|because|if|is|are|my|your|its|this)$/i.test(t);
};
/** "Don't spoil it" (and the like) asks for no answers until he lifts it ("just tell me", "next question"). */
export const NO_SPOIL_RE = /\b(?:don'?t|do not|no)\s+spoil|\bdon'?t (?:give|tell) me the (?:answer|rest)|\bwithout (?:your|any) help\b|\btrying to (?:do|work out|figure out) (?:it|this|that|the rest) (?:myself|on my own)\b/i;
export const SPOIL_OK_RE = /\b(?:you can spoil it|spoil it now|just tell me|tell me the answer|give me the answer|show me the (?:answer|solution)|next (?:question|problem)|new problem|(?:question|problem) (?:two|three|four|five|[2-9])\b|part (?:b|c|d|two|three)\b)/i;
/** Him thinking aloud, not asking (a long line, no question, no request): one short line back at most, or nothing.
 *  The call rules ask for that once; Haiku drifted to 70 s replies, so each such line carries it. */
export const THINKING_ALOUD_NOTE =
  "[He is thinking aloud, not asking: answer in one short spoken line at most — agree, or flag the one thing that is wrong — or say nothing. But when he says something is wrong or missing, look into it now; never just promise to.]";
const REQUEST_RE = /\?|\b(?:can|could|would|will) you\b|\bplease\b|^(?:\W*\w+\W+){0,3}?(?:make|send|find|show|read|open|give|check|write|draw|put|look|tell|explain|summari[sz]e|build|fix|delete|start|stop|help)\b|\b(?:what|how|why|where|which|who|when)\b|\b(?:right|correct|yeah)\s*[?.!]*\s*$/i;
export const isThinkingAloud = (text: string): boolean => {
  const t = text.trim();
  return t.split(/\s+/).length >= 12 && !REQUEST_RE.test(t);
};
export const NO_SPOIL_NOTE =
  "[He asked not to be told the answers (\"don't spoil it\"), and that holds until he lifts it: confirm or correct only what he just said (look the problem up to check it: that is not spoiling), and ask him what comes next; never state the next step, a later value or the answer.]";

const calls = new Map<string, Call>();
/** A call with no request and no open speak channel for this long is over (its pipeline died without ending it). */
export const CALL_IDLE_MS = 15 * 60_000;
let reaper: NodeJS.Timeout | null = null;
function reapLater(d: { logDir: string | null }): void {
  if (reaper) return;
  reaper = setInterval(() => {
    const now = Date.now();
    for (const c of [...calls.values()]) if (!c.channels.size && !c.sink && now - c.lastActive > CALL_IDLE_MS) endCall(d, c.id, "idle");
    if (!calls.size && reaper) {
      clearInterval(reaper);
      reaper = null;
    }
  }, 60_000);
  reaper.unref?.();
}
const callByConv = new Map<string, string>();
const callOwner = (vault: string, convId: string): string => JSON.stringify([resolve(vault), convId]);

const rid = (n = 9) => randomBytes(n).toString("base64url");

function log(d: BrainDeps | { logDir: string | null }, o: Record<string, unknown>): void {
  if (!d.logDir) return;
  try {
    mkdirSync(d.logDir, { recursive: true });
    appendFileSync(join(d.logDir, "brain.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n");
  } catch {
    /* logging never breaks a call */
  }
}

/** Start a call on `convId`: its turns go to the talker model, its pi events to the call. One call per conversation. */
export async function startCall(d: BrainDeps, b: { convId?: unknown; device?: unknown; model?: unknown; thinking?: unknown; hears?: unknown }): Promise<{ status: number; body: Record<string, unknown> }> {
  const convId = typeof b.convId === "string" ? b.convId.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(convId)) return { status: 400, body: { error: "convId required" } };
  const device: Device = DEVICES.includes(b.device as Device) ? (b.device as Device) : "phone";
  // One voice at a time on a conversation: a new call replaces the old one.
  const old = callByConv.get(callOwner(d.vault, convId));
  if (old) endCall(d, old, "replaced");
  const engine = await d.engine();
  await speechReady();
  const token = randomBytes(32);
  const thinking = talkerThinking();
  const model = talkerModel();
  const call: Call = {
    id: `bc-${Date.now().toString(36)}-${rid(4)}`,
    token,
    vault: d.vault,
    deps: d,
    thinking,
    convId,
    device,
    hears: b.hears !== false,
    // Devices cannot introduce another voice model or enable thinking.
    model,
    startedAt: Date.now(),
    sink: null,
    dropping: false,
    ownTurn: true,
    speak: new Speakable(),
    channels: new Set(),
    channelSaid: false,
    untap: () => {},
    engine,
    turns: 0,
    utt: 0,
    held: null,
    // A subscription is live-only: a turn already running before this call is not an invitation to read it.
    armed: false,
    steer: null,
    noSpoil: false,
    lastText: null,
    lastActive: Date.now(),
    stopping: null,
    cues: new Map(),
    visuals: [],
    cueSeq: 0,
    pageBlocks: 0,
    spoken: "",
    cutNote: null,
    ducked: null,
    heldCues: [],
    replyFrom: 0,
    played: 0,
    captioned: 0,
    replyEnded: false,
    nextReplies: [],
    replyLine: null,
    moveN: 0,
  };
  engine.setTalker(convId, { model: call.model, rules: voiceCallRules(device), thinking });
  call.untap = engine.tap(convId, (ev) => onPi(d, call, ev));
  engine.voiceNote?.(convId, { voiceCall: true });
  calls.set(call.id, call);
  reapLater(d);
  callByConv.set(callOwner(d.vault, convId), call.id);
  log(d, { ev: "call.start", call: call.id, convId, device, model: call.model });
  // Warm start: the chat's session comes up now, not on his first line.
  void engine.prepare?.(convId);
  return { status: 200, body: { ok: true, callId: call.id, model: call.model, hears: call.hears, token: token.toString("base64url") } };
}

export function endCall(d: { logDir: string | null }, id: string, why = "ended"): boolean {
  const c = calls.get(id);
  if (!c) return false;
  revokeSpeech(c);
  calls.delete(id);
  if (callByConv.get(callOwner(c.vault, c.convId)) === id) callByConv.delete(callOwner(c.vault, c.convId));
  c.untap();
  if (c.held) clearTimeout(c.held.timer);
  c.engine.setTalker(c.convId, null);
  c.engine.voiceNote?.(c.convId, { voiceCall: null, voiceCue: null });
  if (c.sink) finishSink(c, c.sink);
  for (const ch of c.channels) ch.end();
  log(d, { ev: "call.end", call: id, why, turns: c.turns, ms: Date.now() - c.startedAt });
  return true;
}

/** A call left with no request or speak-channel activity this long is not live (a device that died without ending it). */
const LIVE_IDLE_MS = 10 * 60_000;
const sameVault = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

/** A voice call is live in this vault (Carl is in it: the phone stays quiet, server/pushGate.ts). */
export function voiceLiveIn(vault: string, now = Date.now(), device?: Device): boolean {
  for (const c of calls.values()) if (sameVault(c.vault, vault) && (!device || c.device === device) && now - c.lastActive < LIVE_IDLE_MS) return true;
  return false;
}

/** Live calls on this box: the health's busy counts them, so the updater never restarts the server under him talking. */
export function activeVoiceSessions(now = Date.now()): number {
  let n = 0;
  for (const c of calls.values()) if (now - c.lastActive < LIVE_IDLE_MS) n++;
  return n + (aloudNow()?.saying ? 1 : 0);
}

/** Carl asked to work in another thread (box:chats openProject, server/projectRoutes.ts): the live call in `vault` follows him —
 *  its turns, its lines and its results are that thread's from now on (the call's rules go in front of its first turn
 *  there). `from`: only a call on that thread (a deleted project's call goes on in Main). False: no such live call. */
export function followCall(vault: string, convId: string, from?: string): boolean {
  const c = [...calls.values()].filter((x) => sameVault(x.vault, vault) && (!from || x.convId === from)).sort((x, y) => y.lastActive - x.lastActive)[0];
  if (!c) return false;
  retarget(c, convId, "call.follow");
  return true;
}

/** Carl moved voice to another chat (its dim bars, or app/voice move): the live call, by id, speaks that chat from now
 *  on, with no new connection (as followCall). False: no such call. */
export function moveCall(id: string, convId: string, n?: number): boolean {
  const c = calls.get(id);
  if (!c || !/^[A-Za-z0-9_-]{1,80}$/.test(convId)) return false;
  // His device numbers its moves and asks again when no answer comes: an older one arriving late changes nothing.
  if (typeof n === "number") {
    if (n < c.moveN) return true;
    c.moveN = n;
  }
  retarget(c, convId, "call.move");
  return true;
}

/** Carl took voice elsewhere: what the old chat already gave the voice stops too, not only what would come. The pipeline
 *  leaves a reply alone until it has seen its end (bot.py SpeechCut), so once more a moment later, unless something new
 *  is being said by then. */
function hush(c: Call): void {
  const utt = c.utt;
  const stop = () => {
    for (const ch of c.channels) ch.write(`data: ${JSON.stringify({ interrupt: true, utt })}\n\n`);
  };
  stop();
  setTimeout(() => {
    if (c.utt === utt && !c.channelSaid && !c.sink) stop();
  }, 150).unref();
}

function retarget(c: Call, convId: string, ev: string): void {
  if (c.convId === convId) return;
  const other = callByConv.get(callOwner(c.vault, convId));
  if (other && other !== c.id) endCall(c.deps, other, "replaced");
  const moved = ev === "call.move";
  // What he heard of the old chat's reply is recorded there, before the call is the new chat's.
  if (moved && c.spoken) voiceCue(c.deps, c, { cut: { words: c.played } });
  if (moved) dropUnheard(c, Infinity);
  if (moved) c.channelSaid = false; // hushed below
  revokeSpeech(c);
  if (c.sink) endSink(c.sink);
  c.sink = null;
  if (moved) hush(c);
  c.cutNote = c.lastText = c.steer = null;
  c.dropping = false;
  c.armed = false;
  c.ownTurn = true;
  c.untap();
  c.engine.setTalker(c.convId, null);
  c.engine.voiceNote?.(c.convId, { voiceCall: null, voiceCue: null });
  if (callByConv.get(callOwner(c.vault, c.convId)) === c.id) callByConv.delete(callOwner(c.vault, c.convId));
  log(c.deps, { ev, call: c.id, from: c.convId, to: convId });
  c.convId = convId;
  c.engine.setTalker(convId, { model: c.model, rules: voiceCallRules(c.device), thinking: c.thinking });
  c.untap = c.engine.tap(convId, (ev) => onPi(c.deps, c, ev));
  c.engine.voiceNote?.(convId, { voiceCall: true });
  // Its session comes up now, not on his first line there (as at a call's start).
  void c.engine.prepare?.(convId);
  callByConv.set(callOwner(c.vault, convId), c.id);
}

export function liveCalls(): Record<string, unknown>[] {
  return [...calls.values()].map((c) => ({ id: c.id, convId: c.convId, device: c.device, model: c.model, sinceMs: Date.now() - c.startedAt, turns: c.turns, channels: c.channels.size }));
}

/** [tests] */
export function resetBrainForTests(): void {
  for (const id of [...calls.keys()]) endCall({ logDir: null }, id, "reset");
  endAloud("reset");
}

function callOf(req: IncomingMessage, id?: string): Call | null {
  const h = String(req.headers.authorization ?? "");
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (!m) return null;
  const given = Buffer.from(m[1]!, "base64url");
  const pool = id ? [calls.get(id)].filter(Boolean) as Call[] : [...calls.values()];
  for (const c of pool) if (given.length === c.token.length && timingSafeEqual(given, c.token)) return c;
  return null;
}

// ---------------------------------------------------------------- pi's events → speech

/** Revoke transport work with the call's existing utterance identity; pi remains the only turn queue.
 *  The speak channel is told to stop (its `interrupt`) only when it has something of ours to stop: a line said on it
 *  since its last stop, and no request of his open. The pipeline turns that interrupt into a Pipecat interruption, which
 *  also cancels the request it has in flight: every voice line used to cut its own request 15-140 ms in (this revoke,
 *  from the request itself and from its turn's start), so no reply ever streamed back on the request (brain.jsonl:
 *  turn.cut spokenChars 0 on every line, 2026-11-12 and 2026-11-20) and each one had to wait for a gap on the channel. */
function revokeSpeech(c: Call): void {
  c.utt++;
  c.speak.flush();
  c.msg = null;
  c.cues.clear();
  if (c.held) clearTimeout(c.held.timer);
  c.held = null;
  if (!c.channelSaid || (c.sink && !c.sink.done)) return;
  c.channelSaid = false;
  for (const ch of c.channels) ch.write(`data: ${JSON.stringify({ interrupt: true, utt: c.utt })}\n\n`);
}

/** He typed, sent or (his device heard his words) talks while the voice does: it stops now, and its cut report says what
 *  he heard. False: nothing was being said. */
function hushReply(d: Pick<BrainDeps, "logDir">, c: Call, why: string): boolean {
  if (!c.channelSaid && !(c.sink && !c.sink.done && c.sink.sent > 0)) return false;
  // A call that does not hear him has no next request to end it: the rest of a reply still being written is not said.
  if (!c.hears && c.msg) c.dropping = true;
  revokeSpeech(c);
  for (const ch of c.channels) ch.write(`data: ${JSON.stringify({ interrupt: true, utt: c.utt })}\n\n`);
  c.channelSaid = false;
  if (c.sink) finishSink(c, c.sink);
  log(d, { ev: "turn.hush", call: c.id, why });
  return true;
}

/** Nothing new is said over him: the pipeline holds it this long after his device last heard a word of his. */
const TALKING_SECS = 2.5;

function onPi(d: BrainDeps, c: Call, ev: any): void {
  if (ev?.type === "vc_delivered" && c.steer?.clientId === ev.clientId) c.steer = null;
  if (ev?.type === "vc_delivered" || (ev?.type === "message_start" && ev.message?.role === "user")) {
    // pi delivered a message (his steer): what streams from here answers it.
    revokeSpeech(c);
    if (!c.hears) c.dropping = false;
    if (ev.type === "vc_delivered") newReply(c, ev.clientId);
    // PiFeed supplies the original native queue entry's device, not today's viewer.
    // Only after pi actually delivers a typed input does its reply leave the open
    // spoken completion and take the existing quiet-gap channel instead.
    if (ev.type === "vc_delivered" && ev.origin) {
      c.ownTurn = ev.origin === "voice" || ev.origin === c.device;
      if (ev.origin !== "voice" && c.sink) finishSink(c, c.sink);
    }
    if (c.sink) c.sink.utt = c.utt;
    if (!c.armed) {
      c.speak.flush();
      if (c.msg) c.msg.pieces = [];
    }
    c.armed = true;
    return;
  }
  if (ev?.type === "vc_hush") {
    // He typed while it talks: the voice stops now (its cut report says what he heard). Nothing is said: nothing to stop.
    hushReply(d, c, "sent");
    return;
  }
  if (ev?.type === "vc_turn_start") {
    revokeSpeech(c);
    if (!c.hears) c.dropping = false;
    c.pageBlocks = 0;
    newReply(c, ev.clientId);
    c.replyEnded = false;
    if (c.sink) c.sink.utt = c.utt;
    c.steer = null;
    if (!c.armed) {
      c.speak.flush();
      if (c.msg) c.msg.pieces = [];
    }
    c.armed = true;
    const origin = typeof ev.origin === "string" ? ev.origin : null;
    if (ev.kind === "user" && origin && origin !== "voice" && c.sink) finishSink(c, c.sink);
    c.ownTurn = ev.kind !== "user" || !origin || origin === "voice" || origin === c.device;
    if (!c.ownTurn) log(d, { ev: "turn.other-surface", call: c.id, origin });
    return;
  }
  // Only the reply is spoken, never the agent's progress commentary (src/convlog/commentary.ts): a message's sentences
  // wait for its end and are said only when it called no tool; the first tool call drops what it said so far.
  if (ev?.type === "message_start" && ev.message?.role === "assistant") {
    // What he silenced was the message before this one.
    if (!c.hears) c.dropping = false;
    c.msg = { pieces: [], commentary: false };
  } else if (ev?.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta") {
    if (c.sink && !c.sink.done) {
      c.sink.tDelta ??= Date.now();
      c.sink.deltas++;
    }
    const m = (c.msg ??= { pieces: [], commentary: false });
    m.deltas = (m.deltas ?? 0) + 1;
    const pieces = c.speak.push(String(ev.assistantMessageEvent.delta ?? ""));
    if (!m.commentary && c.armed) {
      m.pieces.push(...pieces);
      // Said as it streams once it is clearly the reply: a second sentence, or a fenced block (progress commentary
      // before a tool call is one line: it still waits for the message's end, and is dropped if a tool call follows).
      // Until then the first sentence waits (~0.2 s of the model's writing); the voice used to wait for the whole message.
      if (!m.live && isReply(m.pieces)) m.live = true;
      if (m.live && m.pieces.length) {
        const now = m.pieces;
        m.pieces = [];
        say(c, now);
      }
    }
  } else if (ev?.type === "message_update" && ev.assistantMessageEvent?.type === "toolcall_start") {
    const m = (c.msg ??= { pieces: [], commentary: false });
    m.commentary = true;
    m.pieces = [];
    c.speak.flush();
  } else if (ev?.type === "message_end" && ev.message?.role === "assistant") {
    // An assistant message ended: its reply (if it is one) is said now, the rest of it a sentence too.
    const m = c.msg;
    c.msg = null;
    const rest = c.speak.flush();
    // Native message_end is the authoritative answer, including providers that
    // omit some/all text deltas. Never append final text to its partial rendering.
    // A repeated end has no open native message and cannot speak twice.
    if (m && !m.commentary && !isCommentary(ev.message)) {
      const content = ev.message.content;
      const text = Array.isArray(content) ? content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n") : content;
      // Once it streamed live, the rest of it; otherwise the final text is the answer (it supersedes the deltas), said
      // in one piece as before.
      say(c, m.live || typeof text !== "string" ? [...m.pieces, ...rest] : [toSpeech(text)]);
    }
  } else if (ev?.type === "tool_execution_start") {
    // Whether the reply said anything before reaching for a tool (nothing is said for it; the waiting line covers the wait):
    // counted from this log.
    if (c.sink && !c.sink.done) {
      log(d, { ev: "turn.tool", call: c.id, req: c.sink.id, tool: String(ev.toolName ?? ""), spokeFirst: c.sink.sent > 0, afterMs: Date.now() - c.sink.t0 });
    }
    // The reply's spoken part is over once it calls a tool after saying something ("on it", then a background Agent):
    // the pipeline's response ends here, so the voice is free; what the turn says later goes to the channel.
    if (c.sink && (c.sink.sent > 0 || c.sink.queued?.length)) finishSink(c, c.sink);
  } else if (ev?.type === "vc_turn_end") {
    // Send now ends the OLD turn before pi starts/delivers the new voice
    // input. That end must neither close its completion nor mark it answered.
    if (!c.armed) {
      c.msg = null;
      c.speak.flush();
      return;
    }
    if (ev.status && ev.status !== "completed") revokeSpeech(c);
    const m = c.msg;
    c.msg = null;
    const rest = c.speak.flush();
    if (!m?.commentary) say(c, [...(m?.pieces ?? []), ...rest]);
    // It failed: he hears that, never a silence (12-26: a whole call with no answers).
    if (ev.failed) {
      if (c.sink) c.sink.utt = c.utt;
      say(c, [TURN_FAILED]);
      log(d, { ev: "turn.failed", call: c.id });
    }
    // The reply is all written: once the voice has said its last word, what it said is its record (engine said()).
    if (c.armed) {
      c.replyEnded = true;
      captions(c);
      // It said nothing (stopped, or only work): there is no reply to be heard.
      if (!c.nextReplies.length && spokenWords(c.spoken).length <= c.replyFrom) c.replyLine = null;
    }
    if (c.sink) {
      log(d, { ev: "turn.end", call: c.id, req: c.sink.id, firstMs: c.sink.tFirst != null ? c.sink.tFirst - c.sink.t0 : null, deltaMs: c.sink.tDelta != null ? c.sink.tDelta - c.sink.t0 : null, deltas: c.sink.deltas, ms: Date.now() - c.sink.t0, chars: c.sink.text.length });
      finishSink(c, c.sink);
    }
    if (c.lastText) c.lastText.endedAt ??= Date.now();
    c.dropping = false;
  }
}

/** What a call says when a turn failed. */
export const TURN_FAILED = "Sorry, I couldn't answer that. Try again.";

/** A message streaming is clearly the reply (said as it streams from then on), not progress commentary before a tool
 *  call ("I need to check the file first. Then I'll summarize it."): a fenced block, or more than a line or two of
 *  speech. Shorter, it waits for the message's end (~0.1-0.3 s of the model's writing at the speeds measured). */
export const LIVE_CHARS = 60;
export const isReply = (pieces: string[]): boolean =>
  pieces.some(isCuePiece) || pieces.reduce((n, p) => n + (isCuePiece(p) ? 0 : p.length), 0) >= LIVE_CHARS;

/** A page block's place in the speech, as the pipeline finds it (voice-pipeline/bot.py CueTrack strips it). */
export const cueMark = (id: number): string => `\u27E6c${id}\u27E7`;

/** Sentences to the voice: the open response if there is one, else the speak channel. A fenced block becomes a cue
 *  mark in its place: a page following the chat draws it when the pipeline says the voice reached it (POST …/cue). */
function say(c: Call, list: string[]): void {
  for (const piece of list) {
    let p = piece;
    if (!p) continue;
    if (isCuePiece(p)) {
      if (!c.armed) continue;
      const id = ++c.cueSeq;
      // The k-th block of the reply: a page following this chat draws it when the voice gets here; the captions show it
      // (a block, a table, an image) or open it (a vault file) at the word before it.
      const open = p.startsWith(OPEN_MARK) ? p.slice(OPEN_MARK.length) : undefined;
      const show = p.startsWith(PAGE_MARK) ? p.slice(PAGE_MARK.length) : undefined;
      c.cues.set(id, { utt: c.utt, at: Date.now(), page: open ? -1 : c.pageBlocks++, ...(show ? { show } : {}), ...(open ? { open } : {}) });
      p = cueMark(id);
    }
    // The answer to the words he went on from: shown in the chat, never said (his newest words get the answer).
    if (!c.armed) continue;
    if (c.sink && !c.sink.done) {
      writeChunk(c.sink, p);
    } else if (!c.dropping && c.ownTurn) {
      if (c.held && c.held.utt === c.utt) c.held.pieces.push(p);
      else toChannel(c, p, c.utt);
    }
  }
}

/** Text the voice was given: the call's `spoken` (the captions show these words, and only as the voice plays them). Added
 *  where it is actually sent (the request's stream, the speak channel), never where it is only meant to be: a piece held,
 *  dropped or answered elsewhere would shift every caption after it. A cue mark adds no words. */
function sentToVoice(c: Call, text: string): void {
  let at = 0;
  const add = (t: string) => {
    if (t.trim()) c.spoken += (c.spoken ? " " : "") + t.trim();
  };
  for (const m of text.matchAll(/\u27E6c(\d+)\u27E7/g)) {
    add(text.slice(at, m.index));
    at = m.index! + m[0].length;
    const cue = c.cues.get(Number(m[1]));
    if (cue?.show || cue?.open) c.visuals.push({ at: spokenWords(c.spoken).length, ...(cue.show ? { show: cue.show } : {}), ...(cue.open ? { open: cue.open } : {}) });
  }
  add(text.slice(at));
}

/** Into the call's record (voice-pipeline/tape.py), through the pipeline, which keeps it. */
function toTape(c: Call, ev: Record<string, unknown>): void {
  for (const ch of c.channels) ch.write(`data: ${JSON.stringify({ tape: ev })}\n\n`);
}

function toChannel(c: Call, p: string, utt: number): void {
  if (c.channels.size) sentToVoice(c, p);
  if (!c.hears) toTape(c, { ev: "reply.text", text: p.replace(/\u27E6c\d+\u27E7/g, "") });
  const line = `data: ${JSON.stringify({ text: p, utt, at: Date.now() })}\n\n`;
  for (const ch of c.channels) ch.write(line);
  if (c.channels.size) c.channelSaid = true;
}

/** No more words came after the cut (a noise cut it, not him): what the turn said is said after all. */
function releaseHeld(c: Call): void {
  const h = c.held;
  if (!h) return;
  clearTimeout(h.timer);
  c.held = null;
  if (h.utt === c.utt && c.armed && !c.dropping && c.ownTurn) for (const p of h.pieces) toChannel(c, p, h.utt);
}

function writeChunk(s: Sink, text: string): void {
  if (s.done || !s.current()) return;
  if (s.holdUntil && Date.now() < s.holdUntil) {
    (s.queued ??= []).push(text);
    s.flushT ??= setTimeout(() => flushQueued(s), Math.max(0, s.holdUntil - Date.now()));
    return;
  }
  // The first SPOKEN words (a cue mark alone says nothing): brain.jsonl firstMs, what he waits for.
  if (s.tFirst == null && !/^\s*(?:\u27E6c\d+\u27E7\s*)*$/.test(text)) s.tFirst = Date.now();
  const piece = (s.sent > 0 ? " " : "") + text;
  s.sent++;
  s.text += piece;
  s.sentTo?.(text);
  s.res.write(`data: ${JSON.stringify({ id: s.id, object: "chat.completion.chunk", created: s.created, model: "pi", choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
}

/** An opener's held reply: he didn't go on, so it is said now (and the response ends if its turn already did). */
function flushQueued(s: Sink): void {
  s.holdUntil = 0;
  if (s.flushT) clearTimeout(s.flushT);
  s.flushT = undefined;
  if (s.done) return;
  const q = s.queued ?? [];
  s.queued = [];
  for (const p of q) writeChunk(s, p);
  if (s.endAfter) endSink(s);
}

function finishSink(c: Call, s: Sink): void {
  if (s.done) return;
  if (c.sink === s) c.sink = null;
  if (s.queued?.length && s.holdUntil) {
    // Its reply is still held for his next words: the response ends once it is written (or he goes on and it isn't).
    s.endAfter = true;
    return;
  }
  endSink(s);
}

function endSink(s: Sink): void {
  if (s.done) return;
  s.done = true;
  try {
    s.res.write(`data: ${JSON.stringify({ id: s.id, object: "chat.completion.chunk", created: s.created, model: "pi", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    s.res.write("data: [DONE]\n\n");
    s.res.end();
  } catch {
    /* the pipeline went away */
  }
}

/** Carl's newest words in an OpenAI-shaped request (the pipeline sends its whole context; only these matter). */
// ---------------------------------------------------------------- the waiting line's calibration

let calibCache: { at: number; dir: string; calib: Record<string, { n: number; p50Ms: number; p90Ms: number }> } | null = null;

/** What work took before, from the box's turn log (logs/turns.jsonl, its last few MB): "turn" (a turn that used tools,
 *  start to end) and each tool by name. The waiting line's pace when the agent didn't say (src/voiceWaitLine.ts). */
export function workCalibration(dir: string | null, now = Date.now()): Record<string, { n: number; p50Ms: number; p90Ms: number }> {
  if (!dir) return {};
  if (calibCache && calibCache.dir === dir && now - calibCache.at < 60_000) return calibCache.calib;
  const samples: Record<string, number[]> = {};
  const add = (k: string, ms: unknown) => {
    if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) (samples[k] ??= []).push(ms);
  };
  try {
    const f = join(dir, "turns.jsonl");
    const size = statSync(f).size;
    const fd = openSync(f, "r");
    const len = Math.min(size, 4 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    closeSync(fd);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.startsWith("{")) continue;
      let t: any;
      try {
        t = JSON.parse(line);
      } catch {
        continue;
      }
      if (t?.ev !== "turn" || t.outcome !== "ok" || !Array.isArray(t.tools) || !t.tools.length) continue;
      add("turn", t.ms);
      for (const x of t.tools) add(String(x?.name ?? "?"), x?.ms);
    }
  } catch {
    /* no log yet: no calibration, the line's defaults */
  }
  const calib: Record<string, { n: number; p50Ms: number; p90Ms: number }> = {};
  for (const [k, xs] of Object.entries(samples)) {
    if (xs.length < 3) continue;
    xs.sort((a, b) => a - b);
    const q = (p: number) => xs[Math.min(xs.length - 1, Math.floor((xs.length - 1) * p))]!;
    calib[k] = { n: xs.length, p50Ms: q(0.5), p90Ms: q(0.9) };
  }
  calibCache = { at: now, dir, calib };
  return calib;
}

/** How many lines from Carl the pipeline's context holds. */
export function userLines(body: any): number {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  return msgs.filter((m: any) => m?.role === "user").length;
}

export function lastUserText(body: any): string {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const last = msgs[msgs.length - 1];
  if (!last || last.role !== "user") return "";
  const c = last.content;
  if (typeof c === "string") return c.trim();
  if (Array.isArray(c)) return c.map((p: any) => (p?.type === "text" ? String(p.text ?? "") : "")).join(" ").trim();
  return "";
}

/** POST /v1/chat/completions: what Carl said, as a turn of the conversation; pi's reply streamed back as it is spoken. */
async function completions(d: BrainDeps, req: IncomingMessage, res: ServerResponse, body: any): Promise<void> {
  const c = callOf(req);
  if (!c) return void json(res, 401, { error: { message: "unknown call" } });
  const t0 = Date.now();
  const text = lastUserText(body);
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.flushHeaders();
  const s: Sink = { res, id: `chatcmpl-${rid(6)}`, sent: 0, t0, tFirst: null, tDelta: null, deltas: 0, text: "", created: Math.floor(t0 / 1000), done: false, utt: c.utt,
    current: () => calls.get(c.id) === c && c.utt === s.utt && c.armed && !c.dropping && c.ownTurn, sentTo: (t) => sentToVoice(c, t) };
  if (isOpener(text)) s.holdUntil = t0 + OPENER_MS;
  // His line stopped mid-sentence ("…in Python and-": the turn model ended it at a breath): its answer waits for the
  // rest, which joins it as one line (the held reply is dropped when he goes on).
  else if (isUnfinished(text)) s.holdUntil = t0 + UNFINISHED_MS;
  if (!text) {
    // Nothing new from Carl (an empty turn): nothing to say.
    finishSink(c, s);
    return;
  }
  // A newer request replaces an open one (he spoke again): the old response ends where it is.
  if (c.sink) finishSink(c, c.sink);
  // He cut a reply short: that turn is being stopped; his new words start a turn of their own.
  if (c.stopping) {
    await c.stopping;
    for (let i = 0; i < 30 && c.engine.isRunning(c.convId); i++) await new Promise((r) => setTimeout(r, 100));
    c.stopping = null;
  }
  c.sink = s;
  c.dropping = false;
  c.turns++;
  // The pipeline asking again with nothing new from Carl (a retry after an interruption that carried no words): the
  // same turn, not a second one — the reply already on its way streams into this response.
  // A re-ask carries no new line from him; the same words as a new line are him asking again (he didn't catch it, or
  // talked over the answer), and silence would look broken (the 30-minute sessions: 24, then 2, went unanswered).
  const lines = userLines(body);
  const last = c.lastText;
  const again = !!last && last.text === text && Date.now() - last.at < REASK_MS && lines <= last.lines;
  c.lastText = { text, at: Date.now(), lines };
  c.lastActive = Date.now();
  res.on("close", () => {
    if (!s.done) {
      // The pipeline cancelled it: Carl spoke. Before anything was said, his new words steer the same turn
      // (the next request). Mid-reply, he barged in: the rest of the reply is not said, and the turn stops.
      s.done = true;
      if (c.sink === s) c.sink = null;
      if (s.flushT) clearTimeout(s.flushT);
      if (s.sent > 0) {
        revokeSpeech(c);
        c.dropping = true;
        c.stopping = c.engine.interrupt(c.convId, false).catch(() => false);
      } else if (!c.held) {
        // Cut before a word was said: he may be going on (a pause ended his turn mid-thought). Hold what it says.
        c.held = { utt: c.utt, pieces: [...(s.queued ?? [])], timer: setTimeout(() => releaseHeld(c), HOLD_MS) };
      } else if (s.queued?.length && c.held) c.held.pieces.push(...s.queued);
      log(d, { ev: "turn.cut", call: c.id, req: s.id, afterMs: Date.now() - t0, spokenChars: s.text.length, stopped: s.sent > 0 });
    }
  });
  if (again) {
    // Nothing new from him: what the turn says streams into this response (no longer held for his next words).
    if (c.held) {
      clearTimeout(c.held.timer);
      c.held = null;
    }
    log(d, { ev: "turn.reask", call: c.id, req: s.id });
    // That turn already answered: nothing more is coming for this response (it used to stay open until he spoke).
    if (last?.endedAt != null) finishSink(c, s);
    return;
  }
  // He went on after a pause that ended his turn: the answer to the first half is not said (it stays in the chat), and
  // if that turn is still running his words steer it — what it says from their delivery on is the answer.
  const wentOn = !!c.held;
  if (c.held) {
    clearTimeout(c.held.timer);
    log(d, { ev: "turn.merge", call: c.id, req: s.id, dropped: c.held.pieces.length });
    c.held = null;
  }
  revokeSpeech(c);
  s.utt = c.utt;
  if (c.engine.isRunning(c.convId)) c.armed = false;
  // The first half is still waiting to be delivered as a steer: take it back and send the whole line as he said it
  // (pi answered each half as its own message: "Make the component graph." / "Topologically sort it." / …).
  let said = text;
  if (wentOn && c.steer) {
    const back = await c.engine.message({ convId: c.convId, unqueue: c.steer.clientId }).catch(() => null);
    if (back?.ok) said = `${c.steer.text} ${said}`;
    c.steer = null;
  }
  // "Stop" / "never mind": the running work stops first (in code, not left to the model), then the words go to pi
  // like any line, so the conversation records them and it can answer in a word.
  const notes: string[] = [];
  if (c.cutNote) {
    notes.push(c.cutNote);
    c.cutNote = null;
  }
  if (STOP_RE.test(text) && c.engine.stopWork) {
    // What he just asked for: work started since his previous line (never older work he didn't mention).
    const stopped: string[] = [];
    const turn = c.engine.isRunning(c.convId);
    const n = await c.engine.stopWork(c.convId, last?.at, stopped).catch(() => 0);
    log(d, { ev: "turn.stop", call: c.id, req: s.id, workers: n });
    // pi is told what the code already did, so its line is true (it said "I can't stop the worker" when it was stopped).
    const what = [...(turn ? ["the turn that was running"] : []), ...stopped.map((t) => `the background worker "${t}"`)];
    if (what.length) notes.push(`[Stopped in code as he said it: ${what.join(" and ")}. It is already stopped; don't try to stop it again, and say so in a line.]`);
  }
  if (NO_SPOIL_RE.test(text)) c.noSpoil = true;
  else if (SPOIL_OK_RE.test(text)) c.noSpoil = false;
  if (c.noSpoil) notes.push(NO_SPOIL_NOTE);
  if (isThinkingAloud(said)) notes.push(THINKING_ALOUD_NOTE);
  // His line goes to the agent at once, and only the agent's own words are said. (Until 12-26 a fast model said an opening
  // clause first: the agent got his line 0.8-1 s later, its words queued behind the clause, and the clause made things up.)
  const out = await c.engine.message({ convId: c.convId, text: said, source: "voice", ...(notes.length ? { context: notes.join("\n") } : {}), via: "voice", client: c.device, clientMsgId: `v-${s.id}`, ...(wentOn ? { continues: true } : {}) }).catch((e): Record<string, unknown> => ({ error: (e as Error).message }));
  // A newer completion/call may have overtaken native interrupt/acceptance.
  // The old input remains in pi's history, but cannot mutate the new transport.
  if (calls.get(c.id) !== c || c.sink !== s || s.done) return;
  if (!out?.steered && !out?.now) c.armed = true;
  c.steer = out?.steered ? { clientId: `v-${s.id}`, text: said } : null;
  log(d, { ev: "turn.start", call: c.id, req: s.id, chars: text.length, steered: !!out?.steered, msgMs: Date.now() - t0, ...(out?.error ? { error: String(out.error).slice(0, 200) } : {}) });
  if (!out || out.error) {
    writeChunk(s, "Sorry, that didn't reach the agent.");
    finishSink(c, s);
  }
}

/** GET /api/v1/brain/call/<id>/speak: what the conversation says outside a request (typed turns, results). */
function speakChannel(d: BrainDeps, req: IncomingMessage, res: ServerResponse, id: string): void {
  const c = callOf(req, id);
  if (!c) return void json(res, 401, { error: "unknown call" });
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(": open\n\n");
  c.channels.add(res);
  c.lastActive = Date.now();
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  res.on("close", () => {
    clearInterval(ping);
    c.channels.delete(res);
    c.lastActive = Date.now();
  });
  log(d, { ev: "speak.open", call: c.id });
}

/** Words as the pipeline counts them (voice-pipeline/bot.py spoken_words): what has a letter or a digit. */
export const spokenWords = (t: string): string[] => t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));

/**
 * POST /api/v1/brain/call/<id>/cue: the pipeline's word on where the voice is. {cue}: the voice reached that page block
 * (the first word after it started playing): a page following the chat draws it now. {said}: words played (captions). {cut: {words}}: the voice was interrupted after `words`
 * words since its last interruption: blocks it had not reached are dropped, strokes on the page finish, and his next
 * line carries what he heard.
 */
function voiceCue(d: Pick<BrainDeps, "logDir">, c: Call, b: any): { status: number; body: Record<string, unknown> } {
  c.lastActive = Date.now();
  if (b?.cut && typeof b.cut === "object") {
    const words = spokenWords(c.spoken);
    const heard = typeof b.cut.words === "number" && b.cut.words >= 0 ? Math.min(b.cut.words, words.length) : words.length;
    if (c.nextReplies.length) caption(c, words, heard);
    const pending = c.cues.size;
    const cut = heard < words.length || pending > 0;
    if (cut) {
      c.cutNote = `[He cut in while you were talking. He heard up to: "${heard ? "…" + words.slice(Math.max(0, heard - 16), heard).join(" ") : ""}"${heard < words.length ? `; the ${words.length - heard} words after that were not said` : ""}${pending ? `, and ${pending} block(s) after that point were not shown` : ""}.]`;
    }
    // What he heard is the reply's record, in the chat and in the agent's context (engine said()).
    if (cut || c.engine.isRunning(c.convId)) c.engine.said?.(c.convId, { end: "cut", text: captionSpan(words, c.visuals, Math.min(c.replyFrom, heard), heard, true).text.trim() });
    dropUnheard(c, words.length);
    c.cues.clear();
    c.visuals = [];
    c.heldCues = [];
    c.ducked = null;
    c.spoken = "";
    c.replyFrom = c.played = c.captioned = 0;
    log(d, { ev: "voice.cut", call: c.id, heard, of: words.length, pending, at: b.cut.at ?? null });
    return { status: 200, body: { ok: true } };
  }
  if (typeof b?.said === "number" && b.cue === undefined) {
    // The voice has played this many words since the last cut: the chat's captions follow it.
    c.played = Math.max(c.played, Math.floor(b.said));
    captions(c);
    return { status: 200, body: { ok: true } };
  }
  const n = Number(b?.cue);
  const cue = c.cues.get(n);
  if (cue && cue.utt === c.utt && c.ducked !== null && Date.now() - c.ducked < DUCK_HOLD_MS) {
    // He is talking over it on his device (silent there): drawn only if the voice comes back.
    c.heldCues.push({ n, at: typeof b?.at === "number" ? b.at : null });
    log(d, { ev: "cue.held", call: c.id, cue: n });
    return { status: 202, body: { held: true } };
  }
  if (!cue || cue.utt !== c.utt) {
    log(d, { ev: "cue.stale", call: c.id, cue: n });
    return { status: 409, body: { error: "that block is not current" } };
  }
  c.cues.delete(n);
  // A block of the reply: the voice reached it. The conversation says so; a page following the chat draws its k-th
  // block of this reply now.
  c.engine.voiceNote?.(c.convId, { voiceCue: { k: cue.page, at: Date.now() } });
  log(d, { ev: "page.cue", call: c.id, cue: n, k: cue.page, waitedMs: Date.now() - cue.at, played: b?.at ?? null });
  return { status: 200, body: { ok: true } };
}

/** The chat's captions of the reply playing: the words the voice has played that it does not have yet; once the reply is
 *  all written and all played, it was said whole (engine said()). The words are the text the voice was given (`spoken`,
 *  sentToVoice), counted to where the pipeline says its sound is (its word timings, voice-pipeline/bot.py _CuePost).
 *  While his device has the voice ducked (he talks over it) they hold: if that becomes a cut, the record is what he
 *  heard before the duck; if the voice goes on, they catch up. */
function captions(c: Call): void {
  if (c.ducked !== null) return;
  const words = spokenWords(c.spoken);
  const upto = Math.min(c.played, words.length);
  caption(c, words, upto);
  if (c.replyEnded && !c.nextReplies.length && upto >= words.length && words.length > c.replyFrom) {
    c.replyEnded = false;
    c.engine.said?.(c.convId, { end: "done" });
  }
}

/** What the voice is given from here answers his line `id`: its captions start here, once those before it are heard. */
function newReply(c: Call, id: unknown): void {
  const from = spokenWords(c.spoken).length;
  const line = typeof id === "string" ? id : null;
  if (line && line === (c.nextReplies.at(-1)?.line ?? c.replyLine)) return; // the turn's own line, delivered
  if (c.captioned < from) return void c.nextReplies.push({ from, line });
  // (What was heard before a line taken mid-turn is its own reply's record.)
  if (c.captioned > c.replyFrom && c.replyLine) c.engine.said?.(c.convId, { end: "done" });
  c.replyFrom = c.captioned = from;
  c.replyLine = line;
}

/** The replies cut off before he heard a word of them, of those whose words begin before `end` (a cut: the ones the voice
 *  had, as what it did not have yet may still be said; a move: also one not written yet, nobody will say it). */
function dropUnheard(c: Call, end: number): void {
  const now = c.nextReplies.at(-1)?.line ?? c.replyLine;
  const waiting = [...(c.captioned <= c.replyFrom ? [{ from: c.replyFrom, line: c.replyLine }] : []), ...c.nextReplies];
  c.nextReplies = [];
  c.replyLine = waiting.some((r) => r.line === now && r.from >= end) ? now : null;
  for (const r of waiting) if (r.line && r.from < end) c.engine.unheard?.(c.convId, r.line);
}

/** The captions up to word `upto`, each reply's words under his line it answers: one heard to its end is its record. */
function caption(c: Call, words: readonly string[], upto: number): void {
  for (;;) {
    const next = c.nextReplies[0];
    const to = next ? Math.min(upto, next.from) : upto;
    if (to > c.captioned) {
      const span = captionSpan(words, c.visuals, Math.max(c.captioned, c.replyFrom), to, c.captioned <= c.replyFrom);
      c.captioned = to;
      if (span.text) c.engine.said?.(c.convId, { add: span.text, ...(c.replyLine ? { after: c.replyLine } : {}) });
      for (const o of span.open) c.engine.open?.(c.convId, o, c.device);
    }
    if (!next || upto < next.from) return;
    c.engine.said?.(c.convId, { end: "done" });
    c.nextReplies.shift();
    c.replyFrom = c.captioned = next.from;
    c.replyLine = next.line;
  }
}

/** Something the captions show (a block, a table, an image: its markdown) or open (a vault file) at a word: `at` is how
 *  many words of the call's `spoken` come before it. */
export type Visual = { at: number; show?: string; open?: string };

/**
 * The captions from word `from` up to word `to` (the words the voice has now started): the words, and each visual at
 * its place, once the word before it has started (the word that introduces it: "here's the comparison:" brings the
 * table with "comparison:"); one with no word before it (`head`: the reply's start) comes with the first word. Never a
 * word or a visual past `to`. `open`: the vault files to open now.
 */
export function captionSpan(words: readonly string[], visuals: readonly Visual[], from: number, to: number, head = false): { text: string; open: string[] } {
  const parts: string[] = [];
  const open: string[] = [];
  const place = (v: Visual) => {
    if (v.show) parts.push(`\n\n${v.show.trim()}\n\n`);
    if (v.open) open.push(v.open);
  };
  if (to <= from) return { text: "", open };
  if (head) for (const v of visuals) if (v.at === from) place(v);
  for (let k = from; k < to; k++) {
    parts.push(words[k]!);
    for (const v of visuals) if (v.at === k + 1) place(v);
  }
  let text = "";
  for (const p of parts) text += !text || p.startsWith("\n") || text.endsWith("\n") ? p : ` ${p}`;
  return { text: text.replace(/^\n+/, "\n\n").replace(/\n{3,}/g, "\n\n"), open };
}

/** A device's local barge-in holds a page's blocks at most this long (it gives the sound back within 2 s: DUCK_MAX_MS). */
export const DUCK_HOLD_MS = 3_000;
/** The sound came back because the reply went quiet: the box's cut, if there is one, arrives well within this. */
export const DUCK_GRACE_MS = 1_200;

/** POST /api/v1/brain/call/<id>/duck {on, resumed}: his device silenced the voice (he talks over it) or gave it back.
 *  On: the strokes on the page finish now and cues wait; off and resumed (a "yeah", the voice goes on): the held cues
 *  are drawn; off because the reply went quiet: drawn after a grace, unless the box's cut drops them first. */
function voiceDuck(d: Pick<BrainDeps, "logDir">, c: Call, on: boolean, resumed: boolean, o: { playoutMs?: number; confirm?: string } = {}): { status: number; body: Record<string, unknown> } {
  c.lastActive = Date.now();
  if (o.confirm) {
    // A click or a key on his device while the voice is ducked: a real interruption, no words needed.
    for (const ch of c.channels) ch.write(`data: ${JSON.stringify({ hold: "confirm", by: o.confirm })}\n\n`);
    log(d, { ev: "voice.duck", call: c.id, confirm: o.confirm });
    return { status: 200, body: { ok: true } };
  }
  if (on) {
    c.ducked = Date.now();
    // Two-stage barge-in: the device turned the voice down; the pipeline holds its playhead (nothing plays on unheard)
    // while its word gate decides: his words cut it, a "mm-hmm" or a cough lets it go on from where it held.
    const playoutMs = typeof o.playoutMs === "number" && Number.isFinite(o.playoutMs) ? Math.round(o.playoutMs) : undefined;
    for (const ch of c.channels) ch.write(`data: ${JSON.stringify({ hold: true, ...(playoutMs !== undefined ? { playoutMs } : {}) })}\n\n`);
    log(d, { ev: "voice.duck", call: c.id, on: true, playoutMs: playoutMs ?? null });
    return { status: 200, body: { ok: true } };
  }
  // The voice goes on (a "yeah"): the page's blocks go on now, with what waited. The device gave the sound back because the
  // reply went quiet: that is the box taking the interruption (its cut comes within moments and drops what waited) or
  // only a pause between sentences while he still talks; either way the blocks keep holding for DUCK_GRACE_MS, then
  // goes on if no cut came (the simulated call: a cue drawn 70 ms after such an un-duck, 0.2 s before the cut).
  const held = c.heldCues.length;
  const release = () => {
    const h = c.heldCues;
    c.ducked = null;
    c.heldCues = [];
    for (const x of h) if (c.cues.has(x.n)) voiceCue(d, c, { cue: x.n, at: x.at });
    captions(c);
  };
  if (resumed) release();
  else {
    const at = (c.ducked = Date.now());
    setTimeout(() => { if (c.ducked === at) release(); }, DUCK_GRACE_MS).unref?.();
  }
  log(d, { ev: "voice.duck", call: c.id, on: false, resumed, held });
  return { status: 200, body: { ok: true, held } };
}

/** POST /api/v1/brain/offer: the device's WebRTC offer, handed to the pipeline with the call's secrets (loopback). */
async function offer(d: BrainDeps, b: any): Promise<{ status: number; body: Record<string, unknown> }> {
  const c = calls.get(String(b?.callId ?? ""));
  if (!c) return { status: 404, body: { error: "no such call" } };
  return connectPipeline(d, { id: c.id, token: c.token.toString("base64url"), ...(c.hears ? {} : { hears: false }) }, b);
}

/** The device's offer, answered by the pipeline, which then reaches this server with the call's token. `keep` false:
 *  no recording of it. */
export async function connectPipeline(d: BrainDeps, call: { id: string; token: string; hears?: false; keep?: false }, b: any): Promise<{ status: number; body: Record<string, unknown> }> {
  const state = d.pipelineState?.();
  if (state && !(await pipelineUp(d))) return { status: 503, body: { error: state.error ?? "This instance’s voice pipeline is not ready", failure: state.failure ?? null } };
  const key = d.elKey();
  const provider = voiceProvider({ elevenlabsPluginOn: d.elevenlabsPluginOn?.() ?? true, elKey: key });
  if (provider === "local") {
    const local = d.localVoiceReady?.() ?? { ready: true, error: null };
    if (!local.ready) return { status: 503, body: { error: local.error ?? "Setting up the local voice (the first time takes a few minutes)" } };
  }
  log(d, { ev: "call.provider", call: call.id, provider });
  try {
    const r = await fetch(`${d.botUrl}/offer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sdp: b.sdp,
        type: b.type,
        pc_id: b.pc_id ?? null,
        call: { ...call, base: d.selfUrl, provider, ...(provider === "elevenlabs" ? { elKey: key, voiceId: d.voiceId() } : {}) },
      }),
    });
    const out = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: r.ok ? 200 : 502, body: r.ok ? out : { error: `the voice pipeline refused: ${String(out.error ?? r.status)}` } };
  } catch (e) {
    return { status: 502, body: { error: `the voice pipeline is not running (${(e as Error).message})` } };
  }
}

/** The pipeline's /say: { wav } (base64) or why not. Never waits for an install or a model download. */
export async function sayLocal(d: Pick<BrainDeps, "botUrl" | "pipelineState" | "pipelineReady">, text: string): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!(await pipelineUp(d as BrainDeps))) return { status: 503, body: { error: "the voice pipeline is not running" } };
  try {
    const r = await fetch(`${d.botUrl}/say`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(12_000) });
    const out = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok || typeof out.wav !== "string") return { status: 503, body: { error: String(out.error ?? `the voice pipeline answered ${r.status}`) } };
    return { status: 200, body: { wav: out.wav } };
  } catch (e) {
    return { status: 503, body: { error: `no local voice (${(e as Error).message})` } };
  }
}

/** Where each spoken word starts (ms), from ElevenLabs' character timings: a word starts at its first letter or digit. */
export function wordStarts(chars: string[], startsSec: number[]): number[] {
  const out: number[] = [];
  let inWord = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? "";
    if (/\s/.test(ch)) inWord = false;
    else if (!inWord && /[\p{L}\p{N}]/u.test(ch)) {
      inWord = true;
      out.push(Math.round((startsSec[i] ?? 0) * 1000));
    }
  }
  return out;
}

let warmAt = 0;
/** Open (or keep open) the HTTPS connection to ElevenLabs: a cheap read, at most once a second. Node's fetch keeps the
 *  connection a few seconds, so the first sentence of a reply that follows skips the TLS handshake (~0.1 s). */
export async function warmSpeech(d: Pick<BrainDeps, "elKey" | "elevenlabsPluginOn">): Promise<{ ok: boolean; ms?: number }> {
  const key = d.elKey();
  if (!key || voiceProvider({ elevenlabsPluginOn: d.elevenlabsPluginOn?.() ?? true, elKey: key }) !== "elevenlabs") return { ok: false };
  if (Date.now() - warmAt < 1_000) return { ok: true };
  warmAt = Date.now();
  const t0 = Date.now();
  try {
    await fetch("https://api.elevenlabs.io/v1/models", { headers: { "xi-api-key": key }, signal: AbortSignal.timeout(5_000) }).then((r) => r.arrayBuffer());
    return { ok: true, ms: Date.now() - t0 };
  } catch {
    return { ok: false };
  }
}

/** A page's mark that it reads a chat aloud lasts this long; the page renews it each minute while it does. */
export const SPOKEN_MS = 150_000;

/** The ElevenLabs model a page's speech uses (flash: ~0.2 s to audio); the call speaks with v4 (voice-pipeline/bot.py make_tts). */
export const SPEAK_MODEL = "eleven_flash_v2_5";
/** A slower pace: at its own speed it ran 187-201 words a minute. */
export const SPEECH_SPEED = 0.88;

/** Text said in Carl's voice for a page (vc.speak, src/liveBridge.ts): the ElevenLabs voice he picked when that voice is
 *  on, else the box's local voice. { audio (base64), mime, words (each word's start, ms; ElevenLabs only), ms }. */
export async function speakText(d: Pick<BrainDeps, "elKey" | "voiceId" | "elevenlabsPluginOn" | "botUrl" | "pipelineState" | "pipelineReady" | "logDir">, text: string, page = "", prev = ""): Promise<{ status: number; body: Record<string, unknown> }> {
  const t0 = Date.now();
  const key = d.elKey();
  const provider = voiceProvider({ elevenlabsPluginOn: d.elevenlabsPluginOn?.() ?? true, elKey: key });
  let out: { status: number; body: Record<string, unknown> };
  if (provider === "elevenlabs" && key) {
    try {
      // The streaming endpoint (audio as it is made, with its timings): the whole clip is here sooner than from the
      // one-shot endpoint (measured on the box: report in the change).
      const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(d.voiceId())}/stream/with-timestamps?output_format=mp3_44100_128`, {
        method: "POST",
        headers: { "xi-api-key": key, "content-type": "application/json" },
        // What was said just before (the reply's previous piece): the voice carries on in the same breath.
        body: JSON.stringify({ text, model_id: SPEAK_MODEL, voice_settings: { speed: SPEECH_SPEED }, ...(prev ? { previous_text: prev } : {}) }),
        signal: AbortSignal.timeout(20_000),
      });
      const chunks: Buffer[] = [];
      const chars: string[] = [];
      const starts: number[] = [];
      if (r.ok) {
        for (const line of (await r.text()).split("\n")) {
          if (!line.trim()) continue;
          let c: { audio_base64?: string; alignment?: { characters?: string[]; character_start_times_seconds?: number[] } | null };
          try { c = JSON.parse(line); } catch { continue; }
          if (typeof c.audio_base64 === "string") chunks.push(Buffer.from(c.audio_base64, "base64"));
          chars.push(...(c.alignment?.characters ?? []));
          starts.push(...(c.alignment?.character_start_times_seconds ?? []));
        }
      }
      out = r.ok && chunks.length
        ? { status: 200, body: { audio: Buffer.concat(chunks).toString("base64"), mime: "audio/mpeg", words: wordStarts(chars, starts), provider } }
        : { status: 502, body: { error: `the voice refused (${r.status})` } };
    } catch (e) {
      out = { status: 502, body: { error: `the voice did not answer (${(e as Error).message})` } };
    }
  } else {
    const l = await sayLocal(d, text);
    out = l.status === 200 ? { status: 200, body: { audio: l.body.wav, mime: "audio/wav", words: [], provider: "local" } } : l;
  }
  out.body.ms = Date.now() - t0;
  log(d, { ev: "speak", page, provider, chars: text.length, ms: out.body.ms, status: out.status });
  return out;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** The brain's routes. Returns false when `path` is not one of them. `loopback`: the request came from this machine. */
export async function brainRoute(
  d: BrainDeps,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  loopback: boolean,
  readJson: () => Promise<any>,
): Promise<boolean> {
  if (await aloudRoute(d, req, res, path, method, loopback, readJson)) return true;
  if (path === "/v1/chat/completions" && method === "POST") {
    if (!loopback) return json(res, 403, { error: { message: "loopback only" } }), true;
    await completions(d, req, res, await readJson());
    return true;
  }
  const able = /^\/api\/v1\/brain\/call\/([^/]+)\/speakable\/(\d+)$/.exec(path);
  if (able && method === "GET") {
    if (!loopback) return json(res, 403, { error: "loopback only" }), true;
    const c = callOf(req, decodeURIComponent(able[1]!));
    if (!c) return json(res, 401, { error: "unknown call" }), true;
    json(res, 200, { speak: Number(able[2]) === c.utt && c.armed && c.ownTurn && !c.dropping });
    return true;
  }
  const cue = /^\/api\/v1\/brain\/call\/([^/]+)\/cue$/.exec(path);
  if (cue && method === "POST") {
    if (!loopback) return json(res, 403, { error: "loopback only" }), true;
    const c = callOf(req, decodeURIComponent(cue[1]!));
    if (!c) return json(res, 401, { error: "unknown call" }), true;
    const r = voiceCue(d, c, await readJson());
    json(res, r.status, r.body);
    return true;
  }
  // His device's local barge-in (src/voiceBrainClient.ts): any authorised client, like /end; the call is named by id.
  const duck = /^\/api\/v1\/brain\/call\/([^/]+)\/duck$/.exec(path);
  if (duck && method === "POST") {
    const c = calls.get(decodeURIComponent(duck[1]!));
    if (!c) return json(res, 404, { error: "no such call" }), true;
    const b = await readJson();
    const r = voiceDuck(d, c, b?.on === true, b?.resumed === true, { playoutMs: Number(b?.playoutMs), confirm: typeof b?.confirm === "string" ? b.confirm.slice(0, 20) : undefined });
    json(res, r.status, r.body);
    return true;
  }
  // A call that does not listen: his device heard him talk (nothing new is said over him) or wants the voice silent.
  const hand = /^\/api\/v1\/brain\/call\/([^/]+)\/(hand|tape)$/.exec(path);
  if (hand && method === "POST") {
    const c = calls.get(decodeURIComponent(hand[1]!));
    if (!c || c.hears) return json(res, 404, { error: "no such call" }), true;
    const b = await readJson();
    c.lastActive = Date.now();
    if (hand[2] === "tape") {
      for (const e of (Array.isArray(b?.events) ? b.events : []).slice(0, 200)) if (e && typeof e === "object" && typeof e.ev === "string") toTape(c, e);
      return json(res, 200, { ok: true }), true;
    }
    if (typeof b?.talking === "boolean") for (const ch of c.channels) ch.write(`data: ${JSON.stringify({ talking: b.talking ? TALKING_SECS : 0 })}\n\n`);
    json(res, 200, { ok: true, ...(b?.silence === true ? { silenced: hushReply(d, c, "words") } : {}) });
    return true;
  }
  const sp = /^\/api\/v1\/brain\/call\/([^/]+)\/speak$/.exec(path);
  if (sp && method === "GET") {
    if (!loopback) return json(res, 403, { error: "loopback only" }), true;
    speakChannel(d, req, res, decodeURIComponent(sp[1]!));
    return true;
  }
  if (path === "/api/v1/brain/call" && method === "POST") {
    const r = await startCall(d, await readJson());
    // The token is the pipeline's (on this machine), never a device's.
    const { token: _t, ...body } = r.body;
    json(res, r.status, loopback ? r.body : body);
    return true;
  }
  // Voice moves to another chat (src/voiceCall.ts moveVoiceTo): any authorised client, like /end; the call is named by id.
  const mv = /^\/api\/v1\/brain\/call\/([^/]+)\/move$/.exec(path);
  if (mv && method === "POST") {
    const b = await readJson();
    const convId = String(b?.convId ?? "");
    const ok = moveCall(decodeURIComponent(mv[1]!), convId, b?.n);
    json(res, ok ? 200 : 404, ok ? { ok, convId } : { error: "no such call" });
    return true;
  }
  const end = /^\/api\/v1\/brain\/call\/([^/]+)\/end$/.exec(path);
  if (end && method === "POST") {
    json(res, 200, { ok: endCall(d, decodeURIComponent(end[1]!)) });
    return true;
  }
  // One line in the local voice (the first-run tutorial's narration, src/hostBackend.ts speakLocal): Kokoro af_heart on
  // the running pipeline, as base64 WAV. 503 at once when the pipeline or its local voice is not ready: nothing is
  // installed or loaded for it (a caller falls back to silent text).
  if (path === "/api/v1/brain/say" && method === "POST") {
    const text = String((await readJson())?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
    if (!text) return json(res, 400, { error: "text required" }), true;
    const r = await sayLocal(d, text);
    json(res, r.status, r.body);
    return true;
  }
  // A page reads a chat aloud (vc.speak.follow, from the app that shows it): that chat answers without thinking first.
  if (path === "/api/v1/brain/spoken" && method === "POST") {
    const b = await readJson();
    const convId = String(b?.convId ?? "");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(convId)) return json(res, 400, { error: "convId required" }), true;
    const e = await d.engine();
    e.setSpoken?.(convId, b?.on === false ? 0 : SPOKEN_MS);
    // A page that reads this chat aloud opened: its session comes up now (warm start), not on the first thing he asks there.
    if (b?.on !== false) void e.prepare?.(convId);
    log(d, { ev: "spoken", convId, on: b?.on !== false });
    json(res, 200, { ok: true, convId, on: b?.on !== false, ms: b?.on === false ? 0 : SPOKEN_MS });
    return true;
  }
  // A page reading a chat aloud (vc.speak.follow): {add, ms} the piece whose sound starts now (its caption), {end:
  // "done" | "cut", text?} the reply was said whole, or he cut it off (text: what he heard). server/engine said().
  if (path === "/api/v1/brain/said" && method === "POST") {
    const b = await readJson();
    const convId = String(b?.convId ?? "");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(convId)) return json(res, 400, { error: "convId required" }), true;
    const e = await d.engine();
    const end = b?.end === "cut" || b?.end === "done" ? (b.end as "cut" | "done") : undefined;
    e.said?.(convId, {
      ...(typeof b?.add === "string" ? { add: b.add.slice(0, 4000) } : {}),
      ...(typeof b?.ms === "number" ? { ms: b.ms } : {}),
      ...(end ? { end } : {}),
      ...(typeof b?.text === "string" ? { text: b.text.slice(0, 20_000) } : {}),
    });
    json(res, 200, { ok: true });
    return true;
  }
  // A page's speech (vc.speak through the live gateway, server/liveProxy.ts speak): the audio for the app to play.
  if (path === "/api/v1/brain/speak" && method === "POST") {
    const b = await readJson();
    // {warm}: open the connection to the voice now (a reply is coming), so its first sentence does not pay for it.
    if (b?.warm === true) return json(res, 200, await warmSpeech(d)), true;
    let text = String(b?.text ?? "").slice(0, 2_000);
    // {md}: the text is a piece of a reply as written (markdown, math): said the way the call says it (server/speakable.ts).
    let prev = typeof b?.prev === "string" ? b.prev.slice(-300) : "";
    if (b?.md === true) {
      await speechReady();
      text = toSpeech(text);
      prev = prev ? toSpeech(prev) : "";
    }
    text = text.replace(/\s+/g, " ").trim();
    if (!text) return json(res, 400, { error: "text required" }), true;
    const r = await speakText(d, text, typeof b?.page === "string" ? b.page.slice(0, 300) : "", prev);
    // What is said, as said: the chat's caption of it (vc.speak.follow).
    if (r.status === 200) r.body.said = text;
    json(res, r.status, r.body);
    return true;
  }
  if (path === "/api/v1/brain/offer" && method === "POST") {
    const r = await offer(d, await readJson());
    json(res, r.status, r.body);
    return true;
  }
  // The ElevenLabs voice plugin's pick: the voice every call speaks with (an ElevenLabs voice id).
  if (path === "/api/v1/brain/voice" && method === "POST") {
    const id = String((await readJson())?.voiceId ?? "");
    if (!/^[A-Za-z0-9]{8,40}$/.test(id) || !d.setVoiceId) return json(res, 400, { error: "voiceId required" }), true;
    d.setVoiceId(id);
    log(d, { ev: "voice", voiceId: id });
    json(res, 200, { ok: true, voiceId: id });
    return true;
  }
  // Older clients can discover the only supported voice, never select another engine. Old on-disk
  // choices (including "classic") are inert: no preference/history file needs rewriting or deletion.
  if (path === "/api/v1/brain/engine" && (method === "GET" || method === "POST")) {
    if (method === "POST" && (await readJson())?.engine !== "new") {
      json(res, 410, { error: "Only the box’s voice is supported", engine: "new" });
      return true;
    }
    const state = d.pipelineState?.();
    const pipeline = await pipelineUp(d);
    const error = state?.error ?? null;
    json(res, method === "POST" && (!pipeline || error) ? 409 : 200, {
      ...(method === "POST" ? { ok: pipeline && !error } : {}), engine: "new", pipeline,
      model: talkerModel(), error, failure: state?.failure ?? null, settingUp: state?.settingUp ?? false,
    });
    return true;
  }
  if (path === "/api/v1/brain/expect" && method === "GET") {
    json(res, 200, { calib: workCalibration(d.logDir) });
    return true;
  }
  if (path === "/api/v1/brain/calls" && method === "GET") {
    json(res, 200, { calls: liveCalls(), model: talkerModel(), now: Date.now() });
    return true;
  }
  return false;
}
