// The microphone that is ready before the key (src/dictation/mic.ts): what he says right at the press reaches the
// transcriber though opening a microphone takes 1.8 s, and it is open only while he is in the window.
import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-mic-");
const fake = installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
fake.setHandler("vault_box_config", () => ({ box: "http://127.0.0.1:19348", vault: "Personal" }));
fake.setHandler("box_post_json", () => ({ status: 200, body: JSON.stringify({ url: "ws://scribe" }) }));

const G = globalThis as any;
// Time runs five times as fast here, for the code and the test alike.
const FAST = 5;
for (const k of ["setTimeout", "setInterval"]) {
  const real = G[k];
  G[k] = (fn: () => void, ms = 0, ...a: unknown[]) => real(fn, ms / FAST, ...a);
}
const realNow = performance.now.bind(performance);
performance.now = () => realNow() * FAST;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => boolean, ms = 6000) => {
  for (const t = performance.now(); !ok(); await wait(10)) assert.ok(performance.now() - t < ms, what);
};

// The page: a window that has the focus or not.
let focused = true;
class Doc extends EventTarget {
  hidden = false;
  hasFocus() {
    return focused;
  }
}
G.Document = Doc;
G.document = new Doc();
const win = new EventTarget();
G.window ??= G;
for (const k of ["addEventListener", "removeEventListener", "dispatchEvent"]) G.window[k] = (win as any)[k].bind(win);
const focus = (on: boolean) => ((focused = on), win.dispatchEvent(new Event(on ? "focus" : "blur")));

// The laptop's audio: a microphone that takes `openMs`, and a clock of 50 ms pieces, each filled with its number.
let openMs = 1800;
let label = "Default - Microphone Array (Intel)";
let refuse = false;
let hiss = true;
let tick = 0;
class Track {
  onended: (() => void) | null = null;
  live = true;
  stop() {
    this.live = false;
  }
}
let tracks: Track[] = [];
const live = () => tracks.filter((t) => t.live).length;
const devices = new EventTarget() as any;
devices.enumerateDevices = async () => [{ kind: "audioinput", deviceId: "default", groupId: "g", label }];
devices.getUserMedia = async () => {
  await wait(openMs);
  if (refuse) throw new Error("denied");
  const t = new Track();
  tracks.push(t);
  return { track: t, getTracks: () => [t], getAudioTracks: () => [t] };
};
Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: devices });
const nodes = new Set<any>();
G.AudioContext = class {
  audioWorklet = { addModule: async () => {} };
  createMediaStreamSource(s: any) {
    return { connect: (n: any) => (n.track = s.track), disconnect() {} };
  }
  async resume() {}
  async close() {}
};
G.AudioWorkletNode = class {
  track: Track | null = null;
  port: { onmessage?: (e: { data: ArrayBuffer }) => void } = {};
  constructor() {
    nodes.add(this);
  }
};
const clock = setInterval(() => {
  tick++;
  for (const n of nodes) if (n.track?.live) n.port.onmessage?.({ data: new Int16Array(800).fill(hiss ? tick + 100 : 0).buffer });
}, 50);
after(() => clearInterval(clock));

/** The transcriber: the pieces it got, by number. */
let sockets: { got: number[]; readyState: number }[] = [];
G.WebSocket = class {
  static OPEN = 1;
  readyState = 0;
  got: number[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor() {
    sockets.push(this);
    setTimeout(() => ((this.readyState = 1), this.onopen?.()), 30);
  }
  send(m: string) {
    const x = JSON.parse(m);
    if (x.commit) return void setTimeout(() => this.onmessage?.({ data: '{"message_type":"committed_transcript","text":""}' }), 5);
    const b = Buffer.from(x.audio_base_64, "base64");
    this.got.push(b.readInt16LE(0) - 100);
  }
  close() {
    this.readyState = 3;
  }
};

const { useStore } = await import("../../src/store.ts");
const { micState } = await import("../../src/dictation/mic.ts");
const { keepMicReady } = await import("../../src/dictation/session.ts");
const { Hearing } = await import("../../src/dictation/hearing.ts");
const failed: string[] = [];
const press = () => new Hearing(async () => "ws://scribe", { partial() {}, sentence() {}, failed: (w) => failed.push(w) });
const gapless = (got: number[]) => got.every((n, i) => !i || n === got[i - 1]! + 1);

let off = () => {};
beforeEach(() => {
  focused = true;
  openMs = 1800;
  label = "Default - Microphone Array (Intel)";
  refuse = false;
  hiss = true;
  tracks = [];
  sockets = [];
  failed.length = 0;
  nodes.clear();
  off = keepMicReady();
});
afterEach(() => {
  off();
  useStore.setState({ voiceMode: false, voiceConnecting: false } as any);
  assert.equal(live(), 0, "no microphone is left open");
});
const ready = () => until("it is ready", () => micState() === "ready");

test("the microphone takes 1.8 s to open: what he says at the key press is heard, and at most 400 ms from before it", async () => {
  await ready();
  await wait(500);
  assert.equal(sockets.length, 0, "nothing is sent before the key");
  const at = tick;
  const h = press();
  await h.hears;
  assert.ok(h.took.micMs! < 900 && h.took.soundMs! < 900, `${h.took.micMs} ${h.took.soundMs}`);
  await wait(400);
  await h.finish();
  const { got } = sockets[0]!;
  assert.ok(got.includes(at + 1), "the piece right after the press");
  assert.ok(gapless(got), `${got}`);
  assert.ok(got[0]! <= at && got[0]! > at - 9, `from ${got[0]}, pressed at ${at}`);
  assert.equal(micState(), "ready", "ready for the next one");
  assert.equal(tracks.length, 1);
});

test("stopped and started again at once, five times: each hears from its press on, no sound twice", async () => {
  await ready();
  const all: Promise<void>[] = [];
  for (let i = 0; i < 5; i++) {
    const h = press();
    await wait(220);
    all.push(h.finish());
    await wait(i % 2 ? 0 : 60);
  }
  await Promise.all(all);
  const got = sockets.flatMap((s) => s.got);
  assert.equal(new Set(got).size, got.length, `${got}`);
  assert.ok(gapless(got), `${got}`);
  assert.equal(tracks.length, 1, "one microphone for all");
  assert.deepEqual(failed, []);
});

test("he leaves the window: closed after 15 s, not at once; back in it, ready again; a dictation goes on meanwhile", async () => {
  await ready();
  focus(false);
  await wait(3000);
  assert.equal(live(), 1, "a glance elsewhere does not close it");
  focus(true);
  focus(false);
  const h = press();
  await wait(13_000);
  assert.equal(live(), 1);
  await wait(4000);
  assert.equal(live(), 1, "a dictation he tapped on goes on");
  await h.finish();
  await until("closed", () => live() === 0, 500);
  await wait(1500);
  assert.equal(tracks.length, 1, "not opened while he is elsewhere");
  focus(true);
  await ready();
});

test("the microphone goes away: ready again by itself, and he is told only when he was dictating", async () => {
  openMs = 50;
  await ready();
  tracks[0]!.live = false;
  tracks[0]!.onended!();
  assert.equal(micState(), "off");
  assert.deepEqual(failed, []);
  await until("opened again", () => micState() === "ready", 5000);
  press();
  tracks.at(-1)!.live = false;
  tracks.at(-1)!.onended!();
  assert.match(failed[0]!, /went away/);
});

test("the microphone is open but gives nothing: opened again; one that only comes up when he presses is opened fresh", async () => {
  openMs = 50;
  await ready();
  hiss = false;
  await until("opened again", () => tracks.length === 2, 6000);
  await wait(2500);
  const h = press();
  await h.hears;
  assert.equal(tracks.length, 3);
  assert.equal(live(), 1);
  h.close();
});

test("the system's microphone becomes another one: that one is opened; Bluetooth headphones' is not kept open", async () => {
  openMs = 50;
  await ready();
  label = "Default - Microphone (USB)";
  devices.dispatchEvent(new Event("devicechange"));
  await until("the new one", () => tracks.length === 2 && micState() === "ready", 3000);
  assert.equal(live(), 1);
  label = "Default - Headset (AirPods Pro) (Bluetooth)";
  devices.dispatchEvent(new Event("devicechange"));
  await until("closed", () => live() === 0, 3000);
  const h = press();
  await h.hears;
  await wait(300);
  assert.equal(live(), 1, "a dictation still opens it");
  await h.finish();
  assert.equal(live(), 0);
});

test("a call takes the microphone: this one is closed before the call opens its own, ready again after", async () => {
  openMs = 50;
  await ready();
  useStore.setState({ voiceMode: true } as any);
  assert.equal(live(), 0, "closed at once");
  await wait(1500);
  assert.equal(tracks.length, 1);
  useStore.setState({ voiceMode: false } as any);
  await ready();
});

test("a call starts while the microphone is still opening: it does not stay open", async () => {
  openMs = 600;
  await wait(1700);
  useStore.setState({ voiceMode: true } as any);
  await wait(900);
  assert.equal(live(), 0);
  assert.equal(micState(), "off");
});

test("no microphone was ever allowed: nothing is asked for before he dictates", async () => {
  label = "";
  await wait(3000);
  assert.equal(tracks.length, 0);
});

test("pressed while it is still opening: that opening is used, not a second one", async () => {
  openMs = 800;
  await wait(1700);
  const h = press();
  await h.hears;
  assert.equal(tracks.length, 1);
  assert.ok(h.took.micMs! < 800);
  await h.finish();
});

test("it is refused: he is told when he dictates, and it is not asked for again and again", async () => {
  openMs = 10;
  refuse = true;
  let asked = 0;
  const gum = devices.getUserMedia;
  devices.getUserMedia = () => (asked++, gum());
  try {
    await wait(6000);
    assert.ok(asked >= 1 && asked <= 3, `${asked}`);
    assert.deepEqual(failed, []);
    await press().hears;
    assert.match(failed[0]!, /Microphone access denied/);
  } finally {
    devices.getUserMedia = gum;
  }
});
