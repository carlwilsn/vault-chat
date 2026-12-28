// Speak out loud (server/speakAloud.ts): what the pipeline is given to say, stacked messages, a skip,
// dictating over it, a reload in the middle; and that the chat itself is never touched but
// for how its replies are to be written.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { activeVoiceSessions, brainRoute, resetBrainForTests, type BrainDeps } from "../voiceBrain";
import { AWAY_MS, DICTATING_MS, aloudNow } from "../speakAloud";
import { speechReady } from "../speakMath";

let taps: Map<string, (ev: any) => void>;
let running: Set<string>;
let touched: string[];
let aloud: Set<string>;
let offers: any[];
// Anything but listening to the chat is recorded.
const own: Record<string, unknown> = {
  setAloud: (c: string, on: boolean) => void (on ? aloud.add(c) : aloud.delete(c)),
  isRunning: (c: string) => running.has(c),
  tap: (c: string, fn: (ev: any) => void) => (taps.set(c, fn), () => void taps.delete(c)),
};
const engine = new Proxy(own, { get: (o, k) => (k === "then" ? undefined : (o[String(k)] ?? (() => void touched.push(String(k))))) });
let server: Server, bot: Server, base = "";
const listen = (s: Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
const read = async (req: any) => {
  const ch: Buffer[] = [];
  for await (const x of req) ch.push(x);
  return JSON.parse(Buffer.concat(ch).toString() || "{}");
};
beforeAll(async () => {
  await speechReady();
  bot = createServer(async (req, res) => (offers.push(await read(req)), res.end('{"sdp":"a","type":"answer"}')));
  const d = { vault: "/v", engine: async () => engine, elKey: () => "k", voiceId: () => "v", botUrl: `http://127.0.0.1:${await listen(bot)}`, selfUrl: "", logDir: null } as unknown as BrainDeps;
  server = createServer(async (req, res) => {
    if (!(await brainRoute(d, req, res, new URL(req.url!, "http://x").pathname, req.method!, true, () => read(req)))) res.writeHead(404).end("{}");
  });
  base = `http://127.0.0.1:${await listen(server)}/api/v1/brain`;
});
afterAll(() => (server.closeAllConnections(), server.close(), bot.close()));
beforeEach(() => void ((taps = new Map()), (running = new Set()), (touched = []), (aloud = new Set()), (offers = [])));
afterEach(() => (expect(touched).toEqual([]), vi.useRealTimers(), resetBrainForTests()));

const post = async (path: string, b: unknown = {}, token?: string) => {
  const r = await fetch(base + path, { method: "POST", body: JSON.stringify(b), headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.status, ...((await r.json()) as any) };
};
const until = async (f: () => unknown) => {
  for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(f()).toBeTruthy();
};
/** The pipeline on a call: what it was told, and its word counts. */
async function pipeline(id: string) {
  await post(`/aloud/${id}/offer`, { sdp: "s", type: "offer" });
  const { token } = offers.at(-1).call;
  const got: any[] = [];
  const ac = new AbortController();
  const r = await fetch(`${base}/call/${id}/speak`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
  void (async () => {
    let buf = "";
    for await (const x of r.body!.pipeThrough(new TextDecoderStream())) {
      buf += x;
      for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) if (buf.startsWith("data: ")) got.push(JSON.parse(buf.slice(6, i)));
    }
  })().catch(() => {});
  return { token, got, text: (from = 0) => got.slice(from).filter((m) => m.text).map((m) => m.text).join(" "), words: (n: number) => post(`/call/${id}/cue`, { said: n }, token), cut: () => post(`/call/${id}/cue`, { cut: { words: 0 } }, token), end: () => post(`/call/${id}/end`, {}, token), drop: () => ac.abort() };
}
const on = async (convId = "main") => String((await post("/aloud/start", { convId, device: "laptop" })).callId);
const ev = (c: string, e: any) => taps.get(c)!(e);
function reply(c: string, line: string | null, text: string, end = true) {
  running.add(c);
  ev(c, { type: "vc_turn_start", kind: line ? "user" : "wake", ...(line ? { clientId: line } : {}) });
  ev(c, { type: "message_start", message: { role: "assistant" } });
  for (const t of text.match(/.{1,7}/gs)!) ev(c, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: t } });
  if (end) finish(c, text);
}
function finish(c: string, text: string) {
  ev(c, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  running.delete(c);
  ev(c, { type: "vc_turn_end", status: "completed" });
}
const LONG = "The first sentence of this reply is a long one for a test. The second one follows it. The third ends it.";

it("a reply is said as it is written, sentence by sentence; the switch alone holds no update back", async () => {
  const id = await on();
  const p = await pipeline(id);
  expect(offers[0].call).toMatchObject({ hears: false, keep: false });
  expect(activeVoiceSessions()).toBe(0);
  reply("main", "m1", LONG, false);
  await until(() => p.text().includes("The second one follows it."));
  expect(activeVoiceSessions()).toBe(1);
  finish("main", LONG);
  await until(() => p.text() === LONG);
  await p.words(22);
  expect(activeVoiceSessions()).toBe(0);
});

it("all the prose, also before a tool call; no table, code, equation on its own line, image or address", async () => {
  const p = await pipeline(await on());
  running.add("main");
  ev("main", { type: "vc_turn_start", kind: "user", clientId: "m1" });
  ev("main", { type: "message_start", message: { role: "assistant" } });
  ev("main", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Let me look. " } });
  ev("main", { type: "message_update", assistantMessageEvent: { type: "toolcall_start" } });
  ev("main", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Let me look." }, { type: "toolCall" }] } });
  const text = "Here is the table:\n\n| a |\n|---|\n| 1 |\n\n```py\nx = 1\n```\n\n$$x^2 = 4$$\n\n\\[\ny = 2\n\\]\n\n![plot](a.png)\n\nThat is **all**, see [the notes](Lectures/L7.pdf#page=12).";
  ev("main", { type: "message_start", message: { role: "assistant" } });
  ev("main", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  finish("main", text);
  await until(() => /notes/.test(p.text()));
  expect(p.text().replace(/\s+/g, " ")).toBe("Let me look. Here is the table: That is all, see the notes.");
});

const A1 = "The first answer is about apples. It ends here.", A2 = "The second answer is about pears. It ends here.", A3 = "The third answer is about plums. It ends here.";
/** A line he sent while the chat works: taken up in the running turn, or in one the engine opens by itself. */
function stacked(line: string, text: string, own: boolean) {
  running.add("main");
  if (own) ev("main", { type: "vc_turn_start", kind: "resume" });
  ev("main", { type: "vc_delivered", clientId: line });
  ev("main", { type: "message_start", message: { role: "assistant" } });
  ev("main", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  ev("main", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
}

it("messages sent while it works: every answer is read, in order, the voice never stopped", async () => {
  const p = await pipeline(await on());
  reply("main", "m1", LONG, false);
  await p.words(5);
  ev("main", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: LONG }] } });
  stacked("m2", A1, false);
  stacked("m3", A2, false);
  ev("main", { type: "vc_turn_end", status: "completed" });
  stacked("m4", A3, true);
  await until(() => p.text() === [LONG, A1, A2, A3].join(" "));
  expect(p.got.some((m) => m.interrupt)).toBe(false);
});

it("a message sent when all is written and only the voice goes on takes its turn too", async () => {
  const p = await pipeline(await on());
  reply("main", "m1", LONG);
  await p.words(5);
  reply("main", "m2", A1);
  await until(() => p.text() === `${LONG} ${A1}`);
  expect(p.got.some((m) => m.interrupt)).toBe(false);
});

it("a skip in the middle of a stack cuts the reply being said, that one only", async () => {
  const id = await on();
  const p = await pipeline(id);
  reply("main", "m1", LONG, false);
  await until(() => p.text());
  ev("main", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: LONG }] } });
  stacked("m2", A1, false);
  stacked("m3", A2, false);
  await until(() => p.text().endsWith(A2));
  await p.words(24); // in the first answer
  const n = p.got.length;
  await post(`/aloud/${id}/skip`);
  await until(() => p.text(n) === A2);
  await p.words(26); // counted before it heard of the cut
  await p.cut();
  await p.words(2);
  const k = p.got.length;
  stacked("m4", A3, false);
  await until(() => p.text(k) === A3);
  await post(`/aloud/${id}/skip`);
  await until(() => p.text(k) === `${A3} ${A3}`);
});

it("dictating cuts the reply being said, also what is still to be written of it; the ones after it wait until he is done", async () => {
  const id = await on();
  const p = await pipeline(id);
  reply("main", "m1", LONG, false);
  await p.words(14);
  await post(`/aloud/${id}/dictating`, { on: true });
  await until(() => p.got.at(-1).interrupt);
  const n = p.got.length;
  await p.cut();
  ev("main", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " And one more sentence at the end. " } });
  stacked("m2", A1, false);
  await post(`/aloud/${id}/dictating`, { on: true }); // still
  stacked("m3", A2, false);
  expect(p.text(n)).toBe("");
  await post(`/aloud/${id}/dictating`, { on: false });
  await until(() => p.text(n) === `${A1} ${A2}`);
});

it("dictating while it works in silence cuts nothing", async () => {
  const id = await on();
  const p = await pipeline(id);
  reply("main", "m1", "Let me look at the file. ", false);
  ev("main", { type: "message_update", assistantMessageEvent: { type: "toolcall_start" } });
  await p.words(6);
  await post(`/aloud/${id}/dictating`, { on: true });
  await post(`/aloud/${id}/dictating`, { on: false });
  ev("main", { type: "message_start", message: { role: "assistant" } });
  ev("main", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: A1 } });
  finish("main", A1);
  await until(() => p.text() === `Let me look at the file. ${A1}`);
});

it("a device that goes silent while he dictates: the next reply is said all the same", async () => {
  const id = await on();
  const p = await pipeline(id);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await post(`/aloud/${id}/dictating`, { on: true });
  reply("main", "m1", LONG);
  await vi.advanceTimersByTimeAsync(DICTATING_MS + 10);
  vi.useRealTimers();
  await until(() => p.text() === LONG);
});

it("a reply that starts once the last was said whole just follows it", async () => {
  const p = await pipeline(await on());
  reply("main", "m1", LONG);
  await p.words(22);
  reply("main", null, "Your worker is done and it found nothing wrong in the whole of the folder.");
  await until(() => p.text().includes("Your worker"));
  expect(p.got.some((m) => m.interrupt)).toBe(false);
  await p.words(37);
  expect(activeVoiceSessions()).toBe(0);
});

it("a reload in the middle: it goes on from the start of its sentence, the old connection ignored", async () => {
  const id = await on();
  const p = await pipeline(id);
  reply("main", "m1", LONG, false);
  await p.words(14);
  await post(`/aloud/${id}/away`);
  finish("main", LONG); // written while the page loads
  expect((await p.words(20)).status).toBe(401);
  expect((await p.end()).status).toBe(401);
  expect(await post("/aloud/start", { convId: "main", device: "laptop", resume: id })).toMatchObject({ status: 200, callId: id });
  const q = await pipeline(id);
  await until(() => q.text() === "The second one follows it. The third ends it.");
});

it("one chat at a time: another takes it, a window that lost it is told so, moving stops the old one, off ends it", async () => {
  const id = await on("a");
  const p = await pipeline(id);
  reply("a", "m1", LONG);
  await post(`/aloud/${id}/move`, { convId: "b" });
  expect([[...taps.keys()], [...aloud]]).toEqual([["b"], ["b"]]);
  await until(() => p.got.at(-1).interrupt);
  const other = await on("c");
  expect([...taps.keys()]).toEqual(["c"]);
  expect(await post("/aloud/start", { convId: "b", device: "laptop", resume: id })).toMatchObject({ status: 409, taken: true });
  await post(`/aloud/${other}/end`);
  expect([aloudNow(), taps.size, aloud.size]).toEqual([null, 0, 0]);
});

it("turned on while a reply is being written: it starts with the next one", async () => {
  running.add("main");
  const p = await pipeline(await on());
  ev("main", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: LONG } });
  finish("main", LONG);
  reply("main", "m2", "The next answer is the first one that is said.");
  await until(() => p.text());
  expect(p.text()).toBe("The next answer is the first one that is said.");
});

it("no page for a minute: what was left is dropped, and the chat it is on is kept", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const id = await on();
  reply("main", "m1", LONG);
  await vi.advanceTimersByTimeAsync(AWAY_MS + 10);
  vi.useRealTimers();
  expect(taps.size).toBe(0);
  expect(await post("/aloud/start", { convId: "main", device: "laptop", resume: id })).toMatchObject({ status: 200, callId: id });
  const p = await pipeline(id);
  reply("main", "m2", "Only this new answer is said when he is back.");
  await until(() => p.text());
  expect(p.text()).toBe("Only this new answer is said when he is back.");
});
