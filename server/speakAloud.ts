// Speak out loud: a voice that reads one chat's replies as they are written. The chat is as ever, its turns, queue, tools
// and model untouched; the agent is only told how to write what is heard (server/engine/engine.ts ALOUD_NOTE). A switch on
// the chat (src/speakAloud.ts); one chat has it at a time.
//
//   - All the prose he is written is read, in order, one reply after the other, however many he asked for meanwhile (not
//     code, tables, equations on their own line, images, link addresses or tool steps).
//   - A file's own words, without the agent writing them out (sayFile), and what it attached to words, done as the voice
//     gets to them (attachAt): server/model/voice.ts.
//   - He cuts in: he stops it (the composer's Stop, Esc), starts to dictate, or sends a message. It is silent at once, the
//     turn ends (its workers go on), the text ends at the last word he heard, and the agent is told so (engine cutIn, heardTo).
//     From then on nothing is said that he did not ask for (a worker's report) until his next message is answered.
//
// The sound is made by the same pipeline as a call's (voice-pipeline/bot.py with nothing to hear), which reaches this
// server at a call's addresses: GET .../call/<id>/speak (what to say), .../speakable/<n> (still to be said?), POST .../cue
// (how many words have sounded) and .../end (his device is gone). Each connection has its own token, so an older one that
// is still ending changes nothing. A connection or a service that is lost ends what was being said (broke).
//
//   POST /api/v1/brain/aloud/start {convId, device, resume?}  -> {callId, convId}   (409 taken: another window has it now)
//   POST /api/v1/brain/aloud/<id>/move {convId} | /offer {sdp, type} | /cut | /dictating {on} | /missed | /away | /end
//   GET  /api/v1/brain/aloud
//   GET  /api/v1/brain/aloud/<id>/at?after=<v>  -> {v, replies, reading}   (waits for something newer than v)
//
// The chat shows a reply's text as it is said (src/readAlong.ts): `at` gives each reply that is not said to its end yet and
// how much of its text the voice has reached. A reply that is not there is shown whole: said, cut, or never to be said.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Speakable, isCuePiece, toSpeech } from "./speakable";
import { cutText } from "../src/convlog/cutText";
import { inked, places } from "./readAlong";
import { WORDS_PER_S } from "./engine/saying";
import type { Sentence } from "./sourceText";
import { speakMath, speechReady } from "./speakMath";
import { connectPipeline, spokenWords, type BrainDeps, type BrainEngine } from "./voiceBrain";

/** His page gone this long: what was left is not said any more. */
export const AWAY_MS = 60_000;
/** Words waiting and none sounded for this long: the voice failed. */
const STALL_MS = 10_000;
/** His device says every 2 s that he still dictates; without it the next reply waits no longer. */
export const DICTATING_MS = 5_000;

/** What it is given stays this far ahead of what is heard (some 25 s): the speech service is paid for every word it is
 *  given, so what he cuts off, or a book he does not hear to its end, is not made. */
const AHEAD_WORDS = 60;

/** One sentence of reply number `reply`, at its place in all that was given to say: words `from` up to `to`. */
type Piece = { text: string; reply: number; from: number; to: number; /** of a file said aloud */ src?: Sentence & { path: string }; line?: Sentence };
/** What the agent attached to words: done as the voice gets to them. */
export type Attached = { at: string; run: () => Promise<{ ok: boolean; text: string }>; /** written into the reply itself (./inlinePlace.ts) */ inline?: true; /** they come after this many words */ after?: number };
/** A reply whose text is shown as it is said. */
type Along = {
  n: number;
  /** His line it answers; null: a turn he did not start. */
  line: string | null;
  /** How its text begins (no white space). */
  head: string;
  /** Its text shown now, and all that was given to say, in characters that are not white space. */
  shown: number;
  given: number;
  /** After word `word` (as `played` counts), this much. In order. */
  marks: { word: number; ink: number }[];
  /** Written to its end. */
  done: boolean;
  /** All of it, as written. */
  text: string;
  /** He cut in on it: it stays as it is until the chat has it so. */
  cut?: boolean;
};
type Aloud = {
  id: string;
  deps: BrainDeps;
  engine: BrainEngine;
  convId: string;
  token: Buffer | null;
  channel: ServerResponse | null;
  untap: (() => void) | null;
  /** One stretch of speech; what stops it starts the next. */
  utt: number;
  speakable: Speakable;
  /** The message being written has had words. */
  wrote: boolean;
  /** The reply being written: a turn's, or the part of it that answers a line he sent meanwhile. */
  reply: number;
  line: string | null;
  /** The rest of that reply is not said: cut, or it was being written before the switch was on. */
  silent: boolean;
  /** What is being said or waits; the words said (played) are positions in it. */
  pieces: Piece[];
  total: number;
  played: number;
  /** The pipeline counts its words from here. */
  base: number;
  /** The pipeline has the words up to here (AHEAD_WORDS). */
  given: number;
  /** Stops the pipeline has not confirmed: its word counts are of the speech before them. */
  stops: number;
  stoppedAt: number;
  /** Something was last said or given to say. */
  movedAt: number;
  dictating: NodeJS.Timeout | null;
  /** He cut in or dictates, and has sent nothing since: a turn he did not start is not said. `cut`: there was something to cut. */
  quiet: { cut: boolean } | null;
  /** What such a turn wrote. */
  missed: string | null;
  /** The written text of the message that is not given to say yet. */
  raw: string;
  along: Along[];
  /** The sentence of a file the voice is at. */
  src: Piece | null;
  /** Attached and not done yet; word: where its words begin (null: not written yet); kept: he cut in before them, in that reply. */
  attached: (Attached & { word: number | null; kept?: number })[];
  /** Places written into the reply, and the words after each so far: attached to them once there are a few. */
  placing: { run: Attached["run"]; words: string; after: number }[];
  /** The file or page of the last one: the next need not name it. */
  placed: Record<string, unknown>;
  /** What is said when the turn ends with a file not read to where it was to be (./reading.ts). */
  unread: (() => string | null) | null;
  /** The input of the tool call it writes, so far, and who follows it (a file read aloud). */
  call: string;
  written: ((json: string) => void) | null;
  /** The words of the voice, and the seconds it took over them, while it spoke on. */
  pace: { words: number; ms: number };
  /** Waits for what comes after the words written last (STILL_MS). */
  still: ReturnType<typeof setTimeout> | null;
  /** Where the time to the first sound of this answer went: ms from his message on (logged once). */
  first: { t0: number; word: number; [step: string]: number } | null;
  /** How often it broke off: his page connects again (the service it had is of no more use). */
  broken: number;
  /** Its service is gone for good: tried again with his next message, not before. */
  gone: boolean;
  /** One more at every change of `along`; who waits for the next. */
  v: number;
  waits: Set<() => void>;
  awayTimer: NodeJS.Timeout | null;
};

let now: Aloud | null = null;
const okId = (id: string) => /^[A-Za-z0-9_-]{1,80}$/.test(id);

function log(d: { logDir: string | null }, o: Record<string, unknown>): void {
  if (!d.logDir) return;
  try {
    mkdirSync(d.logDir, { recursive: true });
    appendFileSync(join(d.logDir, "brain.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n");
  } catch {
    /* logging never stops the voice */
  }
}
const tell = (a: Aloud, o: Record<string, unknown>) => void a.channel?.write(`data: ${JSON.stringify(o)}\n\n`);

/** The chat that is spoken aloud now, and whether something is being said (the updater waits for that, not for the switch). */
export const aloudNow = (): { id: string; convId: string; connected: boolean; saying: boolean } | null =>
  now && { id: now.id, convId: now.convId, connected: !!now.channel, saying: !!now.channel && now.played < now.total && Date.now() - now.movedAt < STALL_MS };

function attach(a: Aloud): void {
  if (a.untap) return;
  a.silent = a.engine.isRunning(a.convId);
  a.engine.setAloud?.(a.convId, (by) => cut(a, by));
  a.untap = a.engine.tap(a.convId, (ev) => onEvent(a, ev));
}

function detach(a: Aloud, why: string): void {
  log(a.deps, { ev: "aloud.stop", call: a.id, why, left: a.total - a.played });
  a.untap?.();
  a.untap = null;
  a.engine.setAloud?.(a.convId, null);
  drop(a, false);
  a.quiet = a.missed = null;
}
/** What is left is not said: it stays in the chat to read, and the agent knows how far he heard it. */
function drop(a: Aloud, lost: boolean): void {
  const at = a.played < a.total ? a.along.filter((r) => !r.cut && r.shown > 0).at(-1) : undefined;
  const file = fileLeft(a);
  notDone(a, a.attached, "the voice stopped before those words");
  if (at || file || lost) a.engine.voiceLeft?.(a.convId, at ? cutText(at.text, at.shown) : "", file, lost);
  a.along = [];
  silence(a);
}
/** Nothing is left to say. */
function silence(a: Aloud): void {
  a.unread = a.written = null;
  a.src = null;
  a.speakable.flush();
  a.raw = "";
  a.pieces = [];
  a.played = a.base = a.given = a.total;
  changed(a);
  hush(a);
}
/** The voice broke off (its connection, its service): it does not begin again by itself, only with his next message. */
function broke(a: Aloud, why: string, gone = false): void {
  if (gone) a.gone = true;
  if (a.played >= a.total && !(gone && a.engine.isRunning(a.convId) && !a.quiet)) return;
  log(a.deps, { ev: "aloud.broke", call: a.id, why, left: a.total - a.played });
  if (!gone) a.broken++;
  drop(a, true);
  a.silent = a.engine.isRunning(a.convId);
  a.quiet = { cut: true };
}
/** Where he is in a file that is not said to its end. */
function fileLeft(a: Aloud): { path: string; heard: string; next: string } | null {
  const p = a.pieces.find((x) => x.src && x.to > a.played);
  if (!p) return null;
  const heard = a.pieces.filter((x) => x.src?.path === p.src!.path && x.from < a.played).map((x) => (x.to <= a.played ? x.src!.text : spokenWords(x.text).slice(0, a.played - x.from).join(" ")));
  left.set(a.convId, p.line!);
  return { path: p.src!.path, heard: heard.join(" "), next: p.src!.text };
}
/** Of each chat, the sentence of a file he did not hear the end of when it last fell silent. */
const left = new Map<string, Sentence>();
/** That sentence, once. */
export function leftAt(convId: string): Sentence | undefined {
  const at = left.get(convId);
  left.delete(convId);
  return at;
}

const HEAD = 80;
/** How far the text of each reply is shown, told to his page. */
function changed(a: Aloud): void {
  a.v++;
  const w = [...a.waits];
  a.waits.clear();
  for (const f of w) f();
}
function reached(a: Aloud): void {
  let moved = false;
  const p = a.pieces.find((x) => x.to > a.played);
  // At its first word: until then, in the pause, it is at the one before.
  const src = !p?.src ? null : p.from < a.played ? p : a.src;
  if (src !== a.src) {
    a.src = src;
    moved = true;
  }
  const due = a.attached.filter((x) => x.word !== null && x.word < a.played);
  a.attached = a.attached.filter((x) => !due.includes(x));
  for (const x of due) {
    log(a.deps, { ev: "aloud.at", call: a.id, words: x.at });
    const failed = (why: string) => notDone(a, [x], why);
    void x.run().then((r) => r.ok || failed(r.text), (e) => failed(String(e?.message ?? e)));
  }
  for (const r of a.along) {
    let k = 0;
    while (k < r.marks.length && r.marks[k]!.word <= a.played) r.shown = Math.max(r.shown, r.marks[k++]!.ink);
    if (k) r.marks.splice(0, k);
    moved ||= k > 0;
  }
  const left = a.along.filter((r) => !r.done || r.marks.length || r.cut);
  if (!moved && left.length === a.along.length) return;
  a.along = left;
  changed(a);
}
/** This reply is shown as in any chat from here on. */
function free(a: Aloud, which: (r: Along) => boolean): void {
  const left = a.along.filter((r) => !which(r));
  if (left.length === a.along.length) return;
  a.along = left;
  changed(a);
}
/** The reply is written to its end. */
function written(a: Aloud): void {
  for (const r of a.along) if (r.n === a.reply) r.done = true;
  reached(a);
}
/** Its page asks: the replies not said to their end, once that is newer than what it has. */
async function at(a: Aloud, after: number, res: ServerResponse): Promise<true> {
  const till = Date.now() + 20_000;
  while (a.v <= after && now === a && Date.now() < till && !res.destroyed)
    await new Promise<void>((r) => {
      const go = () => (clearTimeout(t), a.waits.delete(go), r());
      const t = setTimeout(go, till - Date.now());
      a.waits.add(go);
      res.once("close", go);
    });
  return json(res, 200, { v: a.v, broken: a.broken, replies: a.along.map((r) => ({ n: r.n, line: r.line, head: r.head, shown: r.shown, ...(r.cut ? { cut: true } : {}) })), file: a.src?.src ?? null, more: a.pieces.some((p) => p.src && p.to > a.played) });
}

/** Silence now. */
function hush(a: Aloud): void {
  a.utt++;
  if (!a.channel) return;
  a.stops++;
  a.stoppedAt = Date.now();
  tell(a, { interrupt: true, utt: a.utt });
}

/** The next sentences, to the pipeline. */
function feed(a: Aloud): void {
  if (!a.channel || a.dictating) return;
  for (const p of a.pieces) {
    if (p.from < a.given) continue;
    if (a.given - a.played >= AHEAD_WORDS) return;
    tell(a, { text: p.text, utt: a.utt, at: Date.now() });
    step(a, "given");
    a.given = p.to;
  }
}

/** Say what is left, from the start of the sentence it was in. */
function goOn(a: Aloud): void {
  a.utt++;
  a.pieces = a.pieces.filter((p) => p.to > a.played);
  a.base = a.pieces[0]?.from ?? a.total;
  a.movedAt = Date.now();
  a.given = a.base;
  feed(a);
}

/** Words were waiting and none has sounded for this long: he sees the text whole (src/readAlong.ts), so none of it goes. */
const DEAD_MS = 4_000;
/** The chat keeps what he heard: shown so until his page has that. */
const KEPT_MS = 1_500;

const cutIn = (a: Aloud, by: "stop" | "dictation" | "send"): Promise<void> => Promise.resolve(a.engine.cutIn?.(a.convId, by));

/** He cuts in (the engine asks): silence, and what he heard of each reply is what stays of it. */
function cut(a: Aloud, by: "stop" | "dictation" | "send"): void {
  const dead = !a.channel || (a.played < a.total && Date.now() - a.movedAt > DEAD_MS);
  const cuts = dead ? [] : a.along.filter((r) => !r.cut && r.head);
  const running = a.engine.isRunning(a.convId);
  log(a.deps, { ev: "aloud.cut", call: a.id, by, replies: cuts.length, left: a.total - a.played, running, dead });
  for (const r of cuts) Object.assign(r, { cut: true, done: true, marks: [] });
  a.along = a.along.filter((r) => r.cut);
  const file = fileLeft(a);
  // What goes with words he has not heard waits for them: after his question it goes on with no long call first.
  a.attached = a.attached.filter((x) => !x.inline).map((x) => ({ ...x, word: null, kept: a.reply }));
  a.placing = [];
  if (a.attached.length) a.engine.tellNext?.(a.convId, `[Kept, though he cut in before those words: what you attached at ${a.attached.map((x) => `"${x.at.slice(0, 120)}"`).join(", ")}. Say those words as they stand here and it is done: attach nothing to them again, only what is new.]`);
  a.silent = running;
  silence(a);
  a.quiet = { cut: cuts.length > 0 || running || !!file || !!a.quiet?.cut };
  const missed = by === "send" ? a.missed : null;
  if (by === "send") a.missed = null;
  if (!cuts.length && missed === null && !file) return;
  const told = a.engine.heardTo?.(a.convId, cuts.map((r) => ({ after: r.line, head: r.head, ink: r.shown, text: cutText(r.text, r.shown), whole: r.text })), missed, file);
  void Promise.resolve(told).then(() => setTimeout(() => free(a, (r) => cuts.includes(r)), KEPT_MS).unref?.());
}

/** He dictates: he cuts in, and nothing is said until he has done. */
function dictating(a: Aloud, on: boolean): void {
  const was = a.dictating;
  if (was) clearTimeout(was);
  a.dictating = on ? setTimeout(() => dictating(a, false), DICTATING_MS) : null;
  a.dictating?.unref?.();
  if (on === !!was) return;
  if (on) return void cutIn(a, "dictation");
  // He had cut nothing: what comes now is said also when he sends nothing.
  if (a.quiet && !a.quiet.cut) a.quiet = null;
  goOn(a);
}

export async function startAloud(d: BrainDeps, b: { convId?: unknown; resume?: unknown }): Promise<{ status: number; body: Record<string, unknown> }> {
  const convId = typeof b.convId === "string" ? b.convId.trim() : "";
  if (!okId(convId)) return { status: 400, body: { error: "convId required" } };
  const same = (a: Aloud) => resolve(a.deps.vault) === resolve(d.vault);
  if (typeof b.resume === "string" && now) {
    if (now.id !== b.resume || !same(now)) return { status: 409, body: { error: "another chat is spoken aloud now", taken: true } };
    if (now.convId !== convId) moveAloud(now, convId);
    if (now.channel) broke(now, "connection");
    attach(now);
    log(d, { ev: "aloud.back", call: now.id, left: now.total - now.played });
    return { status: 200, body: { ok: true, callId: now.id, convId } };
  }
  const engine = await d.engine();
  await speechReady();
  endAloud("another chat");
  const a: Aloud = {
    id: `aloud-${randomBytes(9).toString("hex")}`, deps: d, engine, convId, token: null, channel: null, untap: null,
    utt: 0, speakable: new Speakable(false), wrote: false, reply: 0, line: null, silent: false, pieces: [], total: 0, played: 0, base: 0, given: 0,
    stops: 0, stoppedAt: 0, movedAt: Date.now(), dictating: null, quiet: null, missed: null, awayTimer: null, raw: "", along: [], src: null, attached: [], placing: [], placed: {}, unread: null, call: "", written: null, pace: { words: 0, ms: 0 }, still: null, first: null, broken: 0, gone: false, v: 0, waits: new Set(),
  };
  now = a;
  attach(a);
  away(a); // until its sound connects
  log(d, { ev: "aloud.start", call: a.id, convId });
  // Its session comes up now, not on the first thing he asks.
  void engine.prepare?.(convId);
  return { status: 200, body: { ok: true, callId: a.id, convId } };
}

export function endAloud(why: string, id = now?.id): boolean {
  const a = now;
  if (!a || a.id !== id) return false;
  detach(a, why);
  if (a.awayTimer) clearTimeout(a.awayTimer);
  if (a.dictating) clearTimeout(a.dictating);
  a.channel?.end();
  now = null;
  changed(a);
  log(a.deps, { ev: "aloud.end", call: a.id, why });
  return true;
}

function moveAloud(a: Aloud, convId: string): void {
  if (a.convId === convId) return;
  detach(a, "moved");
  a.convId = convId;
  attach(a);
  log(a.deps, { ev: "aloud.move", call: a.id, convId });
  void a.engine.prepare?.(convId);
}

/** His page is gone (a reload, a lost connection). `lost`: the voice's service is, for good, also for what is still being written. */
function away(a: Aloud, lost = false): void {
  a.token = null;
  if (a.channel) broke(a, lost ? "service" : "connection", lost);
  const ch = a.channel;
  a.channel = null;
  ch?.end();
  if (a.awayTimer) clearTimeout(a.awayTimer);
  a.awayTimer = setTimeout(() => {
    if (now === a && !a.channel) detach(a, "away");
  }, AWAY_MS);
  a.awayTimer.unref?.();
}

// ---------------------------------------------------------------- the reply, to the voice

const step = (a: Aloud, name: string): void => void (a.first && (a.first[name] ??= Date.now() - a.first.t0));

function onEvent(a: Aloud, ev: any): void {
  if (ev?.type === "message_start") step(a, "model");
  else if (ev?.type === "message_update") step(a, ({ thinking_start: "thinks", text_delta: "text", toolcall_start: "tool" } as Record<string, string>)[ev.assistantMessageEvent?.type] ?? "other");
  if (ev?.type === "vc_turn_start" || ev?.type === "vc_delivered") {
    const line = typeof ev.clientId === "string" ? ev.clientId : null;
    // The line a turn starts with is also told as delivered.
    if (ev.type === "vc_delivered" && line === a.line) return;
    written(a);
    // His next message is taken up: from here on all is said again.
    if (line) a.quiet = a.missed = null;
    if (line && a.gone) (a.gone = false), a.broken++;
    a.reply++;
    a.line = line;
    if (line) a.first = { t0: Date.now(), word: a.total };
    a.raw = "";
    a.silent = !!a.quiet;
    if (a.quiet) a.missed ??= "";
    // Known before its first word is written.
    else a.along.push({ n: a.reply, line, head: "", shown: 0, given: 0, marks: [], done: false, text: "" });
    changed(a);
    a.speakable = new Speakable(false);
    return;
  }
  if (ev?.type === "vc_turn_end") {
    const stopped = a.silent ? null : a.unread?.();
    a.unread = a.written = null;
    if (stopped) say(a, stopped, true), say(a, null, true);
    written(a);
    // Kept, and his next question led elsewhere: gone without a word.
    a.attached = a.attached.filter((x) => x.word !== null || x.kept === undefined || x.kept === a.reply);
    notDone(a, a.attached.filter((x) => x.word === null && x.kept === undefined), "those words were never said (what you write between calls can reach him in other, shorter words: the chat has them)");
  }
  if (a.silent) {
    if (a.missed !== null && ev?.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta") a.missed += String(ev.assistantMessageEvent.delta ?? "");
    return;
  }
  if (ev?.type === "vc_place") {
    const place = { ...a.placed, ...ev.place };
    a.placed = Object.fromEntries(["path", "url", "vault", "pane"].filter((k) => place[k]).map((k) => [k, place[k]]));
    if (ev.place.path) delete a.placed.url, delete place.url;
    if (ev.place.url) delete a.placed.path, delete place.path;
    settle(a, true);
    a.placing.push({ words: "", after: a.total, run: async () => ((why) => ({ ok: why === null, text: why ?? "" }))((await a.engine.showPlace?.(a.convId, place)) ?? null) });
  } else if (ev?.type === "message_start") a.wrote = false;
  else if (ev?.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta") {
    a.wrote = true;
    say(a, String(ev.assistantMessageEvent.delta ?? ""));
  } else if (ev?.type === "message_update" && ev.assistantMessageEvent?.type === "toolcall_start") say(a, null), (a.call = "");
  else if (ev?.type === "message_update" && ev.assistantMessageEvent?.type === "toolcall_delta") {
    const more = String(ev.assistantMessageEvent.delta ?? "");
    a.call += more;
    if (more.includes("{")) a.written?.(a.call);
  }
  else if (ev?.type === "message_end" && ev.message?.role === "assistant") {
    const c = ev.message.content;
    // A provider that sent no deltas: the final text.
    if (!a.wrote) say(a, Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : String(c ?? ""));
    say(a, null);
  }
}

/** Written words with nothing after them for this long: the sentence they end is said, not held until more comes (before a
 *  call that was up to a second). */
const STILL_MS = 150;
const SENTENCE = /(?<=[.!?]["'\u2019\u201d)\]]*)\s+(?=\S)/;

/** What is written next of the reply (null: its message ends here), given to say. `aside`: it is no part of the text he sees grow. */
function say(a: Aloud, delta: string | null, aside = false, still = false): void {
  clearTimeout(a.still ?? undefined);
  const line = a.speakable;
  a.still = delta && !aside ? setTimeout(() => a.speakable === line && !a.silent && say(a, "", false, true), STILL_MS) : null;
  const text = (delta ?? "").replace(/\r\n?/g, "\n");
  a.raw += text;
  const r = aside ? undefined : a.along.find((x) => x.n === a.reply);
  if (r) r.text += text;
  if (r && text && r.head.length < HEAD) {
    r.head = (r.head + text.replace(/\s+/g, "")).slice(0, HEAD);
    changed(a);
  }
  if (!aside) {
    for (const x of a.placing) x.words += text;
    settle(a, delta === null);
  }
  const list = delta === null ? a.speakable.flush() : a.speakable.push(text, still);
  const taken = a.raw.slice(0, a.raw.length - a.speakable.unread().length);
  a.raw = a.raw.slice(taken.length);
  if (r && taken) {
    const { ends, first } = places(taken, list);
    if (first) r.marks.push({ word: a.total, ink: r.given + inked(taken.slice(0, first)) });
    ends.forEach((end, i) => r.marks.push({ word: a.total + i + 1, ink: r.given + inked(taken.slice(0, end)) }));
    r.given += inked(taken);
  }
  // A table, a block, an image, a link's file: the chat has it.
  for (const p of list.filter((x) => x && !isCuePiece(x)))
    for (const text of p.split(SENTENCE)) {
      const n = spokenWords(text).length;
      if (!n) continue;
      if (a.played >= a.total) a.movedAt = Date.now();
      a.pieces.push({ text, reply: a.reply, from: a.total, to: (a.total += n) });
    }
  place(a);
  feed(a);
  reached(a);
}

const plain = (t: string): string[] => spokenWords(t).map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""));
/** Where the words of what is attached begin, in what is still to be said. */
function place(a: Aloud, list = a.attached, from = a.played): void {
  const wait = list.filter((x) => x.word === null);
  if (!wait.length) return;
  const left = a.pieces.filter((p) => p.to > from);
  const words = left.flatMap((p) => plain(p.text));
  for (const x of wait) {
    const w = plain(toSpeech(x.at));
    const least = (x.after ?? 0) - (left[0]?.from ?? 0);
    const i = w.length ? words.findIndex((_, i) => !(i < least) && w.every((y, k) => words[i + k] === y)) : -1;
    if (i >= 0 && left[0]!.from + i >= from) x.word = left[0]!.from + i;
  }
}
/** A place written into the reply goes with the words after it: a few of them, or what there is when more cannot come (`all`).
 *  A formula is said in other words than it is written in, so they end before it. */
function settle(a: Aloud, all: boolean): void {
  for (const x of a.placing.splice(0)) {
    const t = x.words.trimStart().replace(/^\$+[^$]*\$+/, "");
    const words = t.split("$")[0]!.split(/\s+/).filter(Boolean);
    if (!all && words.length < 7 && (t.startsWith("$") || !t.includes("$"))) a.placing.push(x);
    else if (words.length) a.attached.push({ at: words.slice(0, 6).join(" "), run: x.run, inline: true, after: x.after, word: null });
  }
}
/** It is not done, and the agent is told. */
function notDone(a: Aloud, list: Attached[], why: string): void {
  if (!list.length) return;
  a.attached = a.attached.filter((x) => !list.includes(x));
  a.engine.tellNext?.(a.convId, `[Not done, what you attached to the voice at ${list.map((x) => `"${x.at.slice(0, 120)}"`).join(", ")}: ${why.slice(0, 400)}.]`);
}
function speaking(convId: string): Aloud {
  if (now?.convId !== convId) throw new Error("Speak out loud is off in this chat: he turns it on");
  if (now.quiet) throw new Error("he has cut in: nothing is said until he has been answered");
  return now;
}
/** What it answers now: another number once his next message is taken up; null: he cut in, or it is off. */
export function answering(convId: string): number | null {
  return now?.convId === convId && !now.quiet && now.channel ? now.reply : null;
}
/** Seconds it still has to say, at the pace it has had (an ordinary one until that is known); null: he cut in, or it is off. */
export function voiceLeftFor(convId: string): number | null {
  const a = now;
  if (a?.convId !== convId || a.quiet || !a.channel) return null;
  return (a.total - a.played) / (a.pace.words ? (a.pace.words / a.pace.ms) * 1000 : WORDS_PER_S);
}
/** A file is being read: what is said if the turn ends before it is (null: it is read). */
export function whenUnread(convId: string, f: (() => string | null) | null): void {
  if (now?.convId === convId) now.unread = f;
}
/** Told the input of the call that is being written, as it grows. */
export function whenWritten(convId: string, f: ((json: string) => void) | null): void {
  if (now?.convId === convId) now.written = f;
}
/** Done when the voice gets to those words, now waiting or not written yet. */
export function attachAt(convId: string, list: Attached[]): number {
  const a = speaking(convId);
  a.attached = a.attached.filter((x) => x.kept === undefined || !list.some((y) => y.at === x.at));
  a.attached.push(...list.map((x) => ({ ...x, word: null })));
  place(a);
  return list.length;
}
/** Sentences of a file, after what is written so far; what is written next is said after them. `later`: more of the file
 *  is to come, and with it words something is attached to. */
export function sayFile(convId: string, path: string, lines: Sentence[], list: Attached[], later = false): void {
  const a = speaking(convId);
  const from = a.total;
  const pieces: Piece[] = [];
  let to = from;
  for (const l of lines) {
    const text = l.say ?? speakMath(l.text);
    const n = spokenWords(text).length;
    if (n) pieces.push({ text, reply: a.reply, from: to, to: (to += n), line: l, src: { text: l.text, path, at: l.at ?? { ...(l.page ? { page: l.page } : {}), ...(l.cell ? { cell: l.cell } : {}), text: l.text } } });
  }
  const put = list.map((x) => ({ ...x, word: null as number | null }));
  place({ ...a, pieces }, put, from);
  const lost = put.filter((x) => x.word === null);
  if (lost.length && !later) throw new Error(`these words are not in what would be said (nothing is begun): ${lost.map((x) => `"${x.at}"`).join(", ")}`);
  // What is written so far comes first.
  say(a, null);
  const by = a.total - from;
  if (a.played >= a.total) a.movedAt = Date.now();
  a.pieces.push(...pieces.map((p) => ({ ...p, from: p.from + by, to: p.to + by })));
  a.total = to + by;
  a.attached.push(...put.map((x) => ({ ...x, word: x.word === null ? null : x.word + by })));
  place(a);
  feed(a);
  log(a.deps, { ev: "aloud.file", call: a.id, path, lines: lines.length, does: list.length });
  reached(a);
  changed(a);
}

// ---------------------------------------------------------------- the pipeline and his device

function openChannel(a: Aloud, res: ServerResponse): void {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(": open\n\n");
  a.channel?.end();
  a.channel = res;
  if (a.awayTimer) clearTimeout(a.awayTimer);
  a.awayTimer = null;
  attach(a);
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  const watch = setInterval(() => {
    if (a.channel === res && !a.dictating && a.given > a.played && Date.now() - a.movedAt > STALL_MS) broke(a, "no sound");
  }, 1_000);
  res.on("close", () => {
    clearInterval(ping);
    clearInterval(watch);
    if (a.channel === res && now === a) away(a);
  });
  a.stops = 0;
  goOn(a);
  log(a.deps, { ev: "aloud.sound", call: a.id, left: a.pieces.length });
}

/** From the pipeline: how many words have sounded since its last cut, or that it cut. */
function heard(a: Aloud, b: any): void {
  if (b?.cut) {
    a.stops = Math.max(0, a.stops - 1);
    return;
  }
  if (typeof b?.said !== "number" || (a.stops > 0 && Date.now() - a.stoppedAt < 3_000)) return;
  a.stops = 0;
  const at = Math.min(a.base + Math.floor(b.said), a.total);
  if (at <= a.played) return;
  const ms = Date.now() - a.movedAt;
  if (ms < 1_500 && a.played > a.base) (a.pace.words += at - a.played), (a.pace.ms += ms);
  a.played = at;
  a.movedAt = Date.now();
  if (a.first && at > a.first.word) {
    const { t0: _, word: __, ...steps } = a.first;
    log(a.deps, { ev: "aloud.first", call: a.id, ...steps, heard: Date.now() - a.first.t0 });
    a.first = null;
  }
  feed(a);
  reached(a);
  // The last ones stay: what he heard last (fileLeft).
  a.pieces = a.pieces.filter((p) => p.to >= at - AHEAD_WORDS);
}

const json = (res: ServerResponse, status: number, body: unknown): true => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
  return true;
};

/** Its routes; false: not one of them. */
export async function aloudRoute(d: BrainDeps, req: IncomingMessage, res: ServerResponse, path: string, method: string, loopback: boolean, readJson: () => Promise<any>): Promise<boolean> {
  const pipe = /^\/api\/v1\/brain\/call\/(aloud-[0-9a-f]+)\/(speak|speakable|cue|end)(?:\/(\d+))?$/.exec(path);
  if (pipe) {
    const given = Buffer.from(/^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1] ?? "", "base64url");
    const a = now?.id === pipe[1] ? now : null;
    if (!loopback || !a?.token || given.length !== a.token.length || !timingSafeEqual(given, a.token)) return json(res, 401, { error: "unknown call" });
    if (pipe[2] === "speak") return openChannel(a, res), true;
    if (pipe[2] === "speakable") return json(res, 200, { speak: Number(pipe[3]) === a.utt });
    if (pipe[2] === "cue") heard(a, await readJson());
    else away(a, (await readJson())?.lost === true);
    return json(res, 200, { ok: true });
  }
  if (path === "/api/v1/brain/aloud" && method === "GET") return json(res, 200, { aloud: aloudNow() });
  if (path === "/api/v1/brain/aloud/start" && method === "POST") {
    const r = await startAloud(d, await readJson());
    return json(res, r.status, r.body);
  }
  const seen = /^\/api\/v1\/brain\/aloud\/(aloud-[0-9a-f]+)\/at$/.exec(path);
  if (seen && method === "GET") return now?.id === seen[1] ? at(now!, Number(new URL(req.url ?? "/", "http://x").searchParams.get("after") ?? -1), res) : json(res, 404, { error: "no such call" });
  const m = /^\/api\/v1\/brain\/aloud\/(aloud-[0-9a-f]+)\/(move|offer|cut|dictating|missed|away|end)$/.exec(path);
  if (!m || method !== "POST") return false;
  const a = now?.id === m[1] ? now : null;
  if (!a) return json(res, 404, { error: "no such call", ...(now ? { taken: true } : {}) });
  const b = await readJson().catch(() => ({}));
  if (m[2] === "end") endAloud("off", a.id);
  else if (m[2] === "away") away(a);
  else if (m[2] === "cut") await cutIn(a, "stop");
  else if (m[2] === "dictating") dictating(a, b?.on === true);
  else if (m[2] === "missed") void a.engine.tellHim?.(a.convId, "The dictation broke off, so some of what you said is missing. Please say it again.");
  else if (m[2] === "move") {
    const to = String(b?.convId ?? "");
    if (!okId(to)) return json(res, 400, { error: "convId required" });
    moveAloud(a, to);
  } else {
    const token = (a.token = randomBytes(32));
    const r = await connectPipeline(d, { id: a.id, token: token.toString("base64url"), hears: false, keep: false }, b);
    return json(res, r.status, r.body);
  }
  return json(res, 200, { ok: true, convId: a.convId });
}
