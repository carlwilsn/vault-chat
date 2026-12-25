// Ctrl+K, Ctrl+L and the box's one-shots, on Claude Code.
//
// A side thread is a question asked beside the conversation, never in it: it
// forks the conversation's session so it can see everything said so far, gets
// read-only tools, and whatever it answers is thrown away. /api/v1/side is
// unchanged — the same {id, text, v, done, error, file} the clients already
// long-poll — so the popover does not know which engine answered it.
//
// A request is its own run of the CLI rather than a warm session: a side thread
// is one question most of the time, and the spike measured a cold start at
// ~290 ms, which a popover does not notice. A popover's NEXT question resumes
// the run's own session, so it remembers what it just said.
//
// One-shots (a note's title, spoken maths) are the same machinery with nothing
// attached: their own system prompt, no tools, and no session kept.
import { randomUUID } from "node:crypto";
import { query, type HookCallback, type Options, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ProcessServices } from "../../mcp/runtime";
import type { McpRuntime } from "../../mcp/runtime";
import { SELECT_FIRST } from "../../../src/plugins/ask/review";
import { PROPOSE_EDIT, resolveProposal, type EditDoc } from "../proposeEdit";
import type { EditProposal, Handlers, ToolAnswer, SideLog, SideRunner, SideStart, SideState, ToolSpec } from "../backend";
import { TurnRecorder } from "../turnLog";
import { pdfPagesSpec } from "../extraTools";
import { loginLost } from "./auth";
import { CLAUDE_BUILTINS_OFF, userContent } from "./session";

/** Side-run ids this engine owns, so a router can tell them apart with no state. */
export const CLAUDE_SIDE_PREFIX = "cc-side-";
export const isClaudeSide = (id: string): boolean => id.startsWith(CLAUDE_SIDE_PREFIX);

/** How long a finished run is kept, so a popover can still read it. */
const FORGET_MS = 60 * 60_000;

/** What the model's API takes as an image; one it refuses would fail the whole request. */
const IMAGE_URL = /^data:image\/(png|jpeg|gif|webp);base64,/;
/** The most one image may weigh (base64, the API's own limit), and how many go with one request (as a chat message). */
const IMAGE_MAX_CHARS = 5 * 1024 * 1024;
const IMAGES_MAX = 8;
/** The most a PdfPages slice may weigh (base64): the API refuses a request past 32 MB. */
const PDF_MAX_CHARS = 20 * 1024 * 1024;

type Run = {
  id: string;
  /** Claude Code's session for this side thread (absent for a one-shot). */
  sessionId: string | null;
  text: string;
  v: number;
  done: boolean;
  error: string | null;
  proposals: EditProposal[];
  /** The open file as of this request, for ProposeEdit to resolve against. */
  doc: EditDoc | null;
  /** An edit of this request was refused (cleared when one lands). */
  refused?: boolean;
  busy: boolean;
  endedAt: number;
  waiters: Set<() => void>;
  /** The PDF each PdfPages answer of this request goes with, by the answer's text, until `showPages` hands it over. */
  pages: Map<string, string>;
  /** What it was opened with, so its next question runs the same way. */
  meta: {
    cwd: string;
    model: string;
    instr?: string;
    system?: string;
    hostTools: ToolSpec[];
    convId: string | null;
    ephemeral: boolean;
  };
  log?: SideLog;
  rec?: TurnRecorder | null;
  /** The run of the CLI answering right now, so stop() can interrupt it. */
  q?: { interrupt: () => Promise<unknown> } | null;
  /** Carl pressed stop: its end is not a failure. */
  stopped?: boolean;
};

export type ClaudeSideOptions = {
  /** What answers --version, already wrapped in the sandbox if there is one. */
  cli: (cwd: string) => string;
  env: () => NodeJS.ProcessEnv;
  /** vault-chat's read-only tools for a side thread, bound per run. */
  mcp?: McpRuntime;
  handlers: () => Handlers | null;
  /** The Claude Code session a conversation's transcript belongs to, by the file the engine names. */
  sessionOf: (file: string) => string | null;
  /** The model a one-shot runs on when the caller names none. */
  fastModel?: string;
  log?: (s: string) => void;
};

export class ClaudeSideRuns implements SideRunner {
  private runs = new Map<string, Run>();

  constructor(private readonly o: ClaudeSideOptions) {}

  health(): Record<string, unknown> {
    return { runs: this.runs.size, busy: [...this.runs.values()].filter((r) => r.busy).length };
  }

  async start(o: SideStart): Promise<SideState> {
    this.reap();
    let run = o.side ? this.runs.get(o.side) : undefined;
    if (o.side && !run) throw new Error("that side thread is gone");
    if (run?.busy) throw new Error("that side thread is still answering");
    if (!run) {
      run = {
        id: `${CLAUDE_SIDE_PREFIX}${randomUUID()}`,
        sessionId: null,
        text: "",
        v: 0,
        done: false,
        error: null,
        proposals: [],
        doc: null,
        busy: false,
        endedAt: 0,
        waiters: new Set(),
        pages: new Map(),
        meta: {
          cwd: o.cwd,
          model: o.model,
          ...(o.instr ? { instr: o.instr } : {}),
          ...(o.system ? { system: o.system } : {}),
          hostTools: o.hostTools ?? [],
          convId: o.you?.convId ?? null,
          ephemeral: !!o.ephemeral,
        },
      };
      this.runs.set(run.id, run);
    } else {
      // The host's policy decides the tools again; a saved list never grants anything new.
      run.meta.hostTools = o.hostTools ?? run.meta.hostTools;
    }
    run.text = "";
    run.proposals = [];
    run.doc = o.doc ?? null;
    run.refused = false;
    run.error = null;
    run.done = false;
    run.busy = true;
    run.v += 1;
    if (o.log) run.log = o.log;
    if (run.log) {
      const l = run.log;
      run.rec = new TurnRecorder({ vault: l.vault, conv: l.conv ?? "side", turn: `side-${run.id.slice(-12)}-${run.v}`, session: run.id, mode: "side", via: l.via, cmid: null, model: run.meta.model, start: Date.now(), version: l.version });
    }
    // The first question of a forked side thread starts from the conversation's
    // own session, so it can see everything said in it.
    const forkFrom = !o.side && o.fork ? this.o.sessionOf(o.fork) : null;
    void this.run(run, o, forkFrom).catch((e) => this.finish(run!, (e as Error).message));
    return this.state(run);
  }

  async poll(id: string, after: number, waitMs: number): Promise<SideState | null> {
    const run = this.runs.get(id);
    if (!run) return null;
    if (run.v <= after && !run.done && waitMs > 0) {
      await new Promise<void>((res) => {
        const wake = () => {
          clearTimeout(t);
          run.waiters.delete(wake);
          res();
        };
        const t = setTimeout(wake, waitMs);
        run.waiters.add(wake);
      });
    }
    return this.state(run);
  }

  /** Until it is done (the box's own one-shots). */
  async wait(id: string): Promise<SideState> {
    for (;;) {
      const s = await this.poll(id, Number.MAX_SAFE_INTEGER, 30_000);
      if (!s) throw new Error("the side thread is gone");
      if (s.done) return s;
    }
  }

  async stop(id: string): Promise<boolean> {
    const run = this.runs.get(id);
    if (!run?.busy) return false;
    run.stopped = true;
    await run.q?.interrupt().catch(() => undefined);
    return true;
  }

  /** Drop a finished one-shot at once. */
  forget(id: string): void {
    const run = this.runs.get(id);
    if (run && !run.busy) this.runs.delete(id);
  }

  // ----------------------------------------------------------------- the run itself

  private async run(run: Run, o: SideStart, forkFrom: string | null): Promise<void> {
    const tools = await this.bind(run);
    const options: Options = {
      pathToClaudeCodeExecutable: this.o.cli(run.meta.cwd),
      cwd: run.meta.cwd,
      model: run.meta.model || this.o.fastModel || "haiku",
      includePartialMessages: true,
      env: this.o.env(),
      settingSources: [],
      settings: JSON.stringify({ autoMemoryEnabled: false }),
      disallowedTools: [...CLAUDE_BUILTINS_OFF],
      // A one-shot gets its own prompt and nothing else; a side thread of a
      // conversation keeps Claude Code's prompt and the host's instructions.
      ...(run.meta.system
        ? { systemPrompt: run.meta.system }
        : run.meta.instr
          ? { systemPrompt: { type: "preset" as const, preset: "claude_code" as const, append: run.meta.instr } }
          : {}),
      ...(tools ? { mcpServers: tools.servers as never, allowedTools: tools.allowed } : {}),
      ...(tools && run.meta.hostTools.some((t) => t.name === pdfPagesSpec.name)
        ? { hooks: { PostToolUse: [{ matcher: `mcp__vault_chat__${pdfPagesSpec.name}`, hooks: [this.showPages(run)] }] } }
        : {}),
      // Its own next question resumes it; a fork starts from the conversation's.
      ...(run.sessionId ? { resume: run.sessionId } : forkFrom ? { resume: forkFrom, forkSession: true } : {}),
      // Nothing a one-shot says is kept.
      ...(run.meta.ephemeral ? { persistSession: false } : {}),
    };
    const given = o.images ?? [];
    const images = given.filter((u) => IMAGE_URL.test(u) && u.length <= IMAGE_MAX_CHARS).slice(0, IMAGES_MAX);
    const lost = given.length - images.length;
    // Said, never guessed at (as a chat message does for an attachment that arrived empty).
    const lostNote = lost ? `[${lost} of the ${given.length} images could not be attached (too big, too many, or not a PNG, JPEG, GIF or WebP): you have NOT seen ${lost === 1 ? "it" : "them"}. Say so plainly if the answer needs ${lost === 1 ? "it" : "them"}.]` : "";
    const text = [o.context?.trim(), await this.youLayer(run), o.text, lostNote].filter(Boolean).join("\n\n");
    const prompt = images.length ? withImages(text, images) : text;
    let errored: string | null = null;
    try {
      const q = query({ prompt, options });
      run.q = q;
      for await (const m of q) this.onMessage(run, m);
    } catch (e) {
      errored = (e as Error).message;
    } finally {
      await tools?.revoke().catch(() => undefined);
      run.q = null;
      run.pages.clear();
      this.finish(run, errored);
    }
  }

  private onMessage(run: Run, m: SDKMessage): void {
    if ((m as { parent_tool_use_id?: string | null }).parent_tool_use_id) return;
    if (!run.sessionId && typeof (m as { session_id?: string }).session_id === "string" && !run.meta.ephemeral) {
      run.sessionId = (m as { session_id: string }).session_id;
    }
    if (m.type === "stream_event") {
      const e = (m as { event: any }).event;
      if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
        run.text += String(e.delta.text ?? "");
        this.bump(run);
      }
      return;
    }
    if (m.type === "result") {
      // The result's own text is the whole answer: prefer it over the deltas.
      const text = String((m as { result?: unknown }).result ?? "");
      if (text.trim()) run.text = text;
      if ((m as { is_error?: boolean }).is_error) {
        run.error = text.slice(0, 500) || "the side thread failed";
        loginLost(text);
      }
    }
  }

  /** vault-chat's read-only tools for this run, bound and revoked with it. */
  private async bind(run: Run): Promise<{ servers: Record<string, unknown>; allowed: string[]; revoke: () => Promise<void> } | null> {
    const h = this.o.handlers();
    const specs = run.meta.hostTools;
    if (!specs.length) return null;
    // Asked for tools and unable to bind them: say so rather than answering the
    // question with no hands and letting it look like the model's choice.
    if (!this.o.mcp || !h?.sideTool) {
      this.o.log?.(`side run ${run.id}: ${specs.length} tool(s) were asked for but ${!this.o.mcp ? "there is no MCP runtime" : "the engine answers no side tools"}; running without them`);
      return null;
    }
    const services: ProcessServices = { env: () => ({}) };
    const convId = run.meta.convId;
    const scope = await this.o.mcp.bind(
      {
        specs,
        call: async (name, args, context) => {
          // ProposeEdit changes nothing here: the proposal goes to the popover, where Carl accepts or rejects it.
          if (name === PROPOSE_EDIT) return this.propose(run, args);
          const answer = await h.sideTool!(convId, name, args, context.signal);
          return name === pdfPagesSpec.name ? this.keepPages(run, answer) : answer;
        },
      },
      services,
    );
    return {
      servers: {
        vault_chat: {
          type: "http",
          url: scope.bootstrap.url,
          headers: { Authorization: scope.bootstrap.authorization },
          alwaysLoad: true,
        },
      },
      allowed: ["mcp__vault_chat"],
      revoke: scope.revoke,
    };
  }

  /**
   * PdfPages answers with a PDF. Claude Code saves an MCP tool's PDF to a file and gives the model only its path: a chat
   * opens that with its own Read, which a side thread does not have. So the PDF is kept here and `showPages` puts it in
   * the tool's result, as the document block the model reads.
   */
  private keepPages(run: Run, answer: ToolAnswer): ToolAnswer {
    const pdf = answer.resources?.find((r) => r.mimeType === "application/pdf");
    if (!pdf) return answer;
    if (pdf.blob.length > PDF_MAX_CHARS) return { ok: false, text: "Those pages are too big to show together. Ask for fewer pages." };
    run.pages.set(answer.text, pdf.blob);
    return { ok: answer.ok, text: answer.text };
  }

  private showPages(run: Run): HookCallback {
    return async (input) => {
      const said = (input as { tool_response?: unknown }).tool_response;
      if (!Array.isArray(said)) return {};
      const data = run.pages.get(String(said[0]?.text ?? ""));
      if (!data) return {};
      const document = { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
      return { hookSpecificOutput: { hookEventName: "PostToolUse" as const, updatedToolOutput: [...said, document] } };
    };
  }

  /** The agent's ProposeEdit: kept on the run for the popover to show. */
  private async propose(run: Run, args: unknown): Promise<ToolAnswer> {
    const r = resolveProposal(run.doc, args);
    run.refused = !r.ok;
    if (!r.ok) return { ok: false, text: `Not proposed: ${r.error}` };
    // Several make one edit; one for the same text replaces the earlier.
    const p = r.proposal;
    const same = (q: EditProposal) => p.from === undefined || q.from === undefined || (q.from === p.from && q.to === p.to) || (q.from < p.to! && p.from < q.to!);
    run.proposals = [...run.proposals.filter((q) => !same(q)), p];
    this.bump(run);
    return { ok: true, text: "Proposed. Carl sees it in the text and accepts or rejects it; the file is unchanged until then. Propose any other places it needs, then reply with only: Done." };
  }

  /** What Carl did elsewhere, as of the conversation this was opened from. */
  private async youLayer(run: Run): Promise<string> {
    const h = this.o.handlers();
    if (!h?.you || !run.meta.convId) return "";
    try {
      const r = await h.you({ convId: run.meta.convId, since: null });
      return String(r?.text ?? "").trim();
    } catch {
      return "";
    }
  }

  private bump(run: Run): void {
    run.v += 1;
    for (const w of [...run.waiters]) w();
  }

  private finish(run: Run, error: string | null): void {
    if (run.done) return;
    run.busy = false;
    run.done = true;
    run.endedAt = Date.now();
    if (error && !run.error) run.error = error;
    if (run.stopped && !run.error) run.error = null;
    if (run.log && run.rec) {
      run.log.write(run.rec.line({ status: run.error ? "failed" : run.stopped ? "interrupted" : "completed", outcome: run.error ? "failed" : "ok", state: "idle", ...(run.error ? { error: run.error } : {}) }));
    }
    run.rec = null;
    this.bump(run);
  }

  private state(run: Run): SideState {
    return { id: run.id, text: answerOf(run), v: run.v, done: run.done, error: run.error, file: null, ...(run.proposals.length ? { proposals: run.proposals } : {}) };
  }

  private reap(): void {
    const now = Date.now();
    for (const [id, run] of [...this.runs]) if (!run.busy && run.endedAt && now - run.endedAt > FORGET_MS) this.runs.delete(id);
  }
}

/** "Done." after an edit that was refused is not an answer: nothing changed, and he is told what would. */
function answerOf(run: Run): string {
  if (!run.refused || run.proposals.length || !/^\s*done\b[.!]?\s*$/i.test(run.text)) return run.text;
  return run.doc && run.doc.from === run.doc.to ? SELECT_FIRST : "Nothing was changed. Select all the text it should change, or say it another way.";
}

/** A request that carries images: one user message, its text and its image blocks (a chat turn's shape). */
async function* withImages(text: string, images: string[]): AsyncGenerator<SDKUserMessage> {
  yield { type: "user", message: { role: "user", content: userContent(text, images) }, parent_tool_use_id: null, session_id: "" } as SDKUserMessage;
}
