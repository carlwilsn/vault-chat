// What the box's end-to-end runs found, in process on a fake pi:
//  B  Stop cancels the conversation's wakes;
//  C  one restart → one interrupted marker, one resume (the dying server does nothing);
//  E  a conversation the voice agent starts is tagged "voice";
//  F  a question from the removed AskUser card, still open at a restart: plain text, and the chat goes on.
import { piOf } from "./fakePi";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmp, cleanup } from "./helpers";
import { withPiSessions } from "./fakeSession";

const root = tmp("vcr-");
const vault = join(root, "vault");
mkdirSync(join(vault, ".vault-chat", "conversations"), { recursive: true });
process.env.VC_VAULT = vault;
process.env.VC_STATE_DIR = join(root, "state");
process.env.VC_LOCALSTORAGE = join(root, "ls.json");
process.env.VC_PUSH_SUBS = join(root, "subs.json");
process.env.VC_TOKEN_FILE = join(root, "token");
process.env.VC_SECRETS_DIR = join(root, "secrets");

class FakeBackend extends EventEmitter {
  readonly name = "pi";
  h: any = null;
  turns: any[] = [];
  interrupts: string[] = [];
  private n = 0;
  constructor(private prefix: string) {
    super();
  }
  setHandlers(h: any) {
    this.h = h;
  }
  async ready() {
    return true;
  }
  health() {
    return {};
  }
  async startThread() {
    this.n += 1;
    return { threadId: `${this.prefix}${this.n}`, ref: undefined };
  }
  async resumeThread() {}
  async startTurn(threadId: string, o: any) {
    this.turns.push({ threadId, ...o });
    return { turnId: `pt-${this.prefix}-${this.turns.length}` };
  }
  async steer() {}
  /** What was handed to a turn already running (a report must never be one). */
  followUps: any[] = [];
  async followUp(threadId: string, o: any) {
    this.followUps.push({ threadId, ...o });
  }
  async clearQueue() {
    return { steering: [], followUp: [] };
  }
  async interrupt(threadId: string) {
    this.interrupts.push(threadId);
  }
  /** No children of its own: a delegate's completion is never one it knows. */
  liveChildren() {
    return [];
  }
  usageCalls() {
    return [];
  }
  childUsageCalls() {
    return [];
  }
  async subagentControl() {
    return { ok: true };
  }
  ev(threadId: string, e: any) {
    for (const x of piOf(e)) this.emit("event", { threadId: threadId, ...x });
  }
}

let Engine: any;
let engineShuttingDown: (on?: boolean) => void;
let readConv: (v: string, id: string) => Promise<any>;
let readWakes: (v: string) => any[];
const notifs = join(vault, ".vault-chat", "notifications.jsonl");
const logs: string[] = [];
const engines: any[] = [];

/** An engine on its own fake pi; notify writes the feed the way engineNotify does. */
function makeEngine(prefix: string) {
  const backend = withPiSessions(new FakeBackend(prefix), join(root, `pi-${prefix}`));
  const engine = new Engine({
    vault,
    backend: backend as any,
    ledger: { settle: async () => ({ calls: 0, usd: 0, missing: 0, byId: {} }), has: () => false } as any,
    jobEnv: { logDir: join(root, "jobs"), wrap: null, env: {} } as any,
    model: () => "openai/gpt-6.1-sol",
    webSearchModel: "x",
    apiKey: () => null,
    notify: async (n: any) => {
      const id = `n-${Math.random().toString(36).slice(2, 10)}`;
      appendFileSync(notifs, JSON.stringify({ id, ts: Date.now(), kind: n.kind, title: n.title, body: n.body, convId: n.convId }) + "\n");
      return id;
    },
    broadcast: () => {},
    log: (m: string) => logs.push(m),
  });
  engines.push(engine);
  return { engine, backend };
}

let engine: any;
let backend: FakeBackend;

beforeAll(async () => {
  await import("../shims/globals");
  const { registerAll } = await import("../commands/registry");
  const { conversationCommands } = await import("../commands/conversations");
  const { fsCommands } = await import("../commands/fs");
  registerAll(fsCommands);
  registerAll(conversationCommands);
  const store = (await import("../../src/store")).useStore;
  store.setState({ vaultPath: vault, conversationsLoaded: true });
  readConv = (await import("../engine/convs")).readConv;
  ({ readWakes } = await import("../engine/wakes"));
  const { configureContext } = await import("../context");
  configureContext({ vault, agentModel: "openai/gpt-6.1-sol" });
  ({ Engine, engineShuttingDown } = await import("../engine/engine"));
  ({ engine, backend } = makeEngine("t"));
  engine.start();
});

afterAll(() => {
  for (const e of engines) e.stop();
  engineShuttingDown?.(false);
  cleanup(root);
});

const until = async (fn: () => Promise<boolean> | boolean, ms = 10_000) => {
  const t0 = Date.now();
  while (!(await fn())) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (r: any) => String(r?.text ?? "");

/** A new conversation with one running turn on `be`; returns its id and thread. */
async function startTurn(e: any, be: FakeBackend, msg: string) {
  const before = be.turns.length;
  // A conversation of its own (a separate chat: a message naming none would be Main's).
  const r = await e.message({ text: msg, convId: `sep-${Math.random().toString(36).slice(2, 10)}` });
  await until(() => be.turns.length === before + 1);
  return { convId: r.convId as string, tid: be.turns[before].threadId as string, turnId: `pt-${(be as any).prefix}-${before + 1}` };
}

describe("B: Stop cancels the wakes", () => {
  it("/kill on a conversation removes its pending wakes and clears nextWakeAt", async () => {
    const { convId, tid } = await startTurn(engine, backend, "Check the run later.");
    expect((await backend.h.toolCall(tid, "ScheduleWake", { in: "1h", reason: "check" })).ok).toBe(true);
    expect(readWakes(vault).some((w) => w.conv === convId)).toBe(true);
    expect((await readConv(vault, convId)).nextWakeAt).toBeGreaterThan(Date.now());
    await engine.kill({ convId });
    expect(readWakes(vault).some((w) => w.conv === convId)).toBe(false);
    expect((await readConv(vault, convId)).nextWakeAt).toBeUndefined();
  });
});

describe("E: the voice agent's conversations", () => {
  it("a conversation started with source voice is tagged voice; a phone one stays phone", async () => {
    const before = backend.turns.length;
    const v = await engine.message({ text: "From voice", source: "voice", convId: "sep-from-voice" });
    const p = await engine.message({ text: "From the phone", convId: "sep-from-phone" });
    await until(() => backend.turns.length === before + 2);
    expect((await readConv(vault, v.convId)).source).toBe("voice");
    expect((await readConv(vault, p.convId)).source).toBe("phone");
  });
});

describe("H: a turn's boundary (what the voice pair covered on pi)", () => {
  it("a report that arrives while a turn is running never folds into it: it runs as its own turn after", async () => {
    // What this protects: Carl on a live voice call, mid-answer, when a job or a
    // delegated piece finishes. Its report must not join the answer he is
    // listening to — it waits and takes its own turn. (The voice's own pair of
    // tests drove this through pi; the invariant is the engine's, so it is
    // pinned here, where it can be driven without a call.)
    const { convId, tid } = await startTurn(engine, backend, "Say something long.");
    // A live voice call on this conversation, as voiceBrain sets it.
    engine.setTalker(convId, { model: "haiku", rules: "[a call is live]", thinking: "off" });
    const turns = backend.turns.length;
    const handed = backend.followUps.length;
    void engine.run(convId, "Delegated work finished: the report.", "wake", { ownTurn: true });
    await sleep(600);
    // Nothing was handed to the open turn, and no second turn started yet.
    expect(backend.turns.length, JSON.stringify(backend.turns.slice(turns))).toBe(turns);
    expect(backend.followUps.length, JSON.stringify(backend.followUps.slice(handed))).toBe(handed);

    // The answer ends; now the report takes its own turn.
    backend.ev(tid, { kind: "turnCompleted", turnId: null, status: "completed", error: null });
    await until(() => backend.turns.length === turns + 1, 10_000);
    expect(JSON.stringify(backend.turns.at(-1))).toContain("Delegated work finished");
    engine.setTalker(convId, null);
  });

  it("a completion whose turn is over, or whose work is gone, cannot close or speak into the next answer", async () => {
    const { convId, tid } = await startTurn(engine, backend, "Wait on the job.");
    // A wake that really is this conversation's, while its turn is the live one.
    expect((await backend.h.toolCall(tid, "ScheduleWake", { in: "1h", reason: "check the run" })).ok).toBe(true);
    const wake = readWakes(vault).find((w) => w.conv === convId)!;
    expect(wake).toBeTruthy();
    expect(await backend.h.continuationWait(tid, { kind: "wake", id: wake.id })).toBe(true);
    // Work that is not there at all is never waited for.
    expect(await backend.h.continuationWait(tid, { kind: "wake", id: "wake-that-never-existed" })).toBe(false);
    expect(await backend.h.continuationWait(tid, { kind: "job", id: "job-that-never-existed" })).toBe(false);
    expect(await backend.h.continuationWait(tid, { kind: "delegate", id: "child-that-never-existed" })).toBe(false);

    // And once the turn is over, the same wait is refused: a completion that was
    // overtaken must not reach into whatever the conversation is answering now.
    backend.ev(tid, { kind: "turnCompleted", turnId: null, status: "completed", error: null });
    await until(async () => (await readConv(vault, convId)).state !== "running", 10_000);
    expect(await backend.h.continuationWait(tid, { kind: "wake", id: wake.id })).toBe(false);
  });
});

describe("C: one restart, one resume", () => {
  it("a crash (not a shutdown) still cuts the turn and resumes it", async () => {
    const { convId, tid } = await startTurn(engine, backend, "Long command.");
    const turns = backend.turns.length;
    backend.ev(tid, { kind: "threadLost" });
    await until(() => backend.turns.length === turns + 1, 8_000);
    const c = await readConv(vault, convId);
    expect(c.messages.filter((m: any) => /Interrupted by a restart/.test(m.content ?? ""))).toHaveLength(1);
  });

  it("a session that dies every time is resumed three times, then the chat is told and nothing more is sent", async () => {
    // The loop this bounds: a runtime that falls over on every request is resumed
    // the moment it dies, so it dies again — 1,262 requests in one turn, against
    // the real API on Carl's own subscription.
    const { convId, tid } = await startTurn(engine, backend, "Whatever kills the session.");
    const turns0 = backend.turns.length;
    for (let i = 1; i <= 3; i++) {
      backend.ev(tid, { kind: "threadLost" });
      await until(() => backend.turns.length === turns0 + i, 8_000);
    }
    // The fourth death is not resumed: the turn is closed and the chat says so.
    backend.ev(tid, { kind: "threadLost" });
    await until(async () => (await readConv(vault, convId)).messages.some((m: any) => /could not keep this turn going/.test(m.content ?? "")), 8_000);
    await sleep(2500);
    expect(backend.turns.length, JSON.stringify(backend.turns.slice(turns0).map((t: any) => t.texts))).toBe(turns0 + 3);
    const c = await readConv(vault, convId);
    expect(c.state).toBe("idle");

    // And something he sends himself is tried again, from zero.
    await engine.message({ text: "Try again.", convId });
    await until(() => backend.turns.length === turns0 + 4, 8_000);
    backend.ev(tid, { kind: "threadLost" });
    await until(() => backend.turns.length === turns0 + 5, 8_000);
  });

  it("pi dying with the server's shutdown does nothing; the next boot marks it once and resumes once", async () => {
    const { convId, tid } = await startTurn(engine, backend, "Run the build.");
    const turns = backend.turns.length;
    engineShuttingDown();
    backend.ev(tid, { kind: "threadLost" });
    backend.ev(tid, { kind: "turnCompleted", turnId: null, status: "interrupted", error: null });
    await sleep(2000);
    expect(backend.turns.length).toBe(turns);
    let c = await readConv(vault, convId);
    expect(c.state).toBe("running");
    expect(c.messages.some((m: any) => /Interrupted by a restart/.test(m.content ?? ""))).toBe(false);
    engine.stop();
    // The next process: a fresh engine on the same vault.
    engineShuttingDown(false);
    const next = makeEngine("n");
    next.engine.start();
    next.backend.emit("up");
    await until(() => next.backend.turns.some((t) => t.threadId === c.threadId), 8_000);
    await sleep(500);
    c = await readConv(vault, convId);
    expect(c.messages.filter((m: any) => /Interrupted by a restart/.test(m.content ?? ""))).toHaveLength(1);
    expect(next.backend.turns.filter((t) => t.threadId === c.threadId)).toHaveLength(1);
    // The resume turn is cut by the next restart too: one more marker (one per cut), one more resume.
    engineShuttingDown();
    next.engine.stop();
    engineShuttingDown(false);
    const third = makeEngine("m");
    third.engine.start();
    third.backend.emit("up");
    await until(() => third.backend.turns.some((t) => t.threadId === c.threadId), 8_000);
    await sleep(300);
    c = await readConv(vault, convId);
    expect(c.messages.filter((m: any) => /Interrupted by a restart/.test(m.content ?? ""))).toHaveLength(2);
    expect(third.backend.turns.filter((t) => t.threadId === c.threadId)).toHaveLength(1);
    third.engine.stop();
  });
});

describe("F: an AskUser question left open by the server before", () => {
  it("the chat is not left waiting: the question is plain text, its agent is told, and Carl's next line is an ordinary message", async () => {
    const old = makeEngine("ask");
    const { convId, tid, turnId } = await startTurn(old.engine, old.backend, "Pick a fruit with me.");
    old.backend.ev(tid, { kind: "tool", itemId: "c-ask", name: "AskUser", input: { question: "Apple or pear?", options: ["apple", "pear"] } });
    old.backend.ev(tid, { kind: "textDelta", itemId: `${turnId}:1:0`, delta: "" });
    // As the server before the removal left it.
    old.engine.emit(convId, { type: "meta", patch: { asking: { question: "Apple or pear?", options: ["apple", "pear"], at: Date.now() }, state: "waiting_user" } });
    engineShuttingDown();
    old.engine.stop();
    engineShuttingDown(false);

    const next = makeEngine("ask2");
    next.engine.start();
    next.backend.emit("up");
    await until(() => next.backend.turns.some((t) => t.threadId === tid), 8_000);
    const turns = next.backend.turns.filter((t) => t.threadId === tid);
    expect(turns).toHaveLength(1);
    expect(JSON.stringify(turns[0])).toMatch(/waiting on Carl's answer to: .*Apple or pear\?.*options: apple; pear.*no AskUser tool any more/);
    const c = await readConv(vault, convId);
    expect(c.asking).toBeFalsy();
    expect(c.state).toBe("running");
    expect(c.messages.filter((m: any) => m.content === "Apple or pear?\n\n1. apple\n2. pear")).toHaveLength(1);
    next.backend.ev(tid, { kind: "turnCompleted", status: "completed", error: null });
    await until(async () => (await readConv(vault, convId)).state === "idle");
    const r = await next.engine.message({ convId, text: "pear" });
    expect(r.answered).toBeUndefined();
    await until(() => next.backend.turns.filter((t) => t.threadId === tid).length === 2);
  });
});
