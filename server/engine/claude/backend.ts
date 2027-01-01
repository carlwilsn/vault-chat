// EngineBackend on Claude Code (the Claude Agent SDK). One warm session per
// conversation; the engine drives it exactly as it drives pi.
//
// A conversation's thread id is this backend's own (`cc-…`), minted at
// startThread, so the router can tell whose thread it is from the id alone
// after a restart. Claude Code's session id is kept beside it in box state and
// is what `resume` uses.
//
// The transcript is a pi-format session file in the feed's own sessions folder
// (server/convlog/log.ts: "pi-format session files for what no pi wrote"),
// written here from the translator's entries — so the feed, the three clients,
// The transcript search and the turn log are untouched.
//
// So a conversation has two records of itself, each authoritative for its own
// reader, and that is deliberate: Claude Code's session is what the model is
// given back on resume, and the pi-format file is what Carl's screens read.
// They are not copies of each other. The prompt the model gets carries the
// host's context above Carl's words, while the entry carries only his words,
// which is what the chat should show; and when Claude Code compacts its session
// the file still holds the whole conversation, so nothing Carl can scroll back
// to is lost.
//
// Not this phase: vault-chat's tools (phase 4 binds them as MCP per run, which
// is why `startTurn`'s tool list is not used here yet), side threads (phase 5)
// and the sign-in token (phase 6). Path policy is vault-chat's one policy,
// handed in rather than copied.
import { keepPdf } from "./pdfAnswer";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileFacts, modelCallOpen, readWorkers, recentRows, sessionDirs, sessionKept, stall, subagentDirs, transcriptFacts, type WorkerRow } from "./workers";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  ThreadUnknownError,
  type BackendEvent,
  type CutWork,
  type Detached,
  type Effort,
  type EngineBackend,
  type Handlers,
  type LiveChild,
  type ModelChoice,
  type NotifyScope,
  type ToolSpec,
} from "../backend";
import { EFFORTS, FALLBACK_MODELS, isEffort, modelName, pickerModels } from "./models";
import type { UserRequest } from "../piFeed";
import { writeAtomic } from "../../atomic";
import { appendEntries, newSessionFile, readEntries } from "../../convlog/piSession";
import { McpRuntime, type ProcessBootstrap, type ProcessServices } from "../../mcp/runtime";
import { CLAUDE_BUILTINS_OFF, askModels, ClaudeSession, type SessionSend } from "./session";
import { authRefused, loginChangedAt, loginLost, SIGN_IN_AGAIN } from "./auth";
import { ruleOnToolUse, onCallStep, laptopByVoice, talkOnly, externalPath as rulePath } from "./filePolicy";
import { ClaudeSideRuns } from "./side";
import { sessionFile, sessionTokens } from "../sidePast";
import { memoryUpdate, writeClaudeMd, type MemoryMark } from "./memory";
import { ClaudeTranslator, type Emit, type TranslatorSnapshot } from "./translate";
import type { EndedCommand, RelayHost } from "./relay";
import { previewBeside } from "../../previewBeside";
import { checkedBeside, wroteFiles } from "../../checksBeside";
import { notePlanLimit, refreshPlanUsage } from "../../planUsage";
import { sandboxedCli, type ClaudeInstall } from "./install";
import { keepChats } from "./cliEnv";
import type { ClaudePaths } from "./paths";

/** vault-chat's one path policy (pi's extension owns it today; phase 4 moves it behind MCP). */
export type PathPolicy = Pick<EngineBackend, "externalPath" | "filesystem"> & Partial<Pick<EngineBackend, "nativePath">>;

/** Claude Code's own file tools, the ones vault-chat's policy can rule on. */
export const OWN_FILE_TOOLS: readonly string[] = ["Read", "Write", "Edit", "Glob", "Grep"];

/**
 * Claude Code's own tools that are on besides those, with no policy of
 * vault-chat's to apply: searching the web. vault-chat had its own WebSearch
 * and it went with the OpenRouter key it needed — the runtime's own does the
 * same job on Carl's subscription. WebFetch stays vault-chat's, because its
 * guard against private addresses is a policy and not a convenience.
 */
export const OWN_WEB_TOOLS: readonly string[] = ["WebSearch"];

/**
 * Carl: "there should be no bounds on the agent, dangerously-bypass-permissions
 * style". So every Claude Code tool is on, and nothing asks permission
 * (session.ts runs bypassPermissions). Off are only the tools that cannot work
 * in a headless session — they wait for a person in Anthropic's own apps, or
 * act on an app surface vault-chat does not have. Claude Code's own TodoWrite
 * is on (the chat's plan is its last call, src/convlog/reduce.ts), and so are
 * its own waiting tools, ScheduleWakeup and Cron* (Carl 11-22: trust the
 * harness): a session with a wakeup pending is kept warm until it fires
 * (reapIdle, translate.ts scheduledUntil), and the wakeup arrives as an
 * unprompted turn like a finished background task.
 */
export const APP_ONLY_TOOLS: readonly string[] = [
  "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "EndConversation", "OfferChromeSetup", "ShowOnboardingRolePicker",
  "ShareOnboardingGuide", "SendUserMessage", "SendUserFile", "PushNotification", "SendFeedback", "ReportFindings",
  "ClaudeDesign", "Artifact", "DesignSync", "Projects", "propose_skills", "ProposeGoal", "RemoteTrigger",
  "ReadNotifications", "SubagentHandback",
];

/** Every built-in a conversation (and a worker) has. */
export const OWN_TOOLS: readonly string[] = CLAUDE_BUILTINS_OFF.filter((n) => !APP_ONLY_TOOLS.includes(n));

/** Conversation tools a worker never gets: they belong to the turn that started it. */
const NOT_FOR_WORKERS = new Set(["ScheduleWake"]);

/** A background worker (background()): its own Claude Code session, run to one result. */
type Worker = {
  id: string;
  parent: string;
  title: string;
  startedAt: number;
  steps: number;
  said: string;
  activity: string;
  session: ClaudeSession;
  stopped: boolean;
  endedAt: number;
  state: string;
  /** Already handed to the next server as cut work (takeCutWork). */
  cutTaken?: boolean;
};

/**
 * A folder's own rules for an agent working in it. pi loaded the cwd's AGENTS.md
 * itself, and the prompt promises it is loaded; Claude Code's project memory is
 * deliberately off (a project folder must not be able to put settings or hooks
 * into a session), so the host reads the file and appends it to the thread's
 * instructions instead — at each session start, so an edit lands on the next one.
 */
export function folderRules(cwd: string): string {
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    try {
      const text = readFileSync(join(cwd, name), "utf8").trim();
      if (text) return `<folder-rules file="${name}">\n${text.slice(0, 20_000)}\n</folder-rules>`;
    } catch {
      /* not there */
    }
  }
  return "";
}

export type ClaudeBackendOptions = {
  install: ClaudeInstall;
  paths: ClaudePaths;
  /** The feed's own sessions folder for this vault: where a thread's transcript goes. */
  feedSessionsDir: string;
  /** The vault whose memory a session carries natively (see claude/memory.ts). */
  vault: string;
  /** Environment for the CLI only (phase 6 puts the sign-in token here). */
  env: () => NodeJS.ProcessEnv;
  /**
   * The host that owns vault-chat's file tools, when there is one. There is
   * not any more: pi owned them, and Claude Code now uses its own under
   * vault-chat's policy (filePolicy.ruleOnToolUse, through the PreToolUse
   * hook). Left optional so a host can still supply them.
   */
  policy?: PathPolicy;
  /**
   * What a turn may not touch, from the sandbox (filePolicy.wallsOf). Given, so
   * Claude Code's OWN file tools can run under vault-chat's one policy instead
   * of pi's tools enforcing it — which is what lets pi go.
   */
  walls?: () => { denyRead: string[]; denyWrite: string[] };
  /**
   * Let Claude Code use its own Read/Write/Edit/Glob/Grep, ruled on by that
   * policy before each call. Off by default while it is proved on a real box:
   * with it off nothing changes, and vault-chat's MCP file tools stay the only
   * way a session touches a file.
   */
  ownFileTools?: boolean;
  /**
   * vault-chat's tools, bound per session over the host's loopback MCP server
   * (server/mcp/runtime.ts). The bearer it issues goes in the session's
   * `mcpServers[].headers` and nowhere else — never argv, env or a file.
   */
  mcp?: McpRuntime;
  /** The file tools the binding offers (vault-chat's, which enforce its path policy). */
  fileTools?: string[];
  /** A tool call's wall-clock cap. A recording or a read of a slow page takes minutes, so it is generous. */
  toolTimeoutMs?: number;
  /**
   * The outer sandbox a session runs in (bubblewrap argv ending with "--"), read
   * at each session start so a newly registered folder is never missed; null on
   * a box with no sandbox. Claude Code's own config dir is carved out writable.
   */
  sandbox?: () => string[] | null;
  /** MCP servers to add to vault-chat's own (tests). */
  mcpServers?: (threadId: string) => Record<string, unknown> | undefined;
  /** The model the box's one-shots run on (a note's title, spoken maths). */
  fastModel?: string;
  /** Close a session that has been idle this long (the id is kept; the next turn resumes it). */
  idleMs?: number;
  /** Sessions alive at once on the box (a subscription has usage limits). */
  maxSessions?: number;
  /** How long a /compact is waited for before the host says it has no word (default 10 min). */
  compactWaitMs?: number;
  log?: (s: string) => void;
  /**
   * Run each conversation's CLI under a relay (relay.ts), so a server update hands its sessions, with their background
   * workers and shells, to the next server instead of ending them (handOver, and the next server's start).
   */
  relay?: RelayHost;
  /**
   * When Carl's saved keys last changed (server/keys.ts keysChangedAt), and their names now: a session's environment
   * is fixed when its process starts, so one started before a change is restarted (resumed) as soon as nothing runs in
   * it, and told the names. Absent: keys never change under a session (tests).
   */
  keysChangedAt?: () => number;
  keyNames?: () => string[];
};

/** One session handed to the next server (handOver): its relay, the last line read, and its background work. */
type HandedOver = { threadId: string; relay: string; from: number; translator: TranslatorSnapshot; envAt?: number; /** The dead-worker alarms already given for it (flagged): the next server does not give them again. */ flagged?: string[] };

/** What survives a restart for one thread. */
type ThreadState = {
  /** Claude Code's session id, once it has told us one. */
  sessionId: string | null;
  cwd: string;
  model: string;
  /** How hard it thinks, as Carl set it for THIS chat. Absent: the model decides. */
  effort?: Effort;
  instructions: string;
  /** Its pi-format transcript. */
  file: string;
  /** How far the "you" layer has been told to this thread (see youLayer). */
  youUntil?: number;
  /** The key change (keysChangedAt) this thread has been told of; its instructions name the keys as they were then. */
  keysToldAt?: number;
};

const gb = (mb: number): string => `${Math.max(0.1, mb / 1024).toFixed(1).replace(/\.0$/, "")} GB`;

/** What the agent is told about a command the kernel ended for memory (Carl reads ENDED_SHOWN). */
export function endedText(c: EndedCommand): string {
  const cmd = c.cmd.replace(/\s+/g, " ").slice(0, 100);
  const why = c.own ? `this chat's commands reached their ${gb(c.limitMb)} memory limit` : "all chats together reached the box's memory limit for them";
  return `Ended a command: ${why}, and it was using the most (about ${gb(c.mb)})${cmd ? `: ${cmd}` : ""}. The chat and its other work kept running.`;
}

/** Claude Code's word that the session it was asked to resume is not there. */
const NO_SESSION = /No conversation found with session ID/i;

/** One message pushed into a session's input, and the user entry it will become. */
type Pushed = {
  /** What was sent (without `earlier`), so a session that ends before taking it leaves it to the next one (revive). */
  sent: SessionSend;
  /** What the feed shows (Carl's words, without the host's context). */
  text: string;
  request?: UserRequest;
  images: string[];
  priority?: "later" | "now";
};

type Live = {
  id: string;
  session: ClaudeSession;
  translator: ClaudeTranslator;
  /** The turn in flight, and whether the engine asked for it. */
  turnId: string | null;
  lastUsed: number;
  /** Pushed and not delivered yet: what clearQueue can take back, and the feed
   *  entry each one becomes once Claude Code actually consumes it. */
  pending: Map<string, Pushed>;
  /** Withdraws this session's MCP tools when it ends. */
  revoke: (() => Promise<void>) | null;
  /** Reads its MCP tools' catalog again, telling the session when it changed. */
  refreshTools: (() => Promise<boolean>) | null;
  /** What the memory file looked like when this session last carried it. */
  memory: MemoryMark;
  /** The thinking level this session was last set to (the voice turns it off). */
  thinking?: string;
  /** When its process's environment (keys included) was read: 0 when unknown (handed over by an older server). */
  envAt: number;
  /** It started without the conversation so far (earlier): said in front of its first message. */
  earlier?: string;
  /** The turn's own message, by the id it was pushed with: still in `pending`, nothing of the turn has begun. */
  opener?: string;
  /** Opened to take what another session ended without taking: not done twice in a row. */
  revived?: boolean;
  /** Its commands ended at the memory limit, not yet told to the model (endedNote). */
  ended?: EndedCommand[];
  /** The key change it was told it cannot use yet (it had work running), so that is said once. */
  keysNoted?: number;
};

/** Thread ids this backend owns. The router needs no state to tell them apart. */
export const CLAUDE_THREAD_PREFIX = "cc-";

/** vault-chat's MCP server name. The clients strip this prefix (src/mcpNames.ts). */
export const MCP_SERVER = "vault_chat";
/** The file tools a conversation's session gets (vault-chat's, which enforce its policy). */
const FILE_TOOLS_DEFAULT = ["read", "bash", "edit", "write"];
export const isClaudeThread = (threadId: string): boolean => threadId.startsWith(CLAUDE_THREAD_PREFIX);

const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/**
 * The engine hands a turn its images as file paths (the copies saved under .vault-chat/captures/); the
 * Claude API wants base64 blocks. Paths are read here into data: URLs; data: URLs pass through. An
 * unreadable or non-image file is skipped, never sent as junk (and never silently the whole message).
 */
export function imageUrls(images: string[] | undefined): string[] {
  const out: string[] = [];
  for (const im of images ?? []) {
    if (im.startsWith("data:")) { out.push(im); continue; }
    const mime = IMAGE_MIME[im.split(".").pop()?.toLowerCase() ?? ""];
    if (!mime) continue;
    try { out.push(`data:${mime};base64,${readFileSync(im).toString("base64")}`); } catch { /* gone: skipped */ }
  }
  return out;
}

/** A queued ship request's one-line title (its second line); the watcher may have taken it already. */
export function shipRequestTitle(req: string, result: string): string {
  for (const f of [req, result.replace(/\.result$/, ".taken")]) {
    try {
      const title = readFileSync(f, "utf8").split("\n")[1]?.trim();
      if (title) return title.slice(0, 200);
    } catch {
      /* not there */
    }
  }
  return "";
}

export class ClaudeCodeBackend extends EventEmitter implements EngineBackend {
  readonly name = "claude";

  readonly version: string;
  private threads: Record<string, ThreadState> = {};
  /** Whether this process has asked a session for the runtime's list yet. */
  /** When the model list was last asked of the runtime (0: not yet this process). */
  private modelsAskedAt = 0;
  /** The runtime's own model list, learned from the first session (models()). */
  private modelRows: ModelChoice[] = [];
  private live = new Map<string, Live>();
  private h: Handlers | null = null;
  private started = false;
  private reaper: NodeJS.Timeout | null = null;
  private watcher: NodeJS.Timeout | null = null;
  private modelsTimer: NodeJS.Timeout | null = null;
  /** The last call vault-chat's policy refused each worker (by agent id): a worker that stops right after is blocked. */
  private refused = new Map<string, { at: number; why: string }>();
  /** Compacting a thread: waiting for the end of Claude Code's /compact, and what it said on the way. */
  private compactWaits = new Map<string, { end: () => void; landed: boolean; error: string | null }>();
  /** The last rate limit Claude Code reported (the host backs wakes off until it resets). */
  private limit: { status: string; resetsAt: number | null; kindOfLimit: string | null } | null = null;
  private limitAt = 0;
  /**
   * What the API said about this box's sign-in, last time it said anything: null
   * until a turn (or a check) has been answered at all. `ok: false` is a REFUSAL,
   * never a blip — see claude/auth.ts.
   */
  private auth: { ok: boolean; error: string | null } | null = null;

  constructor(private readonly o: ClaudeBackendOptions) {
    super();
    this.version = o.install.version;
    this.threads = readJson(o.paths.threadsFile);
    this.modelRows = readModels(modelsFile(o.paths.threadsFile));
    this.side = new ClaudeSideRuns({
      // A side run gets the same sandbox and loader wrapper a conversation does.
      cli: (cwd) => sandboxedCli({ install: o.install, dir: o.paths.binDir, name: "claude-side", sandbox: o.sandbox?.() ?? null, writable: [o.paths.configDir, cwd] }),
      env: () => o.env(),
      ...(o.mcp ? { mcp: o.mcp } : {}),
      handlers: () => this.h,
      // Ctrl+K forks the conversation's own Claude Code session, which the
      // engine names by the transcript file it knows.
      sessionOf: (file) => {
        const id = Object.values(this.threads).find((t) => t.file === file)?.sessionId;
        return id && sessionKept(this.cliConfigDir(), id) ? id : null;
      },
      sizeOf: (id) => {
        const file = sessionFile(this.cliConfigDir(), id);
        return file ? sessionTokens(file) : 0;
      },
      ...(o.fastModel ? { fastModel: o.fastModel } : {}),
      changedAt: () => Math.max(o.keysChangedAt?.() ?? 0, loginChangedAt()),
      log: (m) => this.log(m),
    });
  }

  private log(s: string): void {
    (this.o.log ?? ((m: string) => console.log(`[claude] ${m}`)))(s);
  }

  // ------------------------------------------------------------------ lifecycle

  setHandlers(h: Handlers): void {
    this.h = h;
  }

  get handlers(): Handlers | null {
    return this.h;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.goingDown = false;
    mkdirSync(this.o.paths.configDir, { recursive: true });
    mkdirSync(dirname(this.o.paths.threadsFile), { recursive: true });
    // Before any Claude Code starts here: one that starts without it deletes old chats' sessions.
    this.keepChats();
    this.reaper = setInterval(() => this.reapIdle(), 60_000);
    this.reaper.unref?.();
    // A worker that stops, is refused or goes quiet is noticed within about a minute (watchWorkers).
    this.watcher = setInterval(() => {
      try {
        this.watchWorkers();
      } catch (e) {
        this.log(`worker watch: ${(e as Error).message}`);
      }
    }, Number(process.env.VC_WORKER_WATCH_MS) || 15_000);
    this.watcher.unref?.();
    this.log(`Claude Code ${this.version} at ${this.o.install.cli} (${this.o.install.source})`);
    // Sessions the last server handed over (their CLIs kept running under their relays): taken up once the engine has
    // mapped their threads (attachedThreads), right after this.
    const handed = this.takeHandedOver();
    // Relays already here and not handed over (a crash's, or a stop's that is still ending): listed now, before this
    // server starts any of its own.
    const stale = (this.o.relay?.list() ?? []).filter((id) => !handed.some((r) => r.relay === id));
    if (this.o.relay) setImmediate(() => void this.attachHandedOver(handed, stale));
    this.emit("up");
    // The model list is asked now and every hour, not only when Carl next sends a message.
    void this.refreshModels();
    this.modelsTimer = setInterval(() => void this.refreshModels(), MODELS_REFRESH_MS);
    this.modelsTimer.unref?.();
    // A new chat in the vault's own folder starts on a parked process (the commonest first turn).
    if (this.o.vault) setTimeout(() => void this.warmSpare(this.o.vault), 3_000).unref?.();
  }

  /** Where the CLI keeps its settings and transcripts (cliEnv.ts: VC_CLAUDE_CONFIG_DIR may point it elsewhere). */
  private cliConfigDir(): string {
    return this.o.env().CLAUDE_CONFIG_DIR || this.o.paths.configDir;
  }

  private keepChats(): void {
    try {
      keepChats(this.cliConfigDir());
    } catch (e) {
      this.log(`could not set how long Claude Code keeps chats: ${(e as Error).message}`);
    }
  }

  async ready(_ms?: number): Promise<boolean> {
    return this.started;
  }

  /** Its sessions import the vault's memory themselves, so a turn must not repeat it. */
  carriesMemory(): boolean {
    return true;
  }

  /** Carl's Claude subscription is in reach (the value itself is never read out). */
  /**
   * Whether a turn can run at all: Carl's token from the app (the product path),
   * or a Claude Code login already sitting in the config dir this session uses —
   * `claude setup-token`/`claude auth login` leave their credentials there, and a
   * box signed in that way runs turns perfectly well, so reporting "not signed
   * in" for it would be a lie the UI acts on. Only the file's EXISTENCE is
   * checked; nothing reads a credential.
   */
  signedIn(): boolean {
    const env = this.o.env();
    if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || env.CLAUDE_SECURESTORAGE_CONFIG_DIR) return true;
    const dir = env.CLAUDE_CONFIG_DIR || this.o.paths.configDir;
    return existsSync(join(dir, ".credentials.json"));
  }

  /**
   * No sign-in, no turn: there is nothing else to run it on. A token the API has
   * REFUSED counts as no sign-in — every turn on it would fail the same way, so
   * Carl is asked to sign in again instead of watching 401s pile up, and a wake
   * waits quietly as it does when he was never signed in.
   */
  cannotRun(): string | null {
    if (!this.signedIn()) return "Sign in with Claude to chat";
    return this.auth?.ok === false ? SIGN_IN_AGAIN : null;
  }

  /**
   * A new token arrived from the app: whatever the API said about the old one
   * says nothing about this one.
   */
  tokenChanged(): void {
    this.auth = null;
  }

  /**
   * One tiny real call, to find out whether the token actually works — asked for
   * after a sign-in, because a token can be well-formed, stored and pushed and
   * still be refused (Carl's was: captured mid-chunk). The cheapest turn this
   * box can take: the fast model, no tools, one word, nothing kept.
   *
   * Best effort by design. A box with no network gets `null` and blocks nothing;
   * only the API saying no sets `ok: false`.
   */
  async checkToken(): Promise<{ ok: boolean | null; error: string | null }> {
    if (!this.signedIn()) return { ok: null, error: null };
    try {
      const run = await this.side.start({
        kind: "token-check",
        cwd: this.o.vault,
        model: this.o.fastModel || "haiku",
        tools: [],
        system: "Answer with the single word OK.",
        ephemeral: true,
        thinking: "off",
        sessionDir: "",
        text: "OK",
      });
      const out = await this.side.wait(run.id);
      this.side.forget(run.id);
      if (out.error && authRefused(out.error)) this.auth = { ok: false, error: out.error.slice(0, 300) };
      else if (!out.error) this.auth = { ok: true, error: null };
      return this.auth ?? { ok: null, error: out.error ?? null };
    } catch (e) {
      const why = (e as Error).message;
      if (authRefused(why)) this.auth = { ok: false, error: why.slice(0, 300) };
      return this.auth ?? { ok: null, error: why };
    }
  }

  health(): Record<string, unknown> {
    return {
      state: this.started ? "up" : "down",
      // What Settings → Agent shows: "signed in", or "sign in again".
      signedIn: this.signedIn(),
      // What the API said about it. Absent: nothing has asked yet, which blocks
      // nothing — only a definite no does (src/claudeAuth.ts reads it the same way).
      ...(this.auth ? { tokenOk: this.auth.ok, ...(this.auth.error ? { tokenError: this.auth.error } : {}) } : {}),
      version: this.version,
      cli: this.o.install.cli,
      source: this.o.install.source,
      sessions: this.live.size,
      workers: this.liveWorkers(),
      threads: Object.keys(this.threads).length,
      ...(this.limit ? { rateLimit: this.limit } : {}),
    };
  }

  /**
   * Background workers started and not finished: the live sessions' own background tasks
   * (Claude Code's subagents and shells, translate.ts) plus the background() workers running
   * in sessions of their own. A session that ends takes its count with it. The updater
   * waits for this to be 0 (health busy.workers): a restart kills them mid-work.
   */
  liveWorkers(): number {
    let n = 0;
    for (const live of this.live.values()) n += live.translator.workers();
    for (const w of this.workers.values()) if (!w.endedAt) n += 1;
    return n;
  }

  /**
   * The server is going down: every live session's background tasks and the background() workers still running, taken
   * once (the sessions' own ends then report nothing more), so the next server has their chats take them up again.
   */
  takeCutWork(): { threadId: string; work: CutWork }[] {
    const by = new Map<string, CutWork>();
    const of = (threadId: string) => by.get(threadId) ?? (by.set(threadId, { workers: [], commands: [] }), by.get(threadId)!);
    for (const [threadId, live] of this.live) {
      const t = live.translator.takeRunning();
      if (t.workers.length || t.commands.length) Object.assign(of(threadId), t);
    }
    for (const w of this.workers.values()) {
      if (w.endedAt || w.cutTaken) continue;
      w.cutTaken = true;
      of(w.parent).commands.push({ id: w.id, title: w.title });
    }
    return [...by].map(([threadId, work]) => ({ threadId, work }));
  }

  /** Idle flags already given, so each stall is said once. */
  private flagged = new Set<string>();

  /** The last rate limit Claude Code reported, for the host's back-off. */
  rateLimit(): { status: string; resetsAt: number | null; kindOfLimit: string | null } | null {
    return this.limit;
  }

  /**
   * Out of headroom until the reset Claude Code named. Only a REJECTED limit
   * holds work back: a warning means there is still room, and a reset that has
   * passed is not a limit any more.
   */
  usageLimit(): { resetsAt: number | null; kind: string | null } | null {
    const l = this.limit;
    if (!l || l.status !== "rejected") return null;
    if (l.resetsAt && l.resetsAt <= Date.now()) return null;
    // No reset named: held a few minutes at most (the engine backs off on its
    // own), never for good — nothing would run to hear it had lifted.
    if (!l.resetsAt && Date.now() - this.limitAt > 5 * 60_000) return null;
    return { resetsAt: l.resetsAt, kind: l.kindOfLimit };
  }

  /** This server is ending its sessions: none starts in their place. */
  private goingDown = false;

  stop(): void {
    this.goingDown = true;
    this.spare?.session.dropSpare();
    this.spare = null;
    this.side.dropWarm();
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = null;
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
    if (this.modelsTimer) clearInterval(this.modelsTimer);
    this.modelsTimer = null;
    for (const id of [...this.live.keys()]) this.closeLive(id);
  }

  // ------------------------------------------------------------------ hand-over

  private get handoverFile(): string {
    return join(this.o.paths.root, "handover.json");
  }

  /** The sessions handed over to this server, read once (and the file gone, so a later start never reads them again). */
  private pendingAttach: HandedOver[] = [];

  private takeHandedOver(): HandedOver[] {
    let rows: HandedOver[] = [];
    try {
      if (existsSync(this.handoverFile)) {
        const d = JSON.parse(readFileSync(this.handoverFile, "utf8"));
        // Only a hand-over that just happened: an old file (a server that never came up after it) names CLIs long gone.
        if (Date.now() - Number(d?.at ?? 0) < 30 * 60_000 && Array.isArray(d?.sessions)) rows = d.sessions;
      }
    } catch (e) {
      this.log(`could not read the handed-over sessions: ${(e as Error).message}`);
    }
    rmSync(this.handoverFile, { force: true });
    this.pendingAttach = rows.filter((r) => r && typeof r.threadId === "string" && typeof r.relay === "string" && this.threads[r.threadId]);
    return this.pendingAttach;
  }

  /** Threads whose sessions this server takes over from the last one (the engine maps them to their chats first). */
  attachedThreads(): string[] {
    return this.pendingAttach.map((r) => r.threadId);
  }

  /** Whether a hand-over keeps this backend's sessions running (health busy.keepsWork; the updater need not wait). */
  keepsWork(): boolean {
    return !!this.o.relay;
  }

  /**
   * Take up the sessions the last server handed over: a new SDK query on each one's relay (Claude Code takes it as a
   * reconnect), its tools bound again on this server. Relays nobody handed over (a crash's) end with their CLIs: those
   * chats resume as after any crash. A session that cannot be attached (its relay is gone: a reboot) reports its
   * background work cut, so its chat takes it up again.
   */
  private async attachHandedOver(rows: HandedOver[], stale: string[]): Promise<void> {
    const relay = this.o.relay;
    if (!relay) return;
    for (const id of stale) void relay.kill(id).then(() => this.log(`ended relay ${id}: no server handed it over`));
    for (const r of rows) {
      try {
        const live = await this.open(r.threadId, r);
        this.log(`took over ${r.threadId} from the last server (relay ${r.relay}${live ? `, ${live.translator.workers()} background task(s) running` : ""})`);
      } catch (e) {
        this.log(`could not take over ${r.threadId}: ${(e as Error).message}`);
      }
    }
    this.pendingAttach = [];
  }

  /**
   * The server is handing the box to the next one (server/main.ts): every session runs under a relay. First, stop each
   * relay sending and let what it already sent be handled here; true when no turn runs (`force`, a stop: whatever runs).
   * Then commitHandOver lets go of the idle sessions for the next server, their background workers and shells still
   * running; or cancelHandOver, when any vault's engine found a turn running, has every session go on here.
   */
  async prepareHandOver(force = false): Promise<boolean> {
    // No relays: nothing to hold or pass on (the sessions end with this server, their work saved: takeCutWork).
    if (!this.o.relay) return true;
    this.spare?.session.dropSpare();
    this.spare = null;
    this.side.dropWarm();
    const lives = [...this.live.values()].filter((l) => !l.session.closed && l.session.proc);
    const ok = await Promise.all(lives.map((l) => l.session.pause()));
    this.paused = lives.filter((_, i) => ok[i]);
    if (force) return true;
    // A vault-chat worker of the host's own (background()) is this server's child: it would not survive.
    const hostWorkers = [...this.workers.values()].some((w) => !w.endedAt);
    return !hostWorkers && this.opening.size === 0 && ok.every(Boolean) && !lives.some((l) => this.busyLive(l));
  }

  private paused: Live[] = [];

  private busyLive(l: Live): boolean {
    return !!l.turnId || l.pending.size > 0;
  }

  /** The hand-over was called off: every paused session goes on here. */
  cancelHandOver(): void {
    for (const l of this.paused.splice(0)) l.session.unpause();
  }

  /** Let go of every idle paused session for the next server (handover.json); nothing starts here any more. */
  async commitHandOver(): Promise<number> {
    if (!this.o.relay) return 0;
    this.handingOver = true;
    const rows: HandedOver[] = [];
    for (const l of this.paused.splice(0)) {
      if (this.busyLive(l) || this.live.get(l.id) !== l) {
        // A turn in flight (a stop): it ends with this server, as before.
        l.session.unpause();
        continue;
      }
      const d = await l.session.detach();
      if (!d) continue;
      rows.push({ threadId: l.id, relay: d.id, from: d.from, translator: l.translator.snapshot(), envAt: l.envAt, flagged: [...this.flagged].filter((k) => k.startsWith(`${this.threads[l.id]?.sessionId}:`)) });
      this.live.delete(l.id);
      void l.revoke?.().catch(() => undefined);
    }
    try {
      const tmp = `${this.handoverFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ at: Date.now(), sessions: rows }));
      renameSync(tmp, this.handoverFile);
    } catch (e) {
      this.log(`could not write the handed-over sessions: ${(e as Error).message}`);
    }
    if (rows.length) this.log(`handed over ${rows.length} session(s) to the next server, their background work running`);
    return rows.length;
  }

  /** Set once this server has handed its sessions over: no session starts or resumes here any more. */
  private handingOver = false;

  /** The sessions left with this server when it goes down (a turn in flight on a stop): their relays end their CLIs. */
  endSessions(): void {
    this.goingDown = true;
    for (const l of this.live.values()) l.session.close();
  }

  // ------------------------------------------------------------------ threads

  async startThread(o: { cwd: string; model: string; effort?: Effort; instructions: string; tools: ToolSpec[]; subagents: boolean }): Promise<{ threadId: string; ref?: string }> {
    const threadId = `${CLAUDE_THREAD_PREFIX}${randomUUID()}`;
    mkdirSync(this.o.feedSessionsDir, { recursive: true });
    const file = newSessionFile(join(this.o.feedSessionsDir, `${threadId}.jsonl`), o.cwd);
    this.threads[threadId] = { sessionId: null, cwd: o.cwd, model: o.model, ...(o.effort ? { effort: o.effort } : {}), instructions: o.instructions, file, keysToldAt: this.o.keysChangedAt?.() ?? 0 };
    this.save();
    return { threadId, ref: file };
  }

  async resumeThread(threadId: string, o: { model: string; effort?: Effort; subagents: boolean; cwd?: string }): Promise<void> {
    const t = this.threads[threadId];
    if (!t) throw new ThreadUnknownError(`no Claude Code thread ${threadId}`);
    if (o.cwd && o.cwd !== t.cwd) {
      // Its folder moved (a project was re-opened elsewhere): the session restarts there.
      t.cwd = o.cwd;
      this.closeLive(threadId);
    }
    if (o.model && o.model !== t.model) {
      t.model = o.model;
      const live = this.live.get(threadId);
      if (live) await live.session.setModel(o.model);
    }
    // Effort is a start option, not a control request: there is no way to tell a
    // running session to think harder. So the session ends and the next turn
    // resumes the same Claude Code session with the new effort — Carl's chat is
    // where it was, and his choice takes hold on what he asks next. A turn in
    // flight is never cut off for it: the choice is saved and the session is
    // left to finish, and the next one it starts has it.
    if (o.effort !== t.effort) {
      t.effort = o.effort;
      const l = this.live.get(threadId);
      if (!l?.turnId && !l?.translator.workers()) this.closeLive(threadId);
    }
    this.save();
    await this.open(threadId);
  }

  retell(threadId: string, instructions: string): void {
    const t = this.threads[threadId];
    if (!t || t.instructions === instructions) return;
    t.instructions = instructions;
    this.save();
    // As an effort change: the system prompt is a start option, so the session ends and the next turn resumes the
    // same Claude Code session under the new one. A turn in flight or a running worker is never cut for it: the
    // instructions are kept, and the next start (the idle sweep's, a restart's) has them.
    const l = this.live.get(threadId);
    if (l && !l.turnId && !l.translator.workers()) this.closeLive(threadId);
  }

  holds(threadId: string): boolean {
    return this.live.has(threadId);
  }

  forget(threadId: string): void {
    this.closeLive(threadId);
  }

  threadSource(threadId: string): { file: string; instr: string; cwd: string } | null {
    const t = this.threads[threadId];
    return t ? { file: t.file, instr: "", cwd: t.cwd } : null;
  }

  async note(threadId: string, data: Record<string, unknown>): Promise<boolean> {
    const t = this.threads[threadId];
    if (!t) return false;
    // vault-chat's own line: a pi custom entry, not in the model's context, and
    // this backend owns the file, so it is appended directly.
    appendEntries(t.file, [{ type: "custom", customType: "vc-note", data }]);
    return true;
  }

  async compact(threadId: string, customInstructions?: string): Promise<{ tokensBefore?: number; summary?: string; error?: string; pending?: boolean }> {
    const live = await this.open(threadId);
    if (!live) throw new ThreadUnknownError(`no Claude Code thread ${threadId}`);
    // Claude Code summarises on its own command, as a turn of its own with no
    // model message: "compacting" status, the boundary (the divider the clients
    // draw, translate.ts), then its own result. This waits for that RESULT, not
    // the boundary: the result follows the boundary by a moment, and a turn the
    // host started in that moment (Carl's message, held until the summary
    // landed) would take it as its own end.
    let w!: { end: () => void; landed: boolean; error: string | null };
    const ended = new Promise<void>((r) => {
      w = { end: r, landed: false, error: null };
      this.compactWaits.set(threadId, w);
    });
    live.session.send({ text: customInstructions?.trim() ? `/compact ${customInstructions.trim()}` : "/compact" });
    let timedOut = false;
    try {
      await Promise.race([ended, new Promise<void>((r) => {
        const t = setTimeout(() => {
          timedOut = true;
          r();
        }, this.o.compactWaitMs ?? 10 * 60_000);
        t.unref?.();
      })]);
    } finally {
      if (this.compactWaits.get(threadId) === w) this.compactWaits.delete(threadId);
    }
    if (w.landed) return {};
    if (w.error) return { error: w.error };
    if (timedOut) return { pending: true };
    // It ended without a summary and without saying why (nothing to summarise yet).
    return { error: "Claude Code ended the compaction without a summary" };
  }

  // ------------------------------------------------------------------ turns

  async startTurn(
    threadId: string,
    o: { texts: string[]; context?: string; last?: string; request?: UserRequest; images: string[]; model: string; turnId?: string; thinking?: string },
  ): Promise<{ turnId: string | null }> {
    const t = this.threads[threadId];
    if (!t) throw new ThreadUnknownError(`no Claude Code thread ${threadId}`);
    await this.open(threadId);
    const you = await this.youLayer(threadId, t);
    const live = await this.openFor(threadId, t, o);
    const turnId = o.turnId ?? randomUUID();
    live.turnId = turnId;
    const images = imageUrls(o.images);
    live.opener = this.push(live, { text: promptOf(o.texts, o.context, [you, o.last].filter(Boolean).join("\n\n")), images }, { text: o.texts.join("\n\n"), request: o.request, images });
    this.ev({ kind: "turnStarted", threadId, turnId });
    return { turnId };
  }

  /** The thread's session, set for this turn (its model, its thinking, its tools). Setting it takes a moment, in which
   *  a session can end (one resumed a second ago that Claude Code no longer has): then the next one is set the same way. */
  private async openFor(threadId: string, t: ThreadState, o: { model: string; thinking?: string }): Promise<Live> {
    for (let left = 3; ; left--) {
      const live = (await this.open(threadId))!;
      const switched = !!o.model && o.model !== t.model;
      if (switched) {
        t.model = o.model;
        this.save();
        await live.session.setModel(o.model);
      }
      // A call's turns ask for no thinking: a pause before the first word is a
      // silence Carl hears. A model switch puts Claude Code back on the model's
      // own thinking (measured 2026-11-27: every voice turn after a /model haiku
      // opened with a thinking block, ~1-5 s before the first word), so the level
      // is sent again after one; a turn that asks for none gets the default back.
      // Read aloud, the same silence: a turn is quick, the workers it starts are as he set them (begun).
      const thinking = o.thinking ?? (this.h?.readAloud?.(threadId) ? "quick" : "default");
      if (switched || thinking !== (live.thinking ?? "default")) {
        live.thinking = thinking;
        await live.session.setThinking(thinking);
      }
      // Each turn starts on the tool catalog as it is now (a tool made between
      // messages, a catalog that changed): the session is told and has listed
      // again before the message reaches it, so no step runs on a stale schema.
      await live.refreshTools?.().catch(() => false);
      if (!live.session.closed || !left) return live;
    }
  }

  async steer(threadId: string, _turnId: string, o: { texts: string[]; context?: string; request?: UserRequest; images: string[] }): Promise<void> {
    const t = this.threads[threadId];
    const live = await this.open(threadId);
    if (!t || !live) throw new ThreadUnknownError(`no Claude Code thread ${threadId}`);
    // No priority: Claude Code folds it into the running turn after the current tool result.
    const images = imageUrls(o.images);
    this.push(live, { text: promptOf(o.texts, o.context), images }, { text: o.texts.join("\n\n"), request: o.request, images });
  }

  async followUp(threadId: string, o: { texts: string[]; context?: string; request?: UserRequest; images?: string[] }): Promise<void> {
    const t = this.threads[threadId];
    const live = await this.open(threadId);
    if (!t || !live) throw new ThreadUnknownError(`no Claude Code thread ${threadId}`);
    // Its own next turn.
    const images = imageUrls(o.images ?? []);
    this.push(live, { text: promptOf(o.texts, o.context), images, priority: "later" }, { text: o.texts.join("\n\n"), request: o.request, images });
  }

  undelivered(threadId: string): string[] {
    const live = this.live.get(threadId);
    return live ? [...live.pending.values()].map((m) => m.request?.clientId).filter((id): id is string => !!id) : [];
  }

  async clearQueue(threadId: string): Promise<{ steering: string[]; followUp: string[] }> {
    const live = this.live.get(threadId);
    if (!live) return { steering: [], followUp: [] };
    const steering: string[] = [];
    const followUp: string[] = [];
    for (const [uuid, m] of [...live.pending]) {
      const taken = await live.session.withdraw(uuid);
      // Either way it stops being ours to deliver: `pending` holds only messages
      // Claude Code has not consumed, so one it refuses to give back is one it
      // has just taken, and its entry is already written.
      live.pending.delete(uuid);
      if (taken) (m.priority === "later" ? followUp : steering).push(m.text);
    }
    return { steering, followUp };
  }

  /** The turn is stopped before Claude Code said it took his message: it stays in the chat, and Claude knows he said it.
   *  True: taken back, so Claude Code runs no turn for it and will report no end. */
  private async keepOpener(threadId: string, live: Live): Promise<boolean> {
    const id = live.opener ?? "";
    const said = live.pending.get(id);
    const t = this.threads[threadId];
    if (!said || !t) return false;
    live.pending.delete(id);
    this.writeUserEntry(t, said.text, said.request, said.images);
    // One it does not give back, it keeps in its session or drops, by timing (2.1.358): said with his next one either way.
    live.earlier = `[Carl's message just before this one, stopped before you began it (not answered): "${said.text.slice(0, 4000)}"]`;
    return live.session.withdraw(id);
  }

  /** What a stop takes back; a turn whose own message is among it ends here, as nothing else will say it did. */
  private async takeBack(threadId: string, live: Live): Promise<void> {
    const { turnId } = live;
    const unbegun = await this.keepOpener(threadId, live);
    await this.clearQueue(threadId);
    if (!unbegun || !turnId || live.turnId !== turnId) return;
    live.turnId = null;
    this.ev({ kind: "turnCompleted", threadId, turnId, status: "interrupted", error: null });
  }

  async interrupt(threadId: string, _turnId: string): Promise<void> {
    let live = this.live.get(threadId);
    if (!live) {
      // Between a session that ended and the one taking its turn (revive): that one's.
      live = (await this.opening.get(threadId)?.catch(() => null)) ?? undefined;
      if (!live?.turnId) return;
    }
    const { turnId } = live;
    // A stop means stop: what Claude Code has not taken yet is taken back BEFORE
    // the turn is aborted — otherwise it takes the queued message itself the
    // moment the turn ends, and a message Carl's stop should have held is
    // answered anyway. But taking it back is a round-trip to the runtime, which
    // may be the very reason he pressed stop, so it never holds the abort up for
    // more than a moment.
    await Promise.race([
      this.takeBack(threadId, live).catch(() => undefined),
      new Promise<void>((r) => {
        const t = setTimeout(r, 2_000);
        t.unref?.();
      }),
    ]);
    if (turnId && live.turnId !== turnId) return; // it ended meanwhile (a /compact has no turn id)
    // Its end is a stop, not a failure (translate.ts expectInterrupt).
    live.translator.expectInterrupt();
    await live.session.interrupt();
  }


  // ------------------------------------------------------------------ files: vault-chat's one policy

  externalPath(root: string, path: unknown, write = false): Promise<string | null> {
    if (this.o.policy) return this.o.policy.externalPath(root, path, write);
    return Promise.resolve(rulePath(root, path, write, this.o.walls?.() ?? { denyRead: [], denyWrite: [] }));
  }

  nativePath(cwd: string, path: unknown): Promise<string | null> {
    return this.o.policy?.nativePath?.(cwd, path) ?? Promise.resolve(null);
  }

  filesystem(...a: Parameters<EngineBackend["filesystem"]>): ReturnType<EngineBackend["filesystem"]> {
    if (this.o.policy) return this.o.policy.filesystem(...a);
    // No host file tools: the session uses Claude Code's own, ruled by the
    // same policy before each call (onToolUse below).
    return Promise.resolve({ specs: [], call: async () => ({ ok: false, text: "no host file tools on this box" }), close: async () => {} } as Awaited<ReturnType<EngineBackend["filesystem"]>>);
  }

  // ------------------------------------------------------------------ side threads (Ctrl+K) and one-shots

  readonly side: ClaudeSideRuns;

  /** This engine holds the conversation whose transcript is `file` (the router asks). */
  ownsFile(file: string): boolean {
    return Object.values(this.threads).some((t) => t.file === file);
  }

  get paths(): { sessionsDir: string; instrDir: string } {
    return { sessionsDir: this.o.paths.sessionsDir, instrDir: this.o.paths.instrDir };
  }

  // ------------------------------------------------------------------ background work: Claude Code's own subagents

  private workers = new Map<string, Worker>();

  /**
   * A worker is its own Claude Code session in the
   * same sandbox, with the same tools a conversation has (shell included) and
   * the worker's prompt, run until it answers once. Its report is the result;
   * the engine turns that into the conversation's next turn.
   */
  async background(parentThreadId: string, a: Record<string, unknown>, onStarted?: (id: string) => void): Promise<Record<string, unknown>> {
    const parent = this.threads[parentThreadId];
    const agent = (a.agent ?? {}) as { name?: string; systemPrompt?: string };
    const cwd = typeof a.cwd === "string" && a.cwd.trim() ? a.cwd.trim() : (parent?.cwd ?? this.o.vault);
    const model = typeof a.model === "string" && a.model ? a.model : (parent?.model ?? "opus");
    const title = String(a.title ?? agent.name ?? "background work").slice(0, 120);
    const task = String(a.task ?? "").trim();
    if (!task) throw new Error("a worker needs a task");
    const id = `cc-worker-${randomUUID()}`;
    const tools = await this.bindTools(parentThreadId, { ...(parent ?? ({} as ThreadState)), cwd }, { workers: true });
    const model0 = model;
    return await new Promise<Record<string, unknown>>((resolve) => {
      let text = "";
      let failed: string | null = null;
      const done = (error: string | null) => {
        const w = this.workers.get(id);
        if (!w || w.endedAt) return;
        w.endedAt = Date.now();
        w.state = w.stopped ? "stopped" : error ? "failed" : "done";
        void tools?.revoke().catch(() => undefined);
        w.session.close();
        resolve({ ok: !error && !w.stopped, state: w.state, text: text || error || "(no report)", model: model0 });
      };
      const session = new ClaudeSession({
        cli: sandboxedCli({ install: this.o.install, dir: this.o.paths.binDir, name: "claude-worker", sandbox: this.o.sandbox?.() ?? null, writable: [this.o.paths.configDir, cwd] }),
        cwd,
        model,
        instructions: [agent.systemPrompt, folderRules(cwd)].filter(Boolean).join("\n\n"),
        configDir: this.o.paths.configDir,
        settingSources: ["user"],
        env: this.o.env(),
        ...(tools ? { mcpServers: tools.servers as never } : {}),
        allowedTools: [...(tools?.allowed ?? []), ...OWN_TOOLS],
        disallowedTools: CLAUDE_BUILTINS_OFF.filter((n) => !OWN_TOOLS.includes(n)),
        // The path policy holds for a worker as for its conversation. No voice
        // gate: a worker IS how a live call gets a change made.
        onToolUse: async (tool: string, input: Record<string, unknown>) => {
          const w = this.o.walls?.() ?? { denyRead: [], denyWrite: [] };
          return ruleOnToolUse(tool, input, { cwd, home: process.env.HOME ?? "/", ...w });
        },
        onMessage: (m) => {
          const w = this.workers.get(id);
          if (!w) return;
          if (m.type === "assistant") {
            for (const b of ((m as any).message?.content ?? []) as any[]) {
              if (b?.type === "tool_use") {
                w.steps += 1;
                w.activity = String(b.name ?? "");
              } else if (b?.type === "text" && String(b.text ?? "").trim()) w.said = String(b.text).slice(-400);
            }
          }
          if (m.type === "result") {
            text = String((m as { result?: unknown }).result ?? "");
            if ((m as { is_error?: boolean }).is_error) failed = text.slice(0, 500) || "the worker failed";
            done(failed);
          }
        },
        onClosed: (error) => done(error ? error.message : failed),
        log: (s) => this.log(`worker ${id}: ${s}`),
      });
      this.workers.set(id, { id, parent: parentThreadId, title, startedAt: Date.now(), steps: 0, said: "", activity: "starting", session, stopped: false, endedAt: 0, state: "running" });
      session.start();
      session.send({ text: task });
      this.log(`worker ${id} started for ${parentThreadId}: ${title}`);
      onStarted?.(id);
    });
  }

  liveChild(childId: string): LiveChild | null {
    const w = this.workers.get(childId);
    return w && !w.endedAt ? this.childOf(w) : null;
  }

  endedChild(childId: string): { state: string; endedAt: number } | null {
    const w = this.workers.get(childId);
    return w?.endedAt ? { state: w.state, endedAt: w.endedAt } : null;
  }

  private childOf(w: Worker): LiveChild {
    return { id: w.id, parent: w.parent, title: w.title, activity: w.activity, steps: w.steps, said: w.said, startedAt: w.startedAt, background: true };
  }

  async subagentControl(childId: string, op: "steer" | "stop", text?: string): Promise<{ ok: boolean; error?: string }> {
    const w = this.workers.get(childId);
    if (w) {
      if (w.endedAt) return { ok: false, error: "that worker has already finished" };
      if (op === "steer") {
        if (!text?.trim()) return { ok: false, error: "nothing to tell it" };
        w.session.send({ text, priority: "now" });
        return { ok: true };
      }
      w.stopped = true;
      await w.session.interrupt().catch(() => undefined);
      w.session.close();
      return { ok: true };
    }
    if (op !== "stop") return { ok: false, error: "a Claude Code subagent cannot be steered" };
    for (const live of this.live.values()) {
      // Claude Code answers a stop for a task it does not have as if it had stopped it: only the owner is asked.
      const ids = live.translator.runningUnder(childId);
      if (!ids.length) continue;
      try {
        for (const id of ids) await live.session.stopTask(id);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }
    return { ok: false, error: "no such background task" };
  }

  detach(): Detached[] {
    return [];
  }

  /** A conversation's running background() workers (Claude Code's own subagents are its own). */
  liveChildren(parentThreadId: string): LiveChild[] {
    return [...this.workers.values()].filter((w) => w.parent === parentThreadId && !w.endedAt).map((w) => this.childOf(w));
  }

  // ------------------------------------------------------------------ the session, and its stream

  /**
   * vault-chat's tools for one session: the host catalog the engine answers,
   * plus vault-chat's own file tools, bound over the loopback MCP server. The
   * bearer it issues is handed to Claude Code only in the session's HTTP
   * headers, so it is never in argv, the environment or a file.
   */
  private async bindTools(threadId: string, t: ThreadState, w?: { workers: true } | null, was?: ProcessBootstrap | null): Promise<{ servers: Record<string, unknown>; allowed: string[]; revoke: () => Promise<void>; refresh: () => Promise<boolean> } | null> {
    if (!this.o.mcp || !this.h) return null;
    const catalog = async () => (await this.h!.toolCatalog("conversation", threadId)).filter((s) => !w || !NOT_FOR_WORKERS.has(s.name));
    const specs = await catalog();
    // A worker acts for the conversation that started it.
    const notify = (): NotifyScope | null => this.h?.notifyScope?.(threadId) ?? null;
    const services: ProcessServices = {
      ...(this.h.you ? { you: (since: number | null) => this.h!.you!({ threadId, since }) } : {}),
      env: () => ({}),
      fileWrite: async () => !!(await this.h?.fileWrite?.(threadId)),
    };
    // vault-chat's file tools, not Claude Code's: these are what enforce
    // realpath and the deny rules, the voice write gate and live edits.
    const files = await this.filesystem(t.cwd, this.o.fileTools ?? FILE_TOOLS_DEFAULT, services);
    const all = [...specs, ...files.specs];
    const scope = await this.o.mcp.bind(
      {
        specs: all,
        // Read again at each tools/list and after each call: the session lives
        // across turns, and a tool the agent makes (.vault-chat/tools) or a
        // catalog that changed reaches it at once, never a stale schema.
        current: async () => [...(await catalog()), ...files.specs],
        call: (name, args, context) =>
          files.specs.some((f) => f.name === name)
            ? files.call(name, args, context)
            : this.h
              ? Promise.resolve(this.h.toolCall(threadId, name, args, context.signal, notify())).then(keepPdf)
              : Promise.resolve({ ok: false, text: "Engine not ready." }),
      },
      services,
      was,
    );
    // An http server is told to always load here; an in-process one carries it
    // on its own tools (createSdkMcpServer's alwaysLoad). Either way it must:
    // Claude Code defers MCP tools behind its ToolSearch by default, and
    // ToolSearch is one of the built-ins this host turns off, so a deferred
    // tool reaches the model as a placeholder it can never open.
    const extra = Object.fromEntries(
      Object.entries(this.o.mcpServers?.(threadId) ?? {}).map(([n, c]) => {
        const cfg = c as Record<string, unknown>;
        return [n, cfg.type === "http" || cfg.type === "sse" ? { alwaysLoad: true, ...cfg } : cfg];
      }),
    );
    return {
      servers: {
        [MCP_SERVER]: {
          type: "http",
          url: scope.bootstrap.url,
          headers: { Authorization: scope.bootstrap.authorization },
          // Not deferred behind tool search: vault-chat's tools ARE the agent's hands.
          alwaysLoad: true,
          // A call can take minutes (RecordUI), not a few seconds.
          timeout: this.o.toolTimeoutMs ?? 6 * 3_600_000,
        },
        ...extra,
      },
      // Pre-approved per server, not per tool: the host's own policy decides
      // what a tool may do, and the list cannot go stale against the catalog.
      allowed: [MCP_SERVER, ...Object.keys(extra)].map((n) => `mcp__${n}`),
      revoke: scope.revoke,
      refresh: scope.refresh,
    };
  }

  /** Start (or resume) the thread's session now, before its next turn asks (a call or a page following its chat):
   *  that turn then pays no process start, spare claim or resume. */
  async warm(threadId: string): Promise<void> {
    await this.open(threadId);
  }

  /** Sessions being opened now: a second open of the same thread waits for the first (warm starts one early). */
  private opening = new Map<string, Promise<Live | null>>();

  /** The thread's live session, started (or resumed) if it is not up. */
  private open(threadId: string, attach?: HandedOver): Promise<Live | null> {
    const inflight = this.opening.get(threadId);
    if (inflight) return inflight;
    // Handed over: the next server runs this thread's session now (a second CLI on it would write the same session).
    // The turn waits, open in the log, and the next server takes it up as it does any turn a restart cut.
    if (this.handingOver) return new Promise<Live | null>(() => {});
    const p = this.openNow(threadId, attach).finally(() => {
      if (this.opening.get(threadId) === p) this.opening.delete(threadId);
    });
    this.opening.set(threadId, p);
    return p;
  }

  private async openNow(threadId: string, attach?: HandedOver): Promise<Live | null> {
    const t = this.threads[threadId];
    if (!t) return null;
    let existing = this.live.get(threadId);
    // Started before Carl's keys changed and nothing runs in it: resumed with the keys as they are now.
    if (existing && !existing.session.closed && this.keysStale(existing) && this.restartable(existing)) {
      this.log(`restarting ${threadId}: Carl's keys changed since its process started`);
      this.closeLive(threadId);
      existing = undefined;
    }
    if (existing && !existing.session.closed) {
      existing.lastUsed = Date.now();
      return existing;
    }
    if (existing) this.live.delete(threadId);
    this.makeRoom();
    // Claude Code no longer has its session: it goes on in a new one, told what was said before.
    if (t.sessionId && !attach && !sessionKept(this.cliConfigDir(), t.sessionId)) this.sessionGone(threadId, t);
    const earlier = t.sessionId || attach ? "" : await this.earlier(threadId, t);
    // (One handed over says where its tools are once it is attached, below.)
    let tools = attach ? null : await this.bindTools(threadId, t);
    // Rewritten at each session start, so a near-cap reminder and the import are current.
    const memory = writeClaudeMd(this.o.paths.configDir, this.o.vault);
    this.keepChats();
    const translator = new ClaudeTranslator(undefined, () => !!this.h?.readAloud?.(threadId));
    const openedAt = Date.now();
    // A session the last server handed over: what it knew of the process's background work.
    if (attach) translator.restore(attach.translator);
    for (const k of attach?.flagged ?? []) this.flagged.add(k);
    const so: ConstructorParameters<typeof ClaudeSession>[0] = {
      ...(this.o.relay ? { relay: this.o.relay } : {}),
      ...(attach ? { attach: { id: attach.relay, from: attach.from } } : {}),
      // The same outer sandbox pi runs in, with Claude Code's own config dir
      // carved back out: the state dir is read-only in there, and the CLI has to
      // be able to write its own config and (phase 6) keep its sign-in.
      cli: sandboxedCli({
        install: this.o.install,
        dir: this.o.paths.binDir,
        name: `claude-${threadId}`,
        sandbox: this.o.sandbox?.() ?? null,
        writable: [this.o.paths.configDir, t.cwd],
      }),
      cwd: t.cwd,
      model: t.model,
      ...(t.effort ? { effort: t.effort } : {}),
      // The thread's own instructions, and the rules of the folder it works in.
      instructions: [t.instructions, folderRules(t.cwd)].filter(Boolean).join("\n\n"),
      ...(t.sessionId ? { resume: t.sessionId } : {}),
      configDir: this.o.paths.configDir,
      // Its CLAUDE.md is the vault's memory, imported: Claude Code loads it
      // itself, so memory is in the cached part of the context and not in front
      // of every turn. 'user' here means OUR config dir, which holds only what
      // vault-chat wrote (nothing of Carl's own Claude Code setup).
      settingSources: ["user"],
      env: this.o.env(),
      // Claude Code asks permission for a write it was not pre-approved for, and
      // a session with nobody to ask treats that as a refusal — so the tools the
      // policy rules on are pre-approved here. Reads never needed it, which is
      // why only writes failed. The ruling is the hook's, not this list's.
      ...(tools || this.ownFileTools()
        ? {
            ...(tools ? { mcpServers: tools.servers as never } : {}),
            allowedTools: [...(tools?.allowed ?? []), ...OWN_TOOLS.filter((n) => this.ownFileTools() || !OWN_FILE_TOOLS.includes(n))],
          }
        : {}),
      // Every built-in off but the ones named here: the file tools (when they
      // are the host's choice) always under vault-chat's policy hook, and the
      // web search, which has no path to rule on.
      disallowedTools: CLAUDE_BUILTINS_OFF.filter((n) => !OWN_TOOLS.includes(n) || (!this.ownFileTools() && OWN_FILE_TOOLS.includes(n))),
      ...(this.ownFileTools()
        ? {
            // Claude Code's own file tools, under vault-chat's policy: the hook
            // rules on every call before it runs (session.ts onToolUse).
            onToolUse: async (tool: string, input: Record<string, unknown>, from: { agentId?: string }) => {
              if (!from.agentId) await this.begun(this.live.get(threadId));
              const w = this.o.walls?.() ?? { denyRead: [], denyWrite: [] };
              const why = ruleOnToolUse(tool, input, { cwd: t.cwd, home: process.env.HOME ?? "/", ...w });
              if (why) {
                if (from.agentId) this.refused.set(from.agentId, { at: Date.now(), why });
                return why;
              }
              // Read aloud: it talks, a worker does the work. Asked at every call, so the switch counts from the next one.
              const held = this.h?.readAloud?.(threadId) ? talkOnly(tool, input, from.agentId) : null;
              if (held) return held;
              // A live call: the talker's own foreground shell step is held to a few seconds (the voice never goes
              // quiet behind it); writing and background work run as always (filePolicy.ts onCallStep).
              const spoken = laptopByVoice(tool, input, from.agentId, this.h?.speaking?.(threadId));
              if (spoken) return spoken;
              const capped = onCallStep(tool, input, from.agentId);
              if (capped && !(await this.h?.fileWrite?.(threadId))) return { input: capped };
              return null;
            },
          }
        : {}),
      ...(this.h?.afterCompact ? { onCompacted: () => this.h!.afterCompact!(threadId) } : {}),
      // A tool the agent wrote with the runtime's own tools (a .vault-chat/tools
      // folder) joins its tools before its next step, as one written through a
      // vault-chat tool does (mcp/tools.ts).
      onWrote: async (w) => {
        await this.live.get(threadId)?.refreshTools?.();
        // The typecheck of the tree it edits runs beside it: what it has not seen yet comes back with this call.
        // And the box's standing preview opens the tree it edits, so its proof finds a warm page.
        const cwd = w.cwd ?? t.cwd;
        const files = w.file ? [w.file] : w.command ? await wroteFiles(w.command, cwd, w.ms ?? 0) : [];
        const who = `${threadId}/${w.agentId ?? ""}`;
        const [checked, preview] = await Promise.all([checkedBeside({ who, cwd, files, commit: /\bgit\b[^\n]*\bcommit\b/.test(w.command ?? "") }).catch(() => ""), previewBeside({ who, cwd, ...(w.file ? { file: w.file } : {}) }).catch(() => "")]);
        return [checked, preview].filter(Boolean).join("\n");
      },
      // A ship request queued by this chat or one of its workers: the box waits for its result (engine.ts ship wakes).
      onToolDone: (tool, input, response, agentId) => [this.shipSubmitted(threadId, tool, input, response, agentId), this.endedNote(threadId)].filter(Boolean).join("\n\n") || null,
      onToolFailed: async () => this.endedNote(threadId),
      // Read aloud, and what he is hearing is about to run out: it knows that before its next step.
      onStepDone: () => this.h?.quietSoon?.(threadId) ?? null,
      onWorkerCompacting: (agentId) => translator.compactionStarted(agentId),
      onCommandEnded: (c) => {
        const live = this.live.get(threadId);
        if (live) (live.ended ??= []).push(c);
        this.log(`thread ${threadId}: a command was ended at the memory limit (${c.mb} MB, ${c.own ? "its own limit" : "all chats'"}): ${c.cmd.slice(0, 120)}`);
        this.ev({ kind: "commandEnded", threadId });
      },
      onPrompt: async () => {
        const live = this.live.get(threadId);
        if (!live) return "";
        const keys = this.keysNote(threadId, live);
        const update = memoryUpdate(this.o.vault, live.memory);
        if (update) live.memory = update.mark;
        return [keys, update?.text ?? "", this.endedNote(threadId), (await this.h?.untold?.(threadId)) ?? ""].filter(Boolean).join("\n\n");
      },
      onMessage: (m) => {
        if (this.live.get(threadId)?.session === session) this.onMessage(threadId, m);
      },
      // Only this session's own end: one closed and replaced (heardOnly starts the thread again at once) ends after
      // its successor is up, and must not take the successor's turn with it.
      onClosed: (error) => {
        if (this.live.get(threadId)?.session === session) this.onClosed(threadId, error);
      },
      log: (s) => this.log(s),
    };
    // A new chat takes the parked process (warmSpare): no process start, tool load or MCP handshake before its first
    // word. Anything else (a resumed session, no spare for its folder, a refused claim) starts as before.
    let session: ClaudeSession | null = null;
    const spareEnvAt = this.spare?.envAt ?? 0;
    const spare = !t.sessionId && !attach ? await this.takeSpare(t.cwd) : null;
    if (spare) {
      const t0 = Date.now();
      if (await spare.claim(so)) session = spare;
      this.log(`spare ${session ? "claimed" : "refused"} for ${threadId} in ${Date.now() - t0} ms`);
    }
    if (!session) session = new ClaudeSession(so);
    // When its environment was read: a claimed spare's at its prewarm, a handed-over process's on the server that
    // started it (0: unknown), else now (so.env above).
    const envAt = session === spare ? spareEnvAt : attach ? (attach.envAt ?? 0) : openedAt;
    const live: Live = { id: threadId, session, translator, turnId: null, lastUsed: Date.now(), pending: new Map(), revoke: tools?.revoke ?? null, refreshTools: tools?.refresh ?? null, memory, envAt, ...(earlier ? { earlier } : {}) };
    this.live.set(threadId, live);
    if (session !== spare) session.start();
    // Attached, the CLI still has the last server's tools: this server's, at the same address. At another one Claude Code
    // drops the old connection, and a worker already running keeps that one for good (12-25: "not connected" until it
    // was resumed, after every update).
    if (attach) {
      tools = await this.bindTools(threadId, t, null, await session.mcpAddress(MCP_SERVER));
      Object.assign(live, { revoke: tools?.revoke ?? null, refreshTools: tools?.refresh ?? null });
      if (tools) {
        await session.setMcpServers(tools.servers as Record<string, unknown>);
        await session.reconnectMcp(MCP_SERVER);
      }
    }
    // The next new chat in this folder gets a spare too.
    void this.warmSpare(t.cwd);
    // What the runtime calls its models, asked once per box: the picker shows
    // those names, so vault-chat never keeps a version number of its own.
    // Asked again on a new session once the answer is over an hour old, so a
    // model Anthropic ships (once the bundled runtime knows it) shows up on a
    // box that never restarts.
    if (Date.now() - this.modelsAskedAt > MODELS_REFRESH_MS) {
      this.modelsAskedAt = Date.now();
      void this.learnModels(session);
    }
    return live;
  }

  /** Claude Code no longer has this thread's session: its next one is new (openNow). */
  private sessionGone(threadId: string, t: ThreadState): void {
    this.log(`thread ${threadId}: Claude Code no longer has its session ${t.sessionId}; it goes on in a new one`);
    t.sessionId = null;
    this.save();
  }

  /** What a new session of this thread must be told: "" when nothing was said in it yet. */
  private async earlier(threadId: string, t: ThreadState): Promise<string> {
    try {
      if (!readEntries(t.file, true).some((e) => e.type === "message")) return "";
      return (await this.h?.earlier?.(threadId)) ?? "";
    } catch (e) {
      // As the "you" layer: context, never a reason to lose the turn.
      this.log(`the earlier conversation of ${threadId} failed: ${(e as Error).message}`);
      return "";
    }
  }

  /** A parked Claude Code process for the next new chat in a folder (one at a time; ClaudeSession.prewarm). */
  private spare: { cwd: string; session: ClaudeSession; ready: Promise<boolean>; envAt: number } | null = null;

  /** Park a process for the next new chat in `cwd` (the vault's own folder at start; each chat's after it opens). */
  warmSpare(cwd: string): Promise<boolean> {
    if (this.spare?.cwd === cwd) return this.spare.ready;
    if (process.env.VC_CLAUDE_SPARE === "off" || this.cannotRun()) return Promise.resolve(false);
    this.spare?.session.dropSpare();
    const envAt = Date.now();
    const own = this.ownFileTools();
    const extra = Object.keys(this.o.mcpServers?.("") ?? {});
    const session = new ClaudeSession({
      ...(this.o.relay ? { relay: this.o.relay } : {}),
      cli: sandboxedCli({ install: this.o.install, dir: this.o.paths.binDir, name: "claude-spare", sandbox: this.o.sandbox?.() ?? null, writable: [this.o.paths.configDir, cwd] }),
      cwd,
      model: "haiku",
      configDir: this.o.paths.configDir,
      settingSources: ["user"],
      env: this.o.env(),
      allowedTools: [...(this.o.mcp ? [MCP_SERVER, ...extra].map((n) => `mcp__${n}`) : []), ...OWN_TOOLS.filter((n) => own || !OWN_FILE_TOOLS.includes(n))],
      disallowedTools: CLAUDE_BUILTINS_OFF.filter((n) => !OWN_TOOLS.includes(n) || (!own && OWN_FILE_TOOLS.includes(n))),
      // Placeholders: the claim puts the thread's own in (the hooks call whichever are there then).
      ...(own ? { onToolUse: async () => null } : {}),
      onPrompt: async () => "",
      onCompacted: async () => "",
      onStepDone: () => null,
      onWrote: async () => {},
      onMessage: () => {},
      onClosed: () => {},
      log: (s) => this.log(s),
    });
    const ready = session.prewarm().then(
      () => true,
      (e) => {
        this.log(`no spare for ${cwd}: ${(e as Error).message}`);
        if (this.spare?.session === session) this.spare = null;
        return false;
      },
    );
    this.spare = { cwd, session, ready, envAt };
    return ready;
  }

  /** The parked process for `cwd`, once it is up (null: none). */
  private async takeSpare(cwd: string): Promise<ClaudeSession | null> {
    const s = this.spare;
    if (!s || s.cwd !== cwd) return null;
    // Parked before Carl's keys changed: its environment has the old ones.
    if (this.keysStale(s)) {
      this.spare = null;
      s.session.dropSpare();
      return null;
    }
    this.spare = null;
    return (await s.ready) ? s.session : null;
  }

  /**
   * The models a chat can run on. The runtime's own list, newest of each family
   * (claude/models.ts pickerModels) — until a session has answered, the three
   * aliases under names that cannot be wrong.
   */
  models(): ModelChoice[] {
    return this.modelRows.length ? this.modelRows : FALLBACK_MODELS;
  }

  /** Ask the CLI for its models with a throwaway process (no chat needed). */
  async refreshModels(): Promise<void> {
    if (process.env.VC_CLAUDE_MODEL_ASK === "off" || this.cannotRun()) return;
    this.modelsAskedAt = Date.now();
    const cwd = this.o.vault || this.o.paths.configDir;
    await this.learnModels({ models: () => askModels({ cli: this.probeCli(this.o.install.cli), cwd, env: this.o.env() }) });
    this.log(`model list asked: ${this.models().map((m) => m.name).join(", ")}`);
  }

  /** `cli` behind this box's sandbox, as sessions run it. */
  private probeCli(cli: string): string {
    return sandboxedCli({ install: { ...this.o.install, cli }, dir: this.o.paths.binDir, name: "claude-models", sandbox: this.o.sandbox?.() ?? null, writable: [this.o.paths.configDir] });
  }

  /** How many models a candidate CLI lists to this server (cliUpdate.ts: it is not swapped in unless some). */
  async triesCli(cli: string): Promise<number> {
    return (await askModels({ cli: this.probeCli(cli), cwd: this.o.paths.configDir, env: this.o.env() }))?.length ?? 0;
  }

  /** The CLI was swapped: the parked process is the old one, and the list may have changed. */
  async cliChanged(version: string): Promise<void> {
    this.o.install.version = version;
    this.spare?.session.dropSpare();
    this.spare = null;
    this.side.dropWarm();
    if (this.o.vault) void this.warmSpare(this.o.vault);
    await this.refreshModels();
  }

  private async learnModels(session: Pick<ClaudeSession, "models">): Promise<void> {
    const rows = await session.models().catch(() => null);
    if (!rows?.length) {
      this.modelsAskedAt = 0; // not answered: the next session asks again
      return;
    }
    const all = rows.map((r) => ({
      id: String(r.value ?? ""),
      name: modelName(r),
      efforts: (r.supportsEffort === false ? [] : (r.supportedEffortLevels ?? EFFORTS)).filter(isEffort),
    }));
    const picked = pickerModels(all.filter((m) => m.id && m.name));
    if (!picked.length) return;
    if (JSON.stringify(picked) === JSON.stringify(this.modelRows)) return;
    this.modelRows = picked;
    this.log(`models changed: ${picked.map((m) => m.name).join(", ")}`);
    // Kept, so a box that has run a turn once shows the real names from boot
    // rather than the fallback until the first session of the day.
    try {
      writeAtomic(modelsFile(this.o.paths.threadsFile), JSON.stringify(picked, null, 1));
    } catch (e) {
      this.log(`could not save the model list: ${(e as Error).message}`);
    }
  }

  /** Whether this box lets Claude Code use its own file tools (see the option). */
  private ownFileTools(): boolean {
    // The default now: pi owned the host's file tools and pi is gone, so a
    // session uses Claude Code's own — ruled by vault-chat's policy before
    // every call (ruleOnToolUse, through the PreToolUse hook).
    return this.o.ownFileTools !== false;
  }

  private push(live: Live, s: SessionSend, entry: Omit<Pushed, "sent">): string {
    const uuid = randomUUID();
    live.pending.set(uuid, { ...entry, sent: s, ...(s.priority ? { priority: s.priority } : {}) });
    try {
      live.session.send({ ...s, text: [live.earlier, s.text].filter(Boolean).join("\n\n"), uuid });
    } catch (e) {
      // It was never sent, so it is not waiting for delivery either.
      live.pending.delete(uuid);
      throw e;
    }
    live.earlier = "";
    live.lastUsed = Date.now();
    return uuid;
  }

  /** A session ended without taking what was pushed to it: a new one takes it, in the same turn. */
  private async revive(threadId: string, was: Live): Promise<void> {
    const waiting = [...was.pending.entries()];
    this.log(`thread ${threadId}: its session ended before taking ${waiting.length} message(s); a new one takes them`);
    try {
      const live = await this.open(threadId);
      if (!live) return;
      live.revived = true;
      live.turnId ??= was.turnId;
      if (was.thinking && was.thinking !== live.thinking) {
        live.thinking = was.thinking;
        void live.session.setThinking(was.thinking);
      }
      for (const [id, { sent, ...entry }] of waiting) {
        const now = this.push(live, sent, entry);
        if (id === was.opener) live.opener = now;
      }
    } catch (e) {
      this.log(`thread ${threadId}: no new session: ${(e as Error).message}`);
      if (was.turnId) this.ev({ kind: "threadLost", threadId });
    }
  }

  /**
   * Claude Code has consumed these pushed messages, so each becomes the feed's
   * user entry now — not when it was pushed. That is what makes a queued
   * message pending in the chat until its turn takes it, exactly as with pi:
   * the entry (and the pointer the feed writes for it) is the delivery.
   */
  private deliver(live: Live, t: ThreadState, uuids: unknown): void {
    for (const u of Array.isArray(uuids) ? uuids : [uuids]) {
      const p = typeof u === "string" ? live.pending.get(u) : undefined;
      if (!p) continue;
      live.pending.delete(u as string);
      live.revived = false;
      this.writeUserEntry(t, p.text, p.request, p.images);
    }
  }

  /**
   * What Carl did elsewhere since this thread last heard (server/activity.ts).
   * pi's extension asks the host for this before every prompt; Claude Code has
   * no extension, so the host asks and puts it in the prompt itself — which
   * also means it stays in Claude Code's own session from then on, as pi's
   * `vc-you` entry does.
   */
  private async youLayer(threadId: string, t: ThreadState): Promise<string> {
    if (!this.h?.you) return "";
    try {
      const r = await this.h.you({ threadId, since: t.youUntil ?? null });
      if (Number(r?.until) > 0) {
        t.youUntil = Number(r.until);
        this.save();
      }
      return String(r?.text ?? "").trim();
    } catch (e) {
      // Never lose a turn over it: the layer is context, not the message.
      this.log(`the "you" layer for ${threadId} failed: ${(e as Error).message}`);
      return "";
    }
  }

  /** Carl's message, as the feed's user entry (the client's identity rides on it). */
  private writeUserEntry(t: ThreadState, text: string, request: UserRequest | undefined, images: string[]): void {
    const content: Record<string, unknown>[] = [{ type: "text", text }];
    for (const url of images) {
      const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
      if (m) content.push({ type: "image", data: m[2], mimeType: m[1] });
    }
    appendEntries(t.file, [{ type: "message", message: { role: "user", content, ...(request ? { vcRequest: request } : {}) } }]);
  }

  /** A turn keeps the effort it began with (Claude Code), so once it is under way the session's own is set again: for the
   *  workers it starts. */
  private async begun(live: Live | undefined): Promise<void> {
    if (live?.thinking !== "quick") return;
    live.thinking = "default";
    await live.session.setThinking("default");
  }

  private onMessage(threadId: string, m: SDKMessage): void {
    const live = this.live.get(threadId);
    const t = this.threads[threadId];
    if (!live || !t) return;
    live.lastUsed = Date.now();
    // It was asked to resume a session Claude Code does not have: nothing was taken, and it ends now.
    if (m.type === "result" && (m as any).is_error && NO_SESSION.test(JSON.stringify([(m as any).errors, (m as any).result]))) {
      live.session.close();
      this.onClosed(threadId, new Error("No conversation found with session ID"));
      return;
    }
    // Which of our pushed messages this turn has taken, in the order it took them.
    const stamped = (m as any).user_message_uuids ?? (m as any).user_message_uuid;
    if (stamped !== undefined) this.deliver(live, t, stamped);
    // An unprompted turn (a background task finished while idle) is a turn too.
    if (!live.turnId && m.type === "stream_event" && (m as any).event?.type === "message_start") {
      live.turnId = randomUUID();
      this.ev({ kind: "turnStarted", threadId, turnId: live.turnId });
    }
    if (m.type === "stream_event" && !m.parent_tool_use_id && (m.event as { type?: string }).type === "message_stop") void this.begun(live);
    for (const e of live.translator.step(m)) this.apply(threadId, live, t, e);
  }

  private apply(threadId: string, live: Live, t: ThreadState, e: Emit): void {
    switch (e.kind) {
      case "entry":
        appendEntries(t.file, [e.entry]);
        // What compact() waits for (it returns at the command's own end).
        if ((e.entry as { type?: string }).type === "compaction") {
          const w = this.compactWaits.get(threadId);
          if (w) w.landed = true;
        }
        return;
      case "live": {
        const w = this.compactWaits.get(threadId);
        if (w && e.ev.type === "compaction_end" && e.ev.errorMessage) w.error = String(e.ev.errorMessage);
        this.ev({ kind: "pi", threadId, ev: e.ev });
        return;
      }
      case "workerNotice":
        // A quiet "⏰" line (via wake, like the old delegate reports), in the log before the reply it wakes.
        this.writeUserEntry(t, e.text, { v: 1, clientId: `worker-${randomUUID()}`, via: "wake" }, []);
        return;
      case "usage":
        this.ev({ kind: "usage", threadId, usage: e.usage });
        return;
      case "session":
        if (t.sessionId !== e.id) {
          t.sessionId = e.id;
          this.save();
        }
        return;
      case "authRefused":
        if (this.offLogin(threadId, live, e.error)) return;
        // Known now, not when the turn ends: the runtime would keep retrying it.
        this.auth = { ok: false, error: e.error };
        this.ev({ kind: "signInRefused", threadId, error: e.error });
        return;
      case "rateLimit":
        this.limit = { status: e.status, resetsAt: e.resetsAt, kindOfLimit: e.kindOfLimit };
        this.limitAt = Date.now();
        this.emit("rateLimit", this.limit);
        // The plan usage the context ring shows, kept from every turn (no request).
        notePlanLimit({ rateLimitType: e.kindOfLimit, utilization: e.utilization, resetsAt: e.resetsAt, windows: e.windows });
        return;
      case "done": {
        if (e.status === "failed" && this.offLogin(threadId, live, e.error)) return;
        // Every turn is a check of the sign-in: one the API refused says so (the
        // translator judges that, where the whole request is in view), and one
        // that finished says the token is good.
        if (e.refused) this.auth = { ok: false, error: String(e.error ?? "").slice(0, 300) || null };
        else if (e.status === "completed") this.auth = { ok: true, error: null };
        // A turn that got its answer is room again, whatever the last event said.
        if (e.status === "completed" && this.limit?.status === "rejected") this.limit = { ...this.limit, status: "allowed" };
        // What is still pending was never consumed by this turn (it is queued
        // for the next one, or was taken back), so nothing is delivered here.
        // Only Claude Code's own uuid stamp says a message has been taken.
        const turnId = live.turnId;
        live.turnId = null;
        // A /compact is a turn with no model message (no turn id): its end is compact()'s.
        if (!turnId) this.compactWaits.get(threadId)?.end();
        // The plan usage, read again in the background when stale, so the context ring has it before it opens.
        refreshPlanUsage();
        this.ev({ kind: "turnCompleted", threadId, turnId, status: e.status, error: e.error, ...(e.limited ? { limited: true } : {}), ...(e.transient ? { transient: true } : {}) });
        return;
      }
    }
  }

  /** Carl's claude.ai sign-in stopped working in this turn: its session ends, and the engine resumes the turn on the token. */
  private offLogin(threadId: string, live: Live, error: string | null): boolean {
    if (!live.turnId || !loginLost(error, !this.keysStale(live))) return false;
    live.session.close();
    this.onClosed(threadId, null);
    return true;
  }

  private onClosed(threadId: string, error: Error | null): void {
    const live = this.live.get(threadId);
    this.live.delete(threadId);
    void live?.revoke?.().catch(() => undefined);
    if (error) this.log(`thread ${threadId} ended: ${error.message}`);
    // Its background workers and commands ended with it (a crash, a kill; on a server's own shutdown they were
    // taken before, takeCutWork): the chat is told and takes the workers up again (engine.ts recordCutWork).
    const cut = live?.translator.takeRunning();
    if (cut && (cut.workers.length || cut.commands.length)) this.ev({ kind: "workCut", threadId, work: cut });
    const t = this.threads[threadId];
    if (t?.sessionId && error && NO_SESSION.test(error.message)) this.sessionGone(threadId, t);
    // It ended before the turn began (or between turns, with messages waiting): they go to a new session. Once: a
    // session that ends every time is the engine's to give up on.
    if (live?.pending.size && !live.revived && !this.goingDown && (!live.turnId || live.pending.has(live.opener ?? ""))) return void this.revive(threadId, live);
    if (!live?.turnId) return;
    // It died mid-turn: the engine marks that turn cut and resumes it, as it does for pi.
    this.ev({ kind: "threadLost", threadId });
  }

  /** Raise a BackendEvent (tests and the engine read these). */
  ev(e: BackendEvent): void {
    this.emit("event", e);
  }

  private makeRoom(): void {
    const max = this.o.maxSessions ?? 4;
    while (this.live.size >= max) {
      // A session with background work running is never closed for room: closing it would end that work.
      const oldest = [...this.live.values()].filter((l) => !l.turnId && !l.translator.workers()).sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!oldest) return; // every session is in a turn: the cap bends rather than cutting work short
      this.closeLive(oldest.id);
    }
  }

  /** Agent-tool workers of a conversation's session, as evidence says they are (workers.ts): live task notices weighed against the transcripts. */
  workerReport(parentThreadId: string, o: { all?: boolean; now?: number } = {}): WorkerRow[] {
    const sessionId = this.threads[parentThreadId]?.sessionId;
    if (!sessionId) return [];
    const translator = this.live.get(parentThreadId)?.translator;
    const now = o.now ?? Date.now();
    return recentRows(readWorkers(this.o.paths.configDir, sessionId, (id) => translator?.taskView(id) ?? null, now), now, o.all);
  }

  /** The session's transcript dirs (its subagents/ dirs, else the session dir where they will appear): box:jobs' watch. */
  workerDirs(parentThreadId: string): string[] {
    const sessionId = this.threads[parentThreadId]?.sessionId;
    if (!sessionId) return [];
    return sessionDirs(this.o.paths.configDir, sessionId).map((d) => (existsSync(join(d, "subagents")) ? join(d, "subagents") : d));
  }

  /** What `read` makes of one worker's own transcript file (null: no transcript yet). */
  private workerFile<T>(sessionId: string, id: string, read: (file: string) => T): T | null {
    for (const dir of subagentDirs(this.o.paths.configDir, sessionId)) {
      const file = join(dir, `agent-${id}.jsonl`);
      try {
        if (existsSync(file)) return read(file);
      } catch {
        /* torn or gone: next tick */
      }
    }
    return null;
  }

  /**
   * No silent dead worker (report 37, lever 4): every 15 s, each worker this process knows of is weighed (workers.ts
   * stallOf); one that stopped waiting on background work that ended, stopped right after a refusal, or went quiet
   * wakes its chat, once, across server updates too (the engine's durable wake, whose line is the one he sees), so the chat resumes it within
   * about a minute instead of whenever someone looks.
   */
  watchWorkers(now = Date.now()): void {
    for (const [threadId, live] of this.live) {
      const t = this.threads[threadId];
      if (!t?.sessionId) continue;
      for (const w of live.translator.workerViews()) {
        if (w.view.status === "failed" || w.view.status === "stopped") continue;
        const refused = this.refused.get(w.id) ?? null;
        if (w.view.status === "completed" && !refused) continue;
        const f = this.workerFile(t.sessionId, w.id, fileFacts);
        if (!f) continue;
        const dead = stall({ ...w, refused }, f, now), st = dead ?? stall({ ...w, refused }, f, now, this.h?.readAloud?.(threadId));
        const key = `${t.sessionId}:${w.id}:${f.lastAt}${dead ? "" : ":slow"}`;
        if (!st || this.flagged.has(key)) continue;
        this.flagged.add(key);
        this.refused.delete(w.id);
        this.log(`worker ${w.id} of ${threadId} ${st.why}: waking its chat`);
        this.ev({ kind: "workerStalled", threadId, worker: { id: w.id, title: w.title }, ...st, ...(dead ? {} : { slow: true }) });
      }
    }
  }

  /**
   * After a Bash call: a ship request it queued (~/agent-work/<project>/bin/submit says "submitted <...>/ship-requests/
   * <name>.req") becomes the box's own wait for <...>/ship-results/<name>.result (engine.ts, a durable ship wake): the
   * submitter is told not to wait, so no worker sits in a wait loop that a restart kills.
   */
  private shipSubmitted(threadId: string, tool: string, input: Record<string, unknown>, response: unknown, agentId?: string): string | null {
    const command = String(input?.command ?? "");
    if (tool !== "Bash" || !/\b(submit|mockup)\b/.test(command)) return null;
    const out = typeof response === "string" ? response : JSON.stringify(response ?? "");
    const title = agentId ? (this.live.get(threadId)?.translator.workerViews().find((w) => w.id === agentId)?.title ?? agentId) : "";
    const who = { since: Date.now(), ...(agentId ? { agentId, title } : {}) };
    // `mockup add`: the box waits for what the Mockup says about the change, for as long as it is in.
    for (const [, result, name] of /\bmockup\b.*\badd\b/.test(command) ? out.matchAll(/the box waits on (\/[^\s"\\]+\/told\/([\w.-]+)\.result) for you/g) : [])
      this.ev({ kind: "shipSubmitted", threadId, name: name!, mockup: true, result: result!, ...who });
    const m = /submitted (\/[^\s"\\]+\/ship-requests\/([\w.-]+)\.req)/.exec(out);
    if (!m) return null;
    const name = m[2]!;
    const result = join(dirname(dirname(m[1]!)), "ship-results", `${name}.result`);
    const request = shipRequestTitle(m[1]!, result);
    this.ev({ kind: "shipSubmitted", threadId, name, ...(request ? { request } : {}), result, ...who });
    return (
      `vault-chat: the box now waits for ${result} and wakes ${agentId ? "your chat, which resumes you with it," : "you"} the moment it lands. ` +
      `Do not wait for it yourself (no wait loop, Monitor or StartJob): finish what else this change needs, then end your turn with one line saying it is submitted.`
    );
  }

  /**
   * A ship result landed for a worker: whether its chat should resume it now. "busy": it is mid-run (a tool or model
   * call open), so ask again later; "saw": its transcript names the result since it landed (it read it, or its own
   * wait reported it); null: it is stopped and has not seen it.
   */
  shipWaiter(threadId: string, agentId: string, needle: string, since: number): "busy" | "saw" | null {
    const sessionId = this.threads[threadId]?.sessionId;
    const file = sessionId ? this.workerFile(sessionId, agentId, (f) => ({ raw: readFileSync(f, "utf8"), mtimeMs: statSync(f).mtimeMs })) : null;
    if (!file) return null;
    for (const line of file.raw.split("\n")) {
      if (!line.includes(needle)) continue;
      const at = Date.parse(/"timestamp":"([^"]+)"/.exec(line)?.[1] ?? "") || 0;
      if (at >= since) return "saw";
    }
    const f = transcriptFacts(file.raw, file.mtimeMs);
    return (f.pending || modelCallOpen(f, this.live.get(threadId)?.translator.compactingSince(agentId))) && Date.now() - f.lastAt < 15 * 60_000 ? "busy" : null;
  }

  private reapIdle(): void {
    const idle = this.o.idleMs ?? 10 * 60_000;
    const now = Date.now();
    // A session with a wakeup or cron job of its own pending stays warm: closing it would drop the wakeup.
    for (const live of [...this.live.values()]) if (!live.turnId && !live.translator.workers() && live.translator.scheduledUntil(now) <= now && now - live.lastUsed > idle) this.closeLive(live.id);
    // Started before Carl's keys changed: closed as soon as nothing runs in it (its next turn resumes it with the
    // keys as they are now), not after the idle wait, so a chat in steady use gets them too. Never mid hand-over.
    if (this.handingOver || this.paused.length) return;
    for (const live of [...this.live.values()]) {
      if (!this.keysStale(live) || !this.restartable(live, now)) continue;
      this.log(`closing ${live.id}: Carl's keys changed since its process started (its next turn resumes it)`);
      this.closeLive(live.id);
    }
    const s = this.spare;
    if (s && this.keysStale(s)) {
      this.spare = null;
      s.session.dropSpare();
      void this.warmSpare(s.cwd);
    }
  }

  /** Its process read its environment before Carl's keys last changed (or his Claude sign-in came or went). */
  private keysStale(l: { envAt: number }): boolean {
    return l.envAt < Math.max(this.o.keysChangedAt?.() ?? 0, loginChangedAt());
  }

  /** Nothing runs in it that closing would cut: no turn, nothing queued, no background work, no wakeup of its own. */
  private restartable(l: Live, now = Date.now()): boolean {
    return !this.busyLive(l) && !l.translator.workers() && l.translator.scheduledUntil(now) <= now;
  }

  /**
   * The line a turn carries when Carl's keys changed after this thread was told them (its instructions name the keys
   * as they were): names only, never a value. A session that could not restart yet (work ran in it) is told to use
   * StartJob, which reads the store fresh, until it does; said once per change.
   */
  private keysNote(threadId: string, live: Live): string {
    const t = this.threads[threadId];
    const changed = this.o.keysChangedAt?.() ?? 0;
    if (!t || changed <= (t.keysToldAt ?? 0)) return "";
    const names = (this.o.keyNames?.() ?? []).map((k) => `$${k}`).join(", ") || "none";
    if (this.keysStale(live)) {
      if (live.keysNoted === changed) return "";
      live.keysNoted = changed;
      return (
        `Carl's saved API keys changed after this chat's Claude Code process started, so its shell (Bash, workers, ` +
        `subagents) still has them as they were. It restarts with the new ones once nothing runs in it; until then run ` +
        `a command that needs a new or changed key through StartJob (it reads the key store fresh). Keys now: ${names}.`
      );
    }
    t.keysToldAt = changed;
    this.save();
    return `Carl's saved API keys changed since this chat began; your shell has them as they are now: ${names}. Use them by name; never print their values.`;
  }

  /** The commands of this chat ended at the memory limit that the model has not been told of, once. */
  private endedNote(threadId: string): string {
    const all = this.live.get(threadId)?.ended?.splice(0) ?? [];
    return all.length ? `vault-chat: ${all.map(endedText).join("\n")}\nDo not simply run it again: have it use less memory first (fewer browsers, tests or workers at once), and close what it opens.` : "";
  }

  private closeLive(threadId: string): void {
    const live = this.live.get(threadId);
    if (!live) return;
    this.live.delete(threadId);
    live.session.close();
    // Its tools go with it: the bearer stops working the moment the session does.
    void live.revoke?.().catch(() => undefined);
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.o.paths.threadsFile), { recursive: true });
      // Whole or not at all: a piece of it reads as no threads, and every chat would start over.
      writeAtomic(this.o.paths.threadsFile, JSON.stringify(this.threads, null, 1), `${this.o.paths.threadsFile}.${process.pid}.tmp`);
    } catch (e) {
      this.log(`could not save thread ids: ${(e as Error).message}`);
    }
  }
}

/**
 * The prompt: the host's context above Carl's words, and the "you" layer below
 * them — the order pi's own extension uses, so the model reads the same shape.
 */
function promptOf(texts: string[], context?: string, you?: string): string {
  return [context?.trim(), texts.filter(Boolean).join("\n\n"), you?.trim()].filter(Boolean).join("\n\n");
}

/** How long a learned model list is trusted before a new session asks again. */
const MODELS_REFRESH_MS = 60 * 60 * 1000;

/** Beside the thread ids: the runtime's model list, as last learned. */
const modelsFile = (threadsFile: string) => join(dirname(threadsFile), "models.json");

function readModels(file: string): ModelChoice[] {
  try {
    const rows = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    return Array.isArray(rows) ? rows.filter((m) => m && typeof m.id === "string" && typeof m.name === "string").map((m) => ({ id: m.id, name: m.name, efforts: (Array.isArray(m.efforts) ? m.efforts : []).filter(isEffort) })) : [];
  } catch {
    return [];
  }
}

function readJson(file: string): Record<string, ThreadState> {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) ?? {}) : {};
  } catch {
    return {};
  }
}
