// Speak out loud: a voice that reads one chat's replies as they are written. The chat is as ever, its turns, queue, tools
// and model untouched; the agent is only told how to write what is heard (server/engine/engine.ts ALOUD_NOTE). A switch on
// the chat (src/speakAloud.ts); one chat has it at a time.
//
//   - All the prose he is written is read, in order, one reply after the other, however many he asked for meanwhile (not
//     code, tables, equations on their own line, images, link addresses or tool steps).
//   - When he talks (he dictates), or presses the switch while it speaks, the reply being said is cut, that one only. What
//     comes while he dictates waits until he is done.
//
// The sound is made by the same pipeline as a call's (voice-pipeline/bot.py with nothing to hear), which reaches this
// server at a call's addresses: GET .../call/<id>/speak (what to say), .../speakable/<n> (still to be said?), POST .../cue
// (how many words have sounded) and .../end (his device is gone). Each connection has its own token, so an older one that
// is still ending changes nothing. While his page reloads what is left waits, and goes on when it is back.
//
//   POST /api/v1/brain/aloud/start {convId, device, resume?}  -> {callId, convId}   (409 taken: another window has it now)
//   POST /api/v1/brain/aloud/<id>/move {convId} | /offer {sdp, type} | /dictating {on} | /skip | /away | /end
//   GET  /api/v1/brain/aloud
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Speakable, isCuePiece } from "./speakable";
import { speechReady } from "./speakMath";
import { connectPipeline, spokenWords, type BrainDeps, type BrainEngine } from "./voiceBrain";

/** His page gone this long: what was left is not said any more. */
export const AWAY_MS = 60_000;
/** Words waiting and none sounded for this long: the voice failed, and an update need not wait for it. */
const STALL_MS = 25_000;
/** His device says every 2 s that he still dictates; without it the next reply waits no longer. */
export const DICTATING_MS = 5_000;

/** One sentence of reply number `reply`, at its place in all that was given to say: words `from` up to `to`. */
type Piece = { text: string; reply: number; from: number; to: number };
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
  /** Stops the pipeline has not confirmed: its word counts are of the speech before them. */
  stops: number;
  stoppedAt: number;
  /** Something was last said or given to say. */
  movedAt: number;
  dictating: NodeJS.Timeout | null;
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
  a.engine.setAloud?.(a.convId, true);
  a.untap = a.engine.tap(a.convId, (ev) => onEvent(a, ev));
}

function detach(a: Aloud, why: string): void {
  log(a.deps, { ev: "aloud.stop", call: a.id, why, left: a.total - a.played });
  a.untap?.();
  a.untap = null;
  a.engine.setAloud?.(a.convId, false);
  a.speakable.flush();
  a.pieces = [];
  a.played = a.base = a.total;
  hush(a);
}

/** Silence now. */
function hush(a: Aloud): void {
  a.utt++;
  if (!a.channel) return;
  a.stops++;
  a.stoppedAt = Date.now();
  tell(a, { interrupt: true, utt: a.utt });
}

/** Say what is left, from the start of the sentence it was in. */
function goOn(a: Aloud): void {
  a.utt++;
  a.pieces = a.pieces.filter((p) => p.to > a.played);
  a.base = a.pieces[0]?.from ?? a.total;
  a.movedAt = Date.now();
  if (a.channel && !a.dictating) for (const p of a.pieces) tell(a, { text: p.text, utt: a.utt, at: Date.now() });
}

/** Cut the reply being said, that one only: the ones after it follow. */
function skip(a: Aloud, why: string): void {
  const cut = a.pieces.find((p) => p.to > a.played)?.reply;
  if (cut === undefined) return hush(a); // at most its last word
  log(a.deps, { ev: "aloud.skip", call: a.id, why, reply: cut, left: a.total - a.played });
  if (cut === a.reply) {
    a.silent = true;
    a.speakable.flush();
  }
  a.pieces = a.pieces.filter((p) => p.reply > cut);
  a.played = a.pieces[0]?.from ?? a.total;
  hush(a);
  goOn(a);
}

/** He dictates: the reply being said is over, and nothing new is said until he has done. */
function dictating(a: Aloud, on: boolean): void {
  const was = a.dictating;
  if (was) clearTimeout(was);
  a.dictating = on ? setTimeout(() => dictating(a, false), DICTATING_MS) : null;
  a.dictating?.unref?.();
  if (on === !!was) return;
  if (on) skip(a, "dictation");
  else goOn(a);
}

export async function startAloud(d: BrainDeps, b: { convId?: unknown; resume?: unknown }): Promise<{ status: number; body: Record<string, unknown> }> {
  const convId = typeof b.convId === "string" ? b.convId.trim() : "";
  if (!okId(convId)) return { status: 400, body: { error: "convId required" } };
  const same = (a: Aloud) => resolve(a.deps.vault) === resolve(d.vault);
  if (typeof b.resume === "string" && now) {
    if (now.id !== b.resume || !same(now)) return { status: 409, body: { error: "another chat is spoken aloud now", taken: true } };
    if (now.convId !== convId) moveAloud(now, convId);
    attach(now);
    log(d, { ev: "aloud.back", call: now.id, left: now.total - now.played });
    return { status: 200, body: { ok: true, callId: now.id, convId } };
  }
  const engine = await d.engine();
  await speechReady();
  endAloud("another chat");
  const a: Aloud = {
    id: `aloud-${randomBytes(9).toString("hex")}`, deps: d, engine, convId, token: null, channel: null, untap: null,
    utt: 0, speakable: new Speakable(false), wrote: false, reply: 0, line: null, silent: false, pieces: [], total: 0, played: 0, base: 0,
    stops: 0, stoppedAt: 0, movedAt: Date.now(), dictating: null, awayTimer: null,
  };
  now = a;
  attach(a);
  away(a); // until its sound connects
  log(d, { ev: "aloud.start", call: a.id, convId });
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
  log(a.deps, { ev: "aloud.end", call: a.id, why });
  return true;
}

function moveAloud(a: Aloud, convId: string): void {
  if (a.convId === convId) return;
  detach(a, "moved");
  a.convId = convId;
  attach(a);
  log(a.deps, { ev: "aloud.move", call: a.id, convId });
}

/** His page is gone (a reload, a lost connection): what is left waits for it. */
function away(a: Aloud): void {
  a.token = null;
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

function onEvent(a: Aloud, ev: any): void {
  if (ev?.type === "vc_turn_start" || ev?.type === "vc_delivered") {
    const line = typeof ev.clientId === "string" ? ev.clientId : null;
    // The line a turn starts with is also told as delivered.
    if (ev.type === "vc_delivered" && line === a.line) return;
    a.reply++;
    a.line = line;
    a.silent = false;
    a.speakable = new Speakable(false);
    return;
  }
  if (a.silent) return;
  if (ev?.type === "message_start") a.wrote = false;
  else if (ev?.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta") {
    a.wrote = true;
    say(a, a.speakable.push(String(ev.assistantMessageEvent.delta ?? "")));
  } else if (ev?.type === "message_update" && ev.assistantMessageEvent?.type === "toolcall_start") say(a, a.speakable.flush());
  else if (ev?.type === "message_end" && ev.message?.role === "assistant") {
    const c = ev.message.content;
    // A provider that sent no deltas: the final text.
    if (!a.wrote) say(a, a.speakable.push(Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : String(c ?? "")));
    say(a, a.speakable.flush());
  }
}

const SENTENCE = /(?<=[.!?]["'\u2019\u201d)\]]*)\s+(?=\S)/;

function say(a: Aloud, list: string[]): void {
  // A table, a block, an image, a link's file: the chat has it.
  for (const p of list.filter((x) => x && !isCuePiece(x)))
    for (const text of p.split(SENTENCE)) {
      const n = spokenWords(text).length;
      if (!n) continue;
      if (a.played >= a.total) a.movedAt = Date.now();
      a.pieces.push({ text, reply: a.reply, from: a.total, to: (a.total += n) });
      if (!a.dictating) tell(a, { text, utt: a.utt, at: Date.now() });
    }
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
  res.on("close", () => {
    clearInterval(ping);
    if (a.channel === res) a.channel = null;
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
  a.played = at;
  a.movedAt = Date.now();
  // The sentence it is in stays: after a reload it goes on from its start.
  a.pieces = a.pieces.filter((p) => p.to >= at);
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
    else away(a);
    return json(res, 200, { ok: true });
  }
  if (path === "/api/v1/brain/aloud" && method === "GET") return json(res, 200, { aloud: aloudNow() });
  if (path === "/api/v1/brain/aloud/start" && method === "POST") {
    const r = await startAloud(d, await readJson());
    return json(res, r.status, r.body);
  }
  const m = /^\/api\/v1\/brain\/aloud\/(aloud-[0-9a-f]+)\/(move|offer|dictating|skip|away|end)$/.exec(path);
  if (!m || method !== "POST") return false;
  const a = now?.id === m[1] ? now : null;
  if (!a) return json(res, 404, { error: "no such call", ...(now ? { taken: true } : {}) });
  const b = await readJson().catch(() => ({}));
  if (m[2] === "end") endAloud("off", a.id);
  else if (m[2] === "away") away(a);
  else if (m[2] === "skip") skip(a, "switch");
  else if (m[2] === "dictating") dictating(a, b?.on === true);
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
