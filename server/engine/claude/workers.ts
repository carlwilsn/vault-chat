// What an Agent-tool worker (a Claude Code background subagent) is doing, read from EVIDENCE: its own
// transcript (<config>/projects/<cwd>/<session>/subagents/agent-<id>.jsonl) and what this process saw of its
// task notices. The agent asks (JobList / JobStatus) and gets a state it can trust: a stop notice alone is not
// proof (a worker marked stopped by a restart had already shipped), and a "completed" notice can be interim.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_NATIVE_RECORD_BYTES } from "../../convlog/piSession";
import { lines } from "../../convlog/reader";

/** A worker quiet this long while it should be working is idle: flagged to the chat and in the list. */
export const IDLE_MS = 10 * 60_000;
/** A task this process never saw start, not complete, and quiet this long, died with an earlier process. */
const ORPHAN_MS = 60_000;

export type WorkerState = "running" | "waiting-tool" | "waiting-background" | "idle" | "finished" | "failed" | "stopped" | "interrupted";

/** What the transcript says, with no judgement. */
export type TranscriptFacts = {
  startedAt: number;
  /** The newest entry's time (the file's mtime when no entry has one). */
  lastAt: number;
  toolCalls: number;
  /** `began`: when the reply that made it began (a reply's calls run while it is still written). */
  lastTool: { name: string; at: number; brief: string; began: number } | null;
  /** A tool call made and not answered yet. */
  pending: { name: string; at: number; brief: string } | null;
  /** Files it wrote or edited (Write, Edit, NotebookEdit), newest last. */
  files: string[];
  /** The last thing it said, in words. */
  lastSaid: string;
  /** Its last message is a finished reply: the model stopped (end_turn) with no tool call open. */
  endedClean: boolean;
  /** A model call is in flight: its newest entry is the request (an api-request line), with no answer after it. A
   *  forked worker's transcript has no such lines (Claude Code writes none, 12-25): there, what it was last told or
   *  handed (a message, a tool's answer) is the request. */
  inferring: boolean;
  /** When its newest model call was written: its request, or the summary a compaction made (0: none). Not its answer:
   *  a compaction starts within milliseconds of the last one, too close to tell two processes' stamps apart. */
  calledAt: number;
  /** What it was asked: its first message, clipped (a restart's fresh session starts from it). */
  task: string;
};

/** What this process saw of the task: its notices, in order; null for a task it never saw start. */
export type TaskView = { status: "running" | "interim" | "completed" | "failed" | "stopped"; at: number; reason?: string; /** Claude Code said in words that it finished, with nothing of its own running. */ final?: boolean; /** Its own background tasks (shells, monitors, agents) live now. */ children?: number } | null;

const clip = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);

/** One line of what a tool call is about: its command, path or pattern. */
function brief(name: string, input: any): string {
  const v = input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.query ?? input?.description ?? input?.url ?? "";
  return clip(typeof v === "string" ? v : "", 100);
}

/** The facts of a transcript read so far, and what the next line needs to know of the ones before it. */
type Reading = {
  f: TranscriptFacts;
  open: Map<string, { name: string; at: number; brief: string }>;
  reply: { id: string; began: number };
  last: "model" | "tool" | "other";
  /** Request lines seen; answers seen; the newest entry is one the model answers. */
  requests: boolean;
  answers: boolean;
  asked: boolean;
};
const unread = (): Reading => ({
  f: { startedAt: 0, lastAt: 0, toolCalls: 0, lastTool: null, pending: null, files: [], lastSaid: "", endedClean: false, inferring: false, calledAt: 0, task: "" },
  open: new Map(), reply: { id: "", began: 0 }, last: "other", requests: false, answers: false, asked: false,
});

/** Take one more line in. Never throws: a torn line (the file is being written) is skipped. */
function readLine(s: Reading, line: string): void {
  if (!line) return;
  const { f, open } = s;
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  const at = Date.parse(e?.timestamp ?? "") || 0;
  if (at) {
    if (!f.startedAt) f.startedAt = at;
    if (at > f.lastAt) f.lastAt = at;
  }
  const content = Array.isArray(e?.message?.content) ? e.message.content : [];
  if (e?.type === "api-request") f.inferring = s.requests = true;
  else if (e?.type === "assistant" || e?.type === "user") (f.inferring = false), (s.asked = e.type === "user");
  if (e?.type === "assistant") s.answers = true;
  if (at > f.calledAt && (e?.type === "api-request" || e?.subtype === "compact_boundary")) f.calledAt = at;
  if (e?.type === "assistant") {
    let called = false;
    const id = String(e.message?.id ?? "");
    if (!id || id !== s.reply.id) s.reply = { id, began: at };
    for (const b of content) {
      if (b?.type === "tool_use") {
        called = true;
        f.toolCalls += 1;
        const t = { name: String(b.name ?? ""), at, brief: brief(String(b.name ?? ""), b.input), began: s.reply.began };
        f.lastTool = t;
        open.set(String(b.id ?? ""), t);
        const p = b.input?.file_path ?? b.input?.notebook_path;
        if (/^(Write|Edit|NotebookEdit)$/.test(t.name) && typeof p === "string") f.files = [...f.files.filter((x) => x !== p), p];
      } else if (b?.type === "text" && String(b.text ?? "").trim()) f.lastSaid = clip(String(b.text), 400);
    }
    s.last = !called && e.message?.stop_reason === "end_turn" ? "model" : "other";
  } else if (e?.type === "user") {
    if (!f.task) {
      const c = e?.message?.content;
      const t = typeof c === "string" ? c : content.map((b: any) => (b?.type === "text" ? String(b.text ?? "") : "")).join("\n");
      if (t.trim()) f.task = t.trim().slice(0, 2500);
    }
    let answered = false;
    for (const b of content) if (b?.type === "tool_result") (answered = true), open.delete(String(b.tool_use_id ?? ""));
    s.last = answered ? "tool" : "other";
  }
}

/** The facts as of the lines read (`s` is left as it is: more lines may follow). */
function factsOf(s: Reading, mtimeMs: number): TranscriptFacts {
  const f = { ...s.f, files: [...s.f.files] };
  if (!f.lastAt) f.lastAt = mtimeMs;
  if (!f.startedAt) f.startedAt = f.lastAt;
  // A file touched after its last entry (a write the entry has not caught up with) counts as activity.
  if (mtimeMs > f.lastAt) f.lastAt = mtimeMs;
  f.pending = [...s.open.values()].pop() ?? null;
  f.endedClean = s.last === "model" && !f.pending;
  if (s.answers && !s.requests) f.inferring = s.asked && !f.pending;
  return f;
}

/** Facts from a transcript's text. */
export function transcriptFacts(raw: string, mtimeMs: number): TranscriptFacts {
  const s = unread();
  for (const line of raw.split("\n")) readLine(s, line);
  return factsOf(s, mtimeMs);
}

/** A transcript as far as it was read: `at` is the end of its last whole line, `seam` the bytes just before it, `now` the
 *  reading with the unfinished last line taken in (as the whole text would have it). */
type Kept = { id: string; stamp: string; at: number; seam: Buffer; whole: Reading; now: Reading };
const kept = new Map<string, Kept>();
const KEPT_MAX = 500;
const SEAM = 1024;

function bytes(file: string, from: number, to: number): Buffer {
  const b = Buffer.alloc(Math.max(0, to - from));
  const fd = openSync(file, "r");
  try {
    let n = 0;
    for (let got = 1; got && n < b.length; n += got) got = readSync(fd, b, n, b.length - n, from + n);
    return b.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/**
 * transcriptFacts of a file, reading only what was added since the last time: a transcript is only ever appended to, runs
 * to tens of MB, and is asked for every 15 s per worker (watchWorkers) and whole chats at a time (box:jobs); reading it
 * all held the server up for 0.1 to 9 s. Another file in its place, a shorter one, or other bytes before where it
 * stopped: read from the start. Throws when the file is gone, as reading it does.
 */
export function fileFacts(file: string): TranscriptFacts {
  for (let tries = 0; ; tries++) {
    try {
      const st = statSync(file);
      const id = `${st.dev}:${st.ino}:${st.birthtimeMs}`, stamp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      let k = kept.get(file);
      if (k?.id !== id || k.stamp !== stamp) {
        const on = k?.id === id && st.size >= k.at && bytes(file, k.at - k.seam.length, k.at).equals(k.seam) ? k : null;
        const whole = on?.whole ?? unread();
        let at = on?.at ?? 0;
        kept.delete(file); // (a read that fails half way leaves nothing behind)
        for (const l of lines(file, at, st.size, MAX_NATIVE_RECORD_BYTES)) {
          readLine(whole, l.text);
          at = l.end;
        }
        const rest = bytes(file, at, st.size).toString("utf8");
        let now = whole;
        if (rest) readLine((now = { ...whole, f: { ...whole.f }, open: new Map(whole.open) }), rest);
        k = { id, stamp, at, seam: bytes(file, Math.max(0, at - SEAM), at), whole, now };
      }
      const after = statSync(file);
      // Swapped for another file while it was read: once more, from the start.
      if (`${after.dev}:${after.ino}:${after.birthtimeMs}` !== id && tries < 3) continue;
      kept.delete(file);
      kept.set(file, k); // the newest asked for is last
      if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value!);
      return factsOf(k.now, after.mtimeMs);
    } catch (e) {
      kept.delete(file);
      throw e;
    }
  }
}

/**
 * The state, from the evidence. Order matters:
 *  - a failed notice is a failure;
 *  - a transcript that ends in a finished reply means finished, whatever a stop notice said (it can only have
 *    stopped after reporting), unless the notice is interim (it reported to its parent and waits on its own children);
 *  - a worker this process never saw start, with an unfinished transcript, belongs to a process that is gone: interrupted.
 */
export function deriveState(f: TranscriptFacts, task: TaskView, now: number, idleMs = IDLE_MS): WorkerState {
  if (task?.status === "failed") return "failed";
  if (task?.status === "interim") return !task.children && now - f.lastAt >= idleMs ? "idle" : "waiting-background";
  if (f.endedClean || task?.status === "completed") return "finished";
  if (task?.status === "stopped") return task.reason === "worker_restart" ? "interrupted" : "stopped";
  const quiet = now - f.lastAt;
  if (!task) return quiet >= ORPHAN_MS ? "interrupted" : "running";
  if (quiet >= idleMs) return "idle";
  return f.pending ? "waiting-tool" : "running";
}

/** A worker that stopped, was refused or went quiet is said to its chat after this long (report 37, lever 4). */
export const STALL_MS = 60_000;
/** A foreground tool call runs at most 10 min (Bash's own cap): one open past this is stuck. */
export const STUCK_TOOL_MS = 11 * 60_000;
/** The same in a chat read aloud: he hears nothing of it, so he is told after two minutes (Bash's own time for a command that asks for none). */
export const SLOW_MS = 2 * 60_000;
/** One model call open this long (5 of 3,925 calls passed 60 s, report 37) is hung. */
export const STUCK_CALL_MS = 5 * 60_000;

/**
 * Whether a model call of the worker is open: a request its transcript shows unanswered, or the summary of its own
 * context. That call (40 to 80 s) is in no transcript until it ends: Claude Code says it starts (the PreCompact hook,
 * `compacting`), and the next call written is its end, made or failed. Every "done nothing" alarm to 12-23 was one.
 */
export function modelCallOpen(f: TranscriptFacts, compacting?: number): boolean {
  return f.inferring || (compacting ?? 0) > f.calledAt;
}

/** What is wrong with a worker: `why` for the agent, with its evidence; `shown` the line Carl reads, which never has a
 *  tool, a command or a path in it. */
export type Stall = { why: string; shown: string };

/**
 * Why a worker is dead while its chat thinks it is at work, or null. From what this process saw of it (its latest
 * notice, how many of its own background tasks are live, a call vault-chat refused it) and its transcript:
 *  - it stopped to wait on its own background work (an interim notice), that work has ended, and it did not go on;
 *  - it stopped after vault-chat refused one of its calls (11-26, tilecomposer: blocked by the live-call hook, it
 *    stopped with "I didn't finish this" and sat 82 min). One that made another call after the refusal went on past
 *    it (99 of the 102 turns that ended within 5 min of one, to 12-25): its end is its own;
 *  - it is at work, but nothing has moved: no tool call and no model call open for a minute, a tool call open past
 *    Bash's own 10-minute cap, or one model call open for 5 minutes.
 */
export function stall(
  w: { view: NonNullable<TaskView>; children: number; compacting?: number; refused?: { at: number; why: string } | null },
  f: TranscriptFacts,
  now: number,
  aloud = false,
): Stall | null {
  const quiet = now - f.lastAt;
  if (quiet < STALL_MS) return null;
  const min = `${Math.round(quiet / 60_000)} min`;
  const calling = modelCallOpen(f, w.compacting);
  const busy = !!f.pending || calling;
  const st = w.view.status;
  if (st === "failed" || st === "stopped") return null;
  if (st === "completed") {
    // Its final report went to the chat; only a stop right after a refusal is a block the chat may not see as one.
    if (!w.refused || (f.lastTool?.began ?? 0) > w.refused.at || w.refused.at < f.lastAt - 5 * 60_000 || busy) return null;
    return { why: `stopped after vault-chat refused one of its calls (${w.refused.why.replace(/\s+/g, " ").slice(0, 200)}), so it is likely blocked, not done`, shown: `stopped ${min} ago and may be blocked` };
  }
  if (st === "interim" && !busy) {
    if (w.children > 0) return null;
    return { why: `stopped to wait on its own background work, and that work has ended without it going on (a wait or monitor that died?)`, shown: `stopped ${min} ago before it was done` };
  }
  const step = `has been on one step for ${min}`;
  if (aloud && busy && quiet >= SLOW_MS) return { why: `${step}${f.pending ? ` (${f.pending.name} ${f.pending.brief})` : ""}`, shown: step };
  if (f.pending) return quiet >= STUCK_TOOL_MS ? { why: `has been stuck on one tool call (${f.pending.name} ${f.pending.brief}) for ${min}`, shown: step } : null;
  if (calling) return quiet >= STUCK_CALL_MS ? { why: `has been stuck on one model call for ${min}`, shown: step } : null;
  if (f.endedClean) return null; // its report is on the way (the notice follows the stop)
  return { why: `has done nothing for ${min}: no tool call or model call open, and no report`, shown: `has been quiet for ${min}` };
}
export const stallOf = (...a: Parameters<typeof stall>): string | null => stall(...a)?.why ?? null;

export type WorkerRow = { id: string; title: string; state: WorkerState; facts: TranscriptFacts; note?: string };

const age = (ms: number) => (ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

/** The state in words, with its evidence. */
export function stateText(r: WorkerRow, now: number): string {
  const f = r.facts;
  const quiet = age(now - f.lastAt);
  switch (r.state) {
    case "running":
      return `running (last activity ${quiet} ago${f.lastTool ? `, last tool ${f.lastTool.name}` : ", thinking"})`;
    case "waiting-tool":
      return `waiting on tool ${f.pending?.name ?? "?"} for ${age(now - (f.pending?.at || f.lastAt))}`;
    case "waiting-background":
      return `waiting on its own background work (an interim notice, not finished; quiet ${quiet})`;
    case "idle":
      return `IDLE for ${quiet}${f.pending ? ` (stuck on tool ${f.pending.name})` : ""}: stalled or waiting on something that never came`;
    case "finished":
      return `finished ${quiet} ago${r.note ? ` (${r.note})` : ""}`;
    case "failed":
      return `FAILED ${quiet} ago`;
    case "stopped":
      return `stopped ${quiet} ago`;
    case "interrupted":
      return `INTERRUPTED (its process is gone, e.g. a server restart; quiet ${quiet}; its transcript does not end in a report)`;
  }
}

const open = (s: WorkerState) => s !== "finished" && s !== "failed" && s !== "stopped";

/** JobList's lines: one per worker, newest first. */
export function formatWorkers(rows: WorkerRow[], now: number): string {
  return [...rows]
    .sort((a, b) => b.facts.lastAt - a.facts.lastAt)
    .map((r) => {
      const f = r.facts;
      const bits = [`${f.toolCalls} tool call(s)`, `started ${age(now - f.startedAt)} ago`, f.lastTool ? `last: ${f.lastTool.name} ${f.lastTool.brief} (${age(now - f.lastTool.at)} ago)` : ""].filter(Boolean);
      const resume = r.state === "interrupted" || r.state === "idle" ? `\n    resume: SendMessage {to: "${r.id}", message: "Continue where you stopped."}` : "";
      return `- ${r.id} "${r.title}": ${stateText(r, now)}; ${bits.join("; ")}${resume}`;
    })
    .join("\n");
}

/** JobStatus for one worker: the progress line on demand, without waiting for it to finish. */
export function formatWorker(r: WorkerRow, now: number): string {
  const f = r.facts;
  const lines = [
    `Agent worker ${r.id} ("${r.title}"): ${stateText(r, now)}.`,
    `Started ${age(now - f.startedAt)} ago; ${f.toolCalls} tool call(s); last activity ${age(now - f.lastAt)} ago.`,
    f.lastTool ? `Last tool call: ${f.lastTool.name} ${f.lastTool.brief} (${age(now - f.lastTool.at)} ago).` : "",
    f.files.length ? `Files written: ${f.files.slice(-8).join(", ")}.` : "",
    f.lastSaid ? `Its latest words: ${f.lastSaid}` : "",
    r.state === "interrupted" || r.state === "idle" ? `To resume it: SendMessage {to: "${r.id}", message: "Continue where you stopped."} (it keeps its context).` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

/** A session's own directories, in any project folder of the config dir. */
export function sessionDirs(configDir: string, sessionId: string): string[] {
  const root = join(configDir, "projects");
  if (!sessionId || !existsSync(root)) return [];
  try {
    return readdirSync(root).map((p) => join(root, p, sessionId)).filter((d) => existsSync(d));
  } catch {
    return [];
  }
}

/** Claude Code still has this session's transcript (without it, resuming the session fails). */
export function sessionKept(configDir: string, sessionId: string): boolean {
  const root = join(configDir, "projects");
  try {
    return readdirSync(root).some((p) => existsSync(join(root, p, `${sessionId}.jsonl`)));
  } catch {
    return false;
  }
}

/** The subagents/ directories of a session, in any project folder of the config dir (the folder name encodes a cwd). */
export function subagentDirs(configDir: string, sessionId: string): string[] {
  const root = join(configDir, "projects");
  if (!sessionId || !existsSync(root)) return [];
  try {
    return readdirSync(root).map((p) => join(root, p, sessionId, "subagents")).filter((d) => existsSync(d));
  } catch {
    return [];
  }
}

/** Every worker transcript of a session as rows. `task(id)`: what this process saw of that task. */
export function readWorkers(configDir: string, sessionId: string, task: (id: string) => TaskView, now = Date.now()): WorkerRow[] {
  const rows: WorkerRow[] = [];
  for (const dir of subagentDirs(configDir, sessionId)) {
    for (const name of readdirSync(dir)) {
      const m = /^agent-(.+)\.jsonl$/.exec(name);
      if (!m) continue;
      const file = join(dir, name);
      try {
        const facts = fileFacts(file);
        let title = "";
        try {
          title = String(JSON.parse(readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8")).description ?? "");
        } catch {
          /* no meta */
        }
        const t = task(m[1]!);
        const state = deriveState(facts, t, now);
        const note = state === "finished" && t?.status === "stopped" ? `marked stopped${t.reason === "worker_restart" ? " by a restart" : ""}, but its transcript ends in a finished report` : undefined;
        rows.push({ id: m[1]!, title: title || m[1]!, state, facts, ...(note ? { note } : {}) });
      } catch {
        /* a file that vanished or tore: skip it */
      }
    }
  }
  return rows;
}

/** The rows JobList shows by default: everything not over, and what finished in the last few hours. */
export function recentRows(rows: WorkerRow[], now: number, all = false): WorkerRow[] {
  return rows.filter((r) => all || open(r.state) || now - r.facts.lastAt < 3 * 3_600_000).sort((a, b) => b.facts.lastAt - a.facts.lastAt).slice(0, 40);
}

export const workerIsOpen = open;
