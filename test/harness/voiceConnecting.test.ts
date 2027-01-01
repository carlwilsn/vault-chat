// A voice call that is still connecting: the text box opens without crashing the voice part (every hook runs before
// its closed early return; React error #310 took app/voice down on Carl's laptop), and a mute asked for meanwhile
// (app/voice mute, the Mute button) is kept and applied the moment the call connects. While it connects the title bar's
// bars are hopping dots (no "Connecting…" text), and they grow back into bars when it goes live, fails or is ended.
// Each place (the title bar's, each chat's) has its own bars; only the one voice is in moves.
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
const { VoiceCockpit, VoiceMicGroup, InlineVoiceWaves, ChatVoice, barsGeometry, bandLevels, livePose, hopAt, riseTo, DOTS_LEAVE_MS } = await import("../../src/plugins/voice/Controls.tsx");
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
    move: async () => true,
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

test("the bars on whole screen pixels: at every display scale a dot is as high as wide, and all sit on whole pixels", () => {
  for (const dpr of [1, 1.1, 1.25, 1.5, 1.75, 2, 2.5]) {
    const g = barsGeometry(dpr);
    const px = (n: number) => Math.abs(n * dpr - Math.round(n * dpr)) < 1e-6;
    assert.ok(px(g.w) && px(g.h) && px(g.w + g.gap) && px(g.hop), `whole at ${dpr}`);
    assert.ok(Math.abs(g.dot * g.h - g.w) < 1e-9, `round at ${dpr}`);
    assert.ok(px((g.h - g.w) / 2), `a dot's edges at ${dpr}`);
    for (const r of g.rest) assert.ok(px((g.h - r.s * g.h) / 2 + r.y), `a resting bar's edges at ${dpr}`);
  }
});

test("the hops, one dot after another; live and quiet the bars breathe, and a voice moves every one of them", () => {
  for (let i = 0; i < 4; i++) {
    assert.ok(hopAt(i * 150 + 230, i) > 0.999);
    assert.ok(Math.abs(hopAt(1900 + i * 150 + 100, i) - hopAt(i * 150 + 100, i)) < 1e-9);
    assert.equal(hopAt(1000, i), 0, "all rest between rounds");
  }
  const g = barsGeometry(1.25);
  const range = (f: (t: number) => number) => {
    const v = Array.from({ length: 48 }, (_, k) => f(k * 50));
    return (Math.max(...v) - Math.min(...v)) * g.h * 1.25;
  };
  const quiet = [0, 1, 2, 3].map((i) => range((t) => livePose(g, i, t, 1, 0, 0).s));
  assert.ok(quiet[2]! > 3 && Math.max(...quiet) < 4, `calm, and seen: ${quiet}`);
  for (let i = 0; i < 4; i++) assert.ok(livePose(g, i, 0, 1, 1, 1).s - livePose(g, i, 0, 1, 1, 0).s > 0.7, `bar ${i} takes the voice`);
  // Recorded speech at its median (loud), and a room's hiss, as the call's analyser gives them.
  const bins = (a: number[]) => Array.from({ length: 256 }, (_, k) => (k < 4 ? a[0]! : k < 10 ? a[1]! : k < 20 ? a[2]! : k < 42 ? a[3]! : 0));
  assert.ok(bandLevels(bins([0.82, 0.57, 0.47, 0.44])).every((l) => l > 0.5));
  assert.ok(bandLevels(bins([0.19, 0.2, 0.2, 0.19])).every((l) => l < 0.01));
});

/** Every place on one page: the title bar's, fullscreen chat's, and two chats'. */
async function places() {
  const host = document.createElement("div") as any;
  const errors: unknown[] = [];
  const root = createRoot(host, { onUncaughtError: (e) => void errors.push(e), onCaughtError: (e) => void errors.push(e) } as any);
  const draw = (chats: string[], key = "k") =>
    root.render(createElement("div", { key }, createElement(VoiceCockpit), createElement(VoiceMicGroup), createElement("p", null, createElement(InlineVoiceWaves)), ...chats.map((c) => createElement("section", { key: c, id: c }, createElement(ChatVoice, { convId: c, tile: c })))));
  draw(["c-a", "c-b"]);
  const el = (at: string) => (at === "bar" ? host.querySelector('[data-el="voice-mic"]') : host.querySelector(`#${at} [data-el="chat-voice"]`));
  const state = (at: string) => el(at)?.querySelector('[data-el="voice-bars"]')?.getAttribute("data-state") ?? null;
  const scales = (at: string): number[] => [...el(at).querySelector('[data-el="voice-bars"]').children].map((b: any) => Number(/scaleY\(([\d.]+)\)/.exec(b.children[0].getAttribute("style") ?? "")?.[1] ?? /scaleY\(([\d.]+)\)/.exec(b.children[0].style.transform)?.[1]));
  await waitFor("the bars", () => !!el("bar") && !!el("c-b"));
  return { host, errors, root, draw, el, state, scales, said: () => [...host.querySelectorAll('[role="status"]')].map((e: any) => e.textContent).join("|") };
}
const REST = [0.3, 0.7, 1, 0.6];
const isRest = (s: number[]) => s.every((v, i) => Math.abs(v - REST[i]!) < 1e-3);

test("title bar call: its bars are dots, live, then the glyph again however it ends; no chat's bars move", async () => {
  useStore.setState({ vaultPath: vault, activeConversationId: "c-a", voiceMode: false, voiceMicMuted: false, voiceError: null });
  const p = await places();
  assert.ok(isRest(p.scales("bar")) && p.state("bar") === "still");
  const connect = async () => {
    voice.pressVoice("main", "test");
    await waitFor("the dots", () => p.state("bar") === "dots" && p.scales("bar").every((s) => s === 0.2));
    assert.equal(p.el("bar").getAttribute("aria-busy"), "true");
    assert.match(p.el("bar").getAttribute("title"), /^Voice connecting/);
    assert.match(p.said(), /^Voice connecting/);
    assert.ok(!p.host.textContent.includes("Connecting…"));
    assert.deepEqual([p.state("c-a"), p.state("c-b")], ["still", "still"], "the open chat is not where voice is");
    await waitFor("the handshake", () => useStore.getState().voiceConnecting);
    assert.equal(voiceOffers().state.call.read().chat, "main", "the agent reads it");
  };
  await connect();
  release();
  await waitFor("live", () => p.el("bar").getAttribute("data-live") === "1");
  await tick(DOTS_LEAVE_MS + 700);
  const a = p.scales("bar");
  await tick(500);
  assert.notDeepEqual(p.scales("bar"), a, "live and quiet: they breathe");
  await offerMute(true);
  await waitFor("muted: still", () => p.state("bar") === "still" && isRest(p.scales("bar")));
  assert.equal(p.el("bar").getAttribute("data-muted"), "1");
  await offerMute(false);
  await waitFor("live again", () => p.state("bar") === "live");
  await voice.endVoiceCall();
  await waitFor("the glyph after the call", () => isRest(p.scales("bar")));
  // Ended while it connects, and started again at once: dots again, from where they were.
  await connect();
  await voice.endVoiceCall();
  assert.equal(p.said().includes("connecting") && p.state("bar") === "dots", false);
  const old = release;
  await connect();
  old();
  await voice.endVoiceCall();
  await waitFor("the glyph after ending", () => isRest(p.scales("bar")));
  release();
  await connect();
  refuse(new Error("no answer"));
  await waitFor("the failure", () => !!useStore.getState().voiceError);
  const red = () => p.el("bar").getAttribute("data-error") === "1" && !!p.el("bar").querySelector(".bg-destructive");
  await waitFor("the failure, red on the title bar's button", red);
  assert.match(p.el("bar").getAttribute("title"), /^Voice failed: .*no answer/);
  // The next start clears it; a cancel is not a failure.
  await connect();
  assert.equal(red(), false);
  await voice.endVoiceCall();
  refuse(new Error("late"));
  await waitFor("the glyph after a cancel", () => isRest(p.scales("bar")));
  assert.equal(red(), false);
  // Dictation's failure, with no call.
  useStore.setState({ voiceError: "no microphone" });
  await waitFor("red without a call", red);
  // The same failure during a call: the call's own state is what shows, connecting, live and muted.
  await connect();
  const inline = () => p.host.querySelector('p [data-el="voice-waves"]');
  const shows = async (state: string) => {
    useStore.setState({ voiceError: "no microphone" });
    await tick(60);
    assert.equal(p.state("bar"), state);
    assert.equal(red(), false);
    assert.equal(inline().getAttribute("data-error"), null);
    assert.equal(inline().querySelector('[data-el="voice-bars"]').getAttribute("data-state"), state);
  };
  await shows("dots");
  release();
  await waitFor("live with it", () => voice.isVoiceSessionActive() && p.state("bar") === "live");
  await shows("live");
  await offerMute(true);
  await shows("still");
  assert.equal(p.el("bar").getAttribute("data-muted"), "1");
  await offerMute(false);
  // The call's own microphone gives nothing: red where voice is, until it is heard again.
  useStore.setState({ voiceMicDead: "no sound" });
  await waitFor("red while his microphone is dead", () => red() && !!inline()?.querySelector(".bg-destructive"));
  useStore.setState({ voiceMicDead: null });
  await waitFor("live again", () => !red() && p.state("bar") === "live");
  await voice.endVoiceCall();
  await waitFor("red once the call is over", () => red() && inline()?.getAttribute("data-error") === "1");
  useStore.setState({ voiceError: null });
  await waitFor("the glyph again", () => !red() && isRest(p.scales("bar")));
  assert.deepEqual(p.errors, []);
  p.root.unmount();
});
const offerMute = (muted: boolean) => voiceOffers().actions.mute.run({ muted });

test("voice moves between places: the one it leaves settles, the one it enters moves; a closed tile leaves nothing behind", async () => {
  useStore.setState({ vaultPath: vault, activeConversationId: "c-a", voiceMode: false, voiceMicMuted: false, voiceError: null });
  const p = await places();
  const only = (at: string | null, s = "live") => ["bar", "c-a", "c-b"].every((x) => !p.el(x) || p.state(x) === (x === at ? s : "still"));
  p.el("c-b").click?.();
  if (!useStore.getState().voiceMode) voice.pressVoice("c-b", "test");
  await waitFor("dots in chat B only", () => only("c-b", "dots"));
  await waitFor("the handshake", () => useStore.getState().voiceConnecting);
  // The voice part draws again while it connects: still dots at once, not a shrink from the start.
  p.draw(["c-a", "c-b"], "again");
  await tick(400);
  p.draw(["c-a", "c-b"], "again2");
  await waitFor("drawn again", () => p.state("c-b") === "dots");
  assert.ok(p.scales("c-b").every((s) => s === 0.2));
  // Asked by the agent while it connects: kept, as his press is.
  assert.match((await voiceOffers().actions.move.run({ chat: "c-a" }) as any).note, /when the call is live/);
  release();
  await waitFor("live in chat A only", () => only("c-a"));
  assert.match(p.el("bar").getAttribute("title"), /^Move voice here/);
  await waitFor("chat B settled", () => isRest(p.scales("c-b")));
  voice.pressVoice("main", "test");
  await waitFor("live in the title bar only", () => only("bar"));
  voice.pressVoice("c-b", "test");
  await waitFor("live in chat B only", () => only("c-b"));
  p.draw(["c-a"], "again2");
  await waitFor("its tile closed: the title bar shows the live mic", () => !p.el("c-b") && only("bar"));
  assert.equal(useStore.getState().voiceChatId, "c-b", "voice stayed");
  assert.match(p.el("bar").getAttribute("title"), /^Move voice here/);
  await offerMute(true);
  await waitFor("muted, shown there too", () => p.el("bar").getAttribute("data-muted") === "1");
  await offerMute(false);
  p.draw(["c-a", "c-b"], "again2");
  await waitFor("its tile open again: live there", () => !!p.el("c-b") && only("c-b"));
  voice.pressVoice("c-b", "test");
  await waitFor("ended from the chat", () => !useStore.getState().voiceMode && only(null));
  await waitFor("all at rest", () => ["bar", "c-a", "c-b"].every((x) => isRest(p.scales(x))));
  assert.deepEqual(p.errors, []);
  p.root.unmount();
});

test("hold to talk: still dots, grey while muted, in the title bar; off, today's glyph; no word about its keys", async () => {
  useStore.setState({ vaultPath: vault, activeConversationId: "c-a", voiceMode: false, voiceMicMuted: false, voiceError: null });
  const { setTalk } = await import("../../src/dictation/talk.ts");
  const p = await places();
  const title = p.el("bar").getAttribute("title");
  setTalk(true);
  await waitFor("four dots", () => p.state("bar") === "flat" && p.scales("bar").every((s) => s === 0.2));
  assert.equal(p.el("bar").getAttribute("data-talk"), "muted");
  assert.ok(p.el("bar").querySelector(".bg-muted-foreground") && !p.el("bar").querySelector('[data-el="hands-free"]'));
  assert.equal(p.el("bar").getAttribute("title"), title);
  assert.ok(isRest(p.scales("c-a")), "his cursor is not in that chat");
  setTalk(false);
  await waitFor("the glyph", () => p.state("bar") === "still" && isRest(p.scales("bar")));
  assert.deepEqual(p.errors, []);
  p.root.unmount();
  for (let i = 0; i < 4; i++) assert.ok(riseTo(i, 500, 0) === 0 && riseTo(i, 500, 1) > riseTo(i, 500, 0.5), "his voice is the height");
});

test("the title bar's voice is its bars alone: no keyboard slides out of it on a call", async () => {
  useStore.setState({ vaultPath: vault, activeConversationId: "c-a", voiceMode: true, voiceChatId: "main", voiceMicMuted: false, voiceError: null });
  const p = await places();
  assert.equal(p.el("bar").parentElement.querySelectorAll("button").length, 1);
  assert.equal(p.host.querySelector('[data-offer="app/voice.openTextPanel"]'), null);
  p.root.unmount();
  useStore.setState({ voiceMode: false, voiceChatId: null });
});
