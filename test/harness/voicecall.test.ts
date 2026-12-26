// The laptop connector on fake Tauri HTTP and an inert BrainConversation: no media or vendor calls.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { BrainConversation } from "../../src/voiceBrainClient.ts";

const vault = makeTempVault("vc-voicecall-");
const fake = installFakeTauri(vault);
fake.setHandler("vault_box_config", () => ({ box: "http://127.0.0.1:19347", vault: "School2" }));
const gets: string[] = [];
const posts: string[] = [];
let ready = true;
// The voice IS the agent, so a start now reads the Claude sign-in first
// (src/claudeAuthLive.ts) — this box answers as a signed-in one unless a test
// says otherwise.
let signedIn = true;
fake.setHandler("box_get_json", ({ url }) => {
  gets.push(url);
  if (new URL(url).pathname === "/api/v1/health") {
    return { status: 200, body: JSON.stringify({ engine: { engines: { default: "claude", claude: { signedIn, version: "2.1.0" } } } }) };
  }
  return { status: 200, body: JSON.stringify({ engine: "new", pipeline: ready, error: ready ? null : "Voice port is occupied" }) };
});
fake.setHandler("box_post_json", ({ url }) => {
  posts.push(url);
  return { status: 200, body: '{"ok":true}' };
});
const { useStore } = await import("../../src/store.ts");
const voice = await import("../../src/voiceCall.ts");
const auth = await import("../../src/claudeAuthLive.ts");
/** The health answer is cached for 30 s: a test that changes it says so. */
const reread = () => auth.forgetClaudeHealth();
const realStart = BrainConversation.start;
let starts: any[] = [];
let ended = 0;
BrainConversation.start = async (o) => {
  starts.push(o);
  // Exercise the connector's only route with an inert response; never construct a real PC or media element.
  await o.post("/api/v1/brain/call", { convId: o.convId, device: o.device });
  o.onConnect?.();
  return { setMicMuted() {}, endSession: async () => { ended++; } } as unknown as BrainConversation;
};
after(async () => { await voice.endVoiceCall(); BrainConversation.start = realStart; await voice.voiceShipperForTests().flush(); });

test("persisted Classic is inert: the laptop starts only New, in Main whichever chat is open, keeping other preferences and mic OFF", async () => {
  localStorage.setItem("vault_chat_voice_engine", "classic");
  localStorage.setItem("vault_chat_microphone", "off");
  localStorage.setItem("unrelated", "keep");
  useStore.setState({ vaultPath: vault, activeConversationId: "project-original", voiceMode: true });
  await voice.startVoiceCall();
  assert.equal(starts.length, 1);
  assert.equal(starts[0].convId, "main", "never the open chat");
  assert.equal(starts[0].device, "laptop");
  const paths = gets.map((p) => new URL(p).pathname);
  assert.ok(paths.includes("/api/v1/brain/engine"), `the engine readiness was asked for: ${paths}`);
  assert.deepEqual([...new Set(paths)].sort(), ["/api/v1/brain/engine", "/api/v1/health"], "only the sign-in and the readiness are read");
  assert.ok(posts.some((p) => new URL(p).pathname === "/api/v1/brain/call"));
  assert.ok([...gets, ...posts].every((p) => !p.includes("/voice/session")));
  assert.equal(localStorage.getItem("vault_chat_voice_engine"), "classic", "no migration writes");
  assert.equal(localStorage.getItem("vault_chat_microphone"), "off");
  assert.equal(localStorage.getItem("unrelated"), "keep");
  await voice.endVoiceCall();
  assert.equal(ended, 1);
});

test("who sends his words: he does, in the chat's text box; the box does when the setting says so, or the chat is popped out", async () => {
  const { settingSignal } = await import("../../src/settings.ts");
  const deaf = async () => {
    starts.length = 0;
    useStore.setState({ vaultPath: vault, voiceMode: true });
    await voice.startVoiceCall();
    await voice.endVoiceCall();
    return starts[0].deaf;
  };
  assert.equal(await deaf(), true);
  useStore.setState({ popoutOpen: true });
  assert.equal(await deaf(), false);
  useStore.setState({ popoutOpen: false });
  settingSignal({ key: "voiceSend", value: "auto" });
  assert.equal(await deaf(), false);
  settingSignal({ key: "voiceSend", value: null });
});

test("unavailable New refuses before opening media; no Classic fallback or second connector", async () => {
  ready = false;
  starts = [];
  gets.length = posts.length = 0;
  useStore.setState({ voiceMode: true });
  await voice.startVoiceCall();
  assert.equal(starts.length, 0);
  assert.equal(posts.length, 0);
  assert.equal(useStore.getState().voiceMode, false);
  assert.equal(useStore.getState().voiceError, "Voice port is occupied");
  assert.deepEqual(gets.map((p) => new URL(p).pathname), ["/api/v1/brain/engine"], "the sign-in was already known: only the readiness is re-read");
});

test("signed out of Claude: nothing starts, no media, and the prompt is raised instead of a red error", async () => {
  ready = true;
  signedIn = false;
  reread();
  starts = [];
  gets.length = posts.length = 0;
  voice.toggleVoice("test");
  // toggleVoice may not know yet; startVoiceCall is what asks the box.
  await voice.startVoiceCall();
  assert.equal(starts.length, 0, "no call was opened");
  assert.equal(posts.length, 0, "nothing was posted to the box");
  assert.equal(useStore.getState().voiceMode, false);
  assert.equal(useStore.getState().voiceError, null, "a sign-in is not an error: the prompt says it, in words, with a button");
  assert.equal(auth.claudeSignedInNow(), false);
  // The readiness is read beside the sign-in (a start waits for the slower one, not both), and nothing else is.
  assert.deepEqual([...new Set(gets.map((p) => new URL(p).pathname))].sort(), ["/api/v1/brain/engine", "/api/v1/health"]);

  // Signed in again, the same tap starts a call.
  signedIn = true;
  reread();
  useStore.setState({ voiceMode: true });
  await voice.startVoiceCall();
  assert.equal(starts.length, 1, "the mic works again once the box reports the sign-in");
  await voice.endVoiceCall();
});

test("voice moves between chats: 'Move voice here' moves the live call on the box (same connection), or starts one there; the chat holds it", async () => {
  ready = true;
  signedIn = true;
  reread();
  starts = [];
  const moves: string[] = [];
  let moveOk = true;
  BrainConversation.start = async (o) => {
    starts.push(o);
    o.onConnect?.();
    return { setMicMuted() {}, endSession: async () => { ended++; }, move: async (c: string) => (moves.push(c), moveOk) } as unknown as BrainConversation;
  };
  useStore.setState({ vaultPath: vault, activeConversationId: "c-open", voiceMode: false, voiceConnecting: false });
  // No call: the dim bars in chat B start one there, not in the open chat.
  await voice.moveVoiceTo("c-b");
  await new Promise((r) => setTimeout(r, 50));
  for (let i = 0; i < 40 && !voice.isVoiceSessionActive(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(starts.length, 1);
  assert.equal(starts[0].convId, "c-b");
  assert.equal(useStore.getState().voiceChatId, "c-b");
  // Live: moving to A is the box's move on the same call, no new start.
  await voice.moveVoiceTo("c-a");
  assert.deepEqual(moves, ["c-a"]);
  assert.equal(starts.length, 1, "no new connection");
  assert.equal(useStore.getState().voiceChatId, "c-a");
  await voice.moveVoiceTo("c-a");
  assert.deepEqual(moves, ["c-a"], "already there: nothing");
  // A box that does not move it: the call ends and starts again on that chat.
  moveOk = false;
  const endedBefore = ended;
  await voice.moveVoiceTo("c-b");
  for (let i = 0; i < 40 && starts.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(ended, endedBefore + 1);
  assert.equal(starts[1].convId, "c-b");
  await voice.endVoiceCall();
  assert.equal(useStore.getState().voiceChatId, null, "no call: no chat holds voice");
});

test("one press rule: where voice is ends the call, anywhere else moves it; opening or closing a chat moves nothing; a press while connecting is kept", async () => {
  starts = [];
  const moves: string[] = [];
  let connect: () => void = () => {};
  let fail: (e: Error) => void = () => {};
  BrainConversation.start = async (o) => {
    starts.push(o);
    await new Promise<void>((r, no) => ((connect = r), (fail = no)));
    o.onConnect?.();
    return { setMicMuted() {}, endSession: async () => { ended++; }, move: async (c: string) => (moves.push(c), true) } as unknown as BrainConversation;
  };
  const at = () => useStore.getState().voiceChatId;
  const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
  const until = async (f: () => boolean) => { for (let i = 0; i < 80 && !f(); i++) await tick(); assert.ok(f()); };
  const connecting = (n: number) => until(() => starts.length === n);
  const live = async () => { connect(); await until(() => voice.isVoiceSessionActive()); await tick(); };
  useStore.setState({ vaultPath: vault, activeConversationId: "c-open", voiceMode: false, voiceConnecting: false, voiceError: null });

  voice.pressVoice("main", "test");
  await connecting(1);
  assert.equal(starts[0].convId, "main", "from the title bar: Main, not the open chat");
  await live();
  useStore.setState({ activeConversationId: "c-other" });
  assert.equal(at(), "main", "switching chats moves nothing");
  for (const to of ["c-a", "c-b", "main", "c-a"]) {
    voice.pressVoice(to, "test");
    await tick();
    assert.equal(at(), to);
  }
  assert.deepEqual(moves, ["c-a", "c-b", "main", "c-a"]);
  assert.equal(starts.length, 1, "one connection throughout");
  // Its tile closed (another chat open, voice's in none): voice stays, and the title bar still takes it.
  useStore.setState({ activeConversationId: "c-open" });
  assert.equal(at(), "c-a");
  // There and straight back, before the box answered: a move, not an end.
  voice.pressVoice("main", "test");
  voice.pressVoice("c-a", "test");
  await tick();
  assert.equal(at(), "c-a");
  assert.equal(moves.at(-1), "c-a");
  voice.pressVoice("c-a", "test");
  await until(() => !useStore.getState().voiceMode);
  assert.equal(voice.isVoiceSessionActive(), false, "pressed where it is: ended, from a chat");

  voice.pressVoice("main", "test");
  await connecting(2);
  await live();
  voice.pressVoice("main", "test");
  await until(() => !useStore.getState().voiceMode);

  // Connecting: the last press counts, once.
  moves.length = 0;
  voice.pressVoice("main", "test");
  await connecting(3);
  voice.pressVoice("c-a", "test");
  voice.pressVoice("c-b", "test");
  assert.equal(at(), "main", "still where it connects");
  await live();
  assert.deepEqual(moves, ["c-b"]);
  assert.equal(at(), "c-b");
  await voice.endVoiceCall();

  // Pressed where it is while it connects: cancelled, and the attempt never goes live or speaks up afterwards, even
  // with another call started since. The second press of a double press is not an end.
  moves.length = 0;
  for (const place of ["main", "c-a"]) {
    const n = starts.length;
    voice.pressVoice(place, "test");
    voice.pressVoice(place, "test");
    assert.equal(useStore.getState().voiceMode, true, "a double press starts one call");
    await connecting(n + 1);
    await tick(320);
    const first = connect;
    voice.pressVoice(place, "test");
    assert.equal(useStore.getState().voiceMode, false);
    assert.equal(useStore.getState().voiceConnecting, false);
    first();
    await tick(60);
    assert.equal(voice.isVoiceSessionActive(), false, "never live afterwards");
    assert.equal(useStore.getState().voiceListening, false);
    // Again, this time with a new call connecting when the old one answers or fails.
    voice.pressVoice(place, "test");
    await connecting(n + 2);
    await tick(320);
    const [old, oldFails] = [connect, fail];
    voice.toggleVoice("ctrl+d");
    voice.toggleVoice("ctrl+d");
    await connecting(n + 3);
    if (place === "main") old();
    else oldFails(new Error("late"));
    await tick(60);
    assert.equal(useStore.getState().voiceConnecting, true, "the new call still connects");
    assert.equal(useStore.getState().voiceError, null);
    await assert.rejects(starts[n + 1].post("/api/v1/brain/call", {}), /cancelled/);
    await live();
    assert.equal(at(), "main");
    await voice.endVoiceCall();
  }

  // A failed call forgets it.
  const n = starts.length;
  voice.pressVoice("main", "test");
  await connecting(n + 1);
  voice.pressVoice("c-a", "test");
  fail(new Error("no answer"));
  await until(() => !!useStore.getState().voiceError);
  voice.pressVoice("main", "test");
  await connecting(n + 2);
  await live();
  assert.deepEqual(moves, []);
  // Ctrl+D ends it from anywhere.
  voice.pressVoice("c-a", "test");
  voice.toggleVoice("ctrl+d");
  await until(() => !useStore.getState().voiceMode);
});

test("this laptop holds the sign-in: the call does not wait for the box's slow health", async () => {
  BrainConversation.start = async (o) => {
    starts.push(o);
    o.onConnect?.();
    return { setMicMuted() {}, endSession: async () => { ended++; } } as unknown as BrainConversation;
  };
  ready = true;
  reread();
  starts = [];
  BrainConversation.start = async (o) => {
    starts.push(o);
    o.onConnect?.();
    return { setMicMuted() {}, endSession: async () => {} } as unknown as BrainConversation;
  };
  gets.length = posts.length = 0;
  const keys = useStore.getState().serviceKeys;
  let answer = () => {};
  let slow = true;
  fake.setHandler("box_get_json", async ({ url }) => {
    gets.push(url);
    if (new URL(url).pathname === "/api/v1/health") {
      if (slow) await new Promise<void>((r) => (answer = r));
      return { status: 200, body: JSON.stringify({ engine: { engines: { default: "claude", claude: { signedIn: true, version: "2.1.0" } } } }) };
    }
    return { status: 200, body: JSON.stringify({ engine: "new", pipeline: true, error: null }) };
  });
  useStore.setState({ serviceKeys: { ...keys, claudeCode: "held-here" }, voiceMode: true });
  await voice.startVoiceCall();
  assert.equal(starts.length, 1, "started with the health still unanswered");
  for (let i = 0; i < 80 && !gets.some((u) => u.includes("/api/v1/health")); i++) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 25));
  answer();
  await voice.endVoiceCall();
  useStore.setState({ serviceKeys: keys });
});

test("a call ended while it connects says nothing about the next one", async () => {
  const connects: (() => void)[] = [];
  BrainConversation.start = async (o) => {
    await new Promise<void>((r) => connects.push(r));
    o.onConnect?.();
    return { setMicMuted() {}, endSession: async () => {} } as unknown as BrainConversation;
  };
  const until = async (f: () => boolean) => { for (let i = 0; i < 80 && !f(); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(f()); };
  useStore.setState({ voiceMode: false, voiceConnecting: false });
  voice.toggleVoice("test");
  await until(() => connects.length === 1);
  await voice.endVoiceCall();
  voice.toggleVoice("test");
  await until(() => connects.length === 2);
  connects[0]!();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(useStore.getState().voiceConnecting, true, "the new call is still connecting");
  assert.equal(voice.isVoiceSessionActive(), false);
  connects[1]!();
  await until(() => voice.isVoiceSessionActive());
  assert.equal(useStore.getState().voiceConnecting, false);
  await voice.endVoiceCall();
});

test("cancelled while it waits for a busy box, or reads the devices: no microphone, no call on the box, never live", async () => {
  const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
  const until = async (f: () => boolean) => { for (let i = 0; i < 80 && !f(); i++) await tick(); assert.ok(f()); };
  // BrainConversation.start is the only thing that opens the microphone.
  starts = [];
  BrainConversation.start = async (o) => {
    starts.push(o);
    o.onConnect?.();
    return { setMicMuted() {}, endSession: async () => {} } as unknown as BrainConversation;
  };
  let up = false;
  let asked = 0;
  fake.setHandler("box_get_json", ({ url }) => {
    if (new URL(url).pathname === "/api/v1/health") return { status: 200, body: JSON.stringify({ engine: { engines: { default: "claude", claude: { signedIn: true, version: "2.1.0" } } } }) };
    asked++;
    return { status: 200, body: JSON.stringify({ engine: "new", pipeline: up, error: null }) };
  });
  const idle = () => {
    assert.equal(starts.length, 0, "no microphone");
    assert.equal(posts.filter((p) => p.includes("/brain/call")).length, 0, "no call on the box");
    assert.equal(voice.isVoiceSessionActive(), false);
    const s = useStore.getState();
    assert.deepEqual([s.voiceMode, s.voiceConnecting, s.voiceListening, s.voiceChatId, s.voiceError], [false, false, false, null, null]);
  };
  for (const place of ["main", "c-a"]) {
    up = false;
    asked = posts.length = 0;
    useStore.setState({ voiceMode: false, voiceConnecting: false, voiceError: null });
    voice.pressVoice(place, "test");
    await until(() => asked >= 2);
    assert.equal(useStore.getState().voiceConnecting, true, "waiting shows as connecting");
    voice.pressVoice(place, "test");
    up = true;
    await tick(700); // past the wait's next look at the box
    idle();
  }
  const had = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  let list: ((d: unknown[]) => void) | null = null;
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { enumerateDevices: () => new Promise((r) => (list = r)) } });
  try {
    voice.pressVoice("main", "test");
    await until(() => !!list);
    await tick(320); // not a double press
    voice.pressVoice("main", "test");
    list!([]);
    await tick(60);
    idle();
  } finally {
    if (had) Object.defineProperty(navigator, "mediaDevices", had);
    else delete (navigator as any).mediaDevices;
  }
});

test("a move the box never answered keeps the call, back where it was, and says so", async () => {
  starts = [];
  const moves: string[] = [];
  BrainConversation.start = async (o) => {
    starts.push(o);
    o.onConnect?.();
    return { setMicMuted() {}, endSession: async () => { ended++; }, move: async (c: string) => { moves.push(c); throw new Error("no answer yet"); } } as unknown as BrainConversation;
  };
  useStore.setState({ voiceMode: true, voiceConnecting: false });
  await voice.startVoiceCall("main");
  const before = ended;
  await voice.moveVoiceTo("c-a");
  assert.equal(useStore.getState().voiceChatId, "main");
  assert.ok(useStore.getState().voiceNotice);
  assert.ok(voice.isVoiceSessionActive());
  assert.equal(ended, before, "not ended");
  assert.equal(starts.length, 1, "not restarted");
  assert.deepEqual(moves, ["c-a", "main"]);
  await voice.endVoiceCall();
});
