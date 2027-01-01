// Speak out loud's switch (src/speakAloud.ts, SpeakSwitch): dim and still when off, bright when on, moving only while the
// voice is heard; a press skips the reply being said or, in silence, turns it off; dictating is told to the box; on again
// after a load. It never opens a microphone.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-speakaloud-");
const fake = installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
const sent: string[] = [];
fake.setHandler("vault_box_config", () => ({ box: "http://127.0.0.1:19349", vault: "School2" }));
fake.setHandler("box_get_json", () => ({ status: 200, body: "{}" }));
fake.setHandler("box_post_json", ({ url, body }) => {
  const path = new URL(url).pathname.replace("/api/v1/brain/aloud/", "");
  const b = typeof body === "string" ? JSON.parse(body) : (body ?? {});
  if (/^(start|a1\/)/.test(path)) sent.push(path + ("on" in b ? ` ${b.on}` : "") + (b.resume ? ` ${b.resume}` : ""));
  return { status: 200, body: JSON.stringify(path === "start" ? { callId: "a1" } : path === "a1/offer" ? { sdp: "x", type: "answer" } : { ok: true }) };
});

const G = globalThis as any;
G.React = React;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
G.window ??= G;
G.document = document;
(document as any).defaultView ??= lw;
for (const k of ["addEventListener", "removeEventListener"]) G.window[k] ??= () => {};
G.window.dispatchEvent ??= () => true;
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame ??= (t: any) => clearTimeout(t);
G.IS_REACT_ACT_ENVIRONMENT = false;
let loud = false;
let mics = 0;
Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => (mics++, new Promise(() => {})), enumerateDevices: async () => [] } });
G.MediaStream = class {};
G.Audio = class {
  volume = 1;
  srcObject: unknown = null;
  play = async () => {};
};
G.AudioContext = class {
  state = "running";
  resume = async () => {};
  close = async () => {};
  addEventListener() {}
  removeEventListener() {}
  createMediaStreamSource = () => ({ connect() {} });
  createAnalyser = () => ({ fftSize: 512, frequencyBinCount: 256, getFloatTimeDomainData: (b: Float32Array) => b.fill(loud ? 0.1 : 0), getByteFrequencyData: (b: Uint8Array) => b.fill(loud ? 200 : 0) });
};
G.RTCPeerConnection = class {
  connectionState = "new";
  iceGatheringState = "complete";
  localDescription = { sdp: "o", type: "offer" };
  directions: string[] = [];
  ontrack?: (e: unknown) => void;
  onconnectionstatechange?: () => void;
  addTransceiver = (_k: string, o: { direction: string }) => assert.equal(o.direction, "recvonly");
  createOffer = async () => ({});
  setLocalDescription = async () => {};
  setRemoteDescription = async () => {
    this.ontrack?.({ streams: [], track: {} });
    this.connectionState = "connected";
    this.onconnectionstatechange?.();
  };
  addEventListener() {}
  /** plays: false: the sound comes in, none of it is played. */
  static plays = true;
  private asked = 0;
  getStats = async () => new Map([["a", { type: "inbound-rtp", packetsReceived: ++this.asked * 50, jitterBufferDelay: 0, jitterBufferEmittedCount: (G.RTCPeerConnection as any).plays ? this.asked * 48000 : 0 }]]);
  close = () => void (this.connectionState = "closed");
};

const { useStore } = await import("../../src/store.ts");
const { SpeakSwitch } = await import("../../src/plugins/voice/Controls.tsx");
const { speakOffers } = await import("../../src/plugins/voice/offers.ts");
const S = await import("../../src/speakAloud.ts");
const until = async (what: string, f: () => boolean) => {
  for (let i = 0; i < 400; i++) {
    if (f()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`never: ${what}`);
};

test("the switch: on, moving only while heard; Stop cuts in and it stays on; a press while it speaks turns it off; the agent's action is the same press", async () => {
  useStore.setState({ vaultPath: vault, activeConversationId: "c1" });
  const el = document.createElement("div");
  document.body.appendChild(el);
  createRoot(el as any).render(createElement(SpeakSwitch, { convId: "c1", tile: "c1" }));
  await until("drawn", () => !!el.querySelector("button"));
  const look = () => {
    const b = el.querySelector("button")!;
    return `${b.getAttribute("aria-pressed")} ${b.getAttribute("data-live") ?? "still"}`;
  };
  assert.equal(look(), "false still");
  S.pressAloud("c1", "button");
  await until("connected", () => S.aloud().chat === "c1" && !S.aloud().connecting);
  await until("on, still", () => look() === "true still");
  loud = true;
  await until("moving", () => look() === "true 1");
  assert.equal(S.cutIn("c2", "stop"), false, "another chat's");
  assert.equal(S.isSaying("c1"), true);
  S.cutIn("c1", "stop");
  assert.equal(S.aloud().speaking, false);
  assert.equal(S.aloud().chat, "c1", "it stays on");
  await until("the box ends it", () => sent.includes("a1/cut"));
  await new Promise((r) => setTimeout(r, 1000)); // silent itself until the box has stopped
  await until("the next reply is heard", () => S.aloud().speaking);
  assert.equal(speakOffers().actions.speak.run({}).chat, null);
  assert.equal(S.aloud().speaking, false);
  await until("off", () => look() === "false still" && sent.includes("a1/end"));
  assert.equal(mics, 0);
});

test("a dictation that failed shows on the switch while it is on too: his words were not heard", async () => {
  const { flushSync } = await import("react-dom");
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el as any);
  flushSync(() => root.render(createElement(SpeakSwitch, { convId: "c1", tile: "c1" })));
  try {
    S.pressAloud("c1", "button");
    await until("on", () => el.querySelector("button")!.getAttribute("aria-pressed") === "true");
    assert.equal(el.querySelector("button")!.getAttribute("data-error"), null);
    useStore.setState({ voiceError: "Dictation stopped: no", voiceErrorAt: "composer:c1" });
    await until("shown", () => el.querySelector("button")!.getAttribute("data-error") === "1");
    assert.match(el.querySelector("button")!.getAttribute("title")!, /Dictation stopped: no/);
  } finally {
    useStore.setState({ voiceError: null });
    S.speakAloud("c1", false, "test");
    root.unmount();
  }
});

test("sound that comes in and is not played: connected anew once, then off with a word, never silent for good", async () => {
  (G.RTCPeerConnection as any).plays = false;
  const starts = () => sent.filter((x) => x.startsWith("start")).length, n = starts();
  try {
    S.pressAloud("c1", "button");
    for (let i = 0; i < 90 && starts() < n + 2; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(starts(), n + 2, "a new connection");
    for (let i = 0; i < 90 && S.aloud().chat; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(S.aloud().chat, null);
    assert.match(S.aloud().error!, /no sound/);
  } finally {
    (G.RTCPeerConnection as any).plays = true;
    S.speakAloud("c1", false, "test");
  }
});

test("on again after a load, where it was", async () => {
  const mem = new Map<string, string>();
  const was = G.localStorage;
  G.localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
  mem.set("vc.aloud", JSON.stringify({ chat: "c2", vault, id: "a1" }));
  sent.length = 0;
  S.resumeAloud();
  assert.equal(S.aloud().chat, "c2");
  await until("asked for the same speech", () => sent.includes("start a1"));
  await until("connected", () => !S.aloud().connecting);
  S.speakAloud("c2", false, "test");
  assert.equal(mem.has("vc.aloud"), false);
  G.localStorage = was;
});
