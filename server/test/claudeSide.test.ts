// Ctrl+K and the box's one-shots on Claude Code. The model is a
// scripted stand-in (./claudeFakeApi.ts) so the answers are fixed; the CLI, the
// forking and the /api/v1/side shape are real.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { VIEWER_FULL } from "../../src/plugins/ask/room";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { tmp, cleanup } from "./helpers";
import { fakeAnthropic, type FakeApi } from "./claudeFakeApi";
import { findClaude } from "../engine/claude/install";
import { ClaudeSideRuns, isClaudeSide, missingImage } from "../engine/claude/side";
import type { Handlers, SideStart, ToolSpec } from "../engine/backend";
import { proposeEditSpec } from "../engine/proposeEdit";
import { pdfPagesAnswer, pdfPagesSpec } from "../engine/extraTools";
import { makePdf, textPage } from "./pdfgen";
import { McpRuntime } from "../mcp/runtime";
import { chatAsText, sessionFile, sessionTokens } from "../engine/sidePast";
import type { ChatMessage } from "../../src/store";

const root = tmp("vccsd-");
let api: FakeApi;
let side: ClaudeSideRuns;
let handlers: Handlers | null = null;
/** The conversation's own Claude Code session, for a side thread that forks it. */
let chat: string | null = null;
let cli = "";
const env = () => ({
  PATH: process.env.PATH ?? "",
  HOME: join(root, "cfg"),
  CLAUDE_CONFIG_DIR: join(root, "cfg"),
  ANTHROPIC_BASE_URL: api.url,
  ANTHROPIC_API_KEY: "sk-ant-not-a-real-key",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});
const toolCalls: string[] = [];
const logged: string[] = [];

/** What PdfPages answers here: the box's real tool, unless a test swaps it. */
const realPdfPages = (args: any) => pdfPagesAnswer(join(root, "cwd"), args);
let pdfPages: typeof realPdfPages = realPdfPages;

/** A real PNG of noise (it does not compress), as a data: URL. */
function png(w: number, h: number): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), randomBytes(w * 3)])));
  return `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]).toString("base64")}`;
}
const bytes = (url: string) => url.slice(url.indexOf(",") + 1);
/** Every image and PDF in a request the CLI sent the model, tool results included. */
function seen(body: any, type: "image" | "document"): string[] {
  const out: string[] = [];
  const walk = (c: any) => {
    if (!Array.isArray(c)) return;
    for (const b of c) {
      if (b?.type === type) out.push(b.source.data);
      if (b?.type === "tool_result") walk(b.content);
    }
  };
  for (const m of body.messages) walk(m.content);
  return out;
}
const last = () => api.requests[api.requests.length - 1];

const READ_ONLY: ToolSpec[] = [
  { type: "function", name: "ReadConversation", description: "Read another chat.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, readOnly: true },
];

beforeAll(async () => {
  const found = findClaude({ stateDir: root, env: {} });
  if ("error" in found) throw new Error(`${found.error}: ${found.tried.join("; ")}`);
  api = await fakeAnthropic();
  cli = found.install.cli;
  mkdirSync(join(root, "cwd"), { recursive: true });
  mkdirSync(join(root, "cfg"), { recursive: true });
  handlers = {
    toolCatalog: async () => READ_ONLY,
    toolCall: async () => ({ ok: false, text: "not here" }),
    sideTool: async (convId, name, args) => {
      toolCalls.push(`${name}@${convId ?? "none"}`);
      if (name === "PdfPages") return pdfPages(args);
      return { ok: true, text: "the other chat says hello" };
    },
    you: async () => ({ text: "<you>Carl renamed a note.</you>", until: 1 }),
  };
  side = new ClaudeSideRuns({
    cli: () => found.install.cli,
    env,
    handlers: () => handlers,
    // Its read-only tools reach the run over the host's own loopback MCP server.
    mcp: new McpRuntime(),
    sessionOf: () => chat,
    sizeOf: (id) => sessionTokens(sessionFile(join(root, "cfg"), id)!),
    fastModel: "haiku",
    log: (s) => void logged.push(s),
  });
});

afterAll(async () => {
  await api?.close();
  cleanup(root);
});

const base = (o: Partial<SideStart> = {}): SideStart => ({
  kind: "ask",
  cwd: join(root, "cwd"),
  model: "haiku",
  tools: [],
  sessionDir: join(root, "sessions"),
  text: "what does this say?",
  ...o,
});

describe("a side thread on Claude Code", () => {
  it("answers a question beside the conversation, through the shape /api/v1/side already speaks", async () => {
    const started = await side.start(base({ text: "SIDE-ONE: what does this say?" }));
    expect(isClaudeSide(started.id)).toBe(true);
    expect(started.done).toBe(false);

    const done = await side.wait(started.id);
    expect(done.id).toBe(started.id);
    expect(done.done).toBe(true);
    expect(done.error).toBeNull();
    expect(done.text).toContain("SIDE-ONE");
    // Nothing of the conversation's own transcript: a side thread keeps no file.
    expect(done.file).toBeNull();
  }, 180_000);

  it("forked from a chat whose workers never finished: the notice of that is not the answer to his question", async () => {
    api.respond = (body) => (JSON.stringify(body.messages).includes("WORKER-JOB: wait") && !JSON.stringify(body.messages).includes("start a worker") ? { text: "late", delayMs: 20_000 } : null);
    api.script.push({ toolCall: { name: "Agent", args: { description: "worker", prompt: "WORKER-JOB: wait", subagent_type: "general-purpose", run_in_background: true } } });
    const parent = query({ prompt: "start a worker", options: { pathToClaudeCodeExecutable: cli, cwd: join(root, "cwd"), model: "haiku", settingSources: [], env: env() } });
    for await (const m of parent) {
      if (m.type !== "result") continue;
      chat = m.session_id;
      break;
    }
    parent.close();
    try {
      for (const warm of [false, true]) {
        const ask = base({ text: `FORKED-${warm}: what does this say?`, fork: "chat" });
        if (warm) side.warm(ask);
        const done = await side.wait((await side.start(ask)).id);
        expect(done.error).toBeNull();
        expect(done.text).toContain(`FORKED-${warm}`);
      }
    } finally {
      chat = null;
      api.respond = null;
    }
  }, 180_000);

  it("behind a chat near its limit it never waits for a summary, and still knows what was said", async () => {
    // The control: this chat, forked, is summarized first. What an ask gets instead is not.
    api.context = 990_000;
    const parent = query({ prompt: "The code name is Marigold.", options: { pathToClaudeCodeExecutable: cli, cwd: join(root, "cwd"), model: "haiku", settingSources: [], env: env() } });
    for await (const m of parent) if (m.type === "result") chat = m.session_id;
    parent.close();
    const own = sessionFile(join(root, "cfg"), chat!)!;
    const before = readFileSync(own, "utf8");
    const summarized = () => logged.some((l) => /was summarized while he waited/.test(l));
    try {
      api.context = 1000;
      expect(sessionTokens(own)).toBeGreaterThan(900_000);
      const past = chatAsText([{ role: "user", content: "The code name is Marigold." }] as ChatMessage[], "c1");
      for (const warm of [false, true]) {
        logged.length = 0;
        const n = api.requests.length;
        const ask = base({ text: `NEAR-${warm}: delete it all`, fork: "chat", past });
        if (warm) side.warm(ask);
        const done = await side.wait((await side.start(ask)).id);
        expect(done.error).toBeNull();
        expect(done.text).toContain(`NEAR-${warm}`);
        expect(summarized()).toBe(false);
        expect(api.requests.length - n, "one request to the model: his").toBe(1);
        expect(JSON.stringify(last().messages)).toContain("Marigold");
      }
      logged.length = 0;
      await side.wait((await side.start(base({ text: "PLAIN: a full fork", fork: "chat" }))).id);
      expect(summarized(), "the control: this chat is near its limit").toBe(true);
      expect(readFileSync(own, "utf8"), "the chat's own session is not touched").toBe(before);
    } finally {
      chat = null;
      api.context = undefined;
    }
  }, 180_000);

  it("a picture that is not on disk is not proposed", () => {
    writeFileSync(join(root, "a duck.svg"), "<svg/>");
    const doc = { text: "![old](gone.png)\n", from: 0, to: 0, path: join(root, "Note.md") };
    for (const ok of ["![d](a%20duck.svg)", "![d](<a duck.svg>)", "![d](https://x.y/z.png)", "![old](gone.png) again", "words"]) expect(missingImage(doc, ok), ok).toBeNull();
    expect(missingImage(doc, "New.\n\n![d](.vault-chat/visuals/duck.svg)\n")).toBe(".vault-chat/visuals/duck.svg");
    expect(missingImage({ ...doc, path: undefined }, "![d](nope.svg)")).toBeNull();
  });

  it("its next question remembers what it just said", async () => {
    const first = await side.start(base({ text: "SIDE-TWO: first question" }));
    await side.wait(first.id);
    const next = await side.start(base({ side: first.id, text: "SIDE-TWO: and the follow-up" }));
    expect(next.id).toBe(first.id);
    const done = await side.wait(first.id);
    expect(done.text).toContain("follow-up");
    // The session was resumed, so the model was handed the earlier exchange.
    const sent = JSON.stringify(api.requests[api.requests.length - 1].messages);
    expect(sent).toContain("first question");
  }, 180_000);

  it("gets vault-chat's read-only tools, and the engine answers them as of the chat it was opened from", async () => {
    toolCalls.length = 0;
    const r = await side.start(base({ text: 'CALL mcp__vault_chat__ReadConversation {}', hostTools: READ_ONLY, you: { convId: "the-chat" } }));
    const done = await side.wait(r.id);
    expect(done.error).toBeNull();
    expect(toolCalls).toEqual(["ReadConversation@the-chat"]);
    // It was told what Carl did elsewhere, as of that chat.
    expect(JSON.stringify(api.requests[api.requests.length - 1].messages)).toContain("renamed a note");
  }, 180_000);

  it("ProposeEdit writes nothing: the proposal rides on the run's state for the popover to accept or reject", async () => {
    toolCalls.length = 0;
    const r = await side.start(base({ kind: "inline", text: 'CALL mcp__vault_chat__ProposeEdit {"action":"replace","newText":"# Short title","assumed":"shorter"}', hostTools: [...READ_ONLY, proposeEditSpec], you: { convId: "the-chat" } }));
    const done = await side.wait(r.id);
    expect(done.error).toBeNull();
    expect(done.proposals).toEqual([{ newText: "# Short title", kind: "replace", tell: "shorter" }]);
    expect(toolCalls).toEqual([]);
    // A refinement starts with none.
    const again = await side.start(base({ kind: "inline", side: r.id, text: "thanks", hostTools: [...READ_ONLY, proposeEditSpec] }));
    expect((await side.wait(again.id)).proposals).toBeUndefined();
  }, 180_000);

  const ACT: ToolSpec[] = ["Show", "PluginAct"].map((name) => ({ type: "function", name, description: name, inputSchema: { type: "object", properties: {}, additionalProperties: true } }));
  const inline = (call: string, o: Partial<SideStart> = {}) => side.start(base({ kind: "inline", about: "He was in Todo.md.", text: `CALL mcp__vault_chat__${call}`, hostTools: [...ACT, proposeEditSpec], ...o })).then((r) => side.wait(r.id));

  it("an edit in another open file carries its path; in one that is not open nothing is proposed, and that is said at once", async () => {
    const vault = join(root, "vault-open");
    mkdirSync(vault, { recursive: true });
    writeFileSync(join(vault, "Thoughts.md"), "One.\n");
    const doc = { text: "todo\n", from: 0, to: 0, rel: "Todo.md", root: vault, path: join(vault, "Todo.md") };
    const open = [{ text: "One.\n", from: 5, to: 5, whole: true, rel: "Thoughts.md", root: vault, path: join(vault, "Thoughts.md") }];
    const there = await inline('ProposeEdit {"file":"Thoughts.md","action":"insert","newText":"Two.\\n"}', { doc, open, root: vault });
    expect(there.proposals).toMatchObject([{ file: "Thoughts.md", from: 5, to: 5, newText: "Two.\n" }]);
    const n = api.requests.length;
    const closed = await inline('ProposeEdit {"file":"Thoughts.md","action":"insert"}', { doc, root: vault });
    expect(closed).toMatchObject({ closed: "Thoughts.md", text: "Thoughts isn't open." });
    expect(closed.proposals).toBeUndefined();
    expect(api.requests.length - n).toBe(1);
    // A file that is not there: the agent hears it, he does not.
    const none = await inline('ProposeEdit {"file":"Nope.md","action":"insert"}', { doc, root: vault });
    expect(none.closed).toBeUndefined();
  }, 180_000);

  it("handed to a chat, or the viewer full: over at that, in one line; where he asked from goes along", async () => {
    const real = handlers.sideTool;
    const got: any[] = [];
    try {
      handlers.sideTool = async (_c, name, args, _s, from) => (got.push([name, args, from]), name === "Show" ? { ok: false, text: `On the laptop: ${VIEWER_FULL}` } : { ok: true, text: "Started a new chat" });
      const n = api.requests.length;
      const sent = await inline('PluginAct {"plugin":"box:chats","action":"start","args":{"text":"this gap is too big","place":"vault-chat"}}', { images: [] });
      expect(sent).toMatchObject({ acted: "chat", text: "Handed to a new chat in vault-chat." });
      expect(api.requests.length - n).toBe(1);
      expect(got[0][2]).toEqual({ about: "He was in Todo.md.", images: [] });
      expect(await inline('Show {"path":"Calc.md"}')).toMatchObject({ acted: "full", text: "The viewer is full. Which one goes?" });
      // Done in the app: the model is not asked again, unless it says more is to come. `more` is the box's own word.
      let m = api.requests.length;
      expect(await inline('PluginAct {"plugin":"box:workspace","action":"closeLeftPanel"}')).toMatchObject({ acted: "app", text: "Done." });
      expect(api.requests.length - m).toBe(1);
      handlers.sideTool = async (_c, name, args, _s, from) => (got.push([name, args, from]), { ok: true, text: "opened" });
      expect(await inline('Show {"path":"Calc.md"}')).toMatchObject({ acted: "app", text: "Calc is open." });
      expect((await inline('Show {"path":"Calc.md","stay":true}')).acted).toBe("shown");
      expect(got.at(-1)![1]).toEqual({ path: "Calc.md" });
      m = api.requests.length;
      await inline('PluginAct {"plugin":"box:workspace","action":"closeLeftPanel","more":true}');
      expect(api.requests.length - m).toBe(2);
      expect(got.at(-1)![1]).not.toHaveProperty("more");
      expect((await inline('PluginAct {"plugin":"box:chats","action":"list"}')).acted).toBeUndefined();
    } finally {
      handlers.sideTool = real;
    }
  }, 180_000);

  it("ProposeEdit against the open file: a duplicating insert is answered with an error, a replace becomes a range", async () => {
    const text = "a = 1\nb = 2\nc = 3\n";
    const doc = { text, from: 0, to: text.length };
    const dup = await side.start(base({ kind: "inline", text: 'CALL mcp__vault_chat__ProposeEdit {"action":"insert","afterLine":0,"newText":"# numbers\\na = 1\\nb = 2\\nc = 3"}', hostTools: [...READ_ONLY, proposeEditSpec], doc }));
    const d1 = await side.wait(dup.id);
    expect(d1.proposals).toBeUndefined();
    const ok = await side.start(base({ kind: "inline", text: 'CALL mcp__vault_chat__ProposeEdit {"action":"replace","startLine":1,"endLine":3,"newText":"# numbers\\na = 1\\nb = 2\\nc = 3"}', hostTools: [...READ_ONLY, proposeEditSpec], doc }));
    const d2 = await side.wait(ok.id);
    expect(d2.proposals).toEqual([{ newText: "# numbers\na = 1\nb = 2\nc = 3\n", kind: "replace", from: 0, to: text.length, removed: text }]);
  }, 180_000);

  it("\"Done.\" after a refused edit is not shown as the answer; after an edit that landed it is", async () => {
    const run = (o: Record<string, unknown>) => (side as any).state({ id: "x", v: 1, done: true, error: null, text: "Done.", proposals: [], ...o }).text;
    const doc = { text: "one\ntwo\n", from: 0, to: 0 };
    expect(run({ refused: true, doc })).toBe("Select the text you want changed.");
    expect(run({ refused: true, doc: { ...doc, to: 3 } })).toMatch(/^Nothing was changed/);
    expect(run({ refused: false, doc })).toBe("Done.");
    expect(run({ refused: true, doc, text: "It is 20 minutes." })).toBe("It is 20 minutes.");
  });

  it("a picture: drawn in the edit, saved as a new file beside whatever is there, linked from the note", async () => {
    const vault = join(root, "vault");
    mkdirSync(join(vault, "sub"), { recursive: true });
    const doc = { text: "one\n", from: 0, to: 0, root: vault, path: join(vault, "sub", "Note.md") };
    const svg = '<svg viewBox="0 0 10 10"><g><circle r="4"/></g></svg>';
    const call = (image: object, newText = "![Obama](image)") => {
      const run: any = { proposals: [], waiters: new Set(), doc };
      return (side as any).propose(run, { action: "insert", afterLine: 0, newText, image }).then((r: any) => ({ ...r, run }));
    };
    for (const link of ["../.vault-chat/visuals/barack-obama.svg", "../.vault-chat/visuals/barack-obama-2.svg"]) {
      const r = await call({ name: "Barack Obama.svg", svg });
      expect(r.run.proposals[0].newText).toBe(`![Obama](${link})\n`);
      expect(readFileSync(join(vault, "sub", link), "utf8")).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(readFileSync(join(vault, "sub", link), "utf8")).toMatch(/<svg width="480" height="480"[^>]*viewBox/); // else a note draws it at no width
    }
    const n = readdirSync(join(vault, ".vault-chat", "visuals")).length;
    expect((await call({ name: "x", svg: '<svg viewBox="0 0 1 1"><g></svg>' })).text).toMatch(/closes a tag that is not open/);
    expect((await call({ name: "x", svg: "<svg><script>1</script></svg>" })).text).toMatch(/no scripts/);
    expect((await call({ name: "x", svg: '<svg><image href="https://a.b/c.png"/></svg>' })).text).toMatch(/from elsewhere/);
    expect((await call({ name: "x", svg }, "no picture")).text).toMatch(/newText must have/);
    // A name is only a name.
    expect((await call({ name: "../../../out", svg })).run.proposals[0].newText).toContain("(../.vault-chat/visuals/out.svg)");
    expect(readdirSync(join(vault, ".vault-chat", "visuals")).length).toBe(n + 1);
  });

  it("a picture shows while it is drawn: its whole tags so far, where the edit puts it, under the link it gets", async () => {
    const vault = join(root, "vault-live");
    mkdirSync(vault, { recursive: true });
    const run: any = { id: "r", text: "", v: 0, proposals: [], waiters: new Set(), meta: {}, doc: { text: "one\n", from: 4, to: 4, root: vault, path: join(vault, "Note.md") } };
    const s = side as any;
    const event = (event: object) => s.onMessage(run, { type: "stream_event", event });
    const svg = '<svg viewBox="0 0 10 20"><defs><linearGradient id="a"/></defs><g fill="url(#a)"><circle r="4"/><path d="M0 0L1 1"/></g></svg>';
    const args = { action: "insert", newText: "![A \"dot\"](image)", image: { name: "dot", svg } };
    const json = JSON.stringify(args);
    run.v = 0;
    event({ type: "content_block_start", content_block: { type: "tool_use", name: "mcp__vault_chat__ProposeEdit" } });
    expect(s.state(run).doing).toEqual({ name: "mcp__vault_chat__ProposeEdit" });
    const seen: string[] = [];
    for (const c of json) {
      event({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: c } });
      if (run.writing) run.writing.at = 0;
      const now = s.state(run);
      expect(!!now.drawing).toBe(!!now.proposals);
      if (now.drawing && now.drawing.svg !== seen.at(-1)) seen.push(now.drawing.svg);
    }
    expect(s.state(run).doing.input).toEqual({ image: {} });
    const [open, end] = ['<svg width="240" height="480" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20"><defs><linearGradient id="a"/></defs><g fill="url(#a)"><circle r="4"/>', "</g></svg>"];
    expect(seen).toEqual([open + end, open + '<path d="M0 0L1 1"/>' + end]);
    expect(s.state(run).proposals[0].newText).toBe('![A "dot"](.vault-chat/visuals/dot.svg)');
    expect(readdirSync(vault)).toEqual([]); // nothing is written until it is whole
    expect((await s.propose(run, args)).ok).toBe(true);
    expect(s.state(run)).toMatchObject({ proposals: [{ newText: '![A "dot"](.vault-chat/visuals/dot.svg)' }], drawing: { link: ".vault-chat/visuals/dot.svg" } });
    // A change to it: only what changes, as a new file; told its source when it is not known.
    run.doc = { ...run.doc, text: "one\n![A dot](.vault-chat/visuals/dot.svg)\n", from: 0, to: 0, ask: "make it bigger" };
    const change = (edits: object[]) => s.propose(run, { action: "replace", startLine: 2, wider: "make it bigger", newText: "![A dot](image)", image: { name: "dot", of: ".vault-chat/visuals/dot.svg", edits } });
    expect((await change([])).text).toContain('<circle r="4"/>');
    expect((await change([{ old: "nope", new: "" }])).text).toMatch(/0 times/);
    run.proposals = [];
    expect((await change([{ old: 'r="4"', new: 'r="5"' }])).text).toMatch(/^Proposed/);
    expect(run.proposals[0].newText).toContain("visuals/dot-2.svg)");
    expect(readFileSync(join(vault, ".vault-chat/visuals/dot-2.svg"), "utf8")).toContain('<circle r="5"/><path');
    expect(readFileSync(join(vault, ".vault-chat/visuals/dot.svg"), "utf8")).toContain('<circle r="4"/>');
    expect((await s.propose(run, { action: "replace", startLine: 2, wider: "make it bigger", newText: "![A dot](image)", image: { name: "x", of: "../../etc/x.svg", edits: [] } })).text).toMatch(/no drawing/);
  });

  it("a one-shot has its own prompt, no tools and nothing kept", async () => {
    const r = await side.start(base({ kind: "title", system: "You name notes. Answer with the title only.", ephemeral: true, text: "ONE-SHOT: name this note" }));
    const done = await side.wait(r.id);
    expect(done.error).toBeNull();
    expect(done.text).toContain("ONE-SHOT");
    // Its own prompt, not Claude Code's, and no tools offered.
    const last = api.requests[api.requests.length - 1];
    expect(JSON.stringify(last.system)).toContain("You name notes");
    expect((last.tools ?? []).filter((t: any) => String(t.name).startsWith("mcp__vault_chat__"))).toEqual([]);
    // Dropped as soon as the caller is done with it.
    side.forget(r.id);
    expect(await side.poll(r.id, -1, 0)).toBeNull();
  }, 180_000);

  it("an image sent with the request reaches the model, byte for byte, in a first question and a follow-up", async () => {
    const a = png(40, 30), b = png(30, 40);
    const r = await side.start(base({ kind: "inline", text: "IMG-ONE: what is this figure?", images: [a], hostTools: READ_ONLY }));
    expect((await side.wait(r.id)).error).toBeNull();
    expect(seen(last(), "image")).toEqual([bytes(a)]);
    expect(JSON.stringify(last().messages)).toContain("IMG-ONE");
    await side.start(base({ kind: "inline", side: r.id, text: "IMG-ONE: and this one?", images: [b], hostTools: READ_ONLY }));
    expect((await side.wait(r.id)).error).toBeNull();
    // The new one, with the first still in the thread.
    expect(seen(last(), "image")).toEqual([bytes(a), bytes(b)]);
  }, 180_000);

  it("a one-shot's image reaches the model too", async () => {
    const a = png(20, 20);
    const r = await side.start(base({ kind: "once", system: "You read pictures.", ephemeral: true, text: "ONCE-IMG: read it", images: [a] }));
    expect((await side.wait(r.id)).error).toBeNull();
    expect(seen(last(), "image")).toEqual([bytes(a)]);
  }, 180_000);

  it("an image the model's API would refuse is left out and said, and the question is still answered", async () => {
    const a = png(20, 20);
    const huge = `data:image/png;base64,${"A".repeat(5 * 1024 * 1024 + 4)}`;
    const r = await side.start(base({ kind: "inline", text: "IMG-BIG: these?", images: [huge, "data:image/svg+xml;base64,PHN2Zy8+", a] }));
    expect((await side.wait(r.id)).error).toBeNull();
    expect(seen(last(), "image")).toEqual([bytes(a)]);
    expect(JSON.stringify(last().messages)).toContain("2 of the 3 images could not be attached");
  }, 180_000);

  it("PdfPages: the page itself reaches the model in the tool's result, not a path it cannot open", async () => {
    writeFileSync(join(root, "cwd", "scan.pdf"), makePdf([textPage("One", ["first"]), textPage("Two", ["second"])]));
    const want = (await realPdfPages({ path: "scan.pdf", pages: "2" })).resources![0]!.blob;
    const r = await side.start(base({ kind: "inline", text: 'CALL mcp__vault_chat__PdfPages {"path":"scan.pdf","pages":"2"}', hostTools: [...READ_ONLY, pdfPagesSpec] }));
    expect((await side.wait(r.id)).error).toBeNull();
    expect(seen(last(), "document")).toEqual([want]);
    expect(JSON.stringify(last().messages)).not.toContain("Binary content");
  }, 180_000);

  it("PdfPages: a heavy scan (6 MB) arrives whole; one past the API's limit asks for fewer pages", async () => {
    const answer = (size: number) => async () => ({ ok: true, text: `scan of ${size}`, resources: [{ uri: "vault-chat://pdf-pages/x.pdf", mimeType: "application/pdf", blob: randomBytes(size).toString("base64") }] });
    const ask = async () => {
      const r = await side.start(base({ kind: "inline", text: 'CALL mcp__vault_chat__PdfPages {"path":"scan.pdf","pages":"1-9"}', hostTools: [pdfPagesSpec] }));
      expect((await side.wait(r.id)).error).toBeNull();
    };
    try {
      pdfPages = answer(6 * 1024 * 1024) as never;
      await ask();
      expect(seen(last(), "document").map((d) => d.length)).toEqual([8 * 1024 * 1024]);
      pdfPages = answer(16 * 1024 * 1024) as never;
      await ask();
      expect(seen(last(), "document")).toEqual([]);
      expect(JSON.stringify(last().messages)).toContain("Ask for fewer pages");
    } finally {
      pdfPages = realPdfPages;
    }
  }, 180_000);

  it("polling waits for something new, and says when it is gone", async () => {
    expect(await side.poll("cc-side-not-a-run", -1, 0)).toBeNull();
    const r = await side.start(base({ text: "SIDE-POLL: hello" }));
    // Already past `after`: answers at once rather than holding.
    const now = Date.now();
    const s = await side.poll(r.id, -1, 20_000);
    expect(Date.now() - now).toBeLessThan(10_000);
    expect(s?.id).toBe(r.id);
    await side.wait(r.id);
  }, 180_000);

  it("health counts its runs", () => {
    expect(side.health()).toMatchObject({ runs: expect.any(Number), busy: expect.any(Number) });
  });

  it("a process started ahead answers the request it was started for, once, and only that one", async () => {
    const o = base({ kind: "inline", hostTools: READ_ONLY, system: "Be brief.", you: { convId: "the-chat" } });
    side.warm(o);
    expect(side.health().warm).toBe(true);
    // Another chat's request starts its own; this one still waits.
    const other = await side.start({ ...o, you: { convId: "another" }, text: "SIDE-OTHER: hi" });
    expect(side.health().warm).toBe(true);
    const r = await side.start({ ...o, text: "SIDE-AHEAD: hi" });
    expect(side.health().warm).toBe(false);
    expect((await side.wait(r.id)).text).toContain("SIDE-AHEAD");
    expect((await side.wait(other.id)).text).toContain("SIDE-OTHER");
    // Its follow-up too, in the same session.
    side.warm({ ...o, side: r.id });
    expect(side.health().warm).toBe(true);
    await side.start({ ...o, side: r.id, text: "SIDE-AHEAD: and more" });
    expect(side.health().warm).toBe(false);
    expect((await side.wait(r.id)).text).toContain("and more");
    expect(JSON.stringify(last().messages)).toContain("SIDE-AHEAD: hi");
    side.warm(o);
    side.dropWarm();
    expect(side.health().warm).toBe(false);
  }, 180_000);

  it("an edit is the whole answer: the model is not asked again, unless a call was refused or it says more is to come", async () => {
    const o = base({ kind: "inline", hostTools: [...READ_ONLY, proposeEditSpec], doc: { text: "one\ntwo\n", from: 0, to: 4 } });
    const ask = async (args: object) => {
      const n = api.requests.length;
      const r = await side.start({ ...o, text: `CALL mcp__vault_chat__ProposeEdit ${JSON.stringify(args)}` });
      const s = await side.wait(r.id);
      expect(s.error).toBeNull();
      return { s, n: api.requests.length - n };
    };
    const edit = await ask({ action: "replace", newText: "uno\n" });
    expect(edit.n).toBe(1);
    expect(edit.s.text).toBe("Done.");
    expect(edit.s.proposals).toHaveLength(1);
    expect((await ask({ action: "replace", newText: "uno\n", more: true })).n).toBe(2);
    expect((await ask({ action: "replace", startLine: 2, newText: "dos\n" })).n).toBe(2);
  }, 180_000);
});
