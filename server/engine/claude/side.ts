// Ctrl+K and the box's one-shots, on Claude Code.
//
// A side thread is a question asked beside the conversation, never in it: it
// forks the conversation's session so it can see everything said so far (a long
// one comes along as text instead, or it is summarized first: ../sidePast.ts), gets
// read-only tools, and whatever it answers is thrown away. /api/v1/side is
// unchanged — the same {id, text, v, done, error, file} the clients already
// long-poll — so the popover does not know which engine answered it.
//
// A request is its own run of the CLI. Starting one takes 0.6 to 6 s on a busy
// box, so the box asks for it as it opens (warm): one process, started with
// what the request will need and nothing sent, taken by that request or let go
// a little later. A popover's NEXT question resumes the run's own session, so
// it remembers what it just said.
//
// One-shots (a note's title, spoken maths) are the same machinery with nothing
// attached: their own system prompt, no tools, and no session kept.
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { query, startup, type HookCallback, type Options, type SDKMessage, type SDKUserMessage, type WarmQuery } from "@anthropic-ai/claude-agent-sdk";
import type { ProcessServices } from "../../mcp/runtime";
import type { McpRuntime } from "../../mcp/runtime";
import { SELECT_FIRST } from "../../../src/plugins/ask/review";
import { VIEWER_FULL } from "../../../src/plugins/ask/room";
import { vaultPath } from "../../vaultPath";
import { drawnPart, editedImage, linkFor, saveImage, svgFault } from "../noteImage";
import { soFar } from "../partialJson";
import { docFor, PROPOSE_EDIT, resolveProposal, type EditDoc, type Resolved } from "../proposeEdit";
import type { EditProposal, Handlers, SideFrom, ToolAnswer, SideLog, SideRunner, SideStart, SideState, ToolSpec } from "../backend";
import { TurnRecorder } from "../turnLog";
import { pdfPagesSpec } from "../extraTools";
import { FORK_MAX } from "../sidePast";
import { loginLost } from "./auth";
import { CLAUDE_BUILTINS_OFF, userContent } from "./session";

/** Side-run ids this engine owns, so a router can tell them apart with no state. */
export const CLAUDE_SIDE_PREFIX = "cc-side-";
export const isClaudeSide = (id: string): boolean => id.startsWith(CLAUDE_SIDE_PREFIX);

/** How long a finished run is kept, so a popover can still read it. */
const FORGET_MS = 60 * 60_000;

/** How long a process started ahead waits for its request (about 245 MB while it does). */
const WARM_MS = 2 * 60_000;

/** A picture being drawn is shown this often. */
const DRAW_MS = 250;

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
  /** The edit being written now, when it has a picture: its input so far, and the edit as it already shows. */
  writing?: { json: string; at: number; link?: string; edit?: EditProposal } | null;
  drawing?: SideState["drawing"];
  /** The tool call it is on, as it is written and until its answer is in. */
  call?: { name: string; json: string; doing: NonNullable<SideState["doing"]> } | null;
  /** The open file as of this request, for ProposeEdit to resolve against. */
  doc: EditDoc | null;
  /** The other files open in the viewer. */
  open?: EditDoc[];
  /** Where he asked from, and the pictures of this box so far: they go with what is handed to a chat. */
  from?: SideFrom | null;
  acted?: SideState["acted"];
  /** The vault his files are in. */
  root?: string;
  /** The file he asked to change that is not open: nothing of this request is proposed. */
  closed?: string;
  /** An edit of this request was refused (cleared when one lands). */
  refused?: boolean;
  /** One was refused in the model's step now running: it gets to fix it, whatever the others beside it did. */
  toFix?: boolean;
  /** The file it opened for him last. */
  shown?: string;
  busy: boolean;
  endedAt: number;
  waiters: Set<() => void>;
  /** The PDF each PdfPages answer of this request goes with, by the answer's text, until `showPages` hands it over. */
  pages: Map<string, string>;
  /** What it was opened with, so its next question runs the same way. */
  meta: {
    cwd: string;
    model: string;
    effort?: SideStart["effort"];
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

/** A process started ahead of its request: the run it will serve, and what it was started with. */
type Warm = { run: Run; key: string; at: number; tools: Bound | null; ready: Promise<WarmQuery | null>; timer: ReturnType<typeof setTimeout> };
type Picture = { name?: unknown; svg?: unknown; of?: unknown; edits?: unknown };
type Bound = { servers: Record<string, unknown>; allowed: string[]; revoke: () => Promise<void> };

export type ClaudeSideOptions = {
  /** What answers --version, already wrapped in the sandbox if there is one. */
  cli: (cwd: string) => string;
  env: () => NodeJS.ProcessEnv;
  /** vault-chat's read-only tools for a side thread, bound per run. */
  mcp?: McpRuntime;
  handlers: () => Handlers | null;
  /** The Claude Code session a conversation's transcript belongs to, by the file the engine names. */
  sessionOf: (file: string) => string | null;
  /** How big that session's context is, in tokens. */
  sizeOf?: (sessionId: string) => number;
  /** The model a one-shot runs on when the caller names none. */
  fastModel?: string;
  /** When what a process reads as it starts (his keys, his sign-in) last changed. */
  changedAt?: () => number;
  log?: (s: string) => void;
};

export class ClaudeSideRuns implements SideRunner {
  private runs = new Map<string, Run>();

  private warmed: Warm | null = null;

  constructor(private readonly o: ClaudeSideOptions) {}

  health(): Record<string, unknown> {
    return { warm: !!this.warmed, runs: this.runs.size, busy: [...this.runs.values()].filter((r) => r.busy).length };
  }

  async start(o: SideStart): Promise<SideState> {
    this.reap();
    const forkFrom = this.forkOf(o);
    const warm = this.takeWarm(keyOf(o, forkFrom));
    const run = warm?.run ?? this.runFor(o);
    this.runs.set(run.id, run);
    run.text = "";
    run.proposals = [];
    run.writing = null;
    run.drawing = undefined;
    run.call = null;
    run.doc = o.doc ?? null;
    run.open = o.open ?? [];
    run.from = o.kind === "inline" ? { about: o.about ?? "", images: [...(run.from?.images ?? []), ...(o.images ?? [])].slice(-IMAGES_MAX) } : null;
    run.acted = undefined;
    run.root = o.root;
    run.closed = undefined;
    run.refused = false;
    run.toFix = false;
    run.shown = undefined;
    run.error = null;
    run.done = false;
    run.busy = true;
    run.stopped = false;
    run.v += 1;
    if (o.log) run.log = o.log;
    if (run.log) {
      const l = run.log;
      run.rec = new TurnRecorder({ vault: l.vault, conv: l.conv ?? "side", turn: `side-${run.id.slice(-12)}-${run.v}`, session: run.id, mode: "side", via: l.via, cmid: null, model: run.meta.model, start: Date.now(), version: l.version });
    }
    void this.run(run, o, forkFrom, warm).catch((e) => this.finish(run, (e as Error).message));
    return this.state(run);
  }

  /**
   * Start the process the next request will need (`o`: that request, its words not known yet). One at a time: asked
   * for something else, the one before is let go; not used within WARM_MS, this one is.
   */
  warm(o: SideStart): void {
    const forkFrom = this.forkOf(o);
    const key = keyOf(o, forkFrom);
    if (this.warmed?.key === key && !this.stale(this.warmed)) {
      this.warmed.timer.refresh();
      return;
    }
    if (o.side && this.runs.get(o.side)?.busy !== false) return;
    this.dropWarm();
    const run = this.runFor(o);
    const timer = setTimeout(() => this.dropWarm(), WARM_MS);
    timer.unref?.();
    const w: Warm = { run, key, at: Date.now(), tools: null, timer, ready: Promise.resolve(null) };
    w.ready = (async () => {
      w.tools = await this.bind(run);
      return startup({ options: this.options(run, w.tools, forkFrom), initializeTimeoutMs: 20_000 });
    })().catch((e) => {
      this.o.log?.(`side: no process ahead of the request: ${(e as Error).message}`);
      if (this.warmed === w) this.dropWarm();
      else this.let(w);
      return null;
    });
    this.warmed = w;
  }

  /** Let the waiting process go (nobody asked, or the server is stopping). */
  dropWarm(): void {
    const w = this.warmed;
    this.warmed = null;
    if (w) this.let(w);
  }

  private let(w: Warm): void {
    clearTimeout(w.timer);
    void w.ready.then((q) => q?.close()).then(() => w.tools?.revoke()).catch(() => undefined);
  }

  private takeWarm(key: string): Warm | null {
    const w = this.warmed;
    if (!w || w.key !== key) return null;
    if (this.stale(w)) return this.dropWarm(), null;
    this.warmed = null;
    clearTimeout(w.timer);
    return w;
  }

  private stale(w: Warm): boolean {
    return w.at < (this.o.changedAt?.() ?? 0);
  }

  /** The first question of a forked side thread starts from the conversation's own session, so it can see everything said in it. */
  private forkOf(o: SideStart): string | null {
    const id = !o.side && o.fork ? this.o.sessionOf(o.fork) : null;
    // A long one would first be summarized, with him waiting: it goes along as text (o.past).
    return id && o.past !== undefined && (this.o.sizeOf?.(id) ?? 0) > FORK_MAX ? null : id;
  }

  /** The thread a request continues, or a new one. */
  private runFor(o: SideStart): Run {
    const had = o.side ? this.runs.get(o.side) : undefined;
    if (o.side && !had) throw new Error("that side thread is gone");
    if (had?.busy) throw new Error("that side thread is still answering");
    if (had) {
      // The host's policy decides the tools again; a saved list never grants anything new.
      had.meta.hostTools = o.hostTools ?? had.meta.hostTools;
      return had;
    }
    return {
      id: `${CLAUDE_SIDE_PREFIX}${randomUUID()}`,
      sessionId: null,
      text: "",
      v: 0,
      done: false,
      error: null,
      proposals: [],
      doc: null,
      open: [],
      from: null,
      busy: false,
      endedAt: 0,
      waiters: new Set(),
      pages: new Map(),
      meta: {
        cwd: o.cwd,
        model: o.model,
        ...(o.effort ? { effort: o.effort } : {}),
        ...(o.instr ? { instr: o.instr } : {}),
        ...(o.system ? { system: o.system } : {}),
        hostTools: o.hostTools ?? [],
        convId: o.you?.convId ?? null,
        ephemeral: !!o.ephemeral,
      },
    };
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

  /** How the CLI is started for a run. */
  private options(run: Run, tools: Bound | null, forkFrom: string | null): Options {
    return {
      pathToClaudeCodeExecutable: this.o.cli(run.meta.cwd),
      cwd: run.meta.cwd,
      model: run.meta.model || this.o.fastModel || "haiku",
      ...(run.meta.effort ? { effort: run.meta.effort } : {}),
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
      ...(tools
        ? { hooks: { PostToolUse: [{ matcher: `mcp__vault_chat__${pdfPagesSpec.name}`, hooks: [this.showPages(run)] }], PostToolBatch: [{ hooks: [this.endAtEdit(run)] }] } }
        : {}),
      // Its own next question resumes it; a fork starts from the conversation's.
      ...(run.sessionId ? { resume: run.sessionId } : forkFrom ? { resume: forkFrom, forkSession: true } : {}),
      // Nothing a one-shot says is kept.
      ...(run.meta.ephemeral ? { persistSession: false } : {}),
    };
  }

  private async run(run: Run, o: SideStart, forkFrom: string | null, warm: Warm | null): Promise<void> {
    // Started ahead (still on its way up, it is waited for: that is sooner than a new one).
    const ahead = warm ? await warm.ready : null;
    const tools = ahead ? warm!.tools : await this.bind(run);
    const given = o.images ?? [];
    const images = given.filter((u) => IMAGE_URL.test(u) && u.length <= IMAGE_MAX_CHARS).slice(0, IMAGES_MAX);
    const lost = given.length - images.length;
    // Said, never guessed at (as a chat message does for an attachment that arrived empty).
    const lostNote = lost ? `[${lost} of the ${given.length} images could not be attached (too big, too many, or not a PNG, JPEG, GIF or WebP): you have NOT seen ${lost === 1 ? "it" : "them"}. Say so plainly if the answer needs ${lost === 1 ? "it" : "them"}.]` : "";
    const text = [o.context?.trim(), !o.side && !forkFrom ? o.past : "", await this.youLayer(run), o.text, lostNote].filter(Boolean).join("\n\n");
    const prompt = images.length ? withImages(text, images) : text;
    let errored: string | null = null;
    // Over at the CLI's result, not 0.4 s later when its process is gone; by then the thread may be on its next question.
    let over = false;
    const end = (error: string | null) => {
      if (over) return;
      over = true;
      run.q = null;
      run.pages.clear();
      this.finish(run, error);
    };
    try {
      // Stopped while its process was still coming up: nothing to ask.
      if (run.stopped) return ahead?.close();
      const q = ahead ? ahead.query(prompt) : query({ prompt, options: this.options(run, tools, forkFrom) });
      run.q = q;
      for await (const m of q) {
        // Forked from a chat whose background work is unfinished, the CLI first takes a notice of that as a turn of its
        // own, over at once with nothing said. His question is the next one: ending here lost it (12-27: he sent twice).
        if (m.type === "result" && m.origin && m.origin.kind !== "human") {
          if (!over) run.text = "";
          continue;
        }
        this.onMessage(run, m);
        if (m.type === "result") end(null);
      }
    } catch (e) {
      errored = (e as Error).message;
    } finally {
      await tools?.revoke().catch(() => undefined);
      end(errored);
    }
  }

  private onMessage(run: Run, m: SDKMessage): void {
    if ((m as { parent_tool_use_id?: string | null }).parent_tool_use_id) return;
    if (m.type === "system" && (m as { subtype?: string }).subtype === "compact_boundary") this.o.log?.(`side: ${run.id} was summarized while he waited`);
    if (!run.sessionId && typeof (m as { session_id?: string }).session_id === "string" && !run.meta.ephemeral) {
      run.sessionId = (m as { session_id: string }).session_id;
    }
    if (m.type === "stream_event") {
      const e = (m as { event: any }).event;
      this.follow(run, e);
      if (e?.type === "content_block_start") run.rec?.pi({ type: "message_update", assistantMessageEvent: { type: "text_start" } });
      if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
        run.text += String(e.delta.text ?? "");
        this.bump(run);
      }
      if (e?.type === "content_block_start") {
        // (One with a picture shows until it is taken, whatever comes beside it.)
        if (!run.writing?.edit && e.content_block?.type === "tool_use" && e.content_block.name === `mcp__vault_chat__${PROPOSE_EDIT}`) run.writing = { json: "", at: 0 };
      } else if (e?.type === "content_block_delta" && e.delta?.type === "input_json_delta" && run.writing) {
        run.writing.json += String(e.delta.partial_json ?? "");
        this.drawSoFar(run);
      }
      return;
    }
    if (m.type === "result") {
      // The result's own text is the whole answer: prefer it over the deltas.
      const text = String((m as { result?: unknown }).result ?? "");
      if (text.trim() && !told(run)) run.text = text;
      if ((m as { is_error?: boolean }).is_error) {
        run.error = text.slice(0, 500) || "the side thread failed";
        loginLost(text);
      }
    }
  }

  /** vault-chat's read-only tools for this run, bound and revoked with it. */
  private async bind(run: Run): Promise<Bound | null> {
    const h = this.o.handlers();
    const specs = run.meta.hostTools.some((t) => t.name === PROPOSE_EDIT) ? run.meta.hostTools.map(withMore) : run.meta.hostTools;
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
          const { more: _, stay: __, ...rest } = (args ?? {}) as Record<string, unknown>;
          const answer = await h.sideTool!(convId, name, ACTS.test(name) ? rest : args, context.signal, run.from ?? undefined);
          if (run.from) this.did(run, name, args, answer);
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

  /** His edit is showing, or what he asked for is done in the app: that was the answer, so the model is not asked again only to say "Done." (0.6 to 6 s). */
  private endAtEdit(run: Run): HookCallback {
    return async (input) => {
      const calls = (input as { tool_calls?: { tool_name: string; tool_input: unknown }[] }).tool_calls ?? [];
      const fix = run.toFix;
      run.toFix = false;
      // Handed to a chat: said here, and the box goes.
      if (run.closed) return { continue: false, stopReason: "the file he named is not open, and he was told so. Nothing was changed. If he opens it you are asked again" };
      if (run.acted === "full") return { continue: false, stopReason: "the viewer is full, and he is choosing which tile makes way for it" };
      if (run.acted === "chat") return { continue: false, stopReason: "his request was handed to a new chat, which answers him itself. His next message is a new request" };
      const over = calls.length > 0 && !fix && calls.every((c) => {
        const name = c.tool_name.replace("mcp__vault_chat__", "");
        return (name === PROPOSE_EDIT || (!!run.from && acts(name, c.tool_input))) && (c.tool_input as { more?: unknown } | null)?.more !== true;
      });
      if (over && (run.acted === "app" || run.acted === "shown")) {
        // In a word or two: he sees it on his screen.
        if (!run.proposals.length) run.text = run.shown ? `${run.shown} is open.` : "Done.";
        this.bump(run);
        return { continue: false, stopReason: "that request is done in the app, and he sees it. His next message is a new request" };
      }
      // (The reason stands in the thread just before his next words. It must say it is over for the last request only: "so this request was done" had "even shorter" after Accept refused as already done.)
      return over ? { continue: false, stopReason: "that request ended with its edit shown to him. His next message is a new request, not done yet: answer it, with a new edit when it asks for a change" } : {};
    };
  }

  /** What it is doing now, for the words he sees while he waits. */
  private follow(run: Run, e: any): void {
    const c = run.call;
    if (e?.type === "message_start" && c) run.call = null;
    else if (e?.type === "content_block_start" && e.content_block?.type === "tool_use") run.call = { name: String(e.content_block.name), json: "", doing: { name: String(e.content_block.name) } };
    else if (e?.type === "content_block_delta" && e.delta?.type === "input_json_delta" && c) {
      c.json += String(e.delta.partial_json ?? "");
      // Of an edit only what kind it is: the edit itself shows in the text.
      if (!c.name.endsWith(PROPOSE_EDIT) || c.doing.input || !/"(svg|edits)"\s*:/.test(c.json)) return;
      c.doing = { ...c.doing, input: { image: /"edits"\s*:/.test(c.json) ? { of: true } : {} } };
    } else if (e?.type === "content_block_stop" && c && !c.name.endsWith(PROPOSE_EDIT)) {
      const input = c.json.length < 4000 ? soFar(c.json) : null;
      if (!input) return;
      c.doing = { name: c.name, input };
    } else return;
    this.bump(run);
  }

  /** The picture in the edit being written, as far as it is drawn, in its place in the note. */
  private drawSoFar(run: Run): void {
    const w = run.writing!;
    if (Date.now() - w.at < DRAW_MS || !w.json.includes("<svg")) return;
    const args = soFar(w.json) as { image?: { name?: unknown; svg?: unknown } } | null;
    const svg = typeof args?.image?.svg === "string" ? drawnPart(args.image.svg) : null;
    const at = docFor(run.doc, run.open ?? [], args);
    const doc = "doc" in at ? at.doc : null;
    if (!svg || !doc?.path || !doc.root) return;
    w.at = Date.now();
    if (!w.edit) {
      const r = resolveProposal(doc, args);
      if (!r.ok || r.proposal.newText.split("](image)").length !== 2) return;
      w.link = linkFor(doc.root, doc.path, String(args!.image!.name ?? ""));
      w.edit = { ...r.proposal, ...inFile(run, doc), newText: r.proposal.newText.replace("](image)", () => `](${w.link})`) };
    }
    run.drawing = { link: w.link!, svg, ...inFile(run, doc) };
    this.bump(run);
  }

  /** The agent's ProposeEdit: kept on the run for the popover to show. */
  private async propose(run: Run, args: unknown): Promise<ToolAnswer> {
    const at = docFor(run.doc, run.open ?? [], args);
    const doc = "doc" in at ? at.doc : null;
    if ("closed" in at) {
      const f = this.closedFile(run, at.closed);
      if (!f) return (run.toFix = true), { ok: false, text: `Not proposed: there is no file ${at.closed} in his vault. Find the one he means, or ask him.` };
      run.writing = null;
      run.drawing = undefined;
      run.proposals = [];
      run.closed = f;
      run.text = `${f.split("/").pop()!.replace(/\.md$/i, "")} isn't open.`;
      this.bump(run);
      return { ok: true, text: "It is not open: he is told so. Nothing was proposed." };
    }
    if (run.closed) return { ok: false, text: `Not proposed: ${run.closed} is not open, so nothing of this request is changed yet.` };
    let r: Resolved = "error" in at ? { ok: false, error: at.error } : !doc && run.from?.about ? { ok: false, error: "no file that can be edited is open in the viewer. Answer in words." } : resolveProposal(doc, args);
    run.writing = null;
    const image = (args as { image?: Picture } | null)?.image;
    if (r.ok && image) r = this.draw(run, doc, r.proposal, image);
    if (!r.ok) run.drawing = undefined;
    // A picture nobody has made would show as a broken one (12-27: "make an image of a duck" got the line alone).
    const missing = r.ok ? missingImage(doc, r.proposal.newText) : null;
    if (missing) r = { ok: false, error: `there is no file ${missing}. Draw the picture in this call: image, with ![what it shows](image) in newText.` };
    run.refused = !r.ok;
    if (!r.ok) run.toFix = true;
    if (!r.ok) return { ok: false, text: `Not proposed: ${r.error}` };
    // Several make one edit; one for the same text replaces the earlier.
    const p = { ...r.proposal, ...inFile(run, doc) };
    run.proposals = [...run.proposals.filter((q) => !overlaps(q, p)), p];
    this.bump(run);
    return { ok: true, text: "Proposed. Carl sees it in the text and accepts or rejects it; the file is unchanged until then." };
  }

  /** A file of his vault he has not open, by its path there, or null. */
  private closedFile(run: Run, p: string): string | null {
    if (!run.root) return null;
    try {
      const f = vaultPath(run.root, p, "read");
      return statSync(f.abs).isFile() ? f.rel.replace(/\\/g, "/") : null;
    } catch {
      return null;
    }
  }

  /** A tool did what he asked in the app. */
  private did(run: Run, name: string, args: unknown, answer: ToolAnswer): void {
    if (!answer.ok) {
      if (acts(name, args)) run.toFix = true;
      if (name === "Show" && answer.text.includes(VIEWER_FULL)) {
        run.acted = "full";
        run.text = "The viewer is full. Which one goes?";
        this.bump(run);
      }
      return;
    }
    const a = (args ?? {}) as { plugin?: unknown; action?: unknown; path?: unknown; args?: { place?: unknown } };
    if (!acts(name, args)) return;
    if (name === "Show" && typeof a.path === "string") run.shown = a.path.split("/").pop()!.replace(/\.md$/i, "");
    if (a.plugin === "box:chats" && a.action === "start") {
      run.acted = "chat";
      const place = String(a.args?.place ?? "").trim();
      run.text = `Handed to a new chat${place && place.toLowerCase() !== "main" ? ` in ${place}` : ""}.`;
    } else if (name === "Show") run.acted = (args as { stay?: unknown } | null)?.stay === true ? "shown" : "app";
    else run.acted ??= "app";
    this.bump(run);
  }

  /** The proposal with its picture on disk and linked, or why not. */
  private draw(run: Run, doc: EditDoc | null, p: EditProposal, image: Picture): Resolved {
    if (!doc?.path || !doc.root) return { ok: false, error: "there is no file here to put a picture in." };
    if (p.newText.split("](image)").length !== 2) return { ok: false, error: "newText must have ![what it shows](image) once, where the picture goes." };
    const changed = image.of ? editedImage(doc.root, doc.path, String(image.of), image.edits) : { svg: String(image.svg ?? "") };
    if ("error" in changed) return { ok: false, error: changed.error };
    const { svg } = changed;
    const fault = svgFault(svg);
    if (fault) return { ok: false, error: `the svg cannot be shown: ${fault}.` };
    const { file, link } = saveImage(doc.root, doc.path, String(image.name ?? ""), svg);
    run.drawing = { link, svg: drawnPart(svg) ?? svg, ...inFile(run, doc) };
    this.o.handlers()?.wrote?.([file]);
    return { ok: true, proposal: { ...p, newText: p.newText.replace("](image)", () => `](${link})`) } };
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
    if (run.writing?.edit) run.drawing = undefined; // (never finished)
    run.writing = null;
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
    const now = run.writing?.edit;
    const proposals = now ? [...run.proposals.filter((q) => !overlaps(q, now)), now] : run.proposals;
    return { id: run.id, text: answerOf(run), v: run.v, done: run.done, error: run.error, file: null, ...(proposals.length ? { proposals } : {}), ...(run.drawing ? { drawing: run.drawing } : {}), ...(run.acted ? { acted: run.acted } : {}), ...(run.closed ? { closed: run.closed } : {}), ...(!run.done && run.call ? { doing: run.call.doing } : {}) };
  }

  private reap(): void {
    const now = Date.now();
    for (const [id, run] of [...this.runs]) if (!run.busy && run.endedAt && now - run.endedAt > FORGET_MS) this.runs.delete(id);
  }
}

/** Two proposals for the same text. */
const overlaps = (q: EditProposal, p: EditProposal): boolean => q.file === p.file && (p.from === undefined || q.from === undefined || (q.from === p.from && q.to === p.to) || (q.from < p.to! && p.from < q.to!));
/** What he reads is said here already, whatever the model's own words were. */
const told = (run: Run): boolean => !!run.closed || run.acted === "chat" || run.acted === "full";
/** PluginAct actions that only look. */
const LOOKS = /^(list|read|laptopList|laptopRead|project|deleted|cost|status|activity|transcript|get)$/;
const ACTS = /^(Show|PluginAct)$/;
/** This call does something in the app (a read does not). */
const acts = (name: string, args: unknown): boolean => name === "Show" || (name === "PluginAct" && !LOOKS.test(String((args as { action?: unknown } | null)?.action)));
/** As ProposeEdit's `more`: without it a thing done in the app ends the turn. */
const withMore = (t: ToolSpec): ToolSpec => {
  const s = t.inputSchema as { properties?: Record<string, unknown> } | undefined;
  return !ACTS.test(t.name) || !s?.properties ? t : { ...t, inputSchema: { ...s, properties: { ...s.properties, more: { type: "boolean", description: "Only when another step he asked for must come after this one, or you need what it answers. Left out, a thing done ends your turn." }, ...(t.name === "Show" ? { stay: { type: "boolean", description: "He wants it in view beside what he is working in (\"put the slides next to it\", \"show me ...\"): his cursor stays where it is. Left out, he goes to what he asked to open." } } : {}) } } };
};
/** The mark of an edit in another open file than the one he asked from. */
const inFile = (run: Run, doc: EditDoc | null): { file?: string } => (doc && doc !== run.doc && doc.rel ? { file: doc.rel } : {});

/** What a process is started with: a request with the same takes one started ahead. */
const keyOf = (o: SideStart, forkFrom: string | null): string =>
  JSON.stringify([o.side ?? null, forkFrom, o.cwd, o.model, o.effort ?? "", o.instr ?? "", o.system ?? "", !!o.ephemeral, o.you?.convId ?? null, (o.hostTools ?? []).map((t) => t.name)]);

/** The first picture `text` adds to the note that is not on disk, or null. */
export function missingImage(doc: EditDoc | null, text: string): string | null {
  if (!doc?.path) return null;
  for (const m of text.matchAll(/!\[[^\]\n]*\]\((<[^>\n]+>|[^)\s]+)[^)\n]*\)/g)) {
    const src = m[1]!.replace(/^<|>$/g, "");
    if (/^[a-z][a-z\d+.-]+:/i.test(src) || doc.text.includes(m[1]!)) continue;
    let rel = src;
    try {
      rel = decodeURIComponent(src);
    } catch {
      /* a bare % in its name */
    }
    if (!existsSync(resolve(dirname(doc.path), rel)) && !existsSync(resolve(dirname(doc.path), src))) return src;
  }
  return null;
}

/** "Done." after an edit that was refused is not an answer: nothing changed, and he is told what would. */
function answerOf(run: Run): string {
  if (run.done && run.proposals.length && !run.text.trim()) return "Done.";
  if (!run.refused || run.proposals.length || !/^\s*done\b[.!]?\s*$/i.test(run.text)) return run.text;
  return run.doc && run.doc.from === run.doc.to ? SELECT_FIRST : "Nothing was changed. Select all the text it should change, or say it another way.";
}

/** A request that carries images: one user message, its text and its image blocks (a chat turn's shape). */
async function* withImages(text: string, images: string[]): AsyncGenerator<SDKUserMessage> {
  yield { type: "user", message: { role: "user", content: userContent(text, images) }, parent_tool_use_id: null, session_id: "" } as SDKUserMessage;
}
