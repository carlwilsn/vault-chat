// Speak out loud (server/speakAloud.ts): what the pipeline is given to say, stacked messages, cutting in on it
// (Stop, dictation, a message), a reload in the middle; and that the chat itself is never touched but
// for how its replies are to be written.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { activeVoiceSessions, brainRoute, resetBrainForTests, type BrainDeps } from "../voiceBrain";
import { AWAY_MS, DICTATING_MS, aloudNow, attachAt, sayFile } from "../speakAloud";
import { voiceNoun } from "../model/voice";
import { heardText } from "../engine/engine";
import { speechReady } from "../speakMath";

let taps: Map<string, (ev: any) => void>;
let running: Set<string>;
let touched: string[];
let aloud: Map<string, (by: string) => void>;
let heard: { cuts: any[]; missed: string | null; read?: any }[];
let offers: any[];
let left: any[];
let told: string[];
let opened: string[];
// Anything but listening to the chat is recorded.
const own: Record<string, unknown> = {
  prepare: async (c: string) => void opened.push(c),
  setAloud: (c: string, cut: ((by: string) => void) | null) => void (cut ? aloud.set(c, cut) : aloud.delete(c)),
  // As the engine does: the voice first, then the turn ends.
  cutIn: async (c: string, by: string) => (aloud.get(c)?.(by), running.delete(c) && ev(c, { type: "vc_turn_end", status: "interrupted" })),
  heardTo: async (_c: string, cuts: any[], missed: string | null, read?: any) => void heard.push({ cuts, missed, ...(read ? { read } : {}) }),
  tellNext: (_c: string, t: string) => void told.push(t),
  tellHim: async (_c: string, t: string) => void told.push(t),
  voiceLeft: (...a: any[]) => void left.push(a),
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
beforeEach(() => void ((taps = new Map()), (running = new Set()), (touched = []), (aloud = new Map()), (heard = []), (offers = []), (left = []), (told = []), (opened = [])));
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

it("a line before a tool call that comes as a thought is said, a real thought (no words) is not", async () => {
  const p = await pipeline(await on());
  running.add("main");
  const up = (e: any) => ev("main", { type: "message_update", assistantMessageEvent: e });
  ev("main", { type: "vc_turn_start", kind: "user", clientId: "m1" });
  ev("main", { type: "message_start", message: { role: "assistant" } });
  up({ type: "thinking_start" }), up({ type: "thinking_delta", delta: "" }), up({ type: "thinking_end", content: "" });
  up({ type: "thinking_start" }), up({ type: "thinking_delta", delta: "I am looking at " }), up({ type: "thinking_delta", delta: "the slides." }), up({ type: "thinking_end", content: "I am looking at the slides." });
  up({ type: "toolcall_start" });
  await until(() => p.text() === "I am looking at the slides.");
  ev("main", { type: "message_start", message: { role: "assistant" } });
  up({ type: "text_delta", delta: "They show three waves." });
  finish("main", "They show three waves.");
  await until(() => p.text() === "I am looking at the slides. They show three waves.");
});

it("no credits left while he is still answered: one line, and his next message tries again", async () => {
  const id = await on();
  const p = await pipeline(id);
  reply("main", "m1", "One moment. ", false);
  await until(() => p.text().includes("One moment."));
  await p.words(2);
  await post(`/call/${id}/end`, { lost: true }, p.token);
  await until(() => left.length === 1);
  expect(left[0].at(-1)).toBe(true);
  const seen = async () => ((await (await fetch(`${base}/aloud/${id}/at?after=-1`)).json()) as any).broken;
  const was = await seen();
  finish("main", "One moment. ");
  reply("main", "m2", LONG);
  expect(await seen()).toBe(was + 1);
  expect(left).toHaveLength(1);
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

it("a dictation that broke off is one line in the chat, and the voice says nothing of it", async () => {
  const id = await on();
  const p = await pipeline(id);
  told = [];
  await post(`/aloud/${id}/missed`);
  expect(told).toEqual([expect.stringContaining("say it again")]);
  expect(p.text()).toBeFalsy();
});

/** His message: the engine cuts in, then its turn begins. */
const sends = (line: string, text: string) => (void (own.cutIn as any)("main", "send"), reply("main", line, text));
const heardOf = () => heard.flatMap((h) => h.cuts.map((c) => [c.after, c.text]));

it("he cuts in: silent, the turn over, what he heard is kept of it, and nothing more of it is said", async () => {
  for (const how of ["cut", "dictating"]) {
    const id = await on();
    const p = await pipeline(id);
    heard = [];
    reply("main", "m1", LONG, false);
    await until(() => p.text());
    await p.words(5);
    await post(`/aloud/${id}/${how}`, { on: true });
    await until(() => p.got.at(-1).interrupt);
    expect([running.size, heardOf()]).toEqual([0, [["m1", "The first sentence of this"]]]);
    expect(await seen(id)).toMatchObject([{ line: "m1", shown: ink("The first sentence of this"), cut: true }]);
    const n = p.got.length;
    ev("main", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " A late word. And one more." } });
    await p.cut();
    if (how === "dictating") await post(`/aloud/${id}/dictating`, { on: false });
    sends("m2", A1);
    await until(() => p.text(n) === A1);
    expect(heardOf()).toHaveLength(1);
    expect((await seen(id)).map((r) => r.line)).toEqual(["m1", "m2"]);
    await new Promise((r) => setTimeout(r, 1_600));
    expect((await seen(id)).map((r) => r.line)).toEqual(["m2"]);
  }
});

it("a place written into the reply is shown when the voice gets to the words after it, the right ones of two alike; what cannot be shown is told", async () => {
  const shown: unknown[] = [];
  (own as any).showPlace = async (_c: string, place: any) => (shown.push(place), place.page === 9 ? "no such page" : null);
  const p = await pipeline(await on());
  running.add("main");
  ev("main", { type: "vc_turn_start", clientId: "m1" });
  ev("main", { type: "message_start" });
  const w = (delta: string) => ev("main", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
  w("Stage two comes later. ");
  ev("main", { type: "vc_place", place: { path: "a.pdf", page: 2 } });
  w("Stage "), w("two comes now. ");
  ev("main", { type: "vc_place", place: { page: 9 } });
  w("The end.");
  ev("main", { type: "message_end", message: { role: "assistant", content: [] } });
  await until(() => p.text().endsWith("The end."));
  await p.words(4);
  expect(shown).toEqual([]);
  await p.words(5);
  expect(shown).toEqual([{ path: "a.pdf", page: 2 }]);
  await p.words(9);
  expect(shown).toEqual([{ path: "a.pdf", page: 2 }, { path: "a.pdf", page: 9 }]);
  await until(() => /"The end\.": no such page/.test(told.join()));
  running.delete("main");
});

it("he cuts in before words something is attached to: it is kept, done when they are said again, and gone when they are not", async () => {
  const p = await pipeline(await on());
  const did: string[] = [];
  const act = (at: string) => ({ at, run: async () => (did.push(at), { ok: true, text: "" }) });
  running.add("main");
  ev("main", { type: "vc_turn_start", clientId: "m1" });
  attachAt("main", [act("stage two"), act("stage three"), act("stage four")]);
  reply("main", "m1", "First of all. Then stage two. Then stage three. Then stage four.");
  await until(() => p.text().endsWith("four."));
  await p.words(2);
  told.length = 0;
  let n = p.got.length;
  sends("m2", "An answer. Then stage two again, and stage three.");
  expect(told.join()).toMatch(/Kept.*"stage two", "stage three", "stage four"/s);
  await until(() => p.text(n).endsWith("three."));
  await p.cut();
  await p.words(5);
  expect(did).toEqual(["stage two"]);
  n = p.got.length;
  sends("m3", "Now stage four, and stage three.");
  await until(() => p.text(n).endsWith("three."));
  await p.cut();
  await p.words(99);
  expect(did).toEqual(["stage two", "stage three"]);
  expect(told.join()).not.toMatch(/never said/);
});

it("a message sent while only the voice goes on: the rest is not said, its answer is next", async () => {
  const p = await pipeline(await on());
  reply("main", "m1", LONG);
  await until(() => p.text() === LONG);
  await p.words(10);
  const n = p.got.length;
  sends("m2", A1);
  await until(() => p.text(n) === A1);
  expect(p.got[n]).toMatchObject({ interrupt: true });
  expect(heardOf()).toEqual([["m1", LONG.split(" ").slice(0, 10).join(" ")]]);
});

it("a worker's report after he cut in is not said, and is passed on with his next message; after the answer it is said again", async () => {
  const id = await on();
  const p = await pipeline(id);
  reply("main", "m1", LONG, false);
  await until(() => p.text());
  await p.words(5);
  await post(`/aloud/${id}/cut`);
  await p.cut();
  const n = p.got.length;
  reply("main", null, "Your page is ready. ");
  await new Promise((r) => setTimeout(r, 30));
  expect(p.text(n)).toBe("");
  sends("m2", A1);
  await until(() => p.text(n) === A1);
  expect(heard.at(-1)).toEqual({ cuts: [], missed: "Your page is ready. " });
  reply("main", null, "The other one is ready too.");
  await until(() => p.text(n) === `${A1} The other one is ready too.`);
});

it("dictation that cut nothing and was not sent: a report is said again", async () => {
  const id = await on();
  const p = await pipeline(id);
  await post(`/aloud/${id}/dictating`, { on: true });
  await post(`/aloud/${id}/dictating`, { on: false });
  reply("main", null, A1);
  await until(() => p.text() === A1);
});

it("the voice is dead: he has the whole text on screen, and none of it goes", async () => {
  const id = await on();
  const p = await pipeline(id);
  reply("main", "m1", LONG);
  await until(() => p.text());
  p.drop();
  await new Promise((r) => setTimeout(r, 50));
  await post(`/aloud/${id}/cut`);
  expect([heardOf(), await seen(id)]).toEqual([[], []]);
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

it("a connection lost in the middle: the rest is to read, it does not begin again by itself, his next message is answered aloud", async () => {
  const id = await on();
  const p = await pipeline(id);
  reply("main", "m1", LONG, false);
  await p.words(14);
  await post(`/aloud/${id}/away`);
  finish("main", LONG); // written while the page loads
  expect(left).toEqual([["main", "The first sentence of this reply is a long one for a test. The", null, true]]);
  expect((await p.words(20)).status).toBe(401);
  expect((await p.end()).status).toBe(401);
  expect(await post("/aloud/start", { convId: "main", device: "laptop", resume: id })).toMatchObject({ status: 200, callId: id });
  const q = await pipeline(id);
  await new Promise((r) => setTimeout(r, 30));
  expect([q.text(), await seen(id)]).toEqual(["", []]);
  sends("m2", A1);
  await until(() => q.text() === A1);
});

it("off, or another chat, in the middle of a reply: nothing is cut, the agent knows where he stopped hearing", async () => {
  const p = await pipeline(await on("a"));
  reply("a", "m1", LONG);
  await until(() => p.text() === LONG);
  await p.words(5);
  await on("b");
  expect([left, heard]).toEqual([[["a", "The first sentence of this", null, false]], []]);
  // All of it heard: nothing to say.
  const q = await pipeline(await on("a"));
  reply("a", "m2", A1);
  await until(() => q.text() === A1);
  await q.words(A1.split(" ").length);
  await on("b");
  expect(left).toHaveLength(1);
});

it("one chat at a time: another takes it, a window that lost it is told so, moving stops the old one, off ends it", async () => {
  const id = await on("a");
  const p = await pipeline(id);
  reply("a", "m1", LONG);
  await post(`/aloud/${id}/move`, { convId: "b" });
  // Each chat's session is up before he asks there.
  expect(opened).toEqual(["main", "b"]);
  expect([[...taps.keys()], [...aloud.keys()]]).toEqual([["b"], ["b"]]);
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

/** What the page is told of the texts still being said. */
const seen = async (id: string, after = -1) => ((await (await fetch(`${base}/aloud/${id}/at?after=${after}`)).json()) as any).replies as { n: number; line: string | null; head: string; shown: number }[];
const ink = (t: string) => t.replace(/\s+/g, "").length;
/** `text` as far as the page may show it. */
const cut = (text: string, shown: number) => { let i = 0; for (let n = 0; i < text.length && n < shown; i++) if (/\S/.test(text[i]!)) n++; return text.slice(0, i); };

it("text in time with the voice: word by word, a table with the word before it, a formula as its words begin, all of it at the end", async () => {
  const id = await on();
  const p = await pipeline(id);
  const text = "**Two rivers** meet [near here](https://x.org/a) now:\n\n| a | b |\n|---|---|\n| now | then |\n\n1. The now [Nile](notes/nile.md) is $x^2$ long.\n\nThe end 🙂\n";
  reply("main", "L1", text);
  const at = async (n: number) => (await p.words(n), cut(text, (await seen(id))[0]!.shown));
  expect((await seen(id))[0]).toMatchObject({ line: "L1", shown: 0, head: text.replace(/\s+/g, "").slice(0, 80) });
  expect(await at(1)).toBe("**Two");
  expect(await at(2)).toBe("**Two rivers**");
  expect(await at(4)).toBe("**Two rivers** meet [near");
  expect(await at(5)).toBe("**Two rivers** meet [near here](https://x.org/a)");
  expect(await at(6)).toMatch(/\| now \| then \|$/);
  expect(await at(8)).toMatch(/1\. The now$/);
  expect(await at(9)).toMatch(/\[Nile\]\(notes\/nile\.md\)$/);
  expect(await at(11)).toMatch(/is \$x\^2\$$/);
  ev("main", { type: "vc_turn_end", status: "completed" });
  await p.words(99);
  expect(await seen(id)).toEqual([]);
});

it("three stacked: the first is in time, the others wait at nothing", async () => {
  const id = await on();
  const p = await pipeline(id);
  for (const l of ["A", "B", "C"]) reply("main", l, `${l} one two three.`);
  await p.words(2);
  expect((await seen(id)).map((r) => [r.line, r.shown])).toEqual([["A", 4], ["B", 0], ["C", 0]]);
});

it("the page is told as soon as a word is said; off: nothing is held", async () => {
  const id = await on();
  const p = await pipeline(id);
  reply("main", "A", "One two three.");
  const r = (await (await fetch(`${base}/aloud/${id}/at?after=-1`)).json()) as any;
  const next = fetch(`${base}/aloud/${id}/at?after=${r.v}`).then((x) => x.json()) as Promise<any>;
  await p.words(1);
  expect((await next).replies[0].shown).toBe(3);
  await post(`/aloud/${id}/end`);
  expect((await fetch(`${base}/aloud/${id}/at?after=0`)).status).toBe(404);
});

it("a file is said after what is written, in its own words; cut in on, he is told where; then on from there", async () => {
  const id = await on();
  const p = await pipeline(id);
  const lines = ["The sea rises twice a day.", "Then it falls.", "***", "The end."].map((text, i) => ({ text, page: i + 1 }));
  const at = async () => (await (await fetch(`${base}/aloud/${id}/at?after=-1`)).json()) as any;
  reply("main", "m1", "Here it is.");
  sayFile("main", "Book/tides.pdf", lines, []);
  await until(() => p.text() === "Here it is. The sea rises twice a day. Then it falls. The end.");
  await p.words(3);
  expect(await at()).toMatchObject({ file: null, more: true });
  await p.words(4);
  expect((await at()).file).toMatchObject({ path: "Book/tides.pdf", at: { page: 1, text: lines[0]!.text } });
  await p.words(11);
  expect((await at()).file).toMatchObject({ at: { page: 2 } });
  await post(`/aloud/${id}/cut`);
  expect(heard.at(-1)!.read).toEqual({ path: "Book/tides.pdf", heard: "The sea rises twice a day. Then it", next: "Then it falls." });
  expect(await at()).toMatchObject({ file: null, more: false });
  expect(() => sayFile("main", "Book/tides.pdf", lines, [])).toThrow(/cut in/);
  await p.cut();
  const n = p.got.length;
  reply("main", "m2", "Because of the moon.");
  sayFile("main", "Book/tides.pdf", lines.slice(1), []);
  await until(() => p.text(n) === "Because of the moon. Then it falls. The end.");
  await p.words(99);
  expect(await at()).toMatchObject({ file: null, more: false });
});

it("words that came as a thought, shorter: the agent is told what he heard of them, and a place names its file once", async () => {
  const id = await on();
  const p = await pipeline(id);
  running.add("main");
  ev("main", { type: "vc_turn_start", clientId: "m1" });
  const shows: unknown[] = [];
  const act = { refused: (_t: string, i: any) => (i.path ? null : "no path"), run: async (_t: string, i: unknown) => (shows.push(i), { ok: true, text: "" }) };
  const at = voiceNoun({ vault: "/v", conv: "main", act }).actions.at!;
  expect(await at.run({ path: "a.pdf", do: [{ at: "Stage two", page: 2 }, { at: "Stage three", tool: "Show", input: { page: 3 } }, { at: "never so", page: 4 }] })).toMatchObject({ ok: true });
  expect(() => at.run({ do: [{ at: "x", page: 3 }] })).toThrow(/no path/);
  const up = (e: object) => ev("main", { type: "message_update", assistantMessageEvent: e });
  ev("main", { type: "message_start" });
  up({ type: "thinking_start" }), up({ type: "thinking_delta", delta: "Two, then three, in short." }), up({ type: "thinking_end", content: "" });
  up({ type: "text_delta", delta: "Stage two is here. Stage three is there." });
  ev("main", { type: "message_end", message: { role: "assistant", content: [] } });
  await until(() => p.text().endsWith("is there."));
  await p.words(99);
  expect(shows).toEqual([{ path: "a.pdf", page: 2 }, { path: "a.pdf", page: 3 }]);
  running.delete("main");
  ev("main", { type: "vc_turn_end" });
  expect(told.join("\n")).toMatch(/"never so": what you wrote between calls was said to him in other, shorter words: "Two, then three, in short\."/);
});

it("what is attached to words is done when the voice gets there: in a file, in what is written later; never late", async () => {
  const id = await on();
  const p = await pipeline(id);
  const did: string[] = [];
  const act = (at: string, ok = true) => ({ at, run: async () => (did.push(at), { ok, text: "no such page" }) });
  running.add("main");
  ev("main", { type: "vc_turn_start", clientId: "m1" });
  attachAt("main", [act("**second** part"), act("words that never come")]);
  const lines = [{ text: "One two three." }, { text: "Four, five six." }];
  expect(() => sayFile("main", "a.md", lines, [act("seven")])).toThrow(/"seven"/);
  sayFile("main", "a.md", lines, [act("three. four", false)]);
  ev("main", { type: "message_start" });
  ev("main", { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Now the second part is here. " } });
  ev("main", { type: "message_end", message: { role: "assistant", content: [] } });
  await until(() => p.text().endsWith("part is here."));
  await p.words(2);
  expect(did).toEqual([]);
  await p.words(3);
  expect(did).toEqual(["three. four"]);
  await p.words(9);
  expect(did).toEqual(["three. four", "**second** part"]);
  running.delete("main");
  ev("main", { type: "vc_turn_end" });
  expect(told.join("\n")).toMatch(/"three\. four": no such page.*"words that never come": those words were never said/s);
  expect(did).toHaveLength(2);
});

it("the speech service is given what is soon heard, not a whole book: more as he hears it", async () => {
  const id = await on();
  const p = await pipeline(id);
  const lines = Array.from({ length: 40 }, (_, i) => ({ text: `This is sentence number ${i} of a book.` })); // 8 words each
  reply("main", "m1", "Here.");
  sayFile("main", "Book/long.html", lines, []);
  await until(() => p.text().includes("number 7 "));
  expect(p.text()).not.toContain("number 8 ");
  await p.words(17);
  await until(() => p.text().includes("number 9 "));
  expect(p.text()).not.toContain("number 10 ");
});

it("what the agent is told of a cut: the one place he had reached, as facts, with no order to go on or to stop", () => {
  const cut = [{ after: "m1", ink: 9, text: "Tides come from", whole: "Tides come from the moon." }];
  const [before, ...more] = heardText(cut, null, { path: "b.html", heard: "", next: "The sea." });
  expect(more).toEqual([]);
  expect(before).toMatch(/while you were read aloud\. The last words he heard: "Tides come from"\. Of b\.html he has not heard anything.*no longer in the chat/s);
  const [within] = heardText(cut, null, { path: "b.html", heard: "The sea. It", next: "It rose." });
  expect(within).toMatch(/while b\.html was said aloud to him\. The last words he heard: "The sea\. It"\..*"It rose\."/s);
  expect(before + within!).not.toMatch(/go on|do not|unless/i);
});
