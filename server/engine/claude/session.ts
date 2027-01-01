// One warm Claude Code session, as the host drives it.
//
// Why warm: the spike measured ~290 ms to start a session and 13–40 ms from a
// pushed message to the first token on one already running. So a live
// conversation keeps its session, and messages are pushed into its streaming
// input rather than starting a process per turn.
//
// Streaming input is also what makes vault-chat's four controls native, with no
// queue of the box's own (measured in the spike):
//   steer      push with no priority — folded into the running turn right after
//              the current tool result;
//   queue      push with priority:"later" — its own next turn;
//   take back  cancelAsyncMessage(uuid) — withdrawn if not delivered yet;
//   stop       interrupt() — returns in ~5 ms, and the session still takes input.
import { BUILTIN_TOOL_NAMES, prewarm, query, type ModelInfo, type SpareProcess, type Options, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import type { Effort } from "../backend";
import { PDF_TOOLS, showPdf } from "./pdfAnswer";
import type { EndedCommand, RelayHost, RelayProcess } from "./relay";

/** Ask a CLI what models it has, with no message sent and no session kept. Null: it did not answer. */
export async function askModels(o: { cli: string; cwd: string; env: Record<string, string | undefined> }, timeoutMs = 60_000): Promise<ModelInfo[] | null> {
  let done = () => {};
  const closed = new Promise<void>((r) => (done = r));
  const silent = (async function* (): AsyncGenerator<SDKUserMessage> {
    await closed;
  })();
  let timer: NodeJS.Timeout | undefined;
  let q: Query | null = null;
  try {
    q = query({ prompt: silent, options: { pathToClaudeCodeExecutable: o.cli, cwd: o.cwd, env: o.env, settingSources: [] } });
    const late = new Promise<null>((r) => (timer = setTimeout(r, timeoutMs, null)));
    return await Promise.race([q.supportedModels(), late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    done();
    q?.close();
  }
}

export type SessionSend = {
  text: string;
  /** data: URLs, sent as the API's image blocks. */
  images?: string[];
  /** Our id for this message, so it can be withdrawn and matched in the result. */
  uuid?: string;
  /** "later": its own next turn (a follow-up). Absent: folded into the running turn (a steer). */
  priority?: "later" | "now";
};

export type SessionOptions = {
  /** What answers --version (server/engine/claude/install.ts). */
  cli: string;
  cwd: string;
  model: string;
  /** How hard it thinks (Carl's control beside the model). Absent: the model's own default. */
  effort?: Effort;
  /** Appended to Claude Code's own system prompt. */
  instructions?: string;
  /** Resume this Claude Code session; absent starts a new one. */
  resume?: string;
  /** Claude Code's own config dir, kept away from Carl's ~/.claude (the spike: settingSources:[] still loads user plugins and skills). */
  configDir: string;
  env: NodeJS.ProcessEnv;
  mcpServers?: Options["mcpServers"];
  /** Tools the run may use without asking (vault-chat's MCP server). */
  allowedTools?: string[];
  /** Claude Code's built-ins we replace with vault-chat's policy-enforcing ones. */
  disallowedTools?: string[];
  /**
   * Context for the next prompt that the session does not have yet — memory
   * Carl changed after it started reading its CLAUDE.md. Returning "" adds
   * nothing.
   */
  onPrompt?: () => Promise<string>;
  /**
   * The host's ruling on a tool call before it runs: a reason to refuse it, or
   * null to let it through. This is how vault-chat's one path policy can hold
   * over Claude Code's OWN file tools — its realpath and deny rules, the other
   * vaults' walls, the voice write gate — instead of replacing those tools.
   * Measured against the CLI before it was relied on: the hook sees the resolved
   * input and a refusal really does stop the call.
   */
  onToolUse?: (tool: string, input: Record<string, unknown>, from: { agentId?: string }) => Promise<string | null | { input: Record<string, unknown> }>;
  /**
   * One of the runtime's own tools that can write (Bash, Write, Edit) has run:
   * awaited before the session goes on, so the host can bring what it may have
   * changed (a vault tool the agent wrote) into the session first. What it
   * returns is context for the model's next step (the typecheck that ran beside
   * the edit, server/checksBeside.ts).
   */
  onWrote?: (w: { tool: string; file?: string; command?: string; ms?: number; cwd?: string; agentId?: string }) => Promise<string | void>;
  /** After a Bash call (the chat's or a worker's, `agentId`): text to hand back to the caller (additionalContext), or null. */
  onToolDone?: (tool: string, input: Record<string, unknown>, response: unknown, agentId?: string) => string | null;
  /** The calls of one step are done, before the next step (the chat's own, not a worker's): text for the model, or null. */
  onStepDone?: () => string | null;
  /** A Bash call failed: what the host knows about why, for the model. */
  onToolFailed?: () => Promise<string>;
  /** The kernel ended one of the session's commands: the chat's memory was used up (relay.ts). */
  onCommandEnded?: (c: EndedCommand) => void;
  settingSources?: Options["settingSources"];
  /**
   * Claude Code summarised the session: what the host wants put back into it.
   * Returning "" or nothing adds nothing.
   */
  onCompacted?: () => Promise<string>;
  /** A worker begins to summarize its own context (nothing else says so: its messages and transcript are silent). */
  onWorkerCompacting?: (agentId: string) => void;
  /** Every SDK message, in order. */
  onMessage: (m: SDKMessage) => void;
  /** The session ended (it threw, or the CLI exited). */
  onClosed: (error: Error | null) => void;
  log?: (s: string) => void;
  /** Run the CLI under a relay (relay.ts), so it outlives this server. */
  relay?: RelayHost;
  /** Attach to the CLI a relay already runs (one the last server handed over): its id and the last line read. */
  attach?: { id: string; from: number };
};

/**
 * Stop ends the chat's turn, never the work it started (Carl 12-23: a Stop killed three workers). Claude Code spares
 * background workers only for a host that says it can stop them one by one, which is stopTask() below.
 */
const SPARES_WORKERS = { perTaskStopAffordance: true } as const;

/** Claude Code's own Claude in Chrome (it stays off by itself on a setup token). Not for side runs. */
const CHROME = { CLAUDE_CODE_ENABLE_CFC: "1" } as const;

/**
 * Every Claude Code built-in is off by default, and vault-chat's own tools come
 * in as MCP (phase 4). Not only the obvious ones: Glob, Grep and WebFetch read
 * the box too, and vault-chat has one path policy — realpath and deny rules,
 * the voice write gate, live edits — which only its own tools enforce. Agent,
 * Skill, Cron*, Worktree* and the rest would put state outside the host's
 * reach as well. Phase 4 decides which of these come back once the tool
 * surface is bound (Carl's decision: Claude Code's subagents replace
 * vault-chat's workers).
 */
/**
 * Claude Code's own tools, every one of them off unless the host turns it back
 * on. BUILTIN_TOOL_NAMES is the SDK's own list — but the CLI can offer a tool
 * the SDK does not name yet: 2.1.319 offers `DesignSync`, which is not in the
 * list, and so reached the model unruled. Anything measured that way is named
 * here, and claudeBackend.test.ts fails the day another appears.
 */
export const CLAUDE_BUILTINS_OFF: readonly string[] = [...BUILTIN_TOOL_NAMES, "DesignSync"];

export class ClaudeSession {
  /** Claude Code's session id, known from the first message; `resume` uses it next time. */
  sessionId: string | null = null;
  /** It is not taking input any more (it threw, or close() was called). */
  closed = false;
  private q: Query | null = null;
  private buf: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private ending = false;
  private pump: Promise<void> | null = null;

  constructor(private o: SessionOptions) {}

  /** A parked Claude Code process (prewarm), started before the session it will serve is known. */
  private spare: SpareProcess | null = null;

  /** The options every session of the box shares (what a spare is started with: its folder, model and prompt come with
   *  the claim). */
  private shared(): Options {
    return {
      pathToClaudeCodeExecutable: this.o.cli,
      includePartialMessages: true,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      env: { ...this.o.env, ...CHROME },
      ...(this.o.allowedTools ? { allowedTools: this.o.allowedTools } : {}),
      disallowedTools: [...(this.o.disallowedTools ?? CLAUDE_BUILTINS_OFF)],
      settingSources: this.o.settingSources ?? [],
      settings: JSON.stringify({ autoMemoryEnabled: false }),
      ...SPARES_WORKERS,
      ...(this.o.onCompacted || this.o.onPrompt || this.o.onToolUse || this.o.onWrote || this.o.onToolDone || this.o.onToolFailed || this.o.onStepDone ? { hooks: this.hooks() } : {}),
      ...this.spawner(),
    };
  }

  /** The CLI's process when it runs under a relay (relay.ts): null when it is this server's own child. */
  proc: RelayProcess | null = null;

  /** How the SDK starts the CLI: under a relay (or attached to one already running), else its own local spawn. */
  private spawner(): Pick<Options, "spawnClaudeCodeProcess"> {
    const relay = this.o.relay;
    if (!relay) return {};
    return {
      spawnClaudeCodeProcess: (so) => {
        const a = this.o.attach;
        this.proc = a ? relay.attach(a.id, a.from) : relay.spawn(so);
        this.proc.on("commandEnded", (c: EndedCommand) => this.o.onCommandEnded?.(c));
        return this.proc;
      },
    };
  }

  /**
   * A hand-over: stop the relay sending and wait until everything it sent has been read (the session's messages up to
   * there are handled). False: no relay, or it did not answer (the session is then left to end with this server).
   */
  async pause(): Promise<boolean> {
    const p = this.proc;
    if (!p || this.closed) return false;
    try {
      const n = await p.pause();
      const deadline = Date.now() + 2000;
      while ((p.seq < n || !p.drained()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      // The SDK reads its lines and hands them on asynchronously: a moment for the last of them to arrive here.
      await new Promise((r) => setTimeout(r, 150));
      return p.seq >= n && p.drained();
    } catch {
      return false;
    }
  }

  /** The hand-over was called off: the relay sends again. */
  unpause(): void {
    this.proc?.resume();
  }

  /** Let go of the CLI for the next server: it keeps running under its relay. The relay's id and the last line read. */
  async detach(): Promise<{ id: string; from: number } | null> {
    const p = this.proc;
    if (!p || this.closed) return null;
    const from = await p.release();
    this.closed = true;
    this.ending = true;
    this.wake?.();
    return { id: p.id, from };
  }

  /**
   * Start the CLI now, parked, for a session not known yet (a new chat's first turn then pays no process start, tool
   * load or MCP handshake: claim()). The hooks are this object's, so they serve whichever session claims it.
   */
  async prewarm(): Promise<void> {
    this.spare = await prewarm({ options: { ...this.shared(), cwd: this.o.cwd, systemPrompt: { type: "preset", preset: "claude_code" } }, initializeTimeoutMs: 60_000 });
  }

  /**
   * Bind the parked process to this session (`o`: the thread's own options) and begin reading. False: it could not be
   * claimed (start the session with start() instead; nothing was sent). Its MCP servers are set before any message.
   */
  async claim(o: SessionOptions): Promise<boolean> {
    const spare = this.spare;
    if (!spare || this.q) return false;
    this.o = o;
    this.spare = null;
    let q: Query;
    try {
      q = spare.claim({
        prompt: this.input(),
        options: { cwd: o.cwd, model: o.model, permissionMode: "bypassPermissions", ...(o.instructions ? { appendSystemPrompt: o.instructions } : {}), ...(o.effort ? { settings: { effortLevel: o.effort } } : {}) },
      });
    } catch (e) {
      this.o.log?.(`spare claim refused at once: ${(e as Error).message}`);
      return false;
    }
    const ok = await Promise.race([
      spare.claimed.then(() => true, (e: Error) => /^option_not_applied/.test(String(e?.message ?? "")) || (this.o.log?.(`spare claim refused: ${e?.message}`), false)),
      new Promise<boolean>((r) => setTimeout(() => r(false), 8_000)),
    ]);
    if (!ok) {
      void spare.close?.();
      return false;
    }
    this.q = q;
    this.pump = this.read(q);
    if (o.mcpServers) await this.setMcpServers(o.mcpServers as Record<string, unknown>);
    return true;
  }

  /** Let a parked process go (it was never claimed). */
  dropSpare(): void {
    const s = this.spare;
    this.spare = null;
    void s?.close?.();
  }

  /** Start the CLI and begin reading its messages. Resolves once it is reading (not when the turn ends). */
  start(): void {
    if (this.q) return;
    this.sessionId = this.o.resume ?? null;
    const attaching = !!this.o.attach;
    const options: Options = {
      pathToClaudeCodeExecutable: this.o.cli,
      cwd: this.o.cwd,
      model: this.o.model,
      ...(this.o.effort ? { effort: this.o.effort } : {}),
      includePartialMessages: true,
      // Carl: no bounds on the agent, dangerously-bypass-permissions style.
      // Nothing asks; the only refusals left are the host's own hook (secrets).
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      env: { ...this.o.env, ...CHROME },
      // Claude Code's own prompt, then vault-chat's layer on top of it.
      ...(this.o.instructions ? { systemPrompt: { type: "preset" as const, preset: "claude_code" as const, append: this.o.instructions } } : {}),
      // Attached, the CLI already runs its session: nothing here starts one.
      ...(this.o.resume && !attaching ? { resume: this.o.resume } : {}),
      ...(this.o.mcpServers ? { mcpServers: this.o.mcpServers } : {}),
      ...(this.o.allowedTools ? { allowedTools: this.o.allowedTools } : {}),
      disallowedTools: [...(this.o.disallowedTools ?? CLAUDE_BUILTINS_OFF)],
      settingSources: this.o.settingSources ?? [],
      // Its own memory is off: vault-chat's memory files are the only memory.
      settings: JSON.stringify({ autoMemoryEnabled: false }),
      ...SPARES_WORKERS,
      // Two hooks, both for context the session would otherwise miss: what a
      // summary dropped, and memory that changed after the session read it.
      ...(this.o.onCompacted || this.o.onPrompt || this.o.onToolUse || this.o.onWrote || this.o.onToolDone || this.o.onToolFailed || this.o.onStepDone ? { hooks: this.hooks() } : {}),
      ...this.spawner(),
    };
    const q = (this.q = query({ prompt: this.input(), options }));
    this.pump = this.read(q);
  }

  /** What the session asks the host for, and when. */
  private hooks(): NonNullable<Options["hooks"]> {
    const out: NonNullable<Options["hooks"]> = {};
    out.PreCompact = [
      {
        hooks: [
          async (input) => {
            const { agent_id: agentId } = input as { agent_id?: string };
            if (agentId) this.o.onWorkerCompacting?.(agentId);
            return {};
          },
        ],
      },
    ];
    if (this.o.onCompacted) {
      out.SessionStart = [
        {
          hooks: [
            async (input) => {
              // A session starts for several reasons; only a summary loses context.
              if ((input as { source?: string }).source !== "compact") return {};
              const additionalContext = (await (this.o.onCompacted?.() ?? Promise.resolve("")).catch(() => "")) || "";
              return additionalContext ? { hookSpecificOutput: { hookEventName: "SessionStart" as const, additionalContext } } : {};
            },
          ],
        },
      ];
    }
    if (this.o.onPrompt) {
      // Its CLAUDE.md was read when the session started, so an edit Carl makes
      // while it is up arrives here instead.
      out.UserPromptSubmit = [
        {
          hooks: [
            async () => {
              const additionalContext = (await (this.o.onPrompt?.() ?? Promise.resolve("")).catch(() => "")) || "";
              return additionalContext ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit" as const, additionalContext } } : {};
            },
          ],
        },
      ];
    }
    if (this.o.onToolUse) {
      // vault-chat decides, in its own words, what a tool call may touch. A host
      // that throws or hangs must not quietly become "allow": the call is
      // refused, because a policy that fails open is not a policy.
      out.PreToolUse = [
        {
          hooks: [
            async (input) => {
              const { tool_name: tool, tool_input: args, agent_id: agentId } = input as { tool_name?: string; tool_input?: Record<string, unknown>; agent_id?: string };
              let why: string | null | { input: Record<string, unknown> };
              try {
                why = this.o.onToolUse ? await this.o.onToolUse(String(tool ?? ""), args ?? {}, { ...(agentId ? { agentId } : {}) }) : null;
              } catch (e) {
                why = `vault-chat could not check that call: ${(e as Error).message}`;
              }
              if (!why) return {};
              // Allowed, with the input the host gives it (a live call's step cap).
              if (typeof why === "object") return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, updatedInput: why.input } };
              return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: why } };
            },
          ],
        },
      ];
    }
    out.PostToolUse = [{ matcher: PDF_TOOLS, hooks: [showPdf] }];
    if (this.o.onWrote || this.o.onToolDone) {
      out.PostToolUse.push(
        {
          matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit",
          hooks: [
            async (input) => {
              const { tool_name: tool, tool_input: args, tool_response: response, cwd, agent_id: agentId, duration_ms: ms } = input as { tool_name?: string; tool_input?: Record<string, unknown>; tool_response?: unknown; duration_ms?: number; cwd?: string; agent_id?: string };
              const file = typeof args?.file_path === "string" ? args.file_path : undefined;
              const command = tool === "Bash" && typeof args?.command === "string" ? args.command : undefined;
              const wrote = (await this.o.onWrote?.({ tool: String(tool ?? ""), ...(file ? { file } : {}), ...(command ? { command, ms: ms ?? 0 } : {}), ...(cwd ? { cwd } : {}), ...(agentId ? { agentId } : {}) }).catch(() => undefined)) || "";
              let done: string | null = null;
              try {
                done = this.o.onToolDone?.(String(tool ?? ""), args ?? {}, response, agentId) ?? null;
              } catch (e) {
                this.o.log?.(`after ${tool}: ${(e as Error).message}`);
              }
              const additionalContext = [wrote, done].filter(Boolean).join("\n\n");
              return additionalContext ? { hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext } } : {};
            },
          ],
        },
      );
    }
    if (this.o.onStepDone) {
      out.PostToolBatch = [
        {
          hooks: [
            async (input) => {
              const additionalContext = (input as { agent_id?: string }).agent_id ? null : this.o.onStepDone?.();
              return additionalContext ? { hookSpecificOutput: { hookEventName: "PostToolBatch" as const, additionalContext } } : {};
            },
          ],
        },
      ];
    }
    if (this.o.onToolFailed) {
      out.PostToolUseFailure = [
        {
          matcher: "Bash",
          hooks: [
            async () => {
              const additionalContext = (await (this.o.onToolFailed?.() ?? Promise.resolve("")).catch(() => "")) || "";
              return additionalContext ? { hookSpecificOutput: { hookEventName: "PostToolUseFailure" as const, additionalContext } } : {};
            },
          ],
        },
      ];
    }
    return out;
  }

  /** The streaming input the CLI reads: everything send() pushes, in order. */
  private async *input(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.buf.length) yield this.buf.shift()!;
      if (this.ending) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }

  private async read(q: Query): Promise<void> {
    let error: Error | null = null;
    try {
      for await (const m of q) {
        if (!this.sessionId && typeof (m as any).session_id === "string") this.sessionId = (m as any).session_id;
        try {
          this.o.onMessage(m);
        } catch (e) {
          this.o.log?.(`claude session ${this.sessionId}: handling ${m.type} failed: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      // maxTurns exhaustion and a CLI that dies both arrive here (the iterator throws).
      error = e as Error;
    } finally {
      this.closed = true;
      this.o.onClosed(error);
    }
  }

  /**
   * Push a message. It is folded into the running turn, or queued as its own,
   * by `priority`. Throws on a session that has ended, rather than swallowing
   * the message: a caller that is waiting to show it as delivered has to know.
   */
  send(s: SessionSend): string {
    if (this.closed || this.ending) throw new Error("this Claude Code session has ended");
    const uuid = s.uuid ?? randomUUID();
    const content = userContent(s.text, s.images);
    this.buf.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: this.sessionId ?? "",
      uuid: uuid as SDKUserMessage["uuid"],
      ...(s.priority ? { priority: s.priority } : {}),
    } as SDKUserMessage);
    this.wake?.();
    return uuid;
  }

  /** Withdraw a pushed message the CLI has not delivered yet. */
  async withdraw(uuid: string): Promise<boolean> {
    // Not in the typings yet; the spike measured it working.
    const cancel = (this.q as unknown as { cancelAsyncMessage?: (u: string) => Promise<boolean> } | null)?.cancelAsyncMessage;
    if (!cancel || !this.q) {
      // Still in our own buffer: never sent, so dropping it is the withdrawal.
      return this.drop(uuid);
    }
    if (this.drop(uuid)) return true;
    try {
      return !!(await cancel.call(this.q, uuid));
    } catch {
      return false;
    }
  }

  private drop(uuid: string): boolean {
    const i = this.buf.findIndex((m) => m.uuid === uuid);
    if (i < 0) return false;
    this.buf.splice(i, 1);
    return true;
  }

  /** Stop the running turn. The session keeps taking input, and its background workers keep running (SPARES_WORKERS). */
  async interrupt(): Promise<void> {
    await this.q?.interrupt().catch(() => undefined);
  }

  /** Stop one background worker or command, by its id (an id Claude Code does not know is ignored without a word). */
  async stopTask(id: string): Promise<void> {
    if (!this.q) throw new Error("the session is not running");
    await this.q.stopTask(id);
  }

  /**
   * The models this session can run on, as the runtime names them. Null when it
   * cannot say (an old CLI, a session that has already ended): the caller keeps
   * whatever it knew.
   */
  async models(): Promise<ModelInfo[] | null> {
    const q = this.q as unknown as { supportedModels?: () => Promise<ModelInfo[]> } | null;
    if (!q?.supportedModels) return null;
    return q.supportedModels().catch(() => null);
  }

  async setModel(model: string): Promise<void> {
    await this.q?.setModel(model).catch(() => undefined);
  }

  /**
   * How much the session may think. pi's levels come in as words; two matter
   * here, and they matter for the voice, where a reply that thinks first is a
   * silence Carl hears: "off", and "quick" (low effort, thinking left on).
   */
  async setThinking(level: string): Promise<void> {
    const q = this.q as unknown as {
      setMaxThinkingTokens?: (n: number | null) => Promise<void>;
      applyFlagSettings?: (s: Record<string, unknown>) => Promise<void>;
    } | null;
    if (!q) return;
    const off = level === "off";
    // Haiku 5.5 refuses thinking switched off: Claude Code sends thinking {type: "adaptive"} on every request whatever
    // the token limit or alwaysThinkingEnabled say (each api-request's params in the call's transcript, 2026-11-27: 35
    // of 55 voice steps on the 11-26 call opened with a thinking block). Low effort is what makes it answer without
    // one (0 of 20 steps thought, against 2-5 of 20 at medium). Both go in the flag tier for this session; back on, the
    // session gets its own effort (null would be the model's default, not --effort) and thinking back. The token limit still turns thinking off on a model that allows it.
    await q.applyFlagSettings?.({ alwaysThinkingEnabled: off ? false : null, effortLevel: off || level === "quick" ? "low" : (this.o.effort ?? null) }).catch(() => undefined);
    await q.setMaxThinkingTokens?.(off ? 0 : null).catch(() => undefined);
  }

  /** Where the running CLI reaches an http MCP server, and with what (it says so over its own pipe; null: it does not). */
  async mcpAddress(name: string): Promise<{ url: string; authorization: string } | null> {
    const c = (await this.q?.mcpServerStatus().catch(() => []))?.find((s) => s.name === name)?.config as { url?: string; headers?: Record<string, string> } | undefined;
    return c?.url && c.headers?.Authorization ? { url: c.url, authorization: c.headers.Authorization } : null;
  }

  /** Connect to an MCP server again now. Left to itself Claude Code finds out a moment later that the last server's
   *  stream ended, and answers calls with "not connected" while it reconnects (up to 2.3 s after a hand-over). */
  async reconnectMcp(name: string): Promise<void> {
    await this.q?.reconnectMcpServer(name).catch(() => undefined);
  }

  /** Replace the MCP servers this session can reach, without restarting it. */
  async setMcpServers(servers: Record<string, unknown>): Promise<void> {
    const set = (this.q as unknown as { setMcpServers?: (s: Record<string, unknown>) => Promise<unknown> } | null)?.setMcpServers;
    if (set && this.q) await set.call(this.q, servers).catch(() => undefined);
  }

  /** End the session (the conversation keeps its id, so the next turn resumes it). */
  close(): void {
    this.ending = true;
    this.closed = true;
    this.buf.length = 0;
    this.wake?.();
    try {
      (this.q as unknown as { close?: () => void } | null)?.close?.();
    } catch {
      /* already gone */
    }
    this.q = null;
  }

  /** Resolves once the CLI's messages are exhausted (tests; shutdown). */
  async finished(): Promise<void> {
    await this.pump;
  }
}

/** A data: URL as the API's image block; null if it is not one we can send. */
/** A user message as the model gets it: its text, then its images (data: URLs) as image blocks. */
export function userContent(text: string, images?: string[]): SDKUserMessage["message"]["content"] {
  return images?.length ? [{ type: "text", text }, ...images.map(imageBlock).filter(Boolean) as any[]] : text;
}

function imageBlock(url: string): { type: "image"; source: { type: "base64"; media_type: string; data: string } } | null {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (!m) return null;
  return { type: "image", source: { type: "base64", media_type: m[1]!, data: m[2]! } };
}
