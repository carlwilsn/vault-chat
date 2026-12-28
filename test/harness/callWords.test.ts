// A voice call that sends when he does (src/dictation/call.ts): what he says goes into the text box of the chat voice is
// in, every word once and in the right chat, whatever happens to the transcriber, the screen and the reply meanwhile.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { withoutRepeat } from "../../src/dictation/hearing.ts";
import { onlyHums, overReply, withoutEcho, withoutNoise } from "../../src/dictation/heardWords.ts";

const vault = makeTempVault("vc-callwords-");
const fake = installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
fake.setHandler("vault_box_config", () => ({ box: "http://127.0.0.1:19348", vault: "School2" }));
/** What the cleaning answers, and how long it takes. */
let cleaning = { ms: 5, text: (heard: string) => heard as string | null };
fake.setHandler("box_post_json", async ({ url, body }: { url: string; body: string }) => {
  const path = new URL(url).pathname;
  if (path.endsWith("/dictation/listen")) return { status: 200, body: JSON.stringify({ url: "ws://scribe" }) };
  if (path.endsWith("/dictation/clean")) {
    const b = (typeof body === "string" ? JSON.parse(body) : body) as { before: string; heard: string };
    await new Promise((r) => setTimeout(r, cleaning.ms));
    const t = cleaning.text(b.heard);
    return t === null ? { status: 502, body: '{"error":"no"}' } : { status: 200, body: JSON.stringify({ text: `${b.before ? `${b.before} ` : ""}${t}` }) };
  }
  return { status: 200, body: '{"ok":true}' };
});
// (Not at once, and never what keeps this file running: a send makes the app ask for the chat again and again.)
fake.setHandler("box_get_json", () => new Promise((r) => setTimeout(() => r({ status: 200, body: "{}" }), 50).unref()));

const G = globalThis as any;
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.dispatchEvent ??= () => true;
/** The microphone's pieces go in here. */
let mic: (b: ArrayBuffer) => void = () => {};
let contexts = 0;
G.AudioContext = class {
  constructor() {
    contexts++;
  }
  audioWorklet = { addModule: async () => {} };
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  async close() {}
};
G.AudioWorkletNode = class {
  port = {
    set onmessage(f: (e: { data: ArrayBuffer }) => void) {
      mic = (b) => f({ data: b });
    },
  };
};
/** The transcriber: the test says what it heard; each end asked for is answered with what is `due`, after `answerMs`. */
class Scribe {
  static OPEN = 1;
  static all: Scribe[] = [];
  static due: string[] = [];
  static answerMs = 10;
  static mute = false;
  static refuse = 0;
  readyState = 0;
  bytes = 0;
  /** The sound that came, in order, and "end" for each end asked for. */
  samples: (number | "end")[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor() {
    Scribe.all.push(this);
    setTimeout(() => {
      if (Scribe.refuse > 0) return Scribe.refuse--, this.drop();
      this.readyState = 1;
      this.onopen?.();
    }, 1);
  }
  send(m: string) {
    const x = JSON.parse(m) as { commit?: boolean; audio_base_64: string };
    const b = atob(x.audio_base_64);
    this.bytes += b.length;
    if (x.commit) this.samples.push("end");
    else for (let i = 0; i < b.length; i += 2) this.samples.push(b.charCodeAt(i) + b.charCodeAt(i + 1) * 256);
    if (x.commit && !Scribe.mute) setTimeout(() => this.say("committed_transcript", Scribe.due.shift() ?? ""), Scribe.answerMs);
  }
  say(message_type: string, text: string) {
    if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify({ message_type, text }) });
  }
  close() {
    this.readyState = 3;
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}
G.WebSocket = Scribe;

const { useStore } = await import("../../src/store.ts");
const { parkedDrafts, startTiles } = await import("../../src/tiles.ts");
const { activeDraft, draftFor, onDraftEvent } = await import("../../src/plugins/composer/draft.ts");
const { hearCall, endCallWords, callTakesWords, callWordsFor } = await import("../../src/dictation/call.ts");
startTiles();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, fn: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await wait(5);
  }
}
const loud = () => new Int16Array(800).fill(4000).buffer;
const box = () => activeDraft.useDraft.getState().input;
const scribe = () => Scribe.all[Scribe.all.length - 1]!;
const partial = (t: string) => (mic(loud()), scribe().say("partial_transcript", t));
const sentence = (t: string) => (mic(loud()), scribe().say("committed_transcript", t));
let port: { soundedAt: number; said: string; level: number; silenced: string[]; talking: boolean[]; tape: { ev: string; text?: string }[] };
async function start(chat = "chat-a"): Promise<void> {
  await endCallWords();
  port = { soundedAt: -Infinity, said: "", level: 0, silenced: [], talking: [], tape: [] };
  Scribe.due = [];
  Scribe.mute = false;
  Scribe.answerMs = 10;
  cleaning = { ms: 5, text: (h) => h };
  useStore.setState({ vaultPath: vault, activeConversationId: chat, conversationsLoaded: true, voiceChatId: chat, voiceMode: true } as never);
  await wait(10);
  activeDraft.clearDraft();
  parkedDrafts.clear();
  hearCall({ getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream, {
    chat: () => useStore.getState().voiceChatId!,
    soundedAt: () => port.soundedAt,
    said: () => port.said,
    level: () => port.level,
    silence: (w) => {
      port.silenced.push(w);
      port.soundedAt = performance.now() - 5000;
    },
    talking: (on) => port.talking.push(on),
    sent: () => {},
    record: (ev, f) => port.tape.push({ ev, ...f }),
    log: () => {},
  });
  await until("the stream", () => scribe()?.readyState === 1 && callTakesWords(null));
}
/** As the composer sends: his words are finished, the text goes, the box is emptied. */
async function send(): Promise<string> {
  const r = await callWordsFor();
  assert.ok(typeof r !== "string", String(r));
  const text = box();
  activeDraft.setInput("");
  (r as { sent: (t: string | null) => void }).sent(text);
  return text;
}
beforeEach(() => start());
after(() => endCallWords());

test("his words come into the text box as he says them; the draft has each sentence once, and nothing is sent", async () => {
  partial("So the first");
  assert.equal(box(), "", "still being heard: not the draft's yet");
  partial("So the first thing is");
  sentence("So the first thing is the price.");
  await until("the sentence", () => box() === "So the first thing is the price.");
  sentence("And the second is time.");
  await until("both", () => box() === "So the first thing is the price. And the second is time.");
});

test("sent in the middle of a sentence: every word said before goes, what he says next waits for the next message", async () => {
  sentence("One two three.");
  partial("four fi");
  Scribe.due = ["Four five.", ""];
  const going = send();
  await until("the end asked for", () => Scribe.due.length === 0);
  await wait(15);
  partial("six");
  assert.equal(await going, "One two three. Four five.");
  sentence("Six seven.");
  await until("the next message", () => box() === "Six seven.");
  assert.deepEqual(port.tape.filter((e) => e.ev === "sent").map((e) => e.text), ["One two three. Four five."]);
});

test("sent while he talks on: the message is parted at the gap between two words, though the sound comes in bunches", async () => {
  // 50 ms pieces: each number is 10 ms at that level.
  const piece = (...l: number[]) => mic(Int16Array.from({ length: 800 }, (_, i) => l[Math.floor(i / 160)]!).buffer);
  const part = async (text: string, bunch: number[][]) => {
    piece(4000, 4000, 4000, 4000, 4000);
    scribe().samples = [];
    Scribe.due = [text, ""];
    const going = send();
    await wait(170);
    for (const l of bunch) piece(...(l as [number, number, number, number, number]));
    assert.equal(await going, text);
    const x = scribe().samples;
    return [x.lastIndexOf("end"), x] as const;
  };
  // The gap (40 ms) lies across two pieces.
  const [end, x] = await part("One two.", [[4001, 4001, 4001, 4001, 0], [0, 0, 0, 4002, 4002], [4002, 4002, 4002, 4002, 4002]]);
  const before = x.slice(0, end).filter((v) => v !== "end" && v !== 0);
  assert.equal(before.length, 4 * 160, "the word before the gap, whole");
  assert.equal(x.slice(end + 1).filter((v) => v === 4002).length, 7 * 160, "the next word, whole, after the end asked for");
  // No gap at all: at the quietest place of half a second.
  const loudOnes = Array.from({ length: 10 }, (_, i) => (i === 3 ? [5000, 900, 900, 900, 5000] : [5000, 5000, 5000, 5000, 5000]));
  const [end2, y] = await part("Three.", loudOnes);
  assert.equal(y.slice(0, end2).filter((v) => v === 5000).length, 16 * 160);
  assert.equal(y.slice(end2 + 1).filter((v) => v === 5000).length, 31 * 160);
});

test("the transcriber is lost in the middle of a sentence: the sound it had not answered for is heard again", async () => {
  sentence("Before the drop.");
  await until("it", () => box() === "Before the drop.");
  for (let i = 0; i < 20; i++) mic(loud());
  scribe().say("partial_transcript", "after the");
  const first = scribe();
  Scribe.refuse = 1;
  first.drop();
  mic(loud());
  await until("a new stream", () => scribe() !== first && scribe().readyState === 1);
  assert.ok(scribe().bytes >= 21 * 1600, `the ${scribe().bytes} bytes it gets again`);
  sentence("After the drop.");
  await until("both", () => box() === "Before the drop. After the drop.");
});

test("a transcriber that says nothing when he sends is asked again on a new stream; its answer goes with the message", async () => {
  partial("the last words");
  Scribe.mute = true;
  const was = scribe();
  const going = send();
  await until("a new stream", () => scribe() !== was, 5000);
  Scribe.mute = false;
  Scribe.due = ["The last words.", ""];
  assert.equal(await going, "The last words.");
});

test("a transcriber that answers 2.5 s late: the message waits for its last words, and each is in it once", async () => {
  partial("the last words are");
  Scribe.answerMs = 2500;
  Scribe.due = [];
  // What it has heard is what each new stream is given again.
  const answers = setInterval(() => (Scribe.due = Scribe.due.length ? Scribe.due : ["The last words are slow.", ""]), 5);
  const went = await send();
  clearInterval(answers);
  assert.equal(went, "The last words are slow.");
  await wait(100);
  assert.equal(box(), "");
});

test("late answers: a sentence a pause ended comes in after he sent; the message waits for his last words, the next has only its own", async () => {
  Scribe.mute = true; // answered by hand
  const hush = () => mic(new Int16Array(800).buffer);
  partial("One two.");
  hush();
  const going = send();
  await wait(200);
  scribe().say("committed_transcript", "One two.");
  scribe().say("committed_transcript", "Three.");
  await wait(20);
  scribe().say("committed_transcript", "");
  assert.equal(await going, "One two. Three.");
  // An empty answer still on its way is not the answer to what he says now.
  partial("four");
  scribe().say("committed_transcript", "");
  hush();
  const next = send();
  await wait(200);
  scribe().say("committed_transcript", "Four.");
  scribe().say("committed_transcript", "");
  assert.equal(await next, "Four.");
  await wait(50);
  assert.equal(box(), "");
});

test("a new stream that hears the end of the last sentence again adds only what is new", async () => {
  assert.equal(withoutRepeat("Walk you through it. The first part is", "the first part is the price"), "the price");
  assert.equal(withoutRepeat("That is the price.", "The price. is fine"), "is fine");
  assert.equal(withoutRepeat("I said yes.", "Yes, and no."), "Yes, and no.", "one word may be said twice");
  sentence("The whole thing. The first part is");
  await until("it", () => box() !== "");
  mic(loud());
  const was = scribe();
  was.drop();
  await until("a new stream", () => scribe() !== was && scribe().readyState === 1);
  partial("The first part");
  sentence("The first part is the price.");
  await until("the rest", () => box().endsWith("price."));
  assert.equal(box(), "The whole thing. The first part is the price.");
});

test("a slow or failed cleaning never holds or loses a word: at a send they go as heard", async () => {
  cleaning = { ms: 3000, text: () => "Late." };
  sentence("um the thing");
  const t = Date.now();
  const text = await send();
  assert.equal(text, "um the thing");
  assert.ok(Date.now() - t < 2200, `${Date.now() - t} ms`);
  cleaning = { ms: 5, text: () => null };
  sentence("uh not cleaned");
  await until("as heard", () => box() === "uh not cleaned");
});

test("what he types right after Enter, while his last words still come in, is the next message", async () => {
  const sent: string[] = [];
  const off = onDraftEvent({ sent: (m) => sent.push(m.text) });
  useStore.setState({ vaultPath: vault, boxChat: { on: true, reachable: true, reason: "" } } as any);
  cleaning = { ms: 400, text: () => "What is a prism?" };
  sentence("what is a prism");
  const first = activeDraft.sendDraft();
  await wait(20);
  // (As the box gives it: the end of what it shows.)
  const { dictatedIn } = await import("../../src/dictation/composerText.ts");
  for (const t of ["And ", "And in one", "And in one sentence, a rainbow?"]) {
    dictatedIn("", activeDraft.useDraft, activeDraft.setInputOnly).setShown(`what is a prism${t}`);
    await wait(10);
  }
  const second = activeDraft.sendDraft();
  assert.equal(await first, null);
  assert.equal(await second, null);
  off();
  assert.deepEqual(sent, ["What is a prism?", "And in one sentence, a rainbow?"]);
  assert.equal(box(), "");
});

test("typed text stays; words go after what he typed since, and an edit while he talks keeps both", async () => {
  activeDraft.setInput("Typed first.");
  sentence("Said next.");
  await until("after it", () => box() === "Typed first. Said next.");
  activeDraft.setInput(`${box()} Typed again.`);
  sentence("Said last.");
  await until("at the end", () => box() === "Typed first. Said next. Typed again. Said last.");
  partial("and more");
  activeDraft.setInput(box().replace("Typed first. ", ""));
  sentence("And more.");
  await until("both", () => box() === "Said next. Typed again. Said last. And more.");
});

test("voice moves to another chat: what he said stays in the box where he said it, the rest goes to the other", async () => {
  sentence("For the first chat.");
  partial("still the fir");
  Scribe.due = ["Still the first.", ""];
  useStore.setState({ voiceChatId: "chat-b" } as never);
  await until("the end asked for", () => Scribe.due.length === 0);
  await wait(15);
  sentence("For the second.");
  await until("the second's, kept (it is on no screen)", () => parkedDrafts.get("chat-b")?.input === "For the second.");
  assert.equal(box(), "For the first chat. Still the first.");
});

test("another chat is opened while he talks: his words stay with the chat voice is in, and are there when he is back", async () => {
  sentence("Said before.");
  partial("said dur");
  await until("the first", () => box() === "Said before.");
  useStore.setState({ activeConversationId: "chat-c" } as never);
  await until("the other chat's box", () => box() === "");
  sentence("Said during.");
  await until("kept", () => parkedDrafts.get("chat-a")?.input === "Said before. Said during.");
  assert.equal(box(), "", "nothing in the other chat");
  assert.equal(callTakesWords(null), false, "a send there sends nothing of it");
  useStore.setState({ activeConversationId: "chat-a" } as never);
  await until("back", () => box() === "Said before. Said during.");
  sentence("And after.");
  await until("on", () => box() === "Said before. Said during. And after.");
});

test("the chat's kept text comes back while he is in the middle of a sentence: his words stay after it", async () => {
  partial("Every nu");
  // The panel changes to the text kept for the chat (src/tiles.ts) once the words are already shown in it.
  activeDraft.useDraft.setState({ input: "What they do not have is time." });
  partial("Every nurse I");
  sentence("Every nurse I know.");
  await until("the sentence", () => box().includes("know."));
  assert.equal(box(), "What they do not have is time. Every nurse I know.");
});

test("over the reply: his words stop it once; a cough, an mm-hmm and a yeah do not, and stay out of the box", async () => {
  const talking = () => (port.soundedAt = performance.now());
  port.said = "The mitochondria is the powerhouse of the cell and it makes energy";
  for (const t of ["Mm-hmm.", "(coughs)", "Yeah.", "Okay, right."]) {
    talking();
    partial(t);
    sentence(t);
  }
  talking();
  partial("Adam");
  assert.deepEqual(port.silenced, []);
  sentence("");
  talking();
  partial("wait what");
  partial("wait what about plants");
  assert.deepEqual(port.silenced, ["words"]);
  sentence("Wait, what about plants?");
  await until("his words alone", () => box() === "Wait, what about plants?");
  assert.ok(port.talking.includes(true));
});

test("the voice's own words back through the microphone never stop it and never land in the box", async () => {
  port.said = "The mitochondria is the powerhouse of the cell and it makes energy";
  port.soundedAt = performance.now();
  for (const t of ["the mito", "The mitochondria is", "The mitochondria is the power house of the cell"]) partial(t);
  sentence("The mitochondria is the powerhouse of the cell.");
  await wait(30);
  assert.equal(box(), "");
  assert.deepEqual(port.silenced, []);
  // Its echo runs into his own words.
  port.soundedAt = performance.now();
  sentence("and it makes energy hold on what about plants");
  await until("his part", () => box() === "hold on what about plants");
  assert.deepEqual(port.silenced, ["words"]);
});

test("he answers with the voice's own last words: they are his", async () => {
  port.said = "Do you want the first one or the second one";
  port.soundedAt = performance.now() - 300;
  port.level = 0.12;
  partial("the second one");
  sentence("The second one.");
  await until("his answer", () => box() === "The second one.");
});

test("he deletes the grey words: they stay gone, what he says next is kept", async () => {
  partial("not this part");
  const { dictatedIn } = await import("../../src/dictation/composerText.ts");
  dictatedIn("", activeDraft.useDraft, activeDraft.setInputOnly).setShown("");
  partial("not this part but this");
  sentence("not this part but this one");
  await until("the rest", () => box() === "but this one");
});

test("the audio device fails in the middle of a call: the microphone is opened again, his words go on", async () => {
  sentence("before it failed");
  await until("the first words", () => box() === "before it failed");
  const had = contexts;
  const dead = mic;
  await until("the microphone opened again", () => contexts > had && mic !== dead, 6000);
  mic(new ArrayBuffer(960));
  sentence("and after it");
  await until("the rest", () => box() === "before it failed and after it");
});

test("the call ends in the middle of a sentence: its words are kept in the box", async () => {
  partial("almost do");
  Scribe.due = ["Almost done.", ""];
  await endCallWords();
  assert.equal(box(), "Almost done.");
});

test("which words are his: marks for noise, hums and echoes are not", () => {
  assert.equal(withoutNoise("(coughs) So [noise] the plan"), "So the plan");
  assert.equal(withoutNoise("Okay, so the reason- Mm-hmm ... if there's none"), "Okay, so the reason- if there's none");
  assert.ok(onlyHums("Mm-hmm."));
  assert.ok(!onlyHums("Him."));
  assert.equal(overReply("yeah okay"), "listening");
  assert.equal(overReply("Why?"), "talking");
  assert.equal(overReply("stop"), "talking");
  assert.equal(overReply("Adam."), "one");
  assert.equal(overReply("yeah but the second"), "talking");
  assert.equal(withoutEcho("what is the plan", "the mitochondria is the powerhouse", false), "what is the plan");
  assert.equal(withoutEcho("the powerhouse of the cell", "is the powerhouse of the cell and", true), "");
  assert.equal(draftFor(null), activeDraft);
});

test("the transcriber repeats a sentence it never ends: the reply is not held, and sending ends it (2026-12-28: 34 s of \"Yeah.\")", async () => {
  partial("Yeah.");
  assert.deepEqual(port.talking, [true], "he said it: nothing new is said over him");
  await wait(850); // the box may be told again
  for (let i = 0; i < 3; i++) scribe().say("partial_transcript", "Yeah.");
  mic(loud());
  scribe().say("partial_transcript", "Yeah.");
  assert.deepEqual(port.talking, [true], "the same words again are not him talking");
  assert.ok(port.tape.filter((e) => e.ev === "partial").length >= 5, "still in the call's record");
  Scribe.due = ["Yeah.", ""];
  assert.equal(await send(), "Yeah.");
  assert.equal(Scribe.due.length, 0, "the transcriber was asked to end it");
  assert.equal(port.talking.at(-1), false);
  await wait(30);
  assert.equal(box(), "", "nothing of it is left in the box");
});

test("sent with only quiet sound since the last sentence, one still open: it is ended, not said again after the send", async () => {
  scribe().say("committed_transcript", "Is this sent?");
  await until("it", () => box() === "Is this sent?");
  scribe().say("partial_transcript", "Yeah.");
  Scribe.due = ["Yeah.", ""];
  assert.equal(await send(), "Is this sent? Yeah.");
  assert.equal(Scribe.due.length, 0);
});

test("new words with nothing heard do not hold the reply; talking over it still stops it, a repeat of old words does not", async () => {
  scribe().say("partial_transcript", "But before that");
  assert.deepEqual(port.talking, [], "no sound at all");
  // The reply starts while the transcriber still repeats that.
  port.soundedAt = performance.now();
  scribe().say("partial_transcript", "But before that");
  assert.deepEqual(port.silenced, [], "not cut off by old words");
  partial("But before that I want");
  assert.deepEqual(port.silenced, ["words"], "new words of his cut it");
  assert.deepEqual(port.talking, [true]);
});
