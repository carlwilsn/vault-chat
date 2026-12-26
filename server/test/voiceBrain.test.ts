// Voice with one brain (server/voiceBrain.ts): the pipeline's LLM stage is the conversation's pi.
// A fake engine stands in for pi's turn; the routes run on a real HTTP server.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const logDir = mkdtempSync(join(tmpdir(), "vc-brain-test-"));
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { speechReady } from "../speakMath";
import { toSpeech } from "../speakable";
import { TURN_FAILED, HOLD_MS, NO_SPOIL_NOTE, captionSpan, spokenWords, isUnfinished, OPENER_MS, STOP_RE, isThinkingAloud, workCalibration, brainRoute, lastUserText, resetBrainForTests, voiceCallRules, sayLocal, type BrainDeps, type BrainEngine } from "../voiceBrain";

type Fake = BrainEngine & { emit(ev: any): void; messages: any[]; talker: any; interrupted: number; running: boolean; stopped: number; notes: any[]; saids: any[]; unheards: string[]; opens: string[] };

function fakeEngine(): Fake {
  const taps = new Set<(ev: any) => void>();
  const f: Fake = {
    messages: [],
    notes: [],
    saids: [],
    unheards: [],
    opens: [],
    open(_c, target) {
      f.opens.push(target);
    },
    voiceNote(_c, patch) {
      f.notes.push(patch);
    },
    said(_c, b) {
      f.saids.push(b);
    },
    unheard(_c, line) {
      f.unheards.push(line);
    },
    talker: null,
    interrupted: 0,
    stopped: 0,
    running: false,
    async message(b) {
      f.messages.push(b);
      // A turn running: pi's steer (delivered later), as the engine answers.
      return { ok: true, convId: b.convId, ...(f.running ? { steered: true } : {}) };
    },
    setTalker(_c, t) {
      f.talker = t;
    },
    tap(_c, fn) {
      taps.add(fn);
      return () => taps.delete(fn);
    },
    isRunning: () => f.running,
    async interrupt() {
      f.interrupted++;
      f.running = false;
      return true;
    },
    async stopWork(_c, _since, stopped) {
      f.stopped++;
      f.running = false;
      stopped?.push("Lecture 7 flashcards");
      return 1;
    },
    emit(ev) {
      for (const t of taps) t(ev);
    },
  };
  return f;
}

async function until(f: () => unknown, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}

/** What the server logged (logs/brain.jsonl), for waiting on its state instead of on a clock. */
const brainEvents = (): Record<string, unknown>[] => {
  try {
    return readFileSync(join(logDir, "brain.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

const delta = (t: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: t } });

let server: Server;
let base = "";
let eng: Fake;

beforeEach(async () => {
  process.env.VC_VOICE_BRAIN = "pi";
  await speechReady();
  eng = fakeEngine();
  const d: BrainDeps = { vault: "/v", engine: async () => eng, elKey: () => "k", voiceId: () => "v", botUrl: "http://127.0.0.1:1", selfUrl: "", logDir };
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const body = async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      return JSON.parse(Buffer.concat(chunks).toString() || "{}");
    };
    if (!(await brainRoute(d, req, res, url.pathname, req.method ?? "GET", !req.headers["x-device"], body))) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  resetBrainForTests();
  await new Promise((r) => server.close(r));
});

/** A call, with the pipeline's token (the route hides it from devices; the test reads it from startCall). */
async function call(): Promise<{ id: string; token: string }> {
  const { startCall } = await import("../voiceBrain");
  const r = await startCall({ vault: "/v", engine: async () => eng, elKey: () => "k", voiceId: () => "v", botUrl: "", selfUrl: "", logDir }, { convId: "conv-123456", device: "phone" });
  return { id: String(r.body.callId), token: String(r.body.token) };
}

/** Read an SSE response's data lines until [DONE] (or the body ends). */
async function sse(res: Response): Promise<string[]> {
  const out: string[] = [];
  const text = await res.text();
  for (const l of text.split("\n")) if (l.startsWith("data: ")) out.push(l.slice(6));
  return out;
}

it("old Classic preferences normalize to the only voice without rewriting history, mic preferences, or calling a provider", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "vc-new-only-"));
  const files = {
    "voice-engine.json": '{"engine":"classic","at":"old","other":"keep"}',
    "preferences.json": '{"microphone":false,"theme":"dark"}',
    "history.jsonl": '{"id":"original","role":"user","text":"keep this"}\n',
  };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(stateDir, name), bytes);
  const never = () => { throw new Error("readiness must not access an engine or provider"); };
  const d: BrainDeps = { vault: "/v", engine: never, elKey: never, voiceId: never,
    botUrl: "http://127.0.0.1:1", selfUrl: "", logDir: null, stateDir,
    pipelineState: () => ({ wanted: true, running: false, settingUp: false,
      error: "Voice port is occupied", failure: { code: "VOICE_PORT_CONFLICT" } }) };
  for (const [method, choice, expected] of [["GET", null, 200], ["POST", "classic", 410], ["POST", "new", 409]] as const) {
    let status = 0;
    let body: any;
    const res = { writeHead(n: number) { status = n; }, end(s: string) { body = JSON.parse(s); } };
    expect(await brainRoute(d, {} as any, res as any, "/api/v1/brain/engine", method, true, async () => ({ engine: choice }))).toBe(true);
    expect(status).toBe(expected);
    expect(body.engine).toBe("new");
    if (choice !== "classic") expect(body).toMatchObject({ pipeline: false, error: "Voice port is occupied", failure: { code: "VOICE_PORT_CONFLICT" } });
  }
  for (const [name, bytes] of Object.entries(files)) expect(readFileSync(join(stateDir, name), "utf8")).toBe(bytes);
});

it("devices cannot select a different talker or enable thinking", async () => {
  const { startCall, talkerModel } = await import("../voiceBrain");
  const r = await startCall({ vault: "/v", engine: async () => eng, elKey: () => "fake", voiceId: () => "fake", botUrl: "", selfUrl: "", logDir: null },
    { convId: "main", device: "phone", model: "other/model", thinking: "high" });
  expect(r.status).toBe(200);
  expect(eng.talker).toMatchObject({ model: talkerModel(), thinking: "off" });
});

describe("voice with one brain", () => {
  it("call startup is silent on every device: no synthetic greeting or model turn", async () => {
    const { startCall } = await import("../voiceBrain");
    for (const device of ["laptop", "phone"]) {
      const r = await startCall({ vault: "/v", engine: async () => eng, elKey: () => "k", voiceId: () => "v", botUrl: "", selfUrl: "", logDir }, { convId: "conv-123456", device });
      expect(r.status).toBe(200);
      expect(eng.messages).toEqual([]);
      expect(eng.talker.rules).not.toMatch(/At your service|Hello,? sir|Welcome, sir/i);
    }
  });

  it("what Carl said is a turn of the conversation, on the talker model, with the call's rules", async () => {
    const c = await call();
    expect(eng.talker.model).toBeTruthy();
    expect(eng.talker.rules).toContain("A voice call is live on his phone");
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "system", content: "x" }, { role: "user", content: "what's two plus two" }], stream: true }) });
    await until(() => eng.messages.length);
    expect(eng.messages[0]).toMatchObject({ convId: "conv-123456", text: "what's two plus two", via: "voice", client: "phone" });
    eng.emit(delta("It's **four**. "));
    eng.emit(delta("And $x^2$ at $x=2$ is four too."));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    const lines = await sse(await p);
    expect(lines[lines.length - 1]).toBe("[DONE]");
    const said = lines.filter((l) => l !== "[DONE]").map((l) => JSON.parse(l).choices[0].delta.content ?? "").join("");
    expect(said).toContain("It's four.");
    expect(said).not.toContain("$");
    expect(said).not.toContain("**");
  });

  it("a turn that failed is said in one plain sentence, not a silence; a stopped one says nothing", async () => {
    const c = await call();
    for (const [end, want] of [[{ status: "failed", failed: true }, TURN_FAILED], [{ status: "interrupted" }, ""]] as const) {
      const n = eng.messages.length;
      const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: `what's two plus ${n}` }], stream: true }) });
      await until(() => eng.messages.length > n);
      eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
      eng.emit({ type: "vc_turn_end", kind: "user", ...end });
      const said = (await sse(await p)).filter((l) => l !== "[DONE]").map((l) => JSON.parse(l).choices[0].delta.content ?? "").join("");
      expect(said).toBe(want);
    }
  });

  it("his line reaches the agent at once, and only the agent's own words are said (a fast model's opener used to hold his line back ~1 s and make things up)", async () => {
    const { startCall } = await import("../voiceBrain");
    const real = globalThis.fetch;
    const outside: string[] = [];
    globalThis.fetch = (async (u: any, init?: any) => {
      if (String(u).startsWith("http://127.0.0.1")) return real(u, init);
      outside.push(String(u));
      await new Promise((ok) => setTimeout(ok, 400));
      return new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "It benefits both the mother and child." }] } }] })}\n\n`, { status: 200 });
    }) as typeof fetch;
    const deps = { vault: "/v", engine: async () => eng, elKey: () => "k", voiceId: () => "v", botUrl: "", selfUrl: "", logDir, talkerKeys: () => ({ google: "g", openai: null }) } as BrainDeps;
    const srv = createServer(async (req, res) => {
      const ch: Buffer[] = [];
      for await (const c of req) ch.push(c as Buffer);
      await brainRoute(deps, req, res, new URL(req.url ?? "/", "http://x").pathname, req.method ?? "GET", true, async () => JSON.parse(Buffer.concat(ch).toString() || "{}"));
    });
    try {
      const r = await startCall(deps, { convId: "conv-123456", device: "laptop" });
      await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", () => ok()));
      const t0 = Date.now();
      const p = real(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${r.body.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "what does skin to skin contact do" }] }) });
      await until(() => eng.messages.length);
      expect(Date.now() - t0).toBeLessThan(300);
      eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
      eng.emit(delta("It steadies the baby's temperature, breathing and heart rate in the first hours. "));
      eng.emit({ type: "message_end", message: { role: "assistant" } });
      eng.emit({ type: "vc_turn_end", status: "completed" });
      const said = (await sse(await p)).filter((l) => l !== "[DONE]").map((l) => JSON.parse(l).choices[0].delta.content ?? "").join("");
      expect(said.trim()).toBe("It steadies the baby's temperature, breathing and heart rate in the first hours.");
      expect(outside).toEqual([]);
    } finally {
      globalThis.fetch = real;
      srv.close();
    }
  });

  it("progress commentary written beside a tool call is never spoken; the answer after the tool is (any model: GPT-6.1 Sol's 'I'll check…' preamble)", async () => {
    const c = await call();
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "what's in chan work" }] }) });
    await until(() => eng.messages.length);
    // pi streams the commentary as text, then the tool call, in one message.
    eng.emit({ type: "message_start", message: { role: "assistant" } });
    eng.emit(delta("I need to check the file first. Then I'll summarize it. "));
    eng.emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", toolName: "read" } });
    eng.emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "I need to check the file first. Then I'll summarize it." }, { type: "toolCall", id: "t1", name: "read", arguments: {} }] } });
    eng.emit({ type: "tool_execution_start", toolName: "read" });
    // A message that only ends with a tool call (no toolcall_start seen live) is commentary too.
    eng.emit(delta("Reconnaissance: the bridge has two hops. "));
    eng.emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Reconnaissance: the bridge has two hops." }, { type: "toolCall", id: "t2", name: "bash", arguments: {} }] } });
    eng.emit({ type: "tool_execution_start", toolName: "bash" });
    eng.emit({ type: "message_start", message: { role: "assistant" } });
    eng.emit(delta("It holds a link and some R code for the Poisson exercise."));
    eng.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "It holds a link and some R code for the Poisson exercise." }] } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    const said = (await sse(await p)).filter((l) => l !== "[DONE]").map((l) => JSON.parse(l).choices[0].delta.content ?? "").join("");
    expect(said).not.toContain("check the file");
    expect(said).not.toContain("Reconnaissance");
    expect(said.trim()).toBe("It holds a link and some R code for the Poisson exercise.");
  });

  it("a reply that reaches for a tool before saying anything gets no words put in its mouth; whether it spoke first is logged", async () => {
    const c = await call();
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "read me the first theorem" }] }) });
    await until(() => eng.messages.length);
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "tool_execution_start", toolName: "read" });
    eng.emit(delta("Theorem 1.1: zero is unique. "));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    const said = (await sse(await p)).filter((l) => l !== "[DONE]").map((l) => JSON.parse(l).choices[0].delta.content ?? "").join("");
    expect(said.trim()).toBe("Theorem 1.1: zero is unique.");
    const logged = readFileSync(join(logDir, "brain.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.ev === "turn.tool");
    expect(logged.at(-1)).toMatchObject({ tool: "read", spokeFirst: false });
  });

  it("the adapter does not cancel work on a silent pipeline cut (engine delivery arms the current reply)", async () => {
    const c = await call();
    const req = (t: string, signal?: AbortSignal) => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: t }] }), signal });
    eng.running = true;
    // It said its line, then reached for a read: the response is over, the read runs.
    const p1 = req("read me the first theorem");
    await until(() => eng.messages.length === 1);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    eng.emit(delta("Let me look at the workbook. "));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "tool_execution_start", toolName: "read" });
    await sse(await p1);
    const p2 = req("and the second one too");
    await until(() => eng.messages.length === 2);
    expect(eng.interrupted).toBe(0);
    // Nothing said yet, a read running, and he talks: the pipeline cancels its request, the turn goes on.
    const ac = new AbortController();
    const p3 = req("actually just the statement", ac.signal).catch(() => null);
    await until(() => eng.messages.length === 3);
    eng.emit({ type: "tool_execution_start", toolName: "read" });
    ac.abort();
    await p3;
    // Its cancelled response has been handled (logged as cut, not stopped) before we look: no clock in the check.
    const cut = () => brainEvents().some((e) => e.ev === "turn.cut" && e.call === c.id && e.stopped === false);
    await until(cut);
    expect(cut()).toBe(true);
    expect(eng.interrupted).toBe(0);
    expect(eng.running).toBe(true);
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await p2.then((r) => sse(r)).catch(() => null);
  });

  it("a pause mid-thought: the answer to the first half is never said, only the answer to all he said (roleplay: 'Yo.' / 'Okay, so…' / 'Okay.' each got a spoken reply, 80 s)", async () => {
    const c = await call();
    const ac = new AbortController();
    const res = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    let channel = "";
    void (async () => {
      for (;;) {
        const r = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (r.done) return;
        channel += new TextDecoder().decode(r.value);
      }
    })();
    const req = (t: string, signal?: AbortSignal) => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: t }] }), signal });
    // "Yo." ends a turn; he goes on before anything is said: the pipeline cancels that request.
    const cut = new AbortController();
    const p1 = req("Yo.", cut.signal).catch(() => null);
    await until(() => eng.messages.length === 1);
    eng.running = true;
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    cut.abort();
    await p1;
    await until(() => brainEvents().some((e) => e.ev === "turn.cut" && e.call === c.id));
    // The turn answers "Yo." — held, not said.
    eng.emit(delta("Hey Carl, what are we working on tonight? "));
    // His next words steer the running turn: what streams before pi delivers them is still the answer to "Yo.".
    const p2 = req("Can you find the Bellman-Ford lecture?");
    await until(() => eng.messages.length === 2);
    await until(() => brainEvents().some((e) => e.ev === "turn.merge" && e.call === c.id));
    eng.emit(delta("Are you on homework three? "));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_delivered", clientId: "x" });
    eng.emit(delta("It's lecture six, pages three and four. "));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    const said = (await sse(await p2)).filter((l) => l !== "[DONE]").map((l) => JSON.parse(l).choices[0].delta.content ?? "").join("");
    expect(said.trim()).toBe("It's lecture six, pages three and four.");
    await new Promise((r) => setTimeout(r, 100));
    ac.abort();
    expect(channel).not.toContain("Hey Carl");
    expect(channel).not.toContain("homework three");
  });

  it("the rest of a line after a pause joins its first half while pi has not delivered it: one steer, one answer", async () => {
    const c = await call();
    const req = (t: string, signal?: AbortSignal) => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: t }] }), signal });
    eng.running = true;
    const cut = new AbortController();
    const p1 = req("Make the component graph.", cut.signal).catch(() => null);
    await until(() => eng.messages.length === 1);
    cut.abort();
    await p1;
    await until(() => brainEvents().some((e) => e.ev === "turn.cut" && e.call === c.id));
    const p2 = req("Topologically sort it.");
    await until(() => eng.messages.length === 3);
    expect(eng.messages[1].unqueue).toBe(eng.messages[0].clientMsgId);
    expect(eng.messages[2].text).toBe("Make the component graph. Topologically sort it.");
    eng.emit({ type: "vc_delivered", clientId: eng.messages[2].clientMsgId });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await p2.then((r) => sse(r)).catch(() => null);
  });

  it("an opener's reply waits a moment for the rest of his line: 'Yo.' then the question gets one answer, nothing said for 'Yo.'", async () => {
    const c = await call();
    const req = (t: string, signal?: AbortSignal) => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: t }] }), signal });
    const cut = new AbortController();
    const p1 = req("Yo.", cut.signal);
    await until(() => eng.messages.length === 1);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    eng.emit(delta("Hey Carl, what do you need? "));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    // He goes on 0.6 s later (before the opener's hold is over): the pipeline cancels the "Yo." request.
    await new Promise((r) => setTimeout(r, 600));
    cut.abort();
    const got1 = await p1.then((r) => r.text()).catch(() => "");
    expect(got1).not.toContain("Hey Carl");
    await until(() => brainEvents().some((e) => e.ev === "turn.cut" && e.call === c.id));
    const p2 = req("Can you find the Bellman-Ford lecture?");
    await until(() => eng.messages.length === 2);
    expect(brainEvents().some((e) => e.ev === "turn.merge" && e.call === c.id && e.dropped === 1)).toBe(true);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    eng.emit(delta("It's lecture six. "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    const said = (await sse(await p2)).filter((l) => l !== "[DONE]").map((l) => JSON.parse(l).choices[0].delta.content ?? "").join("");
    expect(said.trim()).toBe("It's lecture six.");
  });

  it("an opener he doesn't follow up is answered after the hold, and its response ends", async () => {
    const c = await call();
    const t0 = Date.now();
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "Okay, cool." }] }) });
    await until(() => eng.messages.length === 1);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    eng.emit(delta("Good. Want to check part b next? "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    const lines = await sse(await p);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(OPENER_MS - 50);
    expect(lines.join("")).toContain("Good.");
    expect(lines.at(-1)).toBe("[DONE]");
  });

  it("'don't spoil it' holds for his next lines until he lifts it; 'never mind' tells pi what the code stopped", async () => {
    const c = await call();
    const say = async (t: string) => {
      const n = eng.messages.length;
      const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: t }] }) });
      await until(() => eng.messages.length > n);
      eng.emit({ type: "vc_turn_end", status: "completed" });
      await p.then((r) => r.text()).catch(() => null);
      return eng.messages.at(-1);
    };
    expect((await say("What's the first step for this one?")).context ?? "").not.toContain("don't spoil it");
    expect((await say("Dude, don't spoil it. I'm trying to do the rest myself.")).context).toBe(NO_SPOIL_NOTE);
    expect((await say("Okay so b is three, then d is minus three.")).context).toBe(NO_SPOIL_NOTE);
    expect((await say("Okay, next question.")).context ?? "").not.toContain("don't spoil it");
    const m = await say("Actually, never mind, forget the flashcards.");
    expect(m.context).toContain('Stopped in code as he said it: the background worker "Lecture 7 flashcards"');
  });

  it("a call that does not hear him (he sends his words himself): the pipeline is told, his words silence the reply being written and nothing more of it is said, the next one is", async () => {
    const { startCall } = await import("../voiceBrain");
    const r = await startCall({ vault: "/v", engine: async () => eng, elKey: () => "k", voiceId: () => "v", botUrl: "", selfUrl: "", logDir }, { convId: "conv-123456", device: "laptop", hears: false });
    expect(r.body.hears).toBe(false);
    const id = String(r.body.callId);
    const ac = new AbortController();
    const res = await fetch(`${base}/api/v1/brain/call/${id}/speak`, { headers: { authorization: `Bearer ${r.body.token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    const got: any[] = [];
    void (async () => {
      let rest = "";
      for (;;) {
        const x = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (x.done) return;
        const lines = (rest + new TextDecoder().decode(x.value)).split("\n");
        rest = lines.pop()!;
        for (const l of lines) if (l.startsWith("data: ")) got.push(JSON.parse(l.slice(6)));
      }
    })();
    const said = () => got.filter((m) => m.text).map((m) => m.text);
    const hand = (path: string, body: object) => fetch(`${base}/api/v1/brain/call/${id}/${path}`, { method: "POST", headers: { "x-device": "1" }, body: JSON.stringify(body) }).then((x) => x.json());
    const long = "The first sentence of the answer is long enough to be said as it streams, before the rest is written. ";
    eng.running = true;
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "laptop", clientId: "m1" });
    eng.emit({ type: "message_start", message: { role: "assistant" } });
    eng.emit(delta(long));
    eng.emit(delta("And a second one. "));
    await until(() => said().length > 0);
    await hand("hand", { talking: true });
    expect((await hand("hand", { silence: true })).silenced).toBe(true);
    await until(() => got.some((m) => m.interrupt));
    expect(got.find((m) => "talking" in m).talking).toBeGreaterThan(1);
    const before = said().length;
    eng.emit(delta("What he never hears. "));
    eng.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `${long}And a second one. What he never hears.` }] } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    // His message, sent: its reply is said.
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "laptop", clientId: "m2" });
    eng.emit({ type: "message_start", message: { role: "assistant" } });
    eng.emit(delta("The second answer. "));
    eng.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "The second answer." }] } });
    await until(() => said().length > before);
    expect(said().slice(before)).toEqual(["The second answer."]);
    // For the call's record: what his device heard and sent, and what the voice was given.
    await hand("tape", { events: [{ at: 1, ev: "sent", text: "hi" }] });
    await until(() => got.some((m) => m.tape?.ev === "sent"));
    expect(got.some((m) => m.tape?.ev === "reply.text")).toBe(true);
    // A call that hears him takes none of this.
    const other = await call();
    expect((await fetch(`${base}/api/v1/brain/call/${other.id}/hand`, { method: "POST", body: "{}" })).status).toBe(404);
    ac.abort();
  });

  it("a cut with no words after it (a noise): what the turn says is said after all, a moment later", async () => {
    const c = await call();
    const ac = new AbortController();
    const res = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    const cut = new AbortController();
    const p1 = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "what's the runtime of Bellman-Ford" }] }), signal: cut.signal }).catch(() => null);
    await until(() => eng.messages.length === 1);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    cut.abort();
    await p1;
    await until(() => brainEvents().some((e) => e.ev === "turn.cut" && e.call === c.id));
    const t0 = Date.now();
    eng.emit(delta("It's V times E. "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    let got = "";
    for (let i = 0; i < 5 && !got.includes("V times E"); i++) got += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    expect(got).toContain("It's V times E.");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(HOLD_MS - 100);
  });

  it("the waiting line's calibration: what turns with tools, and each tool, took before (the box's turn log)", () => {
    const dir = mkdtempSync(join(tmpdir(), "vc-calib-"));
    const turn = (ms: number, tools: { name: string; ms: number }[], outcome = "ok") => JSON.stringify({ ev: "turn", outcome, ms, tools });
    writeFileSync(join(dir, "turns.jsonl"), [turn(3000, [{ name: "read", ms: 40 }]), turn(5000, [{ name: "read", ms: 60 }]), turn(7000, [{ name: "read", ms: 50 }, { name: "bash", ms: 900 }]), turn(1200, []), turn(90000, [{ name: "read", ms: 10 }], "error"), "not json"].join("\n") + "\n");
    const c = workCalibration(dir, 1);
    expect(c.turn).toEqual({ n: 3, p50Ms: 5000, p90Ms: 5000 });
    expect(c.read).toEqual({ n: 3, p50Ms: 50, p90Ms: 50 });
    expect(c.bash).toBeUndefined();
    expect(workCalibration(null)).toEqual({});
  });

  it("a result's pieces on the speak channel share their turn's number (said whole, gated once); the next turn's is new", async () => {
    const c = await call();
    const ac = new AbortController();
    const res = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    eng.emit({ type: "vc_turn_start", kind: "wake", origin: null });
    eng.emit(delta("The sectioned PDF of lecture seven is ready in your notes folder now. "));
    eng.emit(delta("It has three sections, one for each of the main proofs we went through today. "));
    eng.emit(delta("The last one has the figure you asked for at the end of the class. "));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    eng.emit({ type: "vc_turn_start", kind: "wake", origin: null });
    eng.emit(delta("The checkpoint is saved. "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    let got = "";
    for (let i = 0; i < 8 && !got.includes("checkpoint"); i++) got += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    const pieces = got.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)));
    const first = pieces.filter((p) => /PDF|sections|figure/.test(p.text));
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect(new Set(first.map((p) => p.utt)).size).toBe(1);
    const second = pieces.find((p) => /checkpoint/.test(p.text));
    expect(second.utt).toBe(first[0].utt + 1);
  });

  it("voice moves to another chat on the live call (POST /move): no new connection, its turns are that chat's", async () => {
    const vb = await import("../voiceBrain");
    const c = await call();
    const bad = await fetch(`${base}/api/v1/brain/call/nope/move`, { method: "POST", body: JSON.stringify({ convId: "c-two" }) });
    expect(bad.status).toBe(404);
    const r = await fetch(`${base}/api/v1/brain/call/${c.id}/move`, { method: "POST", body: JSON.stringify({ convId: "c-two" }) });
    expect(await r.json()).toMatchObject({ ok: true, convId: "c-two" });
    expect(vb.liveCalls()).toHaveLength(1);
    expect(vb.liveCalls()[0]).toMatchObject({ id: c.id, convId: "c-two" });
    // A move asked again (its answer was lost) is the same move; an older one arriving late changes nothing.
    expect([vb.moveCall(c.id, "c-three", 2), vb.moveCall(c.id, "c-three", 2), vb.moveCall(c.id, "c-old", 1)]).toEqual([true, true, true]);
    expect(vb.liveCalls()[0]).toMatchObject({ convId: "c-three" });
    expect(vb.moveCall(c.id, "c-two", 3)).toBe(true);
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "what is on page two" }] }) });
    await until(() => eng.messages.length);
    expect(eng.messages[0]).toMatchObject({ convId: "c-two", text: "what is on page two" });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await p.then((r) => sse(r)).catch(() => null);
  });

  it("a move stops what the old chat was saying: nothing more of its reply is sent, and what the voice was given is cut", async () => {
    const c = await call();
    const ac = new AbortController();
    const res = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    let got = "";
    const reading = (async () => { try { for (;;) { const r = await reader.read(); if (r.done) return; got += new TextDecoder().decode(r.value); } } catch {} })();
    await until(() => brainEvents().some((e) => e.ev === "speak.open" && e.call === c.id));
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "tell me about page one" }] }) });
    await until(() => eng.messages.length);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    eng.emit(delta("Page one is long. "));
    await fetch(`${base}/api/v1/brain/call/${c.id}/move`, { method: "POST", body: JSON.stringify({ convId: "c-two" }) });
    await sse(await p); // the old reply's stream ends
    await until(() => got.split('"interrupt":true').length > 2);
    expect(got.split('"interrupt":true').length - 1).toBe(2);
    ac.abort();
    await reading;
  });

  it("a move mid-reply: nothing the old chat writes after it is said, and his first line in the new chat carries no word of the reply he left", async () => {
    const c = await call();
    const ch = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` } });
    let heard = "";
    void (async () => { for await (const b of ch.body as any) heard += Buffer.from(b).toString(); })().catch(() => {});
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "explain the first page to me" }] }) }).then((r) => r.text()).catch(() => "");
    await until(() => eng.messages.length);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    eng.emit({ type: "message_start", message: { role: "assistant" } });
    eng.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "The first page sets up the whole idea in a few careful steps. Then it proves the main result. " } });
    await new Promise((r) => setTimeout(r, 50));
    await fetch(`${base}/api/v1/brain/call/${c.id}/move`, { method: "POST", body: JSON.stringify({ convId: "c-two" }) });
    expect(await p).toContain("[DONE]");
    eng.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "And the old chat goes on writing. More of it here." } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await new Promise((r) => setTimeout(r, 100));
    expect(heard).not.toContain("goes on writing");
    // His first line there: a new line, with no word about the reply he left behind.
    const q = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "what is on page two" }] }) });
    await until(() => eng.messages.length > 1);
    expect(eng.messages[1]).toMatchObject({ convId: "c-two", text: "what is on page two" });
    expect(eng.messages[1].context ?? "").not.toContain("cut in");
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await q.then((r) => sse(r)).catch(() => null);
  });

  it("a live call is the vault's voice: it counts as live and busy, and it follows him to another thread (OpenProject)", async () => {
    const vb = await import("../voiceBrain");
    expect(vb.voiceLiveIn("/v")).toBe(false);
    const c = await call();
    expect(vb.voiceLiveIn("/v")).toBe(true);
    expect(vb.voiceLiveIn("/v", Date.now(), "phone")).toBe(true);
    expect(vb.voiceLiveIn("/elsewhere", Date.now(), "phone")).toBe(false);
    expect(vb.voiceLiveIn("/v", Date.now(), "laptop")).toBe(false);
    expect(vb.activeVoiceSessions()).toBe(1);
    expect(vb.followCall("/elsewhere", "project-coconut")).toBe(false);
    expect(vb.followCall("/v", "project-coconut")).toBe(true);
    expect(vb.liveCalls()[0]).toMatchObject({ id: c.id, convId: "project-coconut" });
    // A call on another thread than the one asked for does not move (a deleted project's call goes on in Main only).
    expect(vb.followCall("/v", "main", "project-other")).toBe(false);
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "make me three practice problems" }] }) });
    await until(() => eng.messages.length);
    expect(eng.messages[0]).toMatchObject({ convId: "project-coconut", text: "make me three practice problems" });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await p.then((r) => sse(r)).catch(() => null);
  });

  it("what the conversation says outside a request (a typed turn, a result) goes to the speak channel", async () => {
    const c = await call();
    const ac = new AbortController();
    const res = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    eng.emit({ type: "vc_turn_start", kind: "wake" });
    eng.emit(delta("The summary is ready: three main ideas. "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    let got = "";
    for (let i = 0; i < 5 && !got.includes("summary"); i++) got += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    expect(got).toContain("The summary is ready");
  });

  it("a barge-in mid-reply stops the turn and the rest is not spoken", async () => {
    const c = await call();
    eng.running = true;
    const ac = new AbortController();
    const res = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "explain entropy" }] }), signal: ac.signal });
    const reader = res.body!.getReader();
    await until(() => eng.messages.length);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    eng.emit(delta("Entropy measures how many ways a system can be arranged. "));
    eng.emit(delta("It grows when heat flows in."));
    // A message is said once it ended without a tool call (only the reply is spoken, never commentary).
    eng.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Entropy measures how many ways a system can be arranged. It grows when heat flows in." }] } });
    await reader.read();
    ac.abort();
    await until(() => eng.interrupted);
    expect(eng.interrupted).toBe(1);
  });

  it("no token, no turn; a device never sees the pipeline's token", async () => {
    const r = await fetch(`${base}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
    expect(r.status).toBe(401);
    const s = await fetch(`${base}/api/v1/brain/call`, { method: "POST", headers: { "x-device": "1" }, body: JSON.stringify({ convId: "conv-abcdef", device: "laptop" }) });
    const b = await s.json();
    expect(b.callId).toBeTruthy();
    expect(b.token).toBeUndefined();
    expect(eng.messages).toHaveLength(0);
  });

  it("the pipeline re-asking with the same words (after an interruption with none) is never a second turn: no double answer", async () => {
    const c = await call();
    const ask = () => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "tell me a fun fact" }] }) });
    const ac = new AbortController();
    const first = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "tell me a fun fact" }] }), signal: ac.signal }).catch(() => null);
    await until(() => eng.messages.length);
    ac.abort();
    await first;
    const second = ask();
    // The re-ask must have reached the server before the reply streams (it streams into the open response); a fixed
    // sleep raced it under load (the reply then went to the channel and the re-ask, after the turn ended, closed empty).
    const reasked = () => brainEvents().some((e) => e.ev === "turn.reask" && e.call === c.id);
    await until(reasked);
    expect(reasked()).toBe(true);
    eng.emit(delta("Octopuses have three hearts. "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    const lines = await sse(await second);
    expect(eng.messages).toHaveLength(1);
    expect(lines.join("")).toContain("Octopuses have three hearts.");
  });

  it("the same words again as a new line are a new question (he didn't catch it): answered; a re-ask after the answer ends at once", async () => {
    const c = await call();
    const q = "what's seven times eight plus three?";
    const ask = (messages: unknown[]) => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages }) });
    const first = ask([{ role: "user", content: q }]);
    await until(() => eng.messages.length);
    eng.emit(delta("Fifty-nine. "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await sse(await first);
    // The pipeline asking again with nothing new: no second turn, and the response ends now (not when he next speaks).
    const t0 = Date.now();
    await sse(await ask([{ role: "user", content: q }]));
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(eng.messages).toHaveLength(1);
    // He says it again (a new line after the answer): a turn, answered.
    const second = ask([{ role: "user", content: q }, { role: "assistant", content: "Fifty-nine." }, { role: "user", content: q }]);
    await until(() => eng.messages.length === 2);
    eng.emit(delta("Fifty-nine. "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    expect((await sse(await second)).join("")).toContain("Fifty-nine.");
  });

  it("\"never mind\" / \"stop\" stops the running work in code (the turn and its workers), then reaches pi as his line; a sentence with \"stop\" in it does not", async () => {
    const c = await call();
    const say = (t: string) =>
      fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: t }] }) });
    const p = say("Never mind.");
    await until(() => eng.messages.length);
    expect(eng.stopped).toBe(1);
    expect(eng.messages[0].text).toBe("Never mind.");
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await p;
    const q = say("Where does the bus stop on campus?");
    await until(() => eng.messages.length === 2);
    expect(eng.stopped).toBe(1);
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await q;
    // His real phrasing, both ways.
    for (const t of [
      "stop", "Stop.", "okay, stop", "forget it", "cancel that", "scratch that",
      "Actually, never mind that.", "actually never mind that", "Never mind, I found it.", "never mind I found it",
      "Nah, forget it.", "nah forget it", "Stop, I got it.", "stop I got it", "No, wait, stop.", "Okay, you can stop now.",
      "Forget about it, it's fine.", "Never mind that. What time is it?", "Nevermind.", "Um, never mind.", "No need, I found it.",
      "Stop please.", "Don't worry about it.", "Cancel it — I'll do it myself.",
    ]) expect(STOP_RE.test(t), t).toBe(true);
    for (const t of [
      "stop the timer at 5", "don't stop", "nevermind the second part, what about the first?",
      "I don't mind.", "Never mind the second part, do the first.", "Cancel my 3pm meeting.", "Can you stop by the library note?",
      "Forget the proof, what's the statement?", "I never mind doing proofs.", "Wait, what's seven times eight plus three?",
      "Stopping times are next week, right?", "Is there a stop condition in the loop?",
    ]) expect(STOP_RE.test(t), t).toBe(false);
  });

  it("one context, each surface its own exchange: a reply to a line typed on another device is not spoken on this call; one typed on its own device is", async () => {
    const c = await call(); // on the phone
    const ac = new AbortController();
    const res = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let got = "";
    void (async () => {
      for (;;) {
        const r = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (r.done) return;
        got += dec.decode(r.value);
      }
    })();
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "laptop" });
    eng.emit(delta("The laptop's answer, for the laptop. "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "phone" });
    eng.emit(delta("The phone's own answer. "));
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await until(() => got.includes("phone's own answer"));
    ac.abort();
    expect(got).toContain("The phone's own answer.");
    expect(got).not.toContain("for the laptop");
  });

  it("thinking aloud (a long line, no question, no request) is told apart from asking", () => {
    for (const t of [
      "Okay so while that runs, I'm gonna think about question two. Semi-connected means for every pair, one can reach the other. So I take the strongly connected components first, hmm.",
      "Okay and then for part b I need a counterexample, like a graph that's weakly connected but not semi-connected, so maybe a star with two leaves both pointing into the middle.",
    ])
      expect(isThinkingAloud(t)).toBe(true);
    for (const t of [
      "Can you make me a one page cheat sheet PDF with just the runtimes of Dijkstra, Bellman-Ford and BFS?",
      "Okay so the reason you only need V minus one passes is that a shortest path never repeats a vertex, right?",
      "Make me a full midterm study guide for CS 336, all seven lectures, one section per lecture, as a PDF.",
      "Yo.",
      "What's the actual difference between Dijkstra and Bellman-Ford, in like one sentence",
    ])
      expect(isThinkingAloud(t)).toBe(false);
  });

  it("lastUserText takes only Carl's newest words", () => {
    expect(lastUserText({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] })).toBe("");
    expect(lastUserText({ messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).toBe("hello");
  });

  it("the rules say slow work goes to a background Agent and the voice never goes quiet on it", () => {
    expect(voiceCallRules("phone")).toMatch(/Agent tool in background mode/);
  });
});

it("revokes speech at the authenticated dispatch boundary for turns, owners, cancellation and mic OFF", async () => {
  const vb = await import("../voiceBrain");
  let c = await call();
  const able = async (utt: number, token = c.token, device = false) => {
    const r = await fetch(`${base}/api/v1/brain/call/${c.id}/speakable/${utt}`, {
      headers: { authorization: `Bearer ${token}`, ...(device ? { "x-device": "phone" } : {}) },
    });
    return { status: r.status, body: await r.json() };
  };
  const ac = new AbortController();
  const r = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
  const reader = r.body!.getReader();
  eng.emit({ type: "vc_turn_start", kind: "wake" });
  eng.emit(delta("Owned worker result stays in human history. "));
  eng.emit({ type: "message_end", message: { role: "assistant" } });
  eng.emit({ type: "vc_turn_end", status: "completed" });
  let got = "";
  while (!got.includes("human history")) got += new TextDecoder().decode((await reader.read()).value);
  const original = got.split("\n").filter(l => l.startsWith("data:")).map(l => JSON.parse(l.slice(5))).find(p => p.text).utt;
  expect(await able(original)).toEqual({ status: 200, body: { speak: true } });
  expect((await able(original, "not-the-call")).status).toBe(401);
  expect((await able(original, c.token, true)).status).toBe(403);
  // A reply on another surface is NOT the call's, and old worker text cannot be rebound to it.
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "laptop" });
  expect((await able(original)).body.speak).toBe(false);
  expect((await able(original + 1)).body.speak).toBe(false);
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "phone" });
  expect((await able(original + 2)).body.speak).toBe(true);
  eng.emit({ type: "vc_turn_end", status: "interrupted" });
  expect((await able(original + 2)).body.speak).toBe(false);
  eng.emit({ type: "vc_turn_start", kind: "wake" });
  const current = original + 4;
  expect((await able(current)).body.speak).toBe(true);
  expect(vb.followCall("/v", "main")).toBe(true);
  expect((await able(current)).body.speak).toBe(false);
  // No-op follow / viewer reads must not move the owner or cancel a live turn.
  expect(vb.followCall("/v", "main")).toBe(true);
  expect((await able(current + 1)).body.speak).toBe(false);
  await fetch(`${base}/api/v1/brain/calls`);
  expect((await able(current + 1)).body.speak).toBe(false);
  await fetch(`${base}/api/v1/brain/call/${c.id}/end`, { method: "POST" });
  expect((await able(current + 1)).status).toBe(401);
  ac.abort();
  c = await call();
  const old = c;
  c = await call();
  const replaced = await fetch(`${base}/api/v1/brain/call/${old.id}/speakable/0`, { headers: { authorization: `Bearer ${old.token}` } });
  expect(replaced.status).toBe(401);
  expect((await able(0)).body.speak).toBe(false);
});

it("a completed opener's detached hold never speaks into a replacement call", async () => {
  const c = await call();
  const response = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "Yo." }] }) });
  await until(() => eng.messages.length);
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
  eng.emit(delta("Detached old opener must not dispatch. "));
  eng.emit({ type: "vc_turn_end", status: "completed" });
  await call(); // The old sink is already detached from c.sink, but its last-dispatch guard still owns it.
  const chunks = await response.then(sse);
  expect(chunks.join("\n")).not.toContain("Detached old opener");
});

// The end of the busy turn is NOT the end of the new request. In particular,
// abort-generated text and its vc_turn_end must not answer/close a current sink.
it("Send now suppresses the old turn's end until pi starts the current voice input", async () => {
  const c = await call();
  eng.running = true;
  eng.message = async (b) => {
    eng.messages.push(b);
    eng.emit(delta("Old interrupted reply. "));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "interrupted" });
    return { ok: true, now: b.clientMsgId };
  };
  const res = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "What is the current answer?" }] }) });
  await until(() => eng.messages.length === 1);
  expect(eng.messages[0].source).toBe("voice");
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
  eng.emit(delta("Current answer. "));
  eng.emit({ type: "message_end", message: { role: "assistant" } });
  eng.emit({ type: "vc_turn_end", status: "completed" });
  const raw = (await sse(res)).join("\n");
  expect(raw).toContain("Current answer.");
  expect(raw).not.toContain("Old interrupted reply");
  expect(raw.split("[DONE]")).toHaveLength(2);
});


it("native final is the same answer once: partial/final, final-only, no history catch-up or hidden payload", async () => {
  const c = await call();
  const ac = new AbortController();
  const res = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
  const reader = res.body!.getReader();
  let got = "";
  const reading = (async () => { try { for (;;) { const r = await reader.read(); if (r.done) return; got += new TextDecoder().decode(r.value); } } catch {} })();
  const end = (text: string) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "HIDDEN" }, { type: "text", text }], stopReason: "stop" } });
  // Call connected in the middle of some old output. It cannot acquire that turn.
  eng.emit({ type: "message_start", message: { role: "assistant" } });
  eng.emit(delta("Old background output. "));
  eng.emit(end("Old background output."));
  eng.emit({ type: "vc_turn_end", status: "completed" });
  const answer = "## Literal answer\nThe human text is [Carl, on his laptop].\n\n```text\nDo not strip my user header\n```\n**The actual answer** is 42.";
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "phone" });
  eng.emit({ type: "message_start", message: { role: "assistant" } });
  eng.emit(delta("Partial text that final supersedes. "));
  eng.emit(end(answer)); eng.emit(end(answer));
  eng.emit({ type: "vc_turn_end", status: "completed" });
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "phone" });
  eng.emit({ type: "message_start", message: { role: "assistant" } });
  eng.emit(end("Final-only answer.")); eng.emit(end("Final-only answer."));
  eng.emit({ type: "vc_turn_end", status: "completed" });
  await until(() => got.includes("Final-only answer."));
  ac.abort(); await reading;
  const texts = got.split("\n").filter(l => l.startsWith("data:")).map(l => JSON.parse(l.slice(5))).filter(m => m.text).map(m => m.text);
  expect(texts).toEqual([toSpeech(answer), "Final-only answer."]);
  expect(eng.messages).toEqual([]); // no inference/re-answer in the speech bridge
  // Opening a new transport does not replay any native item or render a checkpoint.
  const next = new AbortController();
  const r = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: next.signal });
  const fresh = r.body!.getReader();
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "phone" });
  eng.emit(delta("Only fresh output. ")); eng.emit({ type: "vc_turn_end", status: "completed" });
  let raw = "";
  while (!raw.includes("Only fresh output")) raw += new TextDecoder().decode((await fresh.read()).value);
  next.abort();
  expect(raw).not.toContain("Literal answer"); expect(raw).not.toContain("Final-only");
});

it("a native delivered typed input uses the gap channel, not the previous spoken completion; other devices stay silent", async () => {
  const c = await call();
  const response = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "First spoken question?" }] }) });
  await until(() => eng.messages.length === 1);
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
  const ac = new AbortController();
  const res = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
  const reader = res.body!.getReader();
  eng.emit({ type: "vc_delivered", clientId: "typed", origin: "phone" });
  eng.emit(delta("Typed same-session answer. ")); eng.emit({ type: "message_end", message: { role: "assistant" } });
  eng.emit({ type: "vc_delivered", clientId: "other-device", origin: "laptop" });
  eng.emit(delta("Other device private reply. ")); eng.emit({ type: "vc_turn_end", status: "completed" });
  eng.emit({ type: "vc_turn_start", kind: "wake" }); eng.emit(delta("Barrier. ")); eng.emit({ type: "vc_turn_end", status: "completed" });
  let raw = "";
  while (!raw.includes("Barrier.")) raw += new TextDecoder().decode((await reader.read()).value);
  const completion = await (await response).text();
  ac.abort();
  expect(completion).not.toContain("Typed same-session");
  expect(raw).toContain("Typed same-session answer."); expect(raw).not.toContain("Other device private");
  expect(eng.interrupted).toBe(0); expect(eng.stopped).toBe(0);
});

it("same thread IDs in different owner roots neither replace nor follow one another's calls", async () => {
  const vb = await import("../voiceBrain");
  const first = await call();
  const peer = fakeEngine();
  const second = await vb.startCall({ vault: "/peer", engine: async () => peer, elKey: () => "k", voiceId: () => "v", botUrl: "", selfUrl: "", logDir: null }, { convId: "conv-123456", device: "phone" });
  expect(vb.liveCalls().map(c => c.id)).toEqual([first.id, second.body.callId]);
  expect(vb.followCall("/peer", "main")).toBe(true);
  expect(vb.liveCalls().map(c => c.convId)).toEqual(["conv-123456", "main"]);
  vb.endCall({ logDir: null }, String(second.body.callId));
  expect(vb.liveCalls().map(c => c.id)).toEqual([first.id]);
});

describe("one line in the local voice (the first-run tutorial's narration)", () => {
  it("says no at once when the pipeline is not running, and hands back the pipeline's WAV when it is", async () => {
    const off = await sayLocal({ botUrl: "http://127.0.0.1:9", pipelineState: () => ({ running: false }) as any }, "Hi");
    expect(off.status).toBe(503);
    const bot: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const { text } = JSON.parse(raw);
        res.writeHead(text === "Hi" ? 200 : 503, { "Content-Type": "application/json" });
        res.end(JSON.stringify(text === "Hi" ? { wav: "UklGRg==" } : { error: "the local voice is absent" }));
      });
    });
    await new Promise<void>((r) => bot.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(bot.address() as AddressInfo).port}`;
    const on = { botUrl: url, pipelineState: () => ({ running: true }) as any };
    expect(await sayLocal(on, "Hi")).toEqual({ status: 200, body: { wav: "UklGRg==" } });
    expect((await sayLocal(on, "other")).status).toBe(503);
    bot.close();
  });
});

it("a voice line's own turn never sends the speak channel an interrupt (it cancelled the line's request: no reply streamed back); a line said on the channel is still stopped by the next turn", async () => {
  // 2026-11-20 (and every voice line since 11-04): the request's revoke and its turn's start each wrote `interrupt` to the
  // speak channel; bot.py turned it into a Pipecat interruption that cancelled the request 15-140 ms in (turn.cut
  // spokenChars 0), so no reply ever came back on the request itself.
  const c = await call();
  const ac = new AbortController();
  const res = await fetch(`${base}/api/v1/brain/call/${c.id}/speak`, { headers: { authorization: `Bearer ${c.token}` }, signal: ac.signal });
  const reader = res.body!.getReader();
  let got = "";
  const reading = (async () => { try { for (;;) { const r = await reader.read(); if (r.done) return; got += new TextDecoder().decode(r.value); } } catch {} })();
  const msgs = () => got.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)));
  await until(() => brainEvents().some((e) => e.ev === "speak.open" && e.call === c.id));
  const response = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "What is seven times eight?" }] }) });
  await until(() => eng.messages.length === 1);
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
  eng.emit({ type: "message_start", message: { role: "assistant" } });
  eng.emit(delta("Fifty-six. "));
  eng.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Fifty-six." }] } });
  eng.emit({ type: "vc_turn_end", status: "completed" });
  const completion = (await sse(await response)).join("\n");
  expect(completion).toContain("Fifty-six.");
  expect(msgs().filter((m) => m.interrupt)).toEqual([]);
  // A typed line from his device: its reply is said on the channel; the next turn stops it there.
  eng.emit({ type: "vc_turn_start", kind: "user", origin: "phone" });
  eng.emit(delta("A typed reply. "));
  eng.emit({ type: "vc_turn_end", status: "completed" });
  await until(() => got.includes("A typed reply."));
  eng.emit({ type: "vc_turn_start", kind: "wake" });
  await until(() => msgs().some((m) => m.interrupt));
  ac.abort(); await reading;
  expect(msgs().filter((m) => m.interrupt)).toHaveLength(1);
  expect(brainEvents().filter((e) => e.ev === "turn.cut" && e.call === c.id)).toEqual([]);
});

describe("a page's blocks, in step with the voice", () => {
  const cueVault = mkdtempSync(join(tmpdir(), "vc-brain-cue-"));
  async function cueCall(device = "laptop"): Promise<{ id: string; token: string }> {
    const { startCall } = await import("../voiceBrain");
    eng.notes.length = 0;
    eng.saids.length = 0;
    const r = await startCall({ vault: cueVault, engine: async () => eng, elKey: () => "k", voiceId: () => "v", botUrl: "", selfUrl: "", logDir }, { convId: "conv-cue1", device });
    return { id: String(r.body.callId), token: String(r.body.token) };
  }
  const post = (c: { id: string; token: string }, what: string, body: unknown) =>
    fetch(`${base}/api/v1/brain/call/${c.id}/${what}`, { method: "POST", headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  /** The blocks a page following the chat was told to draw (voiceCue k), in order. */
  const cued = () => eng.notes.filter((n) => n.voiceCue).map((n) => n.voiceCue.k);

  it("a block in the reply becomes a cue in the speech; the conversation says when the voice reaches it; a cut drops the rest, keeps only what he heard, and his next line hears where", async () => {
    const c = await cueCall();
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "explain adam" }] }) });
    await until(() => eng.messages.length);
    eng.emit({ type: "message_start", message: { role: "assistant" } });
    eng.emit(delta("```math\nm_t\n```\nAdam keeps a running average.\n"));
    eng.emit(delta("```math\nv_t\n```\nAnd one of its square, which is the part that scales each step."));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    const said = (await sse(await p)).filter((l) => l !== "[DONE]").map((l) => JSON.parse(l).choices[0].delta.content ?? "").join("");
    // The blocks are cue marks in their places, never words: said live, in order.
    expect(said).toMatch(/^\s*⟦c1⟧ Adam keeps a running average\. ⟦c2⟧ And one of its square/);
    expect(said).not.toContain("m_t");
    expect(cued()).toEqual([]);
    // The voice reached the first block: the conversation says so (a page following it draws it now).
    expect((await post(c, "cue", { cue: 1, at: Date.now() / 1000 })).status).toBe(200);
    expect(cued()).toEqual([0]);
    // The chat's captions follow the words the voice has played: the first block comes with the first word (nothing
    // comes before it), as markdown in its place.
    expect((await post(c, "cue", { said: 4 })).status).toBe(200);
    expect(eng.saids).toEqual([{ add: "\n\n```math\nm_t\n```\n\nAdam keeps a running" }]);
    // He cut in after four words: the second block (due with "average.") is never cued, a late cue for it is refused,
    // the record is what he heard.
    expect((await post(c, "cut", {})).status).toBe(404);
    expect((await post(c, "cue", { cut: { words: 4, pending: 1 } })).status).toBe(200);
    expect((await post(c, "cue", { cue: 2 })).status).toBe(409);
    expect(cued()).toEqual([0]);
    expect(eng.saids.at(-1)).toEqual({ end: "cut", text: "```math\nm_t\n```\n\nAdam keeps a running" });
    // His next line carries what he heard.
    const q = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "wait, why squared?" }] }) });
    await until(() => eng.messages.length === 2);
    expect(eng.messages[1].context).toContain('He heard up to: "…Adam keeps a running"');
    expect(eng.messages[1].context).toContain("1 block(s) after that point were not shown");
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await q;
  });

  it("two quick lines: the first reply still plays when the second's turn starts; each reply's record is its own words, under its own line", async () => {
    const c = await cueCall();
    const reply = async (line: string, text: string) => {
      const n = eng.messages.length;
      const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: line }] }) });
      await until(() => eng.messages.length > n);
      eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice", clientId: line });
      eng.emit({ type: "message_start", message: { role: "assistant" } });
      eng.emit(delta(text));
      eng.emit({ type: "message_end", message: { role: "assistant" } });
      eng.emit({ type: "vc_turn_end", status: "completed" });
      await sse(await p);
    };
    await reply("tell me how printing was invented", "Johannes Gutenberg was a goldsmith.");
    await post(c, "cue", { said: 2 });
    await reply("and what about the ink he used", "Oil based ink.");
    await post(c, "cue", { said: 6 });
    // He takes voice elsewhere, or cuts in, one word into the second reply.
    expect((await post(c, "cue", { cut: { words: 6, pending: 0 } })).status).toBe(200);
    const [a, b] = ["tell me how printing was invented", "and what about the ink he used"];
    expect(eng.saids).toEqual([
      { add: "Johannes Gutenberg", after: a },
      { add: "was a goldsmith.", after: a },
      { end: "done" },
      { add: "Oil", after: b },
      { end: "cut", text: "Oil" },
    ]);
    // Cut in the first reply, with the second one waiting: what he heard is the first's.
    eng.saids.length = 0;
    await reply(a, "Johannes Gutenberg was a goldsmith.");
    await reply(b, "Oil based ink.");
    await post(c, "cue", { cut: { words: 3, pending: 0 } });
    expect(eng.saids).toEqual([{ add: "Johannes Gutenberg was", after: a }, { end: "cut", text: "Johannes Gutenberg was" }]);
  });

  it("a reply he hears no word of is dropped: waiting when he cuts in, or left before it began; one he heard some of, or that may still be said, is not", async () => {
    const { moveCall } = await import("../voiceBrain");
    const c = await cueCall();
    eng.unheards.length = 0;
    const ask = async (line: string, text: string | null) => {
      const n = eng.messages.length;
      const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: line }] }) });
      await until(() => eng.messages.length > n);
      eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice", clientId: line });
      if (text === null) return void p.then((r) => r.text()).catch(() => {});
      eng.emit({ type: "message_start", message: { role: "assistant" } });
      eng.emit(delta(text));
      eng.emit({ type: "message_end", message: { role: "assistant" } });
      eng.emit({ type: "vc_turn_end", status: "completed" });
      await sse(await p);
    };
    const [a, b, d] = ["tell me how printing was invented", "and what about the ink he used", "why does bread rise in the oven"];
    await ask(a, "Johannes Gutenberg was a goldsmith.");
    await ask(b, "Oil based ink.");
    await post(c, "cue", { cut: { words: 3, pending: 0 } });
    expect(eng.unheards).toEqual([b]);
    // The same cut told twice drops nothing more.
    await post(c, "cue", { cut: { words: 0, pending: 0 } });
    expect(eng.unheards).toEqual([b]);
    // Heard whole, then he moves away while the next one is thought about: that one only.
    await ask(a, "Johannes Gutenberg was a goldsmith.");
    await post(c, "cue", { said: 5 });
    await ask(d, null);
    // A noise now stops nothing for good: the reply may still be said.
    await post(c, "cue", { cut: { words: 5, pending: 0 } });
    expect(eng.unheards).toEqual([b]);
    expect(moveCall(c.id, "conv-cue2")).toBe(true);
    expect(eng.unheards).toEqual([b, d]);
  });

  it("a line the running turn takes: what is said after it is that line's reply", async () => {
    const c = await cueCall();
    const n = eng.messages.length;
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "look at the slides for me please" }] }) });
    await until(() => eng.messages.length > n);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice", clientId: "first" });
    eng.emit({ type: "vc_delivered", clientId: "second" });
    eng.emit({ type: "message_start", message: { role: "assistant" } });
    eng.emit(delta("Slide four has it."));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    void p.then((r) => r.text()).catch(() => {});
    for (let i = 0; i < 50 && !eng.saids.length; i++) {
      await post(c, "cue", { said: 4 });
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(eng.saids[0]).toMatchObject({ after: "second" });
  });

  it("his device's local barge-in holds the cues: they wait, and go on if the voice comes back", async () => {
    const c = await cueCall();
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "sketch x squared" }] }) });
    await until(() => eng.messages.length);
    eng.emit(delta("```text\ny = x^2\n```\nHere is the parabola.\n```svg\n<svg></svg>\n```\nIt opens upward, with its lowest point at the origin, and grows faster and faster."));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    await p;
    await post(c, "cue", { cue: 1 });
    expect(cued()).toEqual([0]);
    expect((await fetch(`${base}/api/v1/brain/call/${c.id}/duck`, { method: "POST", headers: { "x-device": "1" }, body: JSON.stringify({ on: true }) })).status).toBe(200);
    expect((await post(c, "cue", { cue: 2 })).status).toBe(202);
    expect(cued()).toEqual([0]);
    // A "yeah": the device gives the sound back, and the held cue goes on.
    expect(await (await fetch(`${base}/api/v1/brain/call/${c.id}/duck`, { method: "POST", headers: { "x-device": "1" }, body: JSON.stringify({ on: false, resumed: true }) })).json()).toMatchObject({ held: 1 });
    expect(cued()).toEqual([0, 1]);
    // A real barge-in: the device gives the sound back because the reply stopped; what waited is never cued.
    eng.emit(delta("x"));
    await fetch(`${base}/api/v1/brain/call/${c.id}/duck`, { method: "POST", headers: { "x-device": "1" }, body: JSON.stringify({ on: true }) });
    expect((await post(c, "cue", { cue: 3 })).status).toBe(409);
  });
});

describe("captions: exactly the words sent to the voice, never ahead of it", () => {
  const capVault = mkdtempSync(join(tmpdir(), "vc-brain-cap-"));
  async function capCall(): Promise<{ id: string; token: string }> {
    const { startCall } = await import("../voiceBrain");
    eng.saids.length = 0;
    eng.opens.length = 0;
    const r = await startCall({ vault: capVault, engine: async () => eng, elKey: () => "k", voiceId: () => "v", botUrl: "", selfUrl: "", logDir }, { convId: "conv-cap1", device: "laptop" });
    return { id: String(r.body.callId), token: String(r.body.token) };
  }
  const post = (c: { id: string; token: string }, body: unknown) =>
    fetch(`${base}/api/v1/brain/call/${c.id}/cue`, { method: "POST", headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const duck = (c: { id: string }, body: unknown) => fetch(`${base}/api/v1/brain/call/${c.id}/duck`, { method: "POST", headers: { "x-device": "1" }, body: JSON.stringify(body) });
  /** The captions so far, as the engine joins them (server/engine said). */
  const shown = () => eng.saids.filter((b) => b.add).reduce((t: string, b) => (!t ? b.add.trim() : b.add.startsWith("\n") || t.endsWith("\n") ? t + b.add : `${t} ${b.add}`), "");
  const wordsOf = (t: string) => spokenWords(t.replace(/\n\n[\s\S]*?\n\n/g, " "));
  const TABLE = "| Optimizer | Steps |\n|---|---|\n| SGD | 900 |\n| Adam | 300 |";
  const REPLY = `Adam converged in a third of the steps. Here's the comparison:\n\n${TABLE}\n\nThe loss curve ![loss](figs/loss.png) drops fast. The proof is on [page 12 of the lecture notes](Lectures/L7.pdf#page=12), after the lemma.`;

  async function speak(c: { token: string }, reply: string): Promise<string> {
    const p = fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify({ messages: [{ role: "user", content: "how did adam do?" }] }) });
    await until(() => eng.messages.length);
    eng.emit({ type: "vc_turn_start", kind: "user", origin: "voice" });
    eng.emit({ type: "message_start", message: { role: "assistant" } });
    for (let i = 0; i < reply.length; i += 9) eng.emit(delta(reply.slice(i, i + 9)));
    eng.emit({ type: "message_end", message: { role: "assistant" } });
    eng.emit({ type: "vc_turn_end", status: "completed" });
    return (await sse(await p)).filter((l) => l !== "[DONE]").map((l) => JSON.parse(l).choices[0].delta.content ?? "").join("");
  }

  it("word by word as the voice plays them: never a word past the count, the table with the word that introduces it, the image at its word, the PDF opened at 'page'", async () => {
    eng.messages.length = 0;
    const c = await capCall();
    const sent = await speak(c, REPLY);
    const sentWords = spokenWords(sent.replace(/\u27E6c\d+\u27E7/g, " "));
    expect(sentWords.join(" ")).toBe(toSpeech(REPLY));
    for (let n = 1; n <= sentWords.length; n++) {
      expect((await post(c, { said: n })).status).toBe(200);
      // Exactly the first n words sent to the voice: nothing ahead, nothing else.
      expect(wordsOf(shown())).toEqual(sentWords.slice(0, n));
      const intro = sentWords.indexOf("comparison:") + 1;
      expect(shown().includes(TABLE)).toBe(n >= intro);
      expect(shown().includes("![loss](figs/loss.png)")).toBe(n >= sentWords.indexOf("curve") + 1);
      expect(eng.opens).toEqual(n >= sentWords.indexOf("page") + 1 ? ["Lectures/L7.pdf#page=12"] : []);
    }
    // The table sits right after its sentence; the reply ends said whole.
    expect(shown()).toContain(`Here's the comparison:\n\n${TABLE}\n\nThe loss curve\n\n![loss](figs/loss.png)\n\ndrops fast.`);
    expect(eng.saids.at(-1)).toEqual({ end: "done" });
  });

  it("a barge-in: the record stops at the last word he heard, with only what was shown by then", async () => {
    eng.messages.length = 0;
    const c = await capCall();
    await speak(c, REPLY);
    await post(c, { said: 5 });
    // He talks over it: his device ducks the voice; words that play meanwhile are not captioned.
    await duck(c, { on: true, playoutMs: 150 });
    await post(c, { said: 9 });
    expect(wordsOf(shown())).toEqual(["Adam", "converged", "in", "a", "third"]);
    // The pipeline's cut: he heard 6 words (before his duck on his device).
    await post(c, { cut: { words: 6, sent: 9, pending: 3 } });
    expect(eng.saids.at(-1)).toEqual({ end: "cut", text: "Adam converged in a third of" });
    expect(eng.opens).toEqual([]);
  });

  it("a 'yeah' over it: the ducked captions catch up when the voice goes on", async () => {
    eng.messages.length = 0;
    const c = await capCall();
    await speak(c, REPLY);
    await post(c, { said: 3 });
    await duck(c, { on: true });
    await post(c, { said: 7 });
    expect(wordsOf(shown())).toHaveLength(3);
    await duck(c, { on: false, resumed: true });
    expect(wordsOf(shown())).toEqual(["Adam", "converged", "in", "a", "third", "of", "the"]);
  });

  it("captionSpan: a visual comes with the word before it, one at the start with the first word, nothing past `to`", () => {
    const w = ["one", "two", "three"];
    const v = [{ at: 0, show: "A" }, { at: 2, show: "B" }, { at: 3, open: "x.pdf" }];
    expect(captionSpan(w, v, 0, 1, true)).toEqual({ text: "\n\nA\n\none", open: [] });
    expect(captionSpan(w, v, 1, 2)).toEqual({ text: "two\n\nB\n\n", open: [] });
    expect(captionSpan(w, v, 2, 3)).toEqual({ text: "three", open: ["x.pdf"] });
    expect(captionSpan(w, v, 2, 2)).toEqual({ text: "", open: [] });
  });
});

it("a line cut off mid-sentence is unfinished (its answer waits for the rest); a whole line or a question is not", () => {
  expect(isUnfinished("Let's write a small Adam optimizer in Python and-")).toBe(true);
  expect(isUnfinished("Circle the")).toBe(true);
  expect(isUnfinished("Explain attention.")).toBe(false);
  expect(isUnfinished("What's this?")).toBe(false);
  expect(isUnfinished("Zoom into the softmax")).toBe(false);
});
