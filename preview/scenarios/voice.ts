// The voice on the laptop, in the preview: no mic and no box call, so the live call is a scripted stand-in (its levels:
// Carl's voice while `phase` is "user", the voice's while "agent") adopted by src/voiceCall.ts; the store's state is set
// as the box's feed would set it.
import type { Scenario, Step } from "./types";
import * as P3 from "./phase3";
import { homePlaces } from "./homePlaces";

let phase: "idle" | "user" | "agent" = "idle";

function levels(on: boolean): Uint8Array {
  const a = new Uint8Array(64);
  if (!on) return a;
  const t = performance.now() / 160;
  for (let i = 0; i < a.length; i++) {
    const shape = Math.max(0, 1 - i / 40);
    a[i] = Math.round(255 * shape * (0.35 + 0.65 * Math.abs(Math.sin(t + i * 0.7) * Math.cos(t * 0.6 + i * 0.23))));
  }
  return a;
}

function scriptedConversation() {
  return {
    getInputByteFrequencyData: () => levels(phase === "user"),
    getOutputByteFrequencyData: () => levels(phase === "agent"),
    setMicMuted() {},
    setVolume() {},
    async endSession() {},
    // The box's move of a live call to another chat (server/voiceBrain.ts moveCall): taken.
    async move() {
      return true;
    },
  };
}

// The waiting line (src/voiceWaitLine.ts): one thin line under the titlebar waves while the voice waits on work.
const waitStore = async () => (await import(/* @vite-ignore */ "/src/store.ts")).useStore;
const waitCaption = (text: string): Step => ({
  run: () => {
    let el = document.getElementById("vw-caption");
    if (!el) {
      el = document.createElement("div");
      el.id = "vw-caption";
      el.style.cssText = "position:fixed;left:50%;top:44px;transform:translateX(-50%);z-index:99999;font:600 13px system-ui;padding:6px 12px;border-radius:8px;background:rgba(0,0,0,.72);color:#fff;pointer-events:none";
      document.body.appendChild(el);
    }
    el.textContent = text;
  },
});
const waitSet = (f: (s: any) => Record<string, unknown>): Step => ({
  run: async () => {
    const st = await waitStore();
    st.setState((s: any) => f(s));
  },
});
const waitConv = (patch: Record<string, unknown> | (() => Record<string, unknown>)) =>
  waitSet((s) => {
    const p = typeof patch === "function" ? patch() : patch;
    return { conversations: s.conversations.map((c: any) => (c.id === s.activeConversationId ? { ...c, ...p } : c)) };
  });
const waitTurn = (ago = 0) => waitSet(() => ({ busy: true, liveTools: [{ id: "t1", name: "read", input: { path: "Real 320-1/Chapter 1 - Proof Workbook.md" }, startedAt: Date.now() - ago }] }));
const waitTurnEnd = waitSet(() => ({ busy: false, liveTools: [] }));
const waitSpeak = (ms: number): Step[] => [
  { run: () => void (phase = "agent") },
  waitSet(() => ({ voiceSpeaking: true })),
  { sleep: ms },
  waitSet(() => ({ voiceSpeaking: false })),
  { run: () => void (phase = "idle") },
];
const todo = (done: number, total: number) => Array.from({ length: total }, (_, i) => ({ content: `step ${i + 1}`, status: i < done ? "completed" : i === done ? "in_progress" : "pending" }));
const waitStart: Step = {
  run: async () => {
    const st = await waitStore();
    const v: any = await import(/* @vite-ignore */ "/src/voiceCall.ts");
    st.getState().newConversation();
    v.adoptVoiceSessionForPreview(scriptedConversation());
    phase = "idle";
  },
};

export const voiceScenarios: Scenario[] = [
  {
    id: "voice-wait-line",
    title: "The voice's waiting line: short, long, a plan's steps, an overrun, complete while he talks",
    group: "Voice · Box",
    notes:
      "One thin line under the titlebar waves, only while the voice waits on work; when the voice talks back it goes. Quick work runs a quick line, work the agent called long (or that history says is long) a slow one; with a plan it fills by real steps; work that runs past its expectation turns slow; when the work ends it completes and stays complete, and if Carl is talking then, the voice waits for him (the bars are his voice) and speaks after.",
    clock: "2026-10-23T20:00:00",
    build: (ctx) => P3.build(ctx),
    open: [
      waitStart,
      { sleep: 1200 },
      waitCaption("1 · Quick read: a quick line"),
      waitTurn(),
      { sleep: 3000 },
      waitTurnEnd,
      waitCaption("1 · Done: the line completes, then the voice speaks"),
      { sleep: 1200 },
      ...waitSpeak(1600),
      waitCaption("2 · Background agent, expected long: a slow line"),
      waitConv(() => ({ subagents: [{ threadId: "w1", title: "Sectioned PDF of lecture 7", state: "running", startedAt: Date.now(), expect: "long" }] })),
      { sleep: 4500 },
      waitCaption("3 · A plan: the line fills by its real steps"),
      waitConv({ todos: todo(1, 4) }),
      waitTurn(),
      { sleep: 1500 },
      waitConv({ todos: todo(2, 4) }),
      { sleep: 1500 },
      waitConv({ todos: todo(3, 4) }),
      { sleep: 1500 },
      waitTurnEnd,
      waitConv({ todos: todo(4, 4), subagents: [] }),
      waitCaption("4 · Complete while he is talking: the voice waits for him"),
      { run: () => void (phase = "user") },
      { sleep: 3500 },
      { run: () => void (phase = "idle") },
      { sleep: 1200 },
      waitCaption("4 · He stopped: now it speaks"),
      ...waitSpeak(1800),
      waitCaption("5 · Overrun: quick work running long turns slow"),
      waitTurn(6000),
      { sleep: 5000 },
      waitTurnEnd,
      { sleep: 1000 },
      ...waitSpeak(1500),
      waitCaption("Done"),
      { sleep: 800 },
    ],
    surfaces: ["desktop"],
  },
];

// ---- voice-chats: voice is in one conversation at a time (Carl 12-25) ------------------------------------------------
// Two chats side by side in tiles and one docked on the right. The title bar's bars are Main's place, each chat's line has
// its own; only the one voice is in moves. ?theme=light|contrast; ?voice=left|right|dock|main: where it starts;
// ?connect=ms: it connects that long first; ?quiet=1: nobody talks.
const Q = () => new URLSearchParams(location.search);
const TILE_L = "c-lr";
const TILE_R = "c-syllabus";
const DOCK = "c-mup";
let talkT: ReturnType<typeof setInterval> | null = null;
function talking(): void {
  // Carl and the voice take turns, so the bars move (the preview has no mic).
  if (talkT) return;
  let k = 0;
  talkT = setInterval(() => {
    k = (k + 1) % 10;
    phase = k < 5 ? "user" : k < 9 ? "agent" : "idle";
    void import("../../src/store").then(({ useStore }) => useStore.setState({ voiceSpeaking: phase === "agent" }));
  }, 700);
}
export const voiceChatScenarios: Scenario[] = [
  {
    id: "voice-chats",
    title: "Voice in one place at a time: its bars move there; a press on another's moves the call, on its own ends it",
    group: "Voice · Box",
    notes:
      "Two chat tiles and the docked chat; the call is live in the left tile. Press another place's bars (a chat's, the title bar's) to move the same call there; press where it is to end it. ?theme=light|contrast, ?voice=left|right|dock|main, ?connect=ms, ?quiet=1.",
    clock: "2026-12-09T10:00:00",
    build: (ctx) => homePlaces(ctx),
    activeConversation: DOCK,
    open: [
      {
        run: async () => {
          const t = Q().get("theme");
          const { useStore } = await import("../../src/store");
          if (t === "light" || t === "contrast") useStore.getState().applyTheme(t);
          const { openAt, SPOTS } = await import("../../src/tiles");
          openAt({ chat: TILE_L }, SPOTS.left);
          openAt({ chat: TILE_R }, SPOTS.right);
        },
      },
      { sleep: 300 },
      {
        run: async () => {
          const { useStore: st } = await import("../../src/store");
          const s = st.getState();
          if (s.rightCollapsed) s.toggleRight();
          const v = Q().get("voice");
          const at = v === "right" ? TILE_R : v === "dock" ? DOCK : v === "main" ? "main" : TILE_L;
          st.setState({ activeConversationId: DOCK, voiceChatId: at });
          const call = await import("../../src/voiceCall");
          const wait = Number(Q().get("connect") ?? 0);
          if (wait) {
            st.setState({ voiceMode: true, voiceConnecting: true });
            await new Promise((r) => setTimeout(r, wait));
          }
          call.adoptVoiceSessionForPreview(scriptedConversation());
          if (!Q().get("quiet")) talking();
        },
      },
    ],
    surfaces: ["desktop"],
  },
];
