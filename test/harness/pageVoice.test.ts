// A page that talks and follows its chat (src/liveBridge.ts vc.speak / vc.media / vc.chat, src/pageChat.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { liveScript, pageFilePath } from "../../src/liveBridge.ts";
import { chatFollower, replyOf, type PageChatEvent } from "../../src/pageChat.ts";

function pageWith(fetchJson: (path: string, init: any) => any) {
  const src = /<script data-vc-live-script>([\s\S]*?)<\/script>/.exec(liveScript())![1]!;
  let onMsg: ((e: any) => void) | null = null;
  const sent: any[] = [];
  const parent = { postMessage: (m: any) => sent.push(m) };
  const win: any = { innerWidth: 300, innerHeight: 200, document: { documentElement: { style: { setProperty() {} } } }, parent };
  vm.runInNewContext(src, { ...win, window: win, parent, setInterval: () => 1, clearInterval() {}, setTimeout, clearTimeout, addEventListener: (k: string, f: any) => k === "message" && (onMsg = f), Promise, Symbol, Headers: class {}, Response: class {}, Blob: class {}, TextEncoder, JSON, Error, atob, RegExp, URL: { createObjectURL: () => "blob:x" } });
  const vc = win.vc;
  vc.fetch = async (p: string, i: any = {}) => { const j = await fetchJson(p, i); return { ok: !j.error, status: j.error ? 403 : 200, json: async () => j }; };
  onMsg!({ source: parent, data: { "vc-live": 1, ev: "env", caps: [], services: [], refused: [], mode: "dark" } });
  const host = (m: any) => onMsg!({ source: parent, data: { "vc-live": 1, ...m } });
  return { vc, sent, host };
}
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("vc.speak: each text's audio is asked for at once, played by the host in call order; stop drops the rest", async () => {
  const asked: string[] = [];
  const { vc, sent, host } = pageWith((p, i) => { asked.push(JSON.parse(i.body).text); return { audio: "AAAA", mime: "audio/mpeg", words: [0, 300], ms: 200 }; });
  const a = vc.speak("One.");
  const b = vc.speak("Two.");
  const c = vc.speak("Three.");
  await tick();
  assert.deepEqual(asked, ["One.", "Two.", "Three."], "all three fetched at once");
  const plays = () => sent.filter((m) => m.op === "audio-play");
  assert.deepEqual(plays().map((m) => m.text), ["One."], "one at a time");
  host({ id: plays()[0].id, ev: "started", at: 123 });
  assert.deepEqual(plain(await a.started), { at: 123, words: [0, 300], ms: 200 });
  host({ id: plays()[0].id, ev: "ended", stopped: false });
  assert.deepEqual(plain(await a), { stopped: false });
  await tick();
  assert.deepEqual(plays().map((m) => m.text), ["One.", "Two."]);
  assert.equal(vc.speak.busy(), true);
  await vc.speak.stop();
  assert.deepEqual(plain(await b), { stopped: true });
  assert.deepEqual(plain(await c), { stopped: true });
  assert.ok(sent.some((m) => m.op === "audio-stop"), "the host stops the sound");
  assert.equal(vc.speak.busy(), false);
  await tick();
  assert.equal(plays().length, 2, "nothing after the stop");
});

test("vc.speak: the host's own stop (stopSpeaking) drops what the page had queued too", async () => {
  const { vc, sent, host } = pageWith(() => ({ audio: "AAAA", mime: "audio/mpeg" }));
  const a = vc.speak("One.");
  const b = vc.speak("Two.");
  await tick();
  host({ id: sent.find((m) => m.op === "audio-play").id, ev: "ended", stopped: true });
  assert.deepEqual(plain([await a, await b]), [{ stopped: true }, { stopped: true }]);
});

test("vc.chat.subscribe and vc.media go to the host; unsubscribe tells it", async () => {
  const { vc, sent, host } = pageWith(() => ({}));
  const heard: any[] = [];
  const off = vc.chat.subscribe((e: any) => heard.push(e));
  await tick();
  const sub = sent.find((m) => m.op === "chat-sub");
  host({ id: sub.id, ev: "chat", event: { type: "user", id: "u1", text: "hi" } });
  assert.deepEqual(heard, [{ type: "user", id: "u1", text: "hi" }]);
  off();
  assert.ok(sent.some((m) => m.op === "chat-unsub" && m.sub === sub.id));
  const url = vc.media("clip.mp3");
  await tick();
  const req = sent.find((m) => m.op === "media");
  assert.equal(req.ref, "clip.mp3");
  host({ id: req.id, ev: "media", buf: new ArrayBuffer(2), mime: "audio/mpeg" });
  assert.equal(await url, "blob:x");
  assert.equal(vc.media("clip.mp3"), url, "asked once");
});

test("a page's files: its folder and below, never out of it", () => {
  assert.equal(pageFilePath(".vault-chat/local/pages/a.html", "clip.mp3"), ".vault-chat/local/pages/clip.mp3");
  assert.equal(pageFilePath(".vault-chat/local/pages/a.html", "./img/x.png"), ".vault-chat/local/pages/img/x.png");
  assert.equal(pageFilePath("a.html", "x.png"), "x.png");
  for (const bad of ["../x.png", "/etc/passwd", "a//b.png", "https://x/y.png", "img/../../x.png", ""]) assert.equal(pageFilePath("p/a.html", bad), null, bad);
});

test("the chat follower: his new line, the reply as it streams (deltas), its end; a mid-reply start gets the reply so far", () => {
  const ev: PageChatEvent[] = [];
  const f = chatFollower((e) => ev.push(e));
  const u = (id: string, content: string) => ({ id, role: "user", content });
  const a = (id: string, content: string) => ({ id, role: "assistant", content });
  f.update({ messages: [u("1", "old"), a("2", "old answer")], live: "", running: false });
  assert.deepEqual(plain(ev), [{ type: "reply", text: "old answer", delta: "old answer", initial: true, ended: true }], "only the last reply, as over");
  ev.length = 0;
  f.update({ messages: [u("1", "old"), a("2", "old answer"), u("3", "teach me Adam")], live: "", running: true });
  f.update({ messages: [u("1", "old"), a("2", "old answer"), u("3", "teach me Adam")], live: "Adam keeps", running: true });
  f.update({ messages: [u("1", "old"), a("2", "old answer"), u("3", "teach me Adam")], live: "Adam keeps a running average.", running: true });
  // The streamed message becomes a message; a tool ran; more text streams.
  f.update({ messages: [u("1", "old"), a("2", "old answer"), u("3", "teach me Adam"), a("4", "Adam keeps a running average.")], live: "Then AdamW.", running: true });
  f.update({ messages: [u("1", "old"), a("2", "old answer"), u("3", "teach me Adam"), a("4", "Adam keeps a running average."), a("5", "Then AdamW.")], live: "", running: false });
  assert.deepEqual(ev, [
    { type: "user", id: "3", text: "teach me Adam" },
    { type: "reply", text: "Adam keeps", delta: "Adam keeps" },
    { type: "reply", text: "Adam keeps a running average.", delta: " a running average." },
    { type: "reply", text: "Adam keeps a running average.\n\nThen AdamW.", delta: "\n\nThen AdamW." },
    { type: "done", text: "Adam keeps a running average.\n\nThen AdamW." },
  ]);
  const mid: PageChatEvent[] = [];
  chatFollower((e) => mid.push(e)).update({ messages: [u("3", "teach me Adam")], live: "Adam keeps", running: true });
  assert.deepEqual(mid, [{ type: "reply", text: "Adam keeps", delta: "Adam keeps", initial: true }]);
  assert.equal(replyOf({ messages: [u("1", "q")], live: "", running: true }), "");
});

test("vc.speak.follow: the reply is said sentence by sentence as it streams; a block runs when the voice reaches it; his new line stops it", async () => {
  const asked: string[] = [];
  const { vc, sent, host } = pageWith((p, i) => { const b = JSON.parse(i.body); if (b.warm) return { ok: true }; asked.push(b.text); return { audio: "AAAA", mime: "audio/mpeg" }; });
  const got: string[] = [];
  vc.speak.follow({ onBlock: (b: any) => got.push(`block ${b.lang} ${b.body}`), onDone: () => got.push("done") });
  await tick();
  const sub = sent.find((m) => m.op === "chat-sub");
  const chat = (event: any) => host({ id: sub.id, ev: "chat", event });
  chat({ type: "reply", text: "Old reply.", delta: "Old reply.", initial: true });
  chat({ type: "user", id: "u1", text: "teach me" });
  let text = "";
  const more = async (d: string) => { text += d; chat({ type: "reply", text, delta: d }); await tick(); };
  await more("```stage\n{\"a\":1}\n```\nAdam");
  assert.deepEqual(asked, [], "nothing said before two words or a clause");
  await more(" keeps a running");
  await more(" average of the gradient, the momentum. And");
  await more(" a second one: v.\n\n```stage\n{\"b\":2}\n```\n");
  await more("Last.");
  chat({ type: "done", text });
  await tick();
  // The first two words at once (the voice starts on them), then sentence by sentence.
  assert.deepEqual(asked, ["Adam keeps", " a running average of the gradient, the momentum.", " And a second one: v.", "Last."]);
  assert.deepEqual(got, [], "no block before its sentence starts");
  const play = () => sent.filter((m) => m.op === "audio-play");
  const step = async () => { const p = play()[play().length - 1]; host({ id: p.id, ev: "started", at: 1 }); await tick(); host({ id: p.id, ev: "ended" }); await tick(); };
  await step();
  assert.deepEqual(got, ['block stage {"a":1}'], "the first block with the first sentence");
  await step(); await step();
  assert.deepEqual(got, ['block stage {"a":1}']);
  await step();
  assert.deepEqual(got, ['block stage {"a":1}', 'block stage {"b":2}', "done"]);
  // His new line: the voice stops, blocks not reached never run.
  chat({ type: "user", id: "u2", text: "wait" });
  await tick();
  chat({ type: "reply", text: "Because v is squared.\n```stage\n{\"c\":3}\n```\n", delta: "x" });
  await tick();
  chat({ type: "user", id: "u3", text: "stop" });
  await tick(700);
  assert.ok(!got.includes('block stage {"c":3}'));
  assert.ok(sent.filter((m) => m.op === "audio-stop").length >= 1);
});

test("the chat follower: his line sent while a reply streams waits in the queue; the old reply is not its answer", () => {
  const ev: PageChatEvent[] = [];
  const f = chatFollower((e) => ev.push(e));
  const u = (id: string, content: string) => ({ id, role: "user", content });
  const a = (id: string, content: string) => ({ id, role: "assistant", content });
  f.update({ messages: [u("1", "teach me")], live: "Adam keeps", running: true });
  // He sends: shown at once (his outgoing line), then held in the queue (not in the messages) while the old reply streams.
  f.update({ messages: [u("1", "teach me"), u("c2", "wait, why?")], live: "Adam keeps a", running: true });
  f.update({ messages: [u("1", "teach me")], live: "Adam keeps a running average", running: true });
  // The old turn is cut; his line is delivered and answered.
  f.update({ messages: [u("1", "teach me"), a("2", "Adam keeps a running average"), u("c2", "wait, why?")], live: "Because", running: true });
  assert.deepEqual(plain(ev), [
    { type: "reply", text: "Adam keeps", delta: "Adam keeps", initial: true },
    { type: "user", id: "c2", text: "wait, why?" },
    { type: "reply", text: "Because", delta: "Because" },
  ]);
});

test("the chat follower: his line queued as the old turn ends is answered by the new turn's text before the chat shows it delivered", () => {
  const ev: PageChatEvent[] = [];
  const f = chatFollower((e) => ev.push(e));
  const u = (id: string, content: string) => ({ id, role: "user", content });
  const a = (id: string, content: string) => ({ id, role: "assistant", content });
  const said = [u("1", "teach me"), a("2", "Adam keeps a running average.")];
  f.update({ messages: said, live: "", running: true });
  f.update({ messages: [...said, u("c2", "wait, why?")], live: "", running: true });
  // Queued (not in the messages) while the old turn ends; the new turn streams its answer.
  f.update({ messages: said, live: "", running: true });
  f.update({ messages: said, live: "Because v", running: true });
  f.update({ messages: [...said, u("c2", "wait, why?")], live: "Because v is squared.", running: true });
  assert.deepEqual(plain(ev).slice(1), [
    { type: "user", id: "c2", text: "wait, why?" },
    { type: "reply", text: "Because v", delta: "Because v" },
    { type: "reply", text: "Because v is squared.", delta: " is squared." },
  ]);
});

test("vc.speak.follow on a voice call: the call is the voice; each JSON block is drawn when the call's voice reaches it", async () => {
  const asked: string[] = [];
  const { vc, sent, host } = pageWith((p, i) => { const b = JSON.parse(i.body); if (!b.warm) asked.push(b.text); return { audio: "AAAA" }; });
  const got: string[] = [];
  vc.speak.follow({ onBlock: (b: any) => got.push(b.body) });
  await tick();
  const sub = sent.find((m) => m.op === "chat-sub");
  const chat = (event: any) => host({ id: sub.id, ev: "chat", event });
  chat({ type: "call", on: true });
  chat({ type: "user", id: "u1", text: "teach me" });
  const t = 'First.\n```stage\n{"a":1}\n```\nSecond.\n```stage\n{"b":2}\n```\nThird.';
  chat({ type: "reply", text: t, delta: t });
  chat({ type: "done", text: t });
  await tick(700);
  assert.deepEqual(asked, [], "the page says nothing: the call does");
  assert.deepEqual(got, [], "nothing drawn before the voice reaches it");
  chat({ type: "cue", k: 0 });
  assert.deepEqual(got, ['{"a":1}']);
  chat({ type: "cue", k: 1 });
  assert.deepEqual(got, ['{"a":1}', '{"b":2}']);
});

test("a board shown mid-reply on a call (at the voice's first block) draws what the voice reached, and says nothing", async () => {
  // The follower: the call, the reply so far, then the cue it is at.
  const ev: PageChatEvent[] = [];
  const u = (id: string, content: string) => ({ id, role: "user", content });
  chatFollower((e) => ev.push(e)).update({ messages: [u("1", "teach me")], live: 'First.\n```stage\n{"a":1}\n```\nSecond.', running: true, call: true, cue: { k: 0, at: 5 } });
  assert.deepEqual(ev.map((e) => e.type), ["call", "reply", "cue"]);
  // The turn is over but the call's voice still says the reply (it plays on long after the text is written): the same.
  const late: PageChatEvent[] = [];
  chatFollower((e) => late.push(e)).update({ messages: [u("1", "teach me"), { id: "2", role: "assistant", content: 'First.\n```stage\n{"a":1}\n```\n' }], live: "", running: false, call: true, saying: true, cue: { k: 0, at: 5 } });
  assert.deepEqual(plain(late).map((e: any) => [e.type, e.ended ?? false]), [["call", false], ["reply", false], ["cue", false]]);
  // The voice done with it: the reply is over, no cue replayed.
  const quiet: PageChatEvent[] = [];
  chatFollower((e) => quiet.push(e)).update({ messages: [u("1", "teach me")], live: "First.", running: false, call: true, cue: { k: 0, at: 5 } });
  assert.deepEqual(plain(quiet).map((e: any) => [e.type, e.ended ?? false]), [["call", false], ["reply", true]]);
  // The page: the reply from its start, the reached block drawn, nothing said.
  const asked: string[] = [];
  const { vc, sent, host } = pageWith((p, i) => { const b = JSON.parse(i.body); if (!b.warm) asked.push(b.text); return { audio: "AAAA" }; });
  const got: string[] = [];
  vc.speak.follow({ onBlock: (b: any) => got.push(b.body) });
  await tick();
  const sub = sent.find((m) => m.op === "chat-sub");
  const chat = (event: any) => host({ id: sub.id, ev: "chat", event });
  const t = 'First.\n```stage\n{"a":1}\n```\nSecond.\n```stage\n{"b":2}\n```\n';
  chat({ type: "call", on: true });
  chat({ type: "reply", text: t, delta: t, initial: true });
  chat({ type: "cue", k: 0 });
  assert.deepEqual(got, ['{"a":1}']);
  chat({ type: "cue", k: 1 });
  assert.deepEqual(got, ['{"a":1}', '{"b":2}']);
  await tick(700);
  assert.deepEqual(asked, []);
});

test("the chat follower reads what the agent said beside its tool calls, even folded under Thought", () => {
  const ev: PageChatEvent[] = [];
  const f = chatFollower((e) => ev.push(e));
  const u = (id: string, content: string) => ({ id, role: "user", content });
  f.update({ messages: [u("1", "old")], live: "", running: false });
  f.update({ messages: [u("1", "old"), u("2", "code it live")], live: "", running: true });
  f.update({ messages: [u("1", "old"), u("2", "code it live"), { id: "3", role: "assistant", content: "", thinking: "First the class.", said: true } as any, { id: "4", role: "assistant", content: "", thinking: "(reasoning)" } as any], live: "Now the step.", running: true });
  assert.deepEqual(plain(ev.filter((e) => e.type === "reply").map((e: any) => e.text)), ["First the class.\n\nNow the step."]);
});

test("vc.speak.follow: a page the running reply just put in the chat says that reply from its start, not the line that shows it", async () => {
  const asked: string[] = [];
  const { vc, sent, host } = pageWith((p, i) => { const b = JSON.parse(i.body); if (b.warm) return { ok: true }; asked.push(b.text); return { audio: "AAAA", mime: "audio/mpeg" }; });
  vc.speak.follow({});
  await tick();
  const sub = sent.find((m) => m.op === "chat-sub");
  const chat = (event: any) => host({ id: sub.id, ev: "chat", event });
  // What the host marks `mine`: the reply so far shows this page (src/liveBridge.ts chat-sub).
  chat({ type: "reply", text: "![](.vault-chat/local/pages/lesson.html)\nAdam and AdamW", delta: "", initial: true, mine: true });
  await tick();
  chat({ type: "reply", text: "![](.vault-chat/local/pages/lesson.html)\nAdam and AdamW differ in one line.", delta: " differ in one line." });
  chat({ type: "done", text: "![](.vault-chat/local/pages/lesson.html)\nAdam and AdamW differ in one line." });
  await tick();
  assert.deepEqual(asked, ["Adam and", " AdamW differ in one line."]);
});

test("vc.speak.follow: a page drawn anew (its reply's turn ended and the row was redrawn) goes on from the piece it was saying", async () => {
  const asked: { text: string; span?: number[] }[] = [];
  const { vc, sent, host } = pageWith((p, i) => { const b = JSON.parse(i.body); if (b.warm) return { ok: true }; asked.push({ text: b.text }); return { audio: "AAAA", mime: "audio/mpeg" }; });
  vc.speak.follow({});
  await tick();
  const sub = sent.find((m) => m.op === "chat-sub");
  const chat = (event: any) => host({ id: sub.id, ev: "chat", event });
  const text = "First one. Second one. Third one.";
  // The host knew the last frame of this page was saying "Second one." (it starts at 10).
  chat({ type: "reply", text, delta: text, initial: true, ended: true, resumeAt: 10 });
  await tick();
  assert.deepEqual(asked.map((a) => a.text), [" Second one.", " Third one."]);
  const plays = () => sent.filter((m) => m.op === "audio-play");
  await tick();
  assert.deepEqual(plain(plays()[0]?.span), [10, 22], "each piece tells the app where it is in the reply");
});
