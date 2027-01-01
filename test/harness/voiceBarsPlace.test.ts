// One place shows that he is talking, the one his words go to (Carl 2027-01-01): a chat's own bars for a chat, the title
// bar's for a place with none of its own (a note, a file, the Ctrl+K box, nowhere yet). The same for muted, opening, quiet,
// hearing, the hands-free lock, a failure, and a call. Real dictation and real bars, on a fake microphone.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-barsplace-");
const fake = installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
fake.setHandler("vault_box_config", () => ({ box: "http://127.0.0.1:19348", vault: "Personal" }));
fake.setHandler("box_post_json", () => ({ status: 200, body: JSON.stringify({ url: "ws://scribe", text: "" }) }));
fake.setHandler("box_get_json", () => new Promise(() => {}));

const G = globalThis as any;
G.React = React;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
G.window ??= G;
for (const k of ["addEventListener", "removeEventListener"]) G.window[k] ??= () => {};
G.window.dispatchEvent ??= () => true;
G.document = document;
(document as any).defaultView ??= lw;
(document as any).hasFocus ??= () => true;
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame ??= (t: any) => clearTimeout(t);
G.IS_REACT_ACT_ENVIRONMENT = false;
/** What is seen: a glyph in a `hidden` section is off screen. */
const looking = new Set<{ el: any; told: (es: { isIntersecting: boolean }[]) => void }>();
const look = () => looking.forEach((l) => l.told([{ isIntersecting: !l.el.closest("[data-gone]") }]));
G.IntersectionObserver = class {
  private me: { el: any; told: any } | null = null;
  constructor(private told: any) {}
  observe(el: any) {
    looking.add((this.me = { el, told: this.told }));
  }
  disconnect() {
    if (this.me) looking.delete(this.me);
  }
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let loud = 0;
let denied = false;
const nodes = new Set<any>();
Object.defineProperty(navigator, "mediaDevices", {
  configurable: true,
  value: {
    addEventListener() {},
    removeEventListener() {},
    enumerateDevices: async () => [],
    getUserMedia: async () => {
      await wait(60);
      if (denied) throw new Error("denied");
      const t = { onended: null, stop() {} };
      return { getTracks: () => [t], getAudioTracks: () => [t] };
    },
  },
});
G.AudioContext = class {
  audioWorklet = { addModule: async () => {} };
  createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
  async resume() {}
  async close() {}
};
G.AudioWorkletNode = class {
  port: any = {};
  constructor() {
    nodes.add(this);
  }
};
const clock = setInterval(() => nodes.forEach((n) => n.port.onmessage?.({ data: new Int16Array(800).fill(loud).buffer })), 20);
after(() => clearInterval(clock));
G.WebSocket = class {
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor() {
    setTimeout(() => ((this.readyState = 1), this.onopen?.()), 1);
  }
  send(m: string) {
    if (JSON.parse(m).commit) setTimeout(() => this.onmessage?.({ data: '{"message_type":"committed_transcript","text":""}' }), 1);
  }
  close() {
    this.readyState = 3;
  }
};

const { useStore } = await import("../../src/store.ts");
const { registerPlace } = await import("../../src/dictation/target.ts");
const { startDictation, stopDictation } = await import("../../src/dictation/session.ts");
const { setHandsFree, setTalk } = await import("../../src/dictation/talk.ts");
const { VoiceMicGroup, ChatVoice, TalkElsewhere, SpeakSwitch } = await import("../../src/plugins/voice/Controls.tsx");

type At = { kind: "note" | "file" | "composer" | "ask" | "notes"; where: string | null } | null;
const TILE: At = { kind: "composer", where: "c-tile" };
const DOCK: At = { kind: "composer", where: null };
const NOTE: At = { kind: "note", where: "a.md" };
let cursor: At = null;
const target = { grey() {}, put() {}, last: () => null, replaceLast() {}, edited: () => null, fixEdited: () => false, close() {} };
registerPlace(() => cursor && { ...cursor, open: () => target, type() {} });
const focus = (at: At) => {
  cursor = at;
  const E = (lw as any).Event;
  document.dispatchEvent(new E("focusout"));
  document.dispatchEvent(new E("focusin"));
};

/** The bars of a call, and those of Speak out loud: his talk shows the same on both. */
let Bar: any = VoiceMicGroup;
let Glyph: any = ChatVoice;
function both(name: string, run: () => Promise<void>): void {
  for (const [kind, bar, glyph] of [["a call's bars", VoiceMicGroup, ChatVoice], ["Speak out loud's", TalkElsewhere, SpeakSwitch]] as const)
    test(`${name} (${kind})`, async () => {
      [Bar, Glyph] = [bar, glyph];
      try {
        draw();
        await run();
      } finally {
        [Bar, Glyph] = [VoiceMicGroup, ChatVoice];
      }
    });
}

/** The app: the title bar, the docked panel's chat (main) and a tile's. `gone`: a tile that is not seen. */
const host = document.createElement("div") as any;
const errors: unknown[] = [];
const root = createRoot(host, { onUncaughtError: (e) => void errors.push(e), onCaughtError: (e) => void errors.push(e) } as any);
const draw = (o: { tile?: string | null; gone?: boolean } = {}) =>
  root.render(
    createElement("div", null, createElement(Bar), createElement("section", { id: "dock" }, createElement(Glyph, { convId: "main", tile: null })), o.tile !== null && createElement("section", { id: "tile", "data-gone": o.gone ? "1" : undefined }, createElement(Glyph, { convId: o.tile ?? "c-tile", tile: o.tile ?? "c-tile" }))),
  );
const SEL = { bar: '[data-el="voice-mic"]', dock: '#dock [data-el="chat-voice"]', tile: '#tile [data-el="chat-voice"]' };
/** What every place in sight shows now: "tile: hearing free", places at rest left out. */
const shows = (): string =>
  Object.entries(SEL)
    .flatMap(([at, sel]) => {
      const e = host.querySelector(sel);
      if (!e || e.closest("[data-gone]")) return [];
      const s = [e.getAttribute("data-talk"), e.querySelector('[data-el="hands-free"]') && "free", e.getAttribute("data-error") && "red", e.getAttribute("data-live") && "call", e.getAttribute("data-connecting") && "dots"].filter(Boolean);
      return s.length ? [`${at}: ${s.join(" ")}`] : [];
    })
    .join(", ");
async function show(want: string): Promise<void> {
  for (const end = Date.now() + 3000; shows() !== want; await wait(5)) if (Date.now() > end) assert.equal(shows(), want);
  await wait(30);
  assert.equal(shows(), want, "and it stays");
}

beforeEach(async () => {
  setTalk(false);
  await stopDictation();
  loud = 0;
  denied = false;
  useStore.setState({ vaultPath: vault, activeConversationId: "main", voiceMode: false, voiceChatId: null, voiceMicMuted: false, voiceError: null, voiceErrorAt: null });
  draw();
  focus(null);
  await show("");
});
after(() => root.unmount());

for (const [name, at, place] of [["a tile", TILE, "tile"], ["the docked panel", DOCK, "dock"], ["a note", NOTE, "bar"], ["a code file", { kind: "file", where: "a.py" }, "bar"], ["the Ctrl+K box", { kind: "ask", where: null }, "bar"], ["the Notes panel", { kind: "notes", where: null }, "bar"]] as [string, At, string][])
  both(`into ${name}: every state of it is on one place's bars`, async () => {
    focus(at);
    setTalk(true);
    await show(`${place}: muted`);
    startDictation();
    assert.match(shows() || (await wait(15), shows()), new RegExp(`^${place}: (muted|opening)$`));
    await show(`${place}: quiet`);
    loud = 9000;
    await show(`${place}: hearing`);
    setHandsFree(true);
    await show(`${place}: hearing free`);
    setHandsFree(false);
    await show(`${place}: muted`);
    setTalk(false);
    await show("");
  });

both("the cursor moves while he talks: the bars stay where the words go; muted, they follow the cursor", async () => {
  setTalk(true);
  await show("bar: muted");
  focus(TILE);
  await show("tile: muted");
  startDictation();
  await show("tile: quiet");
  focus(DOCK);
  await show("tile: quiet");
  focus(NOTE);
  await show("tile: quiet");
  await stopDictation();
  await show("bar: muted");
  startDictation();
  await show("bar: quiet");
  focus(TILE);
  await show("bar: quiet");
  await stopDictation();
  await show("tile: muted");
  focus(DOCK);
  await show("dock: muted");
  focus(null);
  await show("bar: muted");
});

both("a tile that closes or is out of sight while he talks into it: the title bar shows it until it is back", async () => {
  focus(TILE);
  setTalk(true);
  startDictation();
  await show("tile: quiet");
  draw({ gone: true });
  await wait(20);
  look();
  await show("bar: quiet");
  draw();
  await wait(20);
  look();
  await show("tile: quiet");
  draw({ tile: null });
  await show("bar: quiet");
});

both("one chat in the docked panel and in a tile: only the one whose text takes the words", async () => {
  draw({ tile: "main" });
  focus({ kind: "composer", where: "main" });
  setTalk(true);
  await show("tile: muted");
  focus(DOCK);
  await show("dock: muted");
});

both("dictation fails: red where the words were going, the title bar's only for a place with no bars", async () => {
  denied = true;
  for (const [at, place] of [[TILE, "tile"], [DOCK, "dock"], [NOTE, "bar"]] as [At, string][]) {
    focus(at);
    startDictation();
    await show(`${place}: red`);
    assert.match(host.querySelector(SEL[place as "bar"]).getAttribute("title"), /^Voice failed: .*denied/);
    await stopDictation();
  }
  focus(TILE);
  startDictation();
  await show("tile: red");
  draw({ tile: null });
  await show("bar: red");
});

test("a call: on its chat's own bars, Main's too; the title bar's when no glyph shows that chat", async () => {
  const call = (chat: string, connecting = false) => useStore.setState({ voiceMode: true, voiceChatId: chat, voiceConnecting: connecting });
  // (No call is made here, so the bars see one that is still connecting.)
  call("main", true);
  await show("dock: dots");
  call("c-tile", true);
  await show("tile: dots");
  call("c-closed", true);
  await show("bar: dots");
  useStore.setState({ voiceMode: false, voiceConnecting: false, voiceChatId: null, voiceError: "dropped", voiceErrorAt: "c-tile" });
  await show("tile: red");
  useStore.setState({ voiceErrorAt: "c-closed" });
  await show("bar: red");
  useStore.setState({ voiceError: null });
  await show("");
  assert.deepEqual(errors, []);
});
