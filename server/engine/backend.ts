// The engine's contract with an agent runtime. engine.ts knows only this file;
// pi is one implementation of it (pi/backend.ts), Claude Code will be another
// (claude/). Everything here is neutral: no pi process, session file or
// extension appears in a type, even where a comment still names pi as the
// runtime that happens to produce it today.
//
// The names are the ones the engine already used, so an implementation is free
// to mean something else by a "thread" (a pi session; a Claude Code session) as
// long as it answers for the ids it hands out.
import type { ThreadTokenUsage } from "./context";
import type { UserRequest } from "./piFeed";
import type { TurnLine } from "./turnLog";
import type { ProcessServices } from "../mcp/runtime";
import type { BoundTools } from "../mcp/tools";

// ---- what the engine (./engine.ts) sees: neutral events and the two handlers it answers
/** `readOnly`: the tool changes nothing (Ctrl+K side threads get every such tool: pi/side.ts). */
/**
 * How hard a chat thinks. A runtime that has no such control ignores it; Claude
 * Code takes it as a start option (claude/session.ts).
 */
export type Effort = "low" | "medium" | "high" | "max";

/** One model a chat can run on, as a client shows it: a real name, never an id. */
export type ModelChoice = { id: string; name: string; efforts: Effort[] };

export type ToolSpec = { type: "function"; name: string; description: string; inputSchema: Record<string, unknown>; readOnly?: boolean };

/** What the runtime reports, in neutral terms. Every event names the thread it
 * belongs to; subagent threads report under their own ids (the engine maps
 * them to the parent conversation from the `subagents` event). */
export type BackendEvent =
  | { kind: "turnStarted"; threadId: string; turnId: string }
  /** One live session event in pi's shape, as the feed and all three clients read it
   * (the engine maps it into the log, 1:1: ../piMap.ts). A backend that is not pi
   * translates its own stream into this shape rather than changing the clients. */
  | { kind: "pi"; threadId: string; ev: any }
  /** The context size of the last model call, and the model's window. */
  | { kind: "usage"; threadId: string; usage: ThreadTokenUsage }
  /** The parent spawned/messaged subagents. */
  | { kind: "subagents"; threadId: string; itemId: string; children: string[]; op: string; prompt?: string; model?: string | null; done: boolean; ok: boolean }
  | { kind: "subagentStatus"; threadId: string; child: string; status: string; path?: string; patch?: Record<string, unknown> }
  | { kind: "turnCompleted"; threadId: string; turnId: string | null; status: "completed" | "interrupted" | "failed" | string; error: string | null; /** It failed on Carl's usage limit (claude/translate.ts): held for the reset, not an error. */ limited?: boolean; /** It failed on something passing (overloaded, 5xx, a dropped connection) after the runtime's own retries: the engine tries it again later by itself. */ transient?: boolean }
  /** One thread's runtime died mid-turn while the rest of the runtime is fine (pi: one process per thread).
   * The engine marks that turn cut and resumes it, as it does for all turns on "down". */
  | { kind: "threadLost"; threadId: string }
  /** A thread's runtime ended (a crash, a kill) while background work of its own ran: that work is gone with it.
   * The engine has the conversation take it up again (engine.ts recordCutWork). */
  | { kind: "workCut"; threadId: string; work: CutWork }
  /** A worker of this thread stopped, was refused or went quiet and its chat does not know (claude/workers.ts stallOf):
   *  the engine wakes the conversation so it resumes it. */
  | { kind: "workerStalled"; threadId: string; worker: { id: string; title: string }; why: string; /** the line Carl reads */ shown: string; /** It may still be at work: the chat is read aloud, and he has heard nothing of it. */ slow?: true }
  /** This thread (or its worker `agentId`) queued a ship request: the engine waits for `result` (a durable ship wake)
   *  and wakes the conversation when it lands, so no one sits in a wait loop. */
  | { kind: "shipSubmitted"; threadId: string; name: string; request?: string; mockup?: boolean; result: string; since: number; agentId?: string; title?: string }
  /** The kernel ended one of this thread's commands, its memory limit reached (claude/relay.ts): a line for the chat. */
  | { kind: "commandEnded"; threadId: string }
  /**
   * The API refused this box's sign-in. Raised the moment it is known — which is
   * on the runtime's first RETRY, because a runtime retries a 401 (measured: 8
   * requests in 90 seconds, and it would have gone on). The engine says so once
   * and stops the turn; nothing is retried on a credential that is being
   * refused.
   */
  | { kind: "signInRefused"; threadId: string; error: string | null };

/** Background work a thread's runtime took with it when it ended: Agent-tool workers (resumable from their
 *  transcripts, SendMessage), background shell commands, monitors and the host's own background workers (not resumable). */
export type CutWork = { workers: { id: string; title: string }[]; commands: { id: string; title: string }[] };

/** resumeThread throws this when the thread belongs to another runtime (or is gone): the engine starts a fresh one. */
export class ThreadUnknownError extends Error {
  readonly threadUnknown = true;
}

/** A host tool's answer: its text, and images it attaches (pi image blocks: base64 + mime). */
/**
 * The tools a side thread may use and still be "read only": a Ctrl+K lookup
 * answers from the vault without changing it. (pi's, originally; the names are
 * the contract both engines' side runners speak.)
 */
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

export type ToolAnswer = { ok: boolean; text: string; images?: { data: string; mimeType: string }[]; resources?: { uri: string; mimeType: string; blob: string }[] };
/** A piece of work the host started that has now finished, named so a bounded
 *  continuation can tell its own completion from any other event. */
export type NativeCompletion = { kind: "job" | "delegate" | "wake"; id: string };
export type Interaction = Readonly<{ request: string; device: "laptop" | "phone" | null }>;
// The existing host-owned worker scope captures its originating interaction too.
// No second queue/presence registry: the source is the delivered native feed entry.
export type NotifyScope = Readonly<{
  workId: string; byCarl: boolean; interaction?: Interaction;
}>;
export type ToolCallHandler = (threadId: string, name: string, args: any, signal?: AbortSignal, notifyScope?: NotifyScope | null) => Promise<ToolAnswer>;
/** The "you" layer for a session (pi's extension asks in before_agent_start; another backend asks
 * wherever it builds a prompt): what Carl did since `since` (that session's last layer). A
 * conversation's thread names itself by `threadId`; a Ctrl+K side thread by the
 * conversation it was forked from (`convId`, or none). */
export type YouHandler = (q: { threadId?: string; convId?: string | null; since: number | null }) => Promise<{ text: string; until: number }>;
/** A read-only vault-chat tool called from a Ctrl+K side thread, as of the conversation it was opened from (or none). */
export type SideToolHandler = (convId: string | null, name: string, args: any, signal?: AbortSignal, from?: SideFrom) => Promise<ToolAnswer>;
/** Ctrl+K: where he asked from, in words, and the pictures he sent (data: URLs): a chat it starts is told them. */
export type SideFrom = { about: string; images: string[] };
/** Host policy identifiers, not persisted schema snapshots. */
export type HostLoadout = "conversation" | "readOnly" | "voiceRead" | "voiceAct";
export type Handlers = {
  /** `threadId`: the session asking, so a conversation's own catalog (a box plugin draft it tries) can differ. */
  toolCatalog: (loadout: HostLoadout, threadId?: string) => Promise<ToolSpec[]>;
  toolCall: ToolCallHandler;
  /** Host-only snapshot of the original ask at worker creation, never tool arguments. */
  notifyScope?: (threadId: string) => NotifyScope | null;
  /** Source-owner workspace allocation, before a native child is spawned. */
  workerCwd?: (threadId: string, cwd?: string) => Promise<string>;
  you?: YouHandler;
  /** A bounded continuation is waiting on this completion: true if it is the one it was waiting for. */
  continuationWait?: (threadId: string, event: NativeCompletion) => Promise<boolean>;
  sideTool?: SideToolHandler;
  /** Ctrl+K drew a picture (server/engine/noteImage.ts): the screens showing the vault get it at once. */
  wrote?: (paths: string[]) => void;
  /** Enforced private service, never an agent-callable MCP tool. */
  fileWrite?: (threadId: string) => Promise<boolean>;
  /** The thread's chat is on a voice call, or read aloud; null: no telling. */
  speaking?: (threadId: string) => boolean | null;
  /** This thread's chat is read aloud now (server/speakAloud.ts): its agent talks, workers do the work. */
  readAloud?: (threadId: string) => boolean;
  /** Read aloud, and he is about to hear nothing: what its agent is told between two steps; else null. */
  quietSoon?: (threadId: string) => string | null;
  /** What waits to be told with his next message (he cut in): a turn he did not start is told it too. */
  untold?: (threadId: string) => Promise<string>;
  /** A worker (a parent thread's child) wrote a file: its write/edit input (the screens showing it refresh). */
  childWrote?: (parentThreadId: string, input: Record<string, unknown>) => void;
  /**
   * The host context a thread should be given again because its session was
   * just summarised and the summary may not have kept it (the rules, memory,
   * the project's own notes). A backend whose runtime can inject context into
   * the compacted session asks for it there and then, so the turn in flight
   * keeps its footing instead of waiting for the next prompt.
   */
  afterCompact?: (threadId: string) => Promise<string>;
  /**
   * A thread goes on in a new session because its own is gone: what that session must be told in front of its first
   * message (the host context, and the conversation so far).
   */
  earlier?: (threadId: string) => Promise<string>;
};

// ---- side threads (Ctrl+K) and one-shots: /api/v1/side, answered off the conversation
export type SideStart = {
  /** What it is (the log line). */
  kind: string;
  /** Continue this side thread (a popover's next request). */
  side?: string | null;
  /** Fork the conversation's session, named the way its own backend names sessions. */
  fork?: string | null;
  /** That conversation as text, for a session too long to fork (sidePast.ts). Left out: always forked. */
  past?: string;
  /** The agent's instructions file; ignored with `system`. */
  instr?: string;
  /** A system prompt of its own, for a one-shot. */
  system?: string;
  cwd: string;
  model: string;
  /** How hard it thinks (left out: the model's own default). */
  effort?: Effort;
  /** The backend's own built-in tools allowed; [] (and no hostTools) = no tools at all. */
  tools: string[];
  /** vault-chat tools the backend offers it: Ctrl+K get the read-only ones. */
  hostTools?: ToolSpec[];
  /** Host-selected policy; refinements cannot change an existing session's authority. */
  hostLoadout?: Exclude<HostLoadout, "conversation">;
  /** Nothing is persisted (one-shots). */
  ephemeral?: boolean;
  thinking?: string;
  /** Where the session goes (persisted side threads). */
  sessionDir: string;
  /** Ctrl+K: the "you" layer before each request, as of this conversation (null: none open). One-shots: off. */
  you?: { convId: string | null } | null;
  /** Host-captured viewer binding, recorded once in the side session. */
  context?: string;
  text: string;
  /** Ctrl+K: the open file and Carl's selection in it (offsets), for ProposeEdit to resolve against. */
  doc?: { text: string; from: number; to: number; ask?: string; mine?: { from: number; to: number }[]; root?: string; path?: string; rel?: string };
  /** Ctrl+K: the other files open in the viewer that it may change. */
  /** Ctrl+K: the vault his files are in (a file he names and has not open is looked up there). */
  root?: string;
  open?: { text: string; from: number; to: number; root?: string; path?: string; rel?: string; whole?: boolean; mine?: { from: number; to: number }[] }[];
  /** Ctrl+K: where he asked from (file, place, selection), for a chat it hands his words to. */
  about?: string;
  /** data: URLs. */
  images?: string[];
  /** The box's turn log (turnLog.ts): one line per request of this side thread, mode "side". Kept for its next requests. */
  log?: SideLog;
};

/** `act`: the side thread has write tools; `allowed`: the backend built-ins it was given (its line shows both). */
export type SideLog = { vault: string; conv: string | null; via: string; version: string; act?: boolean; allowed?: string[]; write: (line: TurnLine) => void };

/** An edit the agent proposed with ProposeEdit (Ctrl+K): the open file's selection (or the cursor) becomes `newText` when Carl accepts. */
export type EditProposal = {
  /** The open file it changes, when that is not the one he asked from (its path in the vault). */
  file?: string;
  newText: string;
  /** Something he must know and cannot see in the edit. */
  tell?: string;
  /** His words that ask for more than he selected (src/plugins/ask/review.ts fitScope). */
  wider?: string;
  kind?: "replace" | "insert" | "delete";
  /** The range of the open file it replaces (offsets in the file as the popover opened it); from === to: an insertion. */
  from?: number;
  to?: number;
  /** The text now in that range (shown struck). */
  removed?: string;
};

export type SideState = { id: string; text: string; v: number; done: boolean; error: string | null; file: string | null; proposals?: EditProposal[]; /** The last picture of the proposals, as far as it is drawn: what `link` in them shows until its file is there. */ drawing?: { link: string; svg: string; file?: string }; /** It did something in the app he can see (opened, closed, changed); "chat": it was handed to a new chat; "full": the file he asked for has no free spot, the box asks him which tile makes way. */ acted?: "app" | "shown" | "chat" | "full"; /** He asked to change this file (its path in the vault), and it is not open. */ closed?: string; /** The tool call it is on now (none: it thinks or writes). */ doing?: { name: string; input?: unknown } };

/** The side-thread runs of one backend, as /api/v1/side drives them. */
export type SideRunner = {
  start(o: SideStart): Promise<SideState>;
  /** Get ready for `start` with the same request, its words not known yet. */
  warm?(o: SideStart): void;
  poll(id: string, after: number, waitMs: number): Promise<SideState | null>;
  wait(id: string): Promise<SideState>;
  stop(id: string): Promise<boolean>;
  forget(id: string): void;
  health(): Record<string, unknown>;
};

// ---- background work started inside a turn (today pi's own children; later Claude Code's subagents)
/** A child the parent stopped waiting for: it reports on its own when it finishes. */
export type Detached = { id: string; title: string; result: Promise<Record<string, unknown>> };

/** A running child as the agent's JobList / JobStatus read it. */
export type LiveChild = { id: string; parent: string; title: string; activity: string; steps: number; said: string; startedAt: number; background: boolean };

/**
 * One agent runtime, as the engine drives it. `threadId` is the backend's own
 * id for a conversation's session; the engine stores it on the conversation and
 * hands it back, and never looks inside it.
 *
 * Implementations: pi/backend.ts (PiBackend), claude/ (ClaudeCodeBackend).
 */
export type EngineBackend = {
  /** Which runtime this is ("pi", "claude"): health, logs and the engine's own error text. */
  readonly name: string;
  /**
   * This thread's runtime is given the vault's memory by its own means (Claude
   * Code imports it in the session's CLAUDE.md and asks for changes through a
   * hook), so the turn's context must NOT repeat it. Absent, or false: memory
   * rides in front of the turn, as pi's does.
   */
  carriesMemory?(threadId: string): boolean;

  // -- lifecycle
  /** Every BackendEvent for every thread. */
  on(event: "event", fn: (e: BackendEvent) => void): unknown;
  /** The runtime came up (the engine resumes the turns that were cut) or went down. */
  on(event: "up" | "down", fn: () => void): unknown;
  /** The engine answers tool calls, questions and the "you" layer through these. Called once, before start(). */
  setHandlers(h: Handlers): void;
  /** Begin running (after setHandlers). */
  /** Bring the runtime up, once its handlers are wired. A backend with nothing
   *  to start (a test's stand-in) may leave it out. */
  start?(): void;
  /** Resolve true once the runtime can take a turn, false if it could not within `ms`. */
  ready(ms?: number): Promise<boolean>;
  /**
   * Why no turn can start at all, or null when one can.
   *
   * Unlike `ready`, this is not about warming up: nothing will change until a
   * person does something (signs in). The engine asks before it starts a turn,
   * so a scheduled wake waits quietly instead of failing every time it fires.
   */
  cannotRun?(): string | null;
  /** A new sign-in arrived: forget what the API said about the last one. */
  tokenChanged?(): void;
  /** One tiny real call to find out whether the sign-in actually works. */
  checkToken?(): Promise<{ ok: boolean | null; error: string | null }>;
  health(): Record<string, unknown>;
  /** Background workers started and not finished (health's busy.workers: the updater waits for 0). */
  liveWorkers?(): number;
  /** The server is going down (an update's hand-over, a stop): the background work each thread has running now,
   *  taken once (a later end of that runtime reports nothing more), for the next server to take up. */
  takeCutWork?(): { threadId: string; work: CutWork }[];
  /** A hand-over keeps this runtime's sessions running for the next server (claude/relay.ts). */
  keepsWork?(): boolean;
  /** Hand-over, phase one: stop the sessions' output and say whether nothing runs (`force`: go ahead regardless). */
  prepareHandOver?(force?: boolean): Promise<boolean>;
  /** Phase two: let go of the idle sessions for the next server. The number handed over. */
  commitHandOver?(): Promise<number>;
  /** Called off: every session goes on here. */
  cancelHandOver?(): void;
  /** Going down: end the sessions not handed over (they no longer die with the server's own processes). */
  endSessions?(): void;
  /** Threads whose sessions this server took over from the last one (the engine maps them to their chats). */
  attachedThreads?(): string[];
  /** A ship result landed for this worker: "busy" (mid-run: ask later), "saw" (it already has it) or null (stopped
   *  without it: its chat resumes it). */
  shipWaiter?(threadId: string, agentId: string, needle: string, since: number): "busy" | "saw" | null;

  // -- threads
  /** Open a session for a conversation and return the engine's handle on it (`ref`: where its transcript lives).
   * `conv` is the conversation it is for: the one call that names no thread yet, so a router of
   * several engines can read the conversation's own choice here (server/engine/router.ts). */
  startThread(o: { cwd: string; model: string; effort?: Effort; instructions: string; tools: ToolSpec[]; subagents: boolean; conv?: string }): Promise<{ threadId: string; ref?: string }>;
  /** Take a known thread back in hand. Throws ThreadUnknownError when it is gone or belongs elsewhere. */
  resumeThread(threadId: string, o: { model: string; effort?: Effort; subagents: boolean; cwd?: string }): Promise<void>;
  /** The thread's own instructions changed (its chat moved to another place): kept for its next session start. A
   *  session that is idle with no workers restarts now; one mid-turn or with workers is never cut for it. */
  retell?(threadId: string, instructions: string): void;
  /** The models it offers a chat, by their real names (the composer's picker). */
  models?(): ModelChoice[];
  /** This runtime holds that thread right now (it can be noted into, forgotten, interrupted). */
  holds(threadId: string): boolean;
  /** Carl's messages (their client ids) handed to the thread and not consumed yet: they wait for its next turn. */
  undelivered?(threadId: string): string[];
  /** Drop the thread from this runtime without ending the conversation (the next turn takes it again). */
  forget(threadId: string): void;
  /** Which engine owns this thread, by name. A single backend is always itself;
  /** Where a thread's transcript, instructions and working folder are, or null (not this runtime's). */
  threadSource(threadId: string): { file: string; instr: string; cwd: string } | null;
  /** Write one of vault-chat's own lines (a notice) into the thread's transcript. False: it could not. */
  note(threadId: string, data: Record<string, unknown>): Promise<boolean>;
  /**
   * Summarise the thread now; `tokensBefore` and the summary when the runtime reports them. `error`: it
   * said it could not; `pending`: no word after the wait (it may still land: the divider comes when it does).
   */
  compact(threadId: string, customInstructions?: string): Promise<{ tokensBefore?: number; summary?: string; error?: string; pending?: boolean }>;

  // -- turns
  /** Start a turn. `turnId` is the engine's; a runtime that names turns itself returns its own. */
  startTurn(threadId: string, o: { texts: string[]; /** Host context the runtime stores as a hidden message, not Carl's input. */ context?: string; /** The host's own last line, below his words. */ last?: string; request?: UserRequest; completion?: NativeCompletion; images: string[]; model: string; turnId?: string; thinking?: string }): Promise<{ turnId: string | null }>;
  /** Fold input into the running turn (Carl kept talking). */
  steer(threadId: string, turnId: string, o: { texts: string[]; context?: string; request?: UserRequest; completion?: NativeCompletion; images: string[] }): Promise<void>;
  /** Queue input as its own next turn. */
  followUp(threadId: string, o: { texts: string[]; context?: string; request?: UserRequest; completion?: NativeCompletion; images?: string[] }): Promise<void>;
  /** Take back everything queued and not yet delivered, so the engine can re-send or drop it. */
  clearQueue(threadId: string): Promise<{ steering: string[]; followUp: string[] }>;
  /** Start the thread's session now, ahead of its next turn (optional: a runtime without it starts on the turn). */
  warm?(threadId: string): Promise<void>;
  /** Stop the running turn (it ends "interrupted"). */
  interrupt(threadId: string, turnId: string): Promise<void>;

  // -- files: the runtime's own path policy (realpath, deny rules, the voice write gate)
  /** Why `path` is refused for a tool reaching outside a thread's folder, or null (allowed). */
  externalPath(root: string, path: unknown, write?: boolean): Promise<string | null>;
  /** The same check for the runtime's in-process file tools, or null (allowed). */
  nativePath?(cwd: string, path: unknown): Promise<string | null>;
  /** vault-chat's policy-enforcing file tools, bound to one folder. */
  filesystem(cwd: string, allowed: string[], services: ProcessServices, root?: string): Promise<BoundTools>;

  // -- side threads and one-shots
  readonly side: SideRunner;
  /** Only what the engine reads: where side sessions and instruction files go. */
  readonly paths: { sessionsDir: string; instrDir: string };

  // -- background work inside a turn
  /** Start a background worker (its own session, run to one result) for a parent thread. */
  background(parentThreadId: string, a: Record<string, unknown>, onStarted?: (id: string) => void): Promise<Record<string, unknown>>;
  subagentControl(childId: string, op: "steer" | "stop", text?: string): Promise<{ ok: boolean; error?: string }>;
  /** The parent stopped waiting: its still-running children, which report when they finish. */
  detach(parentThreadId: string): Detached[];
  liveChild?(childId: string): LiveChild | null;
  /** A parent's running children, as its own JobList reads them. */
  liveChildren(parentThreadId: string): LiveChild[];
  endedChild?(childId: string): { state: string; endedAt: number } | null;
  /** The conversation's Agent-tool workers as their transcripts and notices say (running / waiting / idle / finished / interrupted ...). */
  workerReport?(parentThreadId: string, o?: { all?: boolean; now?: number }): import("./claude/workers").WorkerRow[];
  /** Where that conversation's Agent-tool workers write their transcripts (box:jobs watches them). */
  workerDirs?(parentThreadId: string): string[];

  /**
   * The engine is out of headroom on Carl's subscription until this moment, so
   * work the host would start on its own — a wake, a schedule — waits rather
   * than burning a rejected call. Null when there is headroom. A turn Carl asked
   * for is never held back here: he can see the answer and decide.
   */
  usageLimit?(): { resetsAt: number | null; kind: string | null } | null;

  // -- a bounded continuation the agent opted into, where the runtime has one
  /** Stop a thread's continuation without a turn to interrupt (Carl pressed stop while it was idle). */
  cancelContinuation?(threadId: string): Promise<boolean>;
};
