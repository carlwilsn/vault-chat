// The New voice's device client (src/voiceBrainClient.ts): a dropped connection is offered again on the same call
// before the call is given up, keyboard clatter is not his voice, a refused play() is asked again and said, and a
// barge-in the box never takes does not silence the rest of the reply.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BARGE_MS, BrainConversation, DUCK_GAIN, DUCK_MAX_MS, MOVE_HUSH_MAX_MS, NOTHING_MS, NOTHING_TRY_MS, PLAYOUT_EVERY_MS, RECONNECT_EVERY_MS, REPLAY_EVERY_MS, SPEECH_WINDOW, TICK_MS, voiced } from "../../src/voiceBrainClient.ts";
import { SHIPPED } from "../../src/voiceShip.ts";

/** Levels a tick at a time (25 ms): true = above SPEECH_RMS. Returns how many ticks counted as his voice. */
function voicedTicks(levels: boolean[]): number {
  let bits = 0;
  let n = 0;
  for (const l of levels) {
    const v = voiced(bits, l);
    bits = v.bits;
    if (v.voice) n++;
  }
  return n;
}

test("his voice counts within 250 ms; keyboard clatter never does", () => {
  // Speech: loud on nearly every tick (a dip between syllables).
  const speech = Array.from({ length: 40 }, (_, i) => i % 9 !== 4);
  assert.ok(voicedTicks(speech) >= 30);
  // Typing: each click is loud for 2 ticks of the 43 ms window, a click every 100–225 ms (10 keys a second at most).
  const typing: boolean[] = [];
  for (let k = 0; k < 120; k++) {
    typing.push(true, true);
    for (let g = 0; g < 2 + ((k * 5) % 6); g++) typing.push(false);
  }
  assert.equal(voicedTicks(typing), 0);
  assert.equal(SPEECH_WINDOW, 10);
});

class FakePC {
  connectionState = "new";
  iceGatheringState = "complete";
  localDescription: { sdp: string; type: string } | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: unknown = null;
  closed = false;
  addTrack() {}
  addTransceiver() {
    return { sender: { replaceTrack: async () => {} } };
  }
  addEventListener() {}
  async createOffer() {
    return { sdp: "offer", type: "offer" };
  }
  async setLocalDescription(d: { sdp: string; type: string }) {
    this.localDescription = d;
  }
  async setRemoteDescription() {}
  getSenders() {
    return [];
  }
  close() {
    this.closed = true;
    this.set("closed");
  }
  set(s: string) {
    this.connectionState = s;
    this.onconnectionstatechange?.();
  }
}

function fakes(now: { t: number }) {
  const pcs: FakePC[] = [];
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const analyser = () => ({ fftSize: 512, frequencyBinCount: 256, connect() {}, getFloatTimeDomainData(a: Float32Array) { a.fill(0); }, getByteFrequencyData() {} });
  const track = { kind: "audio", enabled: true, stop() {} };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const deps = {
    getUserMedia: async () => stream as unknown as MediaStream,
    peer: () => {
      const p = new FakePC();
      pcs.push(p);
      return p as unknown as RTCPeerConnection;
    },
    audioContext: () => ({ resume: async () => {}, close: async () => {}, createAnalyser: analyser, createMediaStreamSource: () => ({ connect() {} }) }) as unknown as AudioContext,
    audioElement: () => ({ play: async () => {}, volume: 1, srcObject: null }) as unknown as HTMLAudioElement,
    now: () => now.t,
  };
  const post = async (path: string, body: Record<string, unknown>) => {
    posts.push({ path, body });
    if (path === "/api/v1/brain/call") return { callId: "bc-1" };
    if (path === "/api/v1/brain/offer") return { sdp: "answer", type: "answer" };
    return { ok: true };
  };
  return { pcs, posts, deps, post };
}

test("a dropped connection is offered again on the same call; a second drop within a minute gives up", async () => {
  const now = { t: 1_000_000 };
  const f = fakes(now);
  const drops: string[] = [];
  let connects = 0;
  const c = await BrainConversation.start({ post: f.post, convId: "main", device: "laptop", deps: f.deps, onConnect: () => connects++, onDisconnect: (d) => drops.push(d.message ?? d.reason) });
  try {
    f.pcs[0]!.set("connected");
    assert.equal(connects, 1);
    // The tailnet blips: the connection fails.
    f.pcs[0]!.set("failed");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.pcs.length, 2, "a new connection");
    const offers = f.posts.filter((p) => p.path === "/api/v1/brain/offer");
    assert.equal(offers.length, 2);
    assert.equal(offers[1]!.body.callId, "bc-1", "the same call");
    assert.ok(f.pcs[0]!.closed);
    assert.deepEqual(drops, [], "not given up");
    f.pcs[1]!.set("connected");
    assert.equal(connects, 2);
    assert.equal(c.isEnded, false);
    // A second drop within the minute: given up, said once.
    now.t += RECONNECT_EVERY_MS - 1;
    f.pcs[1]!.set("failed");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.pcs.length, 2);
    assert.equal(drops.length, 1);
    assert.match(drops[0]!, /failed/);
    assert.equal(c.isEnded, true);
  } finally {
    await c.endSession();
  }
});

test("the mic and the box open side by side; connected is said once both are there", async () => {
  const f = fakes({ t: 1 });
  let open: () => void = () => {};
  const mic = new Promise<void>((r) => (open = r));
  let connects = 0;
  const starting = BrainConversation.start({ post: f.post, convId: "main", device: "laptop", deps: { ...f.deps, getUserMedia: async () => (await mic, f.deps.getUserMedia()) }, onConnect: () => connects++ });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(f.posts.map((p) => p.path), ["/api/v1/brain/call", "/api/v1/brain/offer"], "the box did not wait for the mic");
  f.pcs[0]!.set("connected");
  assert.equal(connects, 0, "not connected while he cannot be heard");
  open();
  const c = await starting;
  assert.equal(connects, 1);
  await c.endSession();
});

test("a call whose words are heard here is connected only once they are: his first word is not lost", async () => {
  const now = { t: 0 };
  const f = fakes(now);
  let connects = 0;
  let hears!: () => void;
  const post = async (path: string, body?: Record<string, unknown>) => {
    const r = await f.post(path, body as never);
    return path === "/api/v1/brain/call" ? { ...(r as object), hears: false } : r;
  };
  const starting = BrainConversation.start({ post: post as never, convId: "main", device: "laptop", deps: f.deps, deaf: true, onMic: () => new Promise<void>((r) => (hears = r)), onConnect: () => connects++ });
  await new Promise((r) => setTimeout(r, 30));
  f.pcs[0]!.set("connected");
  assert.equal(connects, 0);
  hears();
  const c = await starting;
  assert.equal(connects, 1);
  await c.endSession();
});

test("a refused mic ends the call the box already started", async () => {
  const f = fakes({ t: 1 });
  await assert.rejects(BrainConversation.start({ post: f.post, convId: "main", device: "laptop", deps: { ...f.deps, getUserMedia: async () => { await new Promise((r) => setTimeout(r, 20)); throw new Error("denied"); } } }), /denied/);
  assert.ok(f.posts.some((p) => p.path === "/api/v1/brain/call/bc-1/end"));
  assert.ok(f.pcs[0]!.closed);
});

/** A call whose reply track is playing (its analyser hears it) and whose mic level is `mic.level`. */
async function playingCall(o: { play: () => Promise<void>; paused: () => boolean; mic: { level: number }; reply?: { level: number }; post?: (path: string, body: Record<string, unknown>) => Promise<unknown> | null }) {
  const now = { t: 2_000_000 };
  const f = fakes(now);
  const logs: { ev: string; data: Record<string, unknown> }[] = [];
  let made = 0;
  const el = { volume: 1, srcObject: null as unknown, play: o.play, get paused() { return o.paused(); } };
  const deps = {
    ...f.deps,
    audioElement: () => el as unknown as HTMLAudioElement,
    audioContext: () => ({
      resume: async () => {}, close: async () => {}, createMediaStreamSource: () => ({ connect() {} }),
      // inAn, levelAn (his mic), then the reply's analyser (made on the track).
      createAnalyser: () => {
        const which = made++;
        return { fftSize: 512, frequencyBinCount: 256, connect() {}, getByteFrequencyData() {},
          getFloatTimeDomainData(a: Float32Array) { a.fill(which >= 2 ? (o.reply?.level ?? 0.2) : which === 1 ? o.mic.level : 0); } };
      },
    }) as unknown as AudioContext,
  };
  const c = await BrainConversation.start({ post: async (path, body) => (await o.post?.(path, body)) ?? f.post(path, body), convId: "main", device: "laptop", deps, log: (ev, data) => logs.push({ ev, data }) });
  f.pcs[0]!.set("connected");
  (f.pcs[0]!.ontrack as (ev: unknown) => void)({ streams: [{}], track: {} });
  return { c, now, logs, el, posts: f.posts, pc: f.pcs[0]! };
}

const ticks = (n = 4) => new Promise((r) => setTimeout(r, TICK_MS * n));

test("a reply the WebView refused to play is asked again while its audio arrives, and the refusal reaches the box", async () => {
  let refuse = true;
  let paused = true;
  let asked = 0;
  const p = await playingCall({
    play: async () => {
      asked++;
      if (refuse) throw new Error("play() failed because the user didn't interact with the document first.");
      paused = false;
    },
    paused: () => paused,
    mic: { level: 0 },
  });
  try {
    await ticks();
    // The track's own play(), and at most one more as its audio arrives paused (then once a second).
    const first = asked;
    assert.ok(first >= 1 && first <= 2, String(first));
    await ticks();
    assert.equal(asked, first, "not asked again within the second");
    const refusal = p.logs.find((l) => l.ev === "voice brain play");
    assert.match(String(refusal?.data.error), /interact/);
    assert.ok(SHIPPED.test("voice brain play") && SHIPPED.test("voice brain playback"), "shipped to the box");
    // The reply's audio keeps arriving with the element paused: play() again (once a second), and it plays.
    refuse = false;
    p.now.t += REPLAY_EVERY_MS;
    await ticks();
    assert.equal(asked, first + 1);
    assert.equal(paused, false);
    assert.ok(p.logs.some((l) => l.ev === "voice brain play" && l.data.ok === true));
  } finally {
    await p.c.endSession();
  }
  const stretch = p.logs.find((l) => l.ev === "voice brain playback");
  assert.ok(stretch, "the reply's playback is said when the call ends");
  assert.ok(Number(stretch!.data.pausedTicks) > 0);
});

test("the reply's delay to his ears is the last seconds', not the call's average, and its parts are said with the playback", async () => {
  const p = await playingCall({ play: async () => {}, paused: () => false, mic: { level: 0 } });
  // The receive buffer's running totals, as WebRTC counts them (seconds waited, samples played).
  const rtp = { type: "inbound-rtp", kind: "audio", jitterBufferDelay: 0.05 * 480_000, jitterBufferEmittedCount: 480_000 };
  (p.pc as unknown as { getStats: () => Promise<unknown> }).getStats = async () => new Map<string, unknown>([["a", { ...rtp }], ["b", { type: "candidate-pair", nominated: true, currentRoundTripTime: 0.02 }]]);
  const ms = () => (p.c as unknown as { playoutMs: number | null }).playoutMs;
  try {
    await ticks();
    assert.equal(ms(), 60, "50 ms of buffer and half of the 20 ms round trip");
    // Two seconds on a buffer grown to 250 ms: over the whole call that is 83 ms, which hid it.
    rtp.jitterBufferDelay += 0.25 * 96_000;
    rtp.jitterBufferEmittedCount += 96_000;
    p.now.t += PLAYOUT_EVERY_MS;
    await ticks();
    assert.equal(ms(), 260);
  } finally {
    await p.c.endSession();
  }
  const said = p.logs.find((l) => l.ev === "voice brain playback")!.data;
  assert.deepEqual([said.bufferMs, said.outputMs, said.rttMs], [250, 0, 20]);
});

test("a barge-in ducks the reply and tells the box; one the box never takes gives the sound back after DUCK_MAX_MS, for the rest of it", async () => {
  const mic = { level: 0.1 };
  const p = await playingCall({ play: async () => {}, paused: () => false, mic });
  try {
    await ticks();
    p.now.t += BARGE_MS;
    await ticks();
    assert.equal(p.el.volume, DUCK_GAIN, "ducked at once (-20 dB), not muted");
    const duck = p.posts.find((x) => /\/duck$/.test(x.path));
    assert.equal(duck?.body.on, true, "the box is told (it holds the playhead)");
    // The room (or the reply's echo) stays above the speech level: the old rule kept it silent to the end.
    p.now.t += DUCK_MAX_MS;
    await ticks();
    assert.equal(p.el.volume, 1, "sound back while the reply plays on");
    p.now.t += BARGE_MS * 3;
    await ticks();
    assert.equal(p.el.volume, 1, "and not silenced again during this reply");
  } finally {
    await p.c.endSession();
  }
  const stretch = p.logs.find((l) => l.ev === "voice brain playback");
  assert.equal(stretch?.data.capped, 1);
  assert.equal(stretch?.data.ducks, 1);
});

test("a move: a dropped or slow request is asked again and the call goes on; only a box without the call says no; no answer at all throws, the call alive", async () => {
  const f = fakes({ t: 1 });
  const ended: string[] = [];
  let answer: (n: number) => Promise<unknown> = async () => ({ ok: true });
  const moves: any[] = [];
  const post = async (path: string, body: Record<string, unknown>) => (path.endsWith("/move") ? (moves.push(body), answer(moves.length)) : f.post(path, body));
  const c = await BrainConversation.start({ post, convId: "main", device: "laptop", deps: f.deps, onDisconnect: (d) => ended.push(d.reason) });
  const fresh = () => void (moves.length = 0);

  answer = async (k) => { if (k === 1) throw new Error("connection reset"); return { ok: true }; };
  assert.equal(await c.move("c-a"), true, "a dropped request");
  assert.deepEqual(moves, [{ convId: "c-a", n: 1 }, { convId: "c-a", n: 1 }], "the same move, asked twice");

  fresh();
  answer = async (k) => (k === 1 ? new Promise(() => {}) : { ok: true });
  assert.equal(await c.move("c-b"), true, "a slow one");
  assert.deepEqual(moves.map((m) => m.n), [2, 2]);

  fresh();
  answer = async () => { throw Object.assign(new Error("no such call"), { status: 404 }); };
  assert.equal(await c.move("c-a"), false, "the box lost the call");
  assert.equal(moves.length, 1, "asked once");

  fresh();
  answer = async () => { throw new Error("connection refused"); };
  const old = c.move("c-a");
  await new Promise((r) => setTimeout(r, 50));
  answer = async () => ({ ok: true });
  assert.equal(await c.move("c-b"), true);
  assert.equal(await old, true, "a newer move has it");
  assert.equal(moves.at(-1).convId, "c-b", "the old one is not asked again");

  answer = async () => { throw new Error("connection refused"); };
  const t0 = Date.now();
  await assert.rejects(c.move("c-a"), /refused/);
  assert.ok(Date.now() - t0 < 8_000, "bounded");
  assert.deepEqual(ended, []);
  assert.equal(f.pcs[0]!.closed, false, "the call is alive");
  await c.endSession();
});

/** A live call in Main with a reply playing; the box answers a move when `answer` does. The clock is the test's. */
async function movingCall(reply = { level: 0.2 }) {
  const box = { answer: async (): Promise<unknown> => ({ ok: true }) };
  const mic = { level: 0 };
  const p = await playingCall({ play: async () => {}, paused: () => false, mic, reply, post: (path) => (path.endsWith("/move") ? box.answer() : null) as Promise<unknown> | null });
  await ticks();
  /** The clock goes on with the levels read all along. */
  const pass = async (ms: number) => {
    for (let t = 0; t < ms; t += 100) {
      p.now.t += 100;
      await ticks(2);
    }
  };
  return { ...p, box, mic, reply, pass, pressed: (to: string) => { const m = p.c.move(to); m.catch(() => {}); return m; } };
}

test("a move while nothing plays: the next reply sounds in full", async () => {
  const p = await movingCall({ level: 0 });
  try {
    await p.pass(1000);
    await p.pressed("c-a");
    // The soonest a new chat's reply has come is 1.4 s after his line.
    await p.pass(900);
    assert.equal(p.el.volume, 1);
    p.reply.level = 0.2;
    await p.pass(300);
    assert.equal(p.el.volume, 1);
    assert.equal(p.c.getMode(), "speaking");
  } finally {
    await p.c.endSession();
  }
});

test("a move in the middle of a reply: silent at the press, through what was already sent and its pauses; the new chat's reply is whole", async () => {
  const p = await movingCall();
  try {
    assert.equal(p.c.getMode(), "speaking");
    const done = p.pressed("c-a");
    assert.equal(p.el.volume, 0, "at the press, not at the box's answer");
    assert.equal(await done, true);
    await p.pass(1200);
    assert.equal(p.el.volume, 0, "the rest of the old reply, already here");
    assert.notEqual(p.c.getMode(), "speaking", "what he cannot hear is not shown as speaking");
    // A pause between its sentences, then more of it.
    p.reply.level = 0;
    await p.pass(500);
    p.reply.level = 0.2;
    await p.pass(400);
    assert.equal(p.el.volume, 0, "a pause is not its end");
    // He talks over the silence: nothing to duck, nothing for the box to hold.
    p.mic.level = 0.1;
    await p.pass(200);
    p.mic.level = 0;
    assert.equal(p.posts.some((x) => /\/duck$/.test(x.path)), false);
    p.reply.level = 0;
    await p.pass(900);
    assert.equal(p.el.volume, 1, "sound back before the new chat speaks");
    p.reply.level = 0.2;
    await p.pass(200);
    assert.equal(p.el.volume, 1);
    assert.equal(p.c.getMode(), "speaking");
  } finally {
    await p.c.endSession();
  }
});

test("a move over his own barge-in: silent, then the full volume, not the turned-down one; his volume is kept", async () => {
  const p = await movingCall();
  try {
    p.mic.level = 0.1;
    await p.pass(200);
    assert.equal(p.el.volume, DUCK_GAIN);
    await p.pressed("c-a");
    p.c.setVolume({ volume: 0.5 });
    assert.equal(p.el.volume, 0, "setting the volume does not bring the old reply back");
    p.mic.level = p.reply.level = 0;
    await p.pass(1000);
    assert.equal(p.el.volume, 0.5);
  } finally {
    await p.c.endSession();
  }
});

test("a move asked again stays silent; one that fails gives the sound back, and going back to that chat keeps it", async () => {
  const p = await movingCall();
  try {
    let asked = 0;
    p.box.answer = async () => { if (++asked === 1) throw new Error("connection reset"); return { ok: true }; };
    const done = p.pressed("c-a");
    await ticks(2);
    assert.equal(p.el.volume, 0);
    assert.equal(await done, true);
    assert.equal(asked, 2);
    assert.equal(p.el.volume, 0, "the old reply's rest");
    p.reply.level = 0;
    await p.pass(900);
    assert.equal(p.el.volume, 1);

    p.reply.level = 0.2;
    await p.pass(200);
    p.box.answer = async () => { throw new Error("connection refused"); };
    await assert.rejects(p.pressed("c-b"), /refused/);
    assert.equal(p.el.volume, 1, "the reply goes on where it was, heard");
    assert.equal(p.c.isEnded, false);
    // src/voiceCall.ts then tells the box to stay in the chat it was in: nothing to silence.
    p.box.answer = async () => ({ ok: true });
    const back = p.pressed("c-a");
    assert.equal(p.el.volume, 1);
    await back;
    await p.pass(300);
    assert.equal(p.el.volume, 1);
  } finally {
    await p.c.endSession();
  }
});

test("two quick moves, there and back too: silent from the first press until the old reply is over", async () => {
  for (const second of ["c-b", "main"]) {
    const p = await movingCall();
    try {
      const answers: (() => void)[] = [];
      p.box.answer = () => new Promise((r) => answers.push(() => r({ ok: true })));
      const one = p.pressed("c-a");
      const two = p.pressed(second);
      answers[0]!();
      assert.equal(await one, true);
      p.reply.level = 0;
      await p.pass(900);
      assert.equal(p.el.volume, 0, "the newest move is not answered yet");
      answers[1]!();
      assert.equal(await two, true);
      await p.pass(100);
      assert.equal(p.el.volume, 1, `sound back in ${second}`);
      p.reply.level = 0.2;
      await p.pass(200);
      assert.equal(p.el.volume, 1);
    } finally {
      await p.c.endSession();
    }
  }
});

test("a track that never goes quiet after a move: the sound is back anyway", async () => {
  const p = await movingCall();
  try {
    await p.pressed("c-a");
    await p.pass(MOVE_HUSH_MAX_MS - 300);
    assert.equal(p.el.volume, 0);
    await p.pass(500);
    assert.equal(p.el.volume, 1);
  } finally {
    await p.c.endSession();
  }
});

/** A call whose microphones give what `gives` says (0..1 peak), in the order they are opened. The clock runs 20 times as fast. */
async function micCall(gives: number[], o: { inputDeviceId?: string } = {}, room?: (id: string | undefined) => number) {
  const t0 = performance.now();
  const f = fakes({ t: 0 });
  const opened: { id: string | undefined; raw: boolean; stopped: boolean; gives: number }[] = [];
  const heard: number[] = [];
  const logs: { ev: string; [k: string]: unknown }[] = [];
  const dead: boolean[] = [];
  const getUserMedia = async (c: any) => {
    const m = { id: c.audio.deviceId?.exact, raw: c.audio.echoCancellation === false, stopped: false, gives: gives[opened.length] ?? gives.at(-1)! };
    opened.push(m);
    const track = { kind: "audio", enabled: true, muted: false, readyState: "live", label: "Array", getSettings: () => ({ deviceId: m.id, sampleRate: 48000 }), stop: () => (m.stopped = true) };
    return { m, getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  };
  const audioContext = () => ({
    state: "running", resume: async () => {}, close: async () => {},
    createAnalyser: () => {
      const an: any = { fftSize: 512, frequencyBinCount: 256, from: null, getByteFrequencyData() {} };
      an.getFloatTimeDomainData = (a: Float32Array) => a.fill(an.from && !an.from.stopped ? room?.(an.from.id) ?? an.from.gives : 0);
      return an;
    },
    createMediaStreamSource: (s: any) => ({ connect: (an: any) => (an.from = s.m), disconnect() {} }),
  }) as unknown as AudioContext;
  const c = await BrainConversation.start({
    ...o, post: f.post, convId: "main", device: "laptop", deaf: true,
    deps: { ...f.deps, getUserMedia, audioContext, now: () => (performance.now() - t0) * 20 },
    onMic: (s: any) => void heard.push(s.m.gives), onMicDead: (d) => dead.push(d), log: (ev, d) => logs.push({ ...d, ev }),
  });
  const until = async (what: string, fn: () => boolean) => {
    const end = Date.now() + 5000;
    while (!fn()) {
      if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { c, opened, heard, logs, dead, until, evs: () => logs.map((l) => l.ev).filter((e) => e.startsWith("voice mic")) };
}

test("a microphone that goes digitally silent is opened again, and his words come from the new one", async () => {
  const m = await micCall([0.002, 0.002], { inputDeviceId: "array" });
  await new Promise((r) => setTimeout(r, (NOTHING_MS / 20) * 2));
  assert.equal(m.opened.length, 1, "a quiet room is not a dead microphone");
  m.opened[0]!.gives = 0.0001; // what is left of the reply in it
  await m.until("opened again", () => m.logs.some((l) => l.ev === "voice mic reopened"));
  assert.deepEqual(m.opened.map((x) => x.id), ["array", "array"]);
  assert.equal(m.opened[0]!.stopped, true, "the old one let go first");
  assert.equal(m.heard.length, 2, "the transcriber got the new one");
  const said = m.logs.find((l) => l.ev === "voice mic silent")!;
  assert.deepEqual([said.muted, said.readyState, (said.settings as { sampleRate: number }).sampleRate], [false, "live", 48000]);
  assert.equal(m.logs.find((l) => l.ev === "voice mic reopened")!.heard, true);
  assert.deepEqual(m.dead, [], "never shown as failed");
  await m.c.endSession();
  assert.ok(m.opened.every((x) => x.stopped));
});

test("silent again when opened: the system's own microphone is tried, then it goes back to his, shows as failed, is tried on, and clears when heard", async () => {
  const m = await micCall([0, 0, 0, 0.01, 0, 0, 0], { inputDeviceId: "array" });
  await m.until("shown", () => m.dead.length === 1);
  await m.until("back on his", () => m.opened.length === 5);
  assert.deepEqual(m.opened.map((x) => [x.id, x.raw]), [["array", false], ["array", false], [undefined, false], ["array", true], ["array", false]]);
  assert.equal(m.logs.find((l) => l.ev === "voice mic raw")!.peak, Math.fround(0.01));
  assert.equal(m.opened[3]!.stopped, true);
  assert.deepEqual(m.dead, [true]);
  await m.until("tried on", () => m.logs.filter((l) => l.ev === "voice mic silent").length === 2);
  await m.until("that try over", () => m.opened.length === 8);
  m.opened[7]!.gives = 0.01;
  await m.until("clear", () => m.dead.length === 2);
  assert.deepEqual(m.dead, [true, false]);
  await m.c.endSession();
  assert.ok(m.opened.every((x) => x.stopped));
});

test("muted by him, or ended while it is opened again: nothing is opened, nothing stays open", async () => {
  const m = await micCall([0]);
  m.c.setMicMuted(true);
  await new Promise((r) => setTimeout(r, (NOTHING_MS / 20) * 2));
  assert.equal(m.opened.length, 1);
  m.c.setMicMuted(false);
  await m.until("opened again", () => m.opened.length === 2);
  await m.c.endSession();
  await new Promise((r) => setTimeout(r, NOTHING_TRY_MS / 4));
  assert.ok(m.opened.every((x) => x.stopped));
  assert.deepEqual(m.dead, []);
});

test("his microphone muted while the system's own is another, silent one: the call goes back to his, and hears it the moment it is unmuted", async () => {
  let his = 0;
  const m = await micCall([0], { inputDeviceId: "array" }, (id) => (id === "array" ? his : 0));
  await m.until("shown", () => m.dead.length === 1);
  await m.until("the raw look", () => m.evs().includes("voice mic raw"));
  await new Promise((r) => setTimeout(r, 50)); // the next try is 500 away
  assert.deepEqual(m.opened.filter((x) => !x.stopped).map((x) => x.id), ["array"], "back on his");
  const opens = m.opened.length;
  his = 0.01;
  await m.until("clear", () => m.dead.length === 2);
  assert.equal(m.opened.length, opens, "with nothing opened for it");
  assert.deepEqual(m.opened.filter((x) => !x.stopped).map((x) => x.id), ["array"]);
  await m.c.endSession();
  assert.ok(m.opened.every((x) => x.stopped));
});
