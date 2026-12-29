// The end of a dictation (src/dictation/hearing.ts): everything said before the stop comes back, however the
// transcriber's answers fall.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hearing } from "../../src/dictation/hearing.ts";

type Msg = { message_type: string; text?: string };
/** A stand-in stream: `answer` gets each commit asked for (1, 2, …) and what sends a message back. */
function stream(answer: (n: number, say: (m: Msg) => void) => void) {
  let n = 0;
  return class {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (e: { data: string }) => void;
    constructor() {
      setTimeout(() => ((this.readyState = 1), this.onopen?.()), 1);
    }
    send(m: string) {
      const x = JSON.parse(m) as { commit?: boolean; audio_base_64: string };
      // As Scribe does: an end with under 0.3 s of new sound closes the session.
      if (x.commit) assert.ok(atob(x.audio_base_64).length >= 9600);
      if (x.commit) answer(++n, (x) => this.readyState === 1 && this.onmessage?.({ data: JSON.stringify(x) }));
    }
    close() {
      this.readyState = 3;
    }
  };
}
/** The browser's audio: ready `readyMs` after it is asked for; `mic.piece` is a piece of sound coming in. */
const mic: { piece?: (b: ArrayBuffer) => void } = {};
function audio(readyMs = 0) {
  const g = globalThis as Record<string, unknown>;
  g.AudioContext = class {
    audioWorklet = { addModule: () => new Promise<void>((r) => setTimeout(r, readyMs)) };
    createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
    async close() {}
  };
  g.AudioWorkletNode = class {
    port = {
      set onmessage(f: (e: { data: ArrayBuffer }) => void) {
        mic.piece = (data) => f({ data });
      },
    };
  };
}
async function hear(answer: Parameters<typeof stream>[0]): Promise<{ heard: string[]; failed: string[]; ms: number }> {
  const g = globalThis as Record<string, unknown>;
  const was = g.WebSocket;
  g.WebSocket = stream(answer);
  audio();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => new Promise(() => {}) } });
  try {
    const heard: string[] = [];
    const failed: string[] = [];
    const h = new Hearing(async () => "ws://x", { partial: () => {}, sentence: (t) => heard.push(t), failed: (w) => failed.push(w) });
    await new Promise((r) => setTimeout(r, 20));
    const t = Date.now();
    await h.finish();
    return { heard, failed, ms: Date.now() - t };
  } finally {
    g.WebSocket = was;
  }
}
const said = (text: string): Msg => ({ message_type: "committed_transcript", text });

test("stopped just after a pause: the sentence before the pause comes back first, the last words still count", async () => {
  const r = await hear((n, say) => {
    if (n === 1) setTimeout(() => say(said("And then send")), 10), setTimeout(() => say(said("it to the group.")), 60);
    if (n === 2) setTimeout(() => say(said("")), 80);
  });
  assert.deepEqual(r.heard, ["And then send", "it to the group."]);
  assert.deepEqual(r.failed, []);
});

test("two pauses still unanswered at the stop: their two answers are not taken for the last words", async () => {
  const r = await hear((n, say) => {
    if (n !== 1) return;
    for (const [at, text] of [[10, "Bring the slides."], [40, "And the budget."], [120, "Not the old one."], [160, ""]] as const) setTimeout(() => say(said(text)), at);
  });
  assert.deepEqual(r.heard, ["Bring the slides.", "And the budget.", "Not the old one."]);
  assert.deepEqual(r.failed, []);
  assert.ok(r.ms < 1000, "over at the answer with no words");
});

test("the answer with no words never comes: what was heard stands, and no failure is said", async () => {
  const r = await hear((n, say) => {
    if (n === 1) setTimeout(() => say(said("Bring the slides.")), 10), setTimeout(() => say(said("And the budget.")), 40);
  });
  assert.deepEqual(r.heard, ["Bring the slides.", "And the budget."]);
  assert.deepEqual(r.failed, []);
  assert.ok(r.ms < 2500);
});

test("a transcriber that is behind is waited for while it still answers", async () => {
  const r = await hear((n, say) => {
    if (n !== 1) return;
    for (const at of [600, 1200, 1800]) setTimeout(() => say({ message_type: "partial_transcript", text: "it to" }), at);
    setTimeout(() => (say(said("it to the group.")), say(said(""))), 2200);
  });
  assert.deepEqual(r.heard, ["it to the group."]);
});

test("stopped after a silence while its words so far are only the first few again: the end is asked for all the same", async () => {
  const r = await hear((n, say) => {
    if (n === 1) say({ message_type: "partial_transcript", text: "Help me see why 1 plus" }), setTimeout(() => say(said("Help me see why 1 plus 2 is 3.")), 100);
    if (n === 2) setTimeout(() => say(said("")), 140);
  });
  assert.deepEqual(r.heard, ["Help me see why 1 plus 2 is 3."]);
  assert.ok(r.ms < 400, `sent ${r.ms} ms after Enter`);
});

test("one that never answers is a failure he sees, not silence", async () => {
  const r = await hear(() => {});
  assert.equal(r.failed.length, 1);
  assert.ok(r.ms < 4000);
});

test("what hears the sound is made ready while the microphone opens, not after it: no word is lost in between", async () => {
  const g = globalThis as Record<string, unknown>;
  const was = g.WebSocket;
  g.WebSocket = stream((n, say) => n === 2 && say(said("")));
  audio(200);
  mic.piece = undefined;
  const track = { stop() {}, onended: null };
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: () => new Promise((r) => setTimeout(() => r({ getTracks: () => [track], getAudioTracks: () => [track] }), 300)) },
  });
  try {
    const h = new Hearing(async () => "ws://x", { partial: () => {}, sentence: () => {}, failed: () => {} });
    await h.hears;
    assert.ok(mic.piece, "it is listening");
    mic.piece!(new ArrayBuffer(1600));
    const { micMs, soundMs } = h.took;
    assert.ok(micMs! >= 290 && soundMs! >= micMs!, `${micMs} ${soundMs}`);
    assert.ok(soundMs! - micMs! < 150, `the sound came ${soundMs! - micMs!} ms after the microphone was open`);
    await h.finish();
  } finally {
    g.WebSocket = was;
  }
});

/** A dictation on a microphone that opens at once; `load`: how each load of what hears the sound goes. */
async function dictates(load: (n: number) => Promise<void>, ms: number): Promise<{ failed: string[]; loads: number; listens: boolean }> {
  const g = globalThis as Record<string, unknown>;
  const was = g.WebSocket;
  g.WebSocket = stream((_n, say) => say(said("")));
  audio();
  let loads = 0;
  const A = g.AudioContext as new () => object;
  g.AudioContext = class extends A {
    audioWorklet = { addModule: () => load(++loads) };
  };
  mic.piece = undefined;
  const track = { stop() {}, onended: null };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
  try {
    const failed: string[] = [];
    const h = new Hearing(async () => "ws://x", { partial: () => {}, sentence: () => {}, failed: (w) => failed.push(w) });
    await h.hears;
    const listens = !!mic.piece;
    await new Promise((r) => setTimeout(r, ms));
    await h.finish();
    return { failed, loads, listens };
  } finally {
    g.WebSocket = was;
  }
}
const broken = () => Promise.reject(new Error("Unable to load a worklet's module."));

test("what hears the sound does not load the first time: it is loaded again, and he is heard", async () => {
  const r = await dictates((n) => (n < 3 ? broken() : Promise.resolve()), 0);
  assert.deepEqual(r, { failed: [], loads: 3, listens: true });
});

test("it never loads: said once, and not as a microphone he has to allow", async () => {
  const r = await dictates(broken, 0);
  assert.equal(r.loads, 3);
  assert.deepEqual(r.failed, ["Dictation stopped: Unable to load a worklet's module.."]);
});

test("a microphone that opened and gave no sound at all is a failure he sees; a quick on and off is not", async () => {
  assert.match((await dictates(async () => {}, 1000)).failed.join(), /no sound came from it/);
  assert.deepEqual((await dictates(async () => {}, 100)).failed, []);
});
