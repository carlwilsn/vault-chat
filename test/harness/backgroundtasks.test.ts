// Background tasks on the laptop (src/backgroundTasks.ts): the chat draws none of them (Carl, 2026-12-25); the agent
// reads each one's latest step and time. A finished task's report is the agent's next message, never shown raw, and
// its turn is one quiet row. A new chat starts with none; a task still running stays known to its own chat.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { FakeBox } from "./fakeBox.ts";

const vault = makeTempVault("vc-bgtasks-");
const fake = installFakeTauri(vault);
const box = new FakeBox();

async function waitFor(what: string, fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function fetchVia(url: string, init: RequestInit, timeoutMs: number) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, body: await r.text() };
  } catch (e) {
    throw String((e as Error)?.message ?? e);
  }
}
fake.setHandler("vault_box_config", () => ({ box: box.url, vault: "v" }));
fake.setHandler("box_get_json", ({ url, timeoutMs }) => fetchVia(url, { method: "GET" }, timeoutMs ?? 20000));
fake.setHandler("box_post_json", ({ url, body }) => fetchVia(url, { method: "POST", body, headers: { "content-type": "application/json" } }, 20000));

const bt = await import("../../src/backgroundTasks.ts");
const { makeChatView, taskEndOf } = await import("../../src/convlog/view.ts");
const { fold } = await import("../../src/convlog/reduce.ts");
const { useStore } = await import("../../src/store.ts");
const bc = await import("../../src/boxChat.ts");
const chat = await import("../../src/chat-controller.ts");
const S = () => useStore.getState();
const main = () => S().conversations.find((c) => c.id === "main")!;

const runningNow = () => (main().subagents ?? []).filter((t) => bt.taskState(t as any) === "running").length;

const now = Date.now();
const running = { threadId: "w1", title: "physics animation", task: "build a guided physics animation", state: "running", startedAt: now - 151_000, activity: "writing physics.html", steps: 3, toolCallId: "c1", background: true };
const done = { threadId: "w2", title: "pull the lecture notes", task: "pull them", state: "completed", startedAt: now - 300_000, endedAt: now - 120_000, steps: 7, summary: "## Completed\nall pulled", toolCallId: "c2" };

test("a task's activity and elapsed time", () => {
  assert.equal(bt.taskActivity(running as any), "writing physics.html · 3 steps");
  assert.equal(bt.taskActivity({ ...running, activity: undefined, steps: 0 } as any), "starting");
  assert.equal(bt.taskActivity(done as any), "done · 7 steps");
  assert.equal(bt.taskElapsed(running as any, now), 151_000);
  assert.equal(bt.taskElapsed(done as any, now), 180_000);
});

test("a report's turn is one quiet row (the agent's next message tells the result)", () => {
  assert.deepEqual(taskEndOf('Delegated work finished: "physics animation"\n\n## Completed\nbuilt it'), { id: "physics animation", name: "physics animation", status: "finished", failed: false, output: "", task: true });
  assert.equal(taskEndOf('Delegated work failed (stopped): "x"\n\n')?.status, "stopped");
  assert.equal(taskEndOf('Delegated work failed (stopped): "x"\n\n')?.failed, false);
  assert.equal(taskEndOf('Delegated work failed (killed): "x"\n\n')?.status, "lost in a restart");
  assert.equal(taskEndOf("Wake: check it"), null);
  const text = 'Delegated work finished: "physics animation"\n\n## Completed\nbuilt physics.html';
  const recs: any[] = [
    { seq: 1, conv: "c", at: 1, type: "meta", patch: { title: "Main", source: "main" } },
    { seq: 2, conv: "c", at: 2, type: "entry", file: "f", via: "delegate", shown: text, entry: { type: "message", id: "e1", message: { role: "user", content: [{ type: "text", text }], timestamp: 2 } } },
  ];
  const v = makeChatView()(fold(recs, "c"), { split: false });
  assert.equal(v.messages.length, 1);
  assert.equal(v.messages[0]!.system, true);
  assert.equal(v.messages[0]!.content, "Background task finished · physics animation");
  assert.ok(!v.messages.some((m) => /## Completed/.test(m.content)));
});

// ---------------------------------------------------------------- Clear (on a box conversation)

before(async () => {
  await box.start();
  box.create("main", "Main", Date.now() - 50_000);
  box.emit("main", { type: "meta", patch: { kind: "main", source: "main" } });
  box.startTurn("main");
  box.user("main", "u1", "make four things");
  box.tool("main", "plan1", "TodoWrite", { todos: [1, 2, 3, 4].map((i) => ({ content: `step ${i}`, status: "completed" })) });
  box.toolDone("main", "plan1", "ok");
  box.tool("main", "d1", "Agent", { description: "four things", prompt: "x" });
  box.toolDone("main", "d1", "Started in the background");
  box.stream("main", "assistant", "all four are on their way");
  box.endTurn("main");
  box.emit("main", { type: "meta", patch: { subagents: [1, 2, 3, 4].map((i) => ({ threadId: `f${i}`, title: `thing ${i}`, state: "completed", startedAt: now - 9000, endedAt: now - 1000, toolCallId: "d1", summary: "## Completed\nraw" })) } });
  useStore.setState({ vaultPath: vault });
  await S().loadConversations();
  await waitFor("box chat online", () => S().boxChat?.on === true && S().boxChat?.reachable === true);
  await waitFor("main with its tasks and plan", () => (main()?.subagents?.length ?? 0) === 4 && (main()?.todos?.length ?? 0) === 4);
});

after(async () => {
  bc.stopBoxChat();
  await box.close();
});

test("a new chat starts empty, and the one he left keeps its tasks and its plan", async () => {
  // There is no clearing a view any more (Carl), so what must be true is that a
  // NEW chat is empty and the chat he left is untouched — tasks, plan and all.
  assert.equal(S().activeConversationId, "main");
  const id = chat.newChatHere();
  await waitFor("the new chat is open and empty", () => S().activeConversationId === id && S().messages.length === 0, 1000);
  const fresh = () => S().conversations.find((c) => c.id === id)!;
  assert.equal((fresh().subagents ?? []).length, 0);
  assert.equal((fresh().todos ?? []).length, 0);
  // Main is as it was, on this device and on the box.
  assert.equal((main().subagents ?? []).length, 4);
  assert.equal((main().todos ?? []).length, 4);
  assert.equal(box.picture("main").meta.subagents?.length, 4, "the box still has them");
  await import("../../src/projects").then((p) => p.openThread("main", "Main"));
  await waitFor("back in Main", () => S().activeConversationId === "main", 2000);
});

test("a task still running stays known, and its end leaves the thread; the next plan shows", async () => {
  box.emit("main", { type: "meta", patch: { subagents: [...(box.picture("main").meta.subagents as any[]), { threadId: "r1", title: "still going", state: "running", startedAt: Date.now(), activity: "writing a.html", toolCallId: "d1" }] } });
  await waitFor("the running one", () => (main().subagents ?? []).some((s) => s.threadId === "r1"));
  // Its live step reaches the laptop as it changes.
  box.emit("main", { type: "meta", patch: { subagents: (box.picture("main").meta.subagents as any[]).map((s) => (s.threadId === "r1" ? { ...s, activity: "running a check", steps: 2 } : s)) } });
  await waitFor("moved", () => (main().subagents ?? []).some((s: any) => s.activity === "running a check"));
  assert.equal(runningNow(), 1);
  // It ends: nothing is running any more, and its result is the agent's message
  // (the thread shows no row for a task that finished — see the bubble test).
  box.emit("main", { type: "meta", patch: { subagents: (box.picture("main").meta.subagents as any[]).map((s) => (s.threadId === "r1" ? { ...s, state: "completed", endedAt: Date.now() } : s)) } });
  await waitFor("finished", () => (main().subagents ?? []).some((s: any) => s.threadId === "r1" && s.state === "completed"));
  assert.equal(runningNow(), 0);
  // A new plan shows.
  box.startTurn("main");
  box.user("main", "u2", "next");
  box.tool("main", "plan2", "TodoWrite", { todos: [{ content: "new step", status: "in_progress" }] });
  box.toolDone("main", "plan2", "ok");
  box.endTurn("main");
  await waitFor("the new plan", () => (main().todos ?? []).map((t) => t.content).join() === "new step");
});

// ---------------------------------------------------------------- done tasks leave the screen (Carl, 2026-10-28)

test("a finished task's row is gone from the thread (the reply carries the result); a failed or stopped one is one quiet line", async () => {
  const { MessageBubble } = await import("../../src/ChatPane.tsx");
  const bubble = (job: any) => renderToStaticMarkup(createElement(MessageBubble as any, { message: { role: "user", system: true, content: `Background task ${job.status} · ${job.name}`, job } }));
  assert.equal(bubble({ id: "a", name: "physics animation", status: "finished", failed: false, output: "", task: true }), "");
  assert.equal(bubble({ id: "j", name: "build", status: "finished", failed: false, output: "ok" }), "", "a job that exited 0 says nothing either");
  const failed = bubble({ id: "b", name: "physics animation", status: "failed", failed: true, output: "", task: true });
  assert.match(failed, /data-el="task-end"/);
  assert.match(failed, /Background task failed/);
  assert.match(bubble({ id: "c", name: "x", status: "stopped", failed: false, output: "", task: true }), /Background task stopped/);
});

