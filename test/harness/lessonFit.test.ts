// The chat shows a block of the reply read aloud no earlier than the board draws it (src/voiceGate.ts,
// vc.speak.follow's chat-drawn). Seen 2026-12-01 in tutor-chat-v2.mp4: the chat showed the lesson's math before the
// voice reached it.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { liveScript } from "../../src/liveBridge.ts";
import { drawnOf, dropDrawnSoon, gateFences, gateReply, setDrawn } from "../../src/voiceGate.ts";

test("the chat hides a reply's blocks the page has not drawn, across its messages and the live text", () => {
  const t = "Adam.\n```math\nm_t\n```\nThen v.\n~~~math\nv_t\n~~~\nEnd.";
  assert.equal(gateFences(t, 0).text, "Adam.\nThen v.\nEnd.");
  assert.equal(gateFences(t, 1).text, "Adam.\n```math\nm_t\n```\nThen v.\nEnd.");
  assert.equal(gateFences(t, 2).text, t);
  assert.deepEqual(gateFences("A\n```py\nx = 1", 0), { text: "A", seen: 1 }, "an unclosed block (still streaming) is hidden too");
  const msgs = [
    { role: "user", content: "old" },
    { role: "assistant", content: "Old.\n```math\na\n```" },
    { role: "user", content: "teach me" },
    { role: "assistant", content: "One.\n```math\nb\n```" },
    { role: "assistant", content: "Two.\n```math\nc\n```" },
  ];
  const g = gateReply(msgs, "Three.\n```math\nd\n```", 1);
  assert.equal(g.messages[1], msgs[1], "an earlier reply is not touched");
  assert.equal(g.messages[3], msgs[3], "a message whose blocks are drawn is the same object");
  assert.equal((g.messages[4] as any).display, "Two.");
  assert.equal(g.live, "Three.");
  const none = gateReply(msgs, "live", null);
  assert.equal(none.messages, msgs, "no gate: nothing changes");
});

test("the gate: per chat, the viewer's page ('active') for the open chat; a page gone lets it go after a moment", async () => {
  setDrawn("c1", 2);
  assert.equal(drawnOf("c1", "c9"), 2);
  setDrawn("active", 0);
  assert.equal(drawnOf("c9", "c9"), 0);
  assert.equal(drawnOf("c8", "c9"), null);
  setDrawn("active", null);
  dropDrawnSoon("c1");
  setDrawn("c1", 3);
  await new Promise((r) => setTimeout(r, 2100));
  assert.equal(drawnOf("c1", null), 3, "said again before it went: kept");
  setDrawn("c1", null);
});

function pageWith(fetchJson: (path: string, init: any) => any) {
  const src = /<script data-vc-live-script>([\s\S]*?)<\/script>/.exec(liveScript())![1]!;
  let onMsg: ((e: any) => void) | null = null;
  const sent: any[] = [];
  const parent = { postMessage: (m: any) => sent.push(m) };
  const win: any = { innerWidth: 300, innerHeight: 200, document: { documentElement: { style: { setProperty() {} } } }, parent };
  vm.runInNewContext(src, { ...win, window: win, parent, setInterval: () => 1, clearInterval() {}, setTimeout, clearTimeout, addEventListener: (k: string, f: any) => k === "message" && (onMsg = f), Promise, Symbol, Headers: class {}, Response: class {}, Blob: class {}, TextEncoder, JSON, Error, atob, RegExp, URL: { createObjectURL: () => "blob:x" } });
  const vc = win.vc;
  vc.fetch = async (p: string, i: any = {}) => { const j = await fetchJson(p, i); return { ok: !j.error, status: j.error ? 403 : 200, json: async () => j }; };
  onMsg!({ source: parent, data: { "vc-live": 1, ev: "env", caps: [], services: [], refused: [], mode: "dark" } });
  const host = (m: any) => onMsg!({ source: parent, data: { "vc-live": 1, ...m } });
  return { vc, sent, host };
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("vc.speak.follow tells the chat how many of the reply's blocks it has drawn: 0 as it starts reading, then each", async () => {
  const { vc, sent, host } = pageWith((p, i) => (JSON.parse(i.body).warm ? { ok: true } : { audio: "AAAA", mime: "audio/mpeg" }));
  const got: string[] = [];
  vc.speak.follow({ onBlock: (b: any) => got.push(b.body) });
  await tick();
  const sub = sent.find((m) => m.op === "chat-sub");
  const chat = (event: any) => host({ id: sub.id, ev: "chat", event });
  const drawn = () => sent.filter((m) => m.op === "chat-drawn").map((m) => m.n);
  chat({ type: "user", id: "u1", text: "teach me" });
  const text = "First sentence here.\n```math\na\n```\nSecond sentence here.\n```math\nb\n```\nThird.";
  chat({ type: "reply", text, delta: text });
  chat({ type: "done", text });
  await tick();
  assert.deepEqual(drawn(), [0], "reading starts: no block yet");
  const play = () => sent.filter((m) => m.op === "audio-play");
  const step = async () => { const p = play().at(-1); host({ id: p.id, ev: "started", at: 1 }); await tick(); host({ id: p.id, ev: "ended" }); await tick(); };
  for (let i = 0; i < 10 && got.length < 1; i++) {
    assert.deepEqual(drawn(), [0], "no block shows before the page draws it");
    await step();
  }
  assert.deepEqual(got, ["a"]);
  assert.deepEqual(drawn(), [0, 1], "the chat shows the first block when the page draws it");
  for (let i = 0; i < 10 && got.length < 2; i++) await step();
  assert.deepEqual(drawn(), [0, 1, 2]);
  // The voice stopped (his stop button): the chat shows the rest.
  chat({ type: "user", id: "u2", text: "more" });
  chat({ type: "reply", text: "Again one.\n```math\nc\n```\nAnd two.", delta: "x" });
  await tick();
  const p = play().at(-1);
  host({ id: p.id, ev: "ended", stopped: true });
  await tick();
  assert.equal(drawn().at(-1), null, "stopped: no gate");
});

test("vc.speak.follow drawn anew mid-reply: the blocks before where it goes on count as drawn", async () => {
  const { vc, sent, host } = pageWith((p, i) => (JSON.parse(i.body).warm ? { ok: true } : { audio: "AAAA", mime: "audio/mpeg" }));
  vc.speak.follow({});
  await tick();
  const sub = sent.find((m) => m.op === "chat-sub");
  const text = "One.\n```math\na\n```\nTwo is here.\n```math\nb\n```\nThree.";
  host({ id: sub.id, ev: "chat", event: { type: "reply", text, delta: text, initial: true, resumeAt: text.indexOf("Two") } });
  await tick();
  assert.deepEqual(sent.filter((m) => m.op === "chat-drawn").map((m) => m.n), [1]);
});
