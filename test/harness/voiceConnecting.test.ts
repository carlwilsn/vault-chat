// A voice call that is still connecting: the text box opens without crashing the voice part (every hook runs before
// its closed early return; React error #310 took app/voice down on Carl's laptop), and a mute asked for meanwhile
// (app/voice mute, the Mute button) is kept and applied the moment the call connects. While it connects the title bar's
// bars are hopping dots (no "Connecting…" text), and they grow back into bars when it goes live, fails or is ended.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { BrainConversation } from "../../src/voiceBrainClient.ts";

const vault = makeTempVault("vc-voiceconnecting-");
const fake = installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
fake.setHandler("vault_box_config", () => ({ box: "http://127.0.0.1:19348", vault: "School2" }));
fake.setHandler("box_get_json", ({ url }) => {
  if (new URL(url).pathname === "/api/v1/health") {
    return { status: 200, body: JSON.stringify({ engine: { engines: { default: "claude", claude: { signedIn: true, version: "2.1.0" } } } }) };
  }
  return { status: 200, body: JSON.stringify({ engine: "new", pipeline: true, error: null }) };
});
fake.setHandler("box_post_json", () => ({ status: 200, body: '{"ok":true}' }));

(globalThis as any).React = React;
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.dispatchEvent ??= () => true;
G.document = document;
(document as any).defaultView ??= lw;
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame ??= (t: any) => clearTimeout(t);
G.IS_REACT_ACT_ENVIRONMENT = false;
G.innerWidth ??= 1280;
G.innerHeight ??= 800;

const { useStore } = await import("../../src/store.ts");
const voice = await import("../../src/voiceCall.ts");
const { voiceOffers } = await import("../../src/plugins/voice/index.tsx");
const { VoiceCockpit, VoiceMicGroup, InlineVoiceWaves, dotPose, DOTS_LEAVE_MS } = await import("../../src/plugins/voice/Controls.tsx");
const { VoiceTextPanel } = await import("../../src/plugins/voice/TextPanel.tsx");

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, fn: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await tick();
  }
}

// The call connects only when the test lets it.
const realStart = BrainConversation.start;
let release: () => void = () => {};
let refuse: (e: Error) => void = () => {};
const micCalls: boolean[] = [];
BrainConversation.start = async (o) => {
  await new Promise<void>((r, no) => ((release = r), (refuse = no)));
  o.onConnect?.();
  return {
    setMicMuted: (m: boolean) => void micCalls.push(m),
    setVolume() {},
    getInputByteFrequencyData: () => new Uint8Array(64),
    getOutputByteFrequencyData: () => new Uint8Array(64),
    endSession: async () => {},
  } as unknown as BrainConversation;
};
after(async () => {
  await voice.endVoiceCall();
  BrainConversation.start = realStart;
  await voice.voiceShipperForTests().flush();
});

test("mute while connecting is kept and applied on connect; the text box opens during connect without a crash", async () => {
  useStore.setState({ vaultPath: vault, voiceMode: false, voiceMicMuted: false, voiceTextPanelOpen: false });
  const host = document.createElement("div") as unknown as HTMLElement;
  const errors: unknown[] = [];
  const root = createRoot(host, { onUncaughtError: (e) => void errors.push(e), onCaughtError: (e) => void errors.push(e) } as any);
  root.render(createElement(VoiceTextPanel));
  await tick();

  const offers = voiceOffers();
  voice.toggleVoice("test");
  assert.equal(voice.isVoiceCallPending(), true);
  await waitFor("the call to be connecting", () => useStore.getState().voiceConnecting);

  // Opened while connecting: the panel goes from closed (early return) to open; the hook count must not change.
  useStore.getState().setVoiceTextPanelOpen(true);
  await waitFor("the text box to draw", () => ((host as any).innerHTML as string).includes("Type to voice agent"));
  assert.deepEqual(errors, [], "no render error (React #310)");
  useStore.getState().setVoiceTextPanelOpen(false);
  await waitFor("the text box to close", () => !((host as any).innerHTML as string).includes("Type to voice agent"));
  assert.deepEqual(errors, []);

  // app/voice mute while connecting: no throw, the wish is stored.
  const r = await offers.actions.mute.run({ muted: true });
  assert.deepEqual(r, { muted: true });
  assert.equal(useStore.getState().voiceMicMuted, true);
  assert.deepEqual(micCalls, [], "nothing to mute yet");

  release();
  await waitFor("the call to connect", () => voice.isVoiceSessionActive());
  assert.deepEqual(micCalls, [true], "the stored mute reached the mic on connect");
  assert.equal(useStore.getState().voiceMicMuted, true);

  // Live: the same action unmutes as before.
  assert.deepEqual(await offers.actions.mute.run({ muted: false }), { muted: false });
  assert.deepEqual(micCalls, [true, false]);

  await voice.endVoiceCall();
  assert.equal(useStore.getState().voiceMicMuted, false);
  // No call at all: still refused.
  assert.throws(() => offers.actions.mute.run({ muted: true }), /no voice call is live/);
  root.unmount();
});

test("the dots: four in a row that hop one after another, then rest; still and dimmed with reduced motion", () => {
  assert.deepEqual([0, 1, 2, 3].map((i) => dotPose(0, i)), Array(4).fill({ s: 0.2, y: 0, a: 1 }));
  for (let i = 0; i < 4; i++) {
    assert.ok(Math.abs(dotPose(i * 150 + 230, i).y + 4) < 1e-9, `dot ${i} is 4 px up in the middle of its hop`);
    assert.deepEqual(dotPose(1900 + i * 150 + 230, i), dotPose(i * 150 + 230, i), "and again every 1.9 s");
    assert.equal(dotPose(1000, i).y, 0, "all rest between rounds");
  }
  assert.deepEqual(dotPose(230, 2, true), dotPose(900, 2, true));
  assert.deepEqual(dotPose(230, 2, true), { s: 1, y: 0, a: 0.45 });
});

test("the title bar's bars are dots while a call connects, and bars again when it goes live, is ended or fails", async () => {
  useStore.setState({ vaultPath: vault, voiceMode: false, voiceMicMuted: false, voiceError: null });
  const host = document.createElement("div") as any;
  const errors: unknown[] = [];
  const root = createRoot(host, { onUncaughtError: (e) => void errors.push(e), onCaughtError: (e) => void errors.push(e) } as any);
  root.render(createElement("div", null, createElement(VoiceCockpit), createElement(VoiceMicGroup), createElement("p", null, createElement(InlineVoiceWaves))));
  const mic = () => host.querySelector('[data-el="voice-mic"]');
  const moving = () => mic().querySelector('[data-el="voice-waves"]');
  const scales = () => [...moving().children].map((b: any) => Number(/scaleY\(([\d.]+)\)/.exec(b.getAttribute("style") ?? "")?.[1]));
  const said = () => [...host.querySelectorAll('[role="status"]')].map((e: any) => e.textContent).join("|");
  const connect = async () => {
    voice.toggleVoice("test");
    await waitFor("the dots", () => mic().getAttribute("data-connecting") === "1" && !!moving() && scales().every((s) => s === 0.2));
    assert.equal(mic().getAttribute("aria-busy"), "true");
    assert.match(mic().getAttribute("title"), /^Voice connecting/);
    assert.equal(said(), "Voice connecting|Voice connecting", "the title bar's and fullscreen chat's");
    assert.ok(!host.textContent.includes("Connecting…"));
    await waitFor("the handshake", () => useStore.getState().voiceConnecting);
    assert.equal(voiceOffers().state.call.read().connecting, true, "the agent reads it");
  };
  await waitFor("the still bars", () => !!mic() && !moving());

  await connect();
  release();
  await waitFor("the live bars", () => mic().getAttribute("data-live") === "1");
  assert.equal(said().includes("connecting"), false);
  assert.equal(mic().getAttribute("aria-busy"), null);
  await tick(DOTS_LEAVE_MS + 100);
  assert.deepEqual(scales(), [0.3, 0.7, 1, 0.6], "silent: the glyph's shape");
  await voice.endVoiceCall();
  await waitFor("the still bars after the call", () => !moving());

  await connect();
  await voice.endVoiceCall();
  await tick(60);
  assert.ok(moving(), "ended while connecting: the dots grow back first");
  assert.equal(mic().getAttribute("data-connecting"), null);
  await waitFor("the still bars after ending", () => !moving());
  release();
  await tick();

  await connect();
  refuse(new Error("no answer"));
  await waitFor("the failure", () => !!useStore.getState().voiceError);
  await waitFor("the still bars after the failure", () => !moving());
  assert.equal(mic().getAttribute("data-connecting"), null);
  assert.deepEqual(errors, []);
  root.unmount();
});
