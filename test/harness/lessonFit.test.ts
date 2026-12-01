// The lesson page keeps what is being said on screen (server/lessonPage.html fit()), and the chat shows a block of the
// reply read aloud no earlier than the page draws it (src/voiceGate.ts, vc.speak.follow's chat-drawn).
// Seen 2026-12-01 in tutor-chat-v2.mp4: the page's blocks scrolled out of view (and moved the chat), and the chat
// showed the lesson's math before the voice reached it.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { liveScript } from "../../src/liveBridge.ts";
import { drawnOf, dropDrawnSoon, gateFences, gateReply, setDrawn } from "../../src/voiceGate.ts";

const LESSON = readFileSync(new URL("../../server/lessonPage.html", import.meta.url), "utf8");

/** The lesson page's script on a fake frame: each block's natural size from `size(html)`, zoom scales it. */
function lessonPage(frameH: number, size: (html: string) => { w: number; h: number }) {
  const script = [...LESSON.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).find((s) => s.includes("vc.speak.follow"))!;
  const W = 900;
  const el = (id = "") => {
    const e: any = {
      id, className: "", innerHTML: "", textContent: "", style: { display: "", zoom: "" }, children: [] as any[],
      classList: { add() {} },
      appendChild(c: any) { e.children.push(c); return c; },
      get clientWidth() { return W; },
      get scrollWidth() { return Math.max(W, size(e.innerHTML || e.textContent).w); },
      getBoundingClientRect() {
        if (e.id === "h") return { height: 30 };
        if (e.style.display === "none") return { height: 0 };
        const z = e.style.zoom === "" ? 1 : Number(e.style.zoom);
        return { height: size(e.innerHTML || e.textContent).h * z };
      },
    };
    return e;
  };
  const h = el("h"), b = el("b");
  b.children.push(h);
  let follow: any = null;
  const state: Record<string, unknown> = {};
  const win: any = {
    innerHeight: frameH,
    document: { getElementById: (id: string) => (id === "b" ? b : id === "h" ? h : null), createElement: () => el() },
    getComputedStyle: () => ({ paddingTop: "16px", paddingBottom: "16px" }),
    requestAnimationFrame: (f: () => void) => (f(), 1), cancelAnimationFrame() {}, setTimeout: () => 1, addEventListener() {},
    katex: { renderToString: (t: string) => `<k>${t}</k>` },
    vc: { speak: { follow: (o: any) => (follow = o) }, state: { set: (k: string, v: unknown) => (state[k] = v) } },
  };
  win.window = win;
  vm.runInNewContext(script, win);
  const items = () => b.children.filter((c: any) => c.id !== "h");
  return { draw: (lang: string, body: string) => follow.onBlock({ lang, body }), user: (text: string) => follow.onUser({ text }), items, state, avail: frameH - 30 - 32 };
}

test("the lesson page never scrolls: it keeps the newest blocks that fit, hides older ones, and scales one too big", () => {
  assert.ok(!/scrollIntoView|scrollTo\(|scrollBy\(/.test(LESSON), "no scrolling (it moved the chat the frame is in)");
  assert.match(LESSON, /html,body\{[^}]*overflow:hidden/);
  const page = lessonPage(400, (html) => ({ w: html.includes("wide") ? 1800 : 600, h: html.includes("tall") ? 900 : 100 }));
  for (let i = 0; i < 3; i++) page.draw("math", `x_${i}`);
  const shown = () => page.items().filter((e: any) => e.style.display !== "none");
  assert.equal(shown().length, 3, "three fit in 338 px");
  page.draw("math", "x_3");
  assert.equal(shown().length, 3, "the fourth pushes the first out");
  assert.equal(page.items()[0].style.display, "none");
  assert.equal(shown().at(-1), page.items().at(-1), "the newest is always shown");
  page.user("wait, why the square root?");
  page.draw("math", "\\text{tall}");
  assert.deepEqual(shown(), [page.items().at(-1)], "a block taller than the frame: alone");
  assert.ok(page.items().at(-1).getBoundingClientRect().height <= page.avail + 0.5, "scaled to fit the frame");
  page.draw("math", "\\text{wide}");
  assert.equal(Number(page.items().at(-1).style.zoom), 0.5, "a block wider than the frame is scaled to its width");
  assert.equal(page.state.shown, shown().length);
});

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
