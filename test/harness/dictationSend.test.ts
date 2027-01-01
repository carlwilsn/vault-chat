// Sending a message closes the microphone (src/plugins/composer/draft.ts sendDraft): at once, wherever the words were
// going, whatever the agent and the transcriber do meanwhile. The words said for that message are in it.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-dictationsend-");
const fake = installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
fake.setHandler("vault_box_config", () => ({ box: "http://127.0.0.1:19348", vault: "School2" }));
let cleanMs = 5;
fake.setHandler("box_post_json", async ({ url, body }: { url: string; body: string }) => {
  const path = new URL(url).pathname;
  if (path.endsWith("/dictation/listen")) return { status: 200, body: JSON.stringify({ url: "ws://scribe" }) };
  if (!path.endsWith("/dictation/clean")) return { status: 200, body: '{"ok":true}' };
  const b = (typeof body === "string" ? JSON.parse(body) : body) as { before: string; heard: string };
  await wait(cleanMs);
  return { status: 200, body: JSON.stringify({ text: `${b.before ? `${b.before} ` : ""}${b.heard}` }) };
});
// (The chat's feed waits on the box for as long as the test runs.)
fake.setHandler("box_get_json", () => new Promise(() => {}));

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const G = globalThis as any;
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.dispatchEvent ??= () => true;
G.AudioContext = class {
  audioWorklet = { addModule: async () => {} };
  createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
  async close() {}
};
G.AudioWorkletNode = class {
  port = {};
};
/** The microphones open now, and how long one takes to open. */
let openMs = 1;
const live = new Set<object>();
Object.defineProperty(navigator, "mediaDevices", {
  configurable: true,
  value: {
    getUserMedia: async () => {
      await wait(openMs);
      const track = { onended: null, stop: () => void live.delete(track) };
      live.add(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
  },
});
/** The transcriber: what it heard is `words`, said at the first end; `slowMs`: how long it takes to answer. */
let words = "";
let slowMs = 5;
G.WebSocket = class {
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor() {
    setTimeout(() => ((this.readyState = 1), this.onopen?.()), 1);
  }
  send(m: string) {
    if (!JSON.parse(m).commit) return;
    const text = words;
    words = "";
    setTimeout(() => this.readyState === 1 && this.onmessage?.({ data: JSON.stringify({ message_type: "committed_transcript", text }) }), slowMs);
  }
  close() {
    this.readyState = 3;
  }
};

const { useStore } = await import("../../src/store.ts");
const { registerPlace } = await import("../../src/dictation/target.ts");
const { dictatedIn } = await import("../../src/dictation/composerText.ts");
const { dictationState, startDictation, stopDictation } = await import("../../src/dictation/session.ts");
const { handsFree, setHandsFree, talkState } = await import("../../src/dictation/talk.ts");
const { activeDraft, draftFor, onDraftEvent } = await import("../../src/plugins/composer/draft.ts");

const sent: string[] = [];
onDraftEvent({ sent: (s) => sent.push(s.text) });
type At = { kind: "composer" | "note"; where: string | null };
let at: At = { kind: "composer", where: null };
registerPlace(() => {
  const d = draftFor(at.where);
  const open = at.kind === "composer" ? dictatedIn(at.where ?? "", d.useDraft, d.setInput).open : () => ({ grey() {}, put() {}, last: () => null, replaceLast() {}, edited: () => null, fixEdited: () => false, close() {} });
  return { ...at, open, type() {} } as never;
});
async function dictate(where: At, say: string): Promise<void> {
  at = where;
  words = say;
  startDictation();
  await wait(openMs < 50 ? 30 : 5);
}
const closed = () => live.size === 0 && !dictationState().on;

beforeEach(async () => {
  await stopDictation();
  useStore.setState({ vaultPath: vault, activeConversationId: "chat-a", conversationsLoaded: true, voiceMode: false, busy: false, boxChat: { on: true, reachable: true } } as never);
  for (const d of [activeDraft, draftFor("chat-b")]) d.clearDraft();
  sent.length = 0;
  words = "";
  cleanMs = slowMs = 5;
  openMs = 1;
});

for (const busy of [false, true])
  test(`what he says goes in the message he sends, and the microphone closes before it is written out${busy ? " (the agent at work)" : ""}`, async () => {
    useStore.setState({ busy } as never);
    await dictate({ kind: "composer", where: null }, "Hello there.");
    assert.equal(live.size, 1);
    cleanMs = 400;
    const go = activeDraft.sendDraft();
    await wait(200);
    assert.ok(closed(), "closed, the message still on its way");
    assert.deepEqual(sent, []);
    assert.equal(await go, null);
    assert.deepEqual(sent, ["Hello there."]);
  });

for (const where of [{ kind: "note", where: "a.md" }, { kind: "composer", where: "chat-b" }] as At[])
  test(`dictating into ${where.kind === "note" ? "a note" : "another chat"}, a message sent here closes the microphone too`, async () => {
    await dictate(where, "Elsewhere.");
    activeDraft.setInput("Typed.");
    assert.equal(await activeDraft.sendDraft(), null);
    await wait(200);
    assert.deepEqual(sent, ["Typed."]);
    assert.ok(closed());
  });

test("sent while the microphone is still opening: it does not open after that", async () => {
  openMs = 250;
  slowMs = 600;
  await dictate({ kind: "composer", where: null }, "");
  activeDraft.setInput("Typed.");
  const go = activeDraft.sendDraft();
  await wait(400);
  assert.equal(live.size, 0);
  await go;
});

test("talking again while the last message is on its way, and sent: closed again", async () => {
  cleanMs = 500;
  await dictate({ kind: "composer", where: null }, "One.");
  const go = activeDraft.sendDraft();
  await wait(250);
  await dictate({ kind: "composer", where: null }, "Two.");
  assert.equal(live.size, 1);
  void activeDraft.sendDraft();
  await wait(200);
  assert.ok(closed());
  await go;
});

test("hands-free, and sent: the words go with it, and hold to talk is off", async () => {
  at = { kind: "composer", where: null };
  words = "Hands-free words.";
  setHandsFree(true);
  await wait(30);
  assert.equal(handsFree(), true);
  const go = activeDraft.sendDraft();
  assert.deepEqual([talkState(), handsFree()], ["off", false], "at once");
  assert.equal(await go, null);
  assert.deepEqual(sent, ["Hands-free words."]);
  await wait(200);
  assert.ok(closed());
});
