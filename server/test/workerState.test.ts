// What an Agent-tool worker is doing, derived from its transcript and the task notices (claude/workers.ts):
// running / waiting on a tool / waiting on its own background work / idle / finished / interrupted.
import { describe, expect, it, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveState, formatWorker, formatWorkers, readWorkers, stall, stallOf, STALL_MS, transcriptFacts, type TaskView } from "../engine/claude/workers";
import { ClaudeSession } from "../engine/claude/session";
import { ClaudeTranslator, noticeKind, workerNoticeText } from "../engine/claude/translate";

const T0 = Date.parse("2026-11-14T10:00:00Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
const asst = (s: number, content: unknown[], stop = "tool_use") => JSON.stringify({ type: "assistant", timestamp: iso(s), message: { role: "assistant", stop_reason: stop, content } });
const user = (s: number, content: unknown) => JSON.stringify({ type: "user", timestamp: iso(s), message: { role: "user", content } });
const call = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const result = (id: string) => [{ type: "tool_result", tool_use_id: id, content: "ok" }];
const lines = (...l: string[]) => l.join("\n") + "\n";

// (Claude Code writes a line per request, except in a forked worker's transcript.)
const working = lines(user(0, "do the thing"), JSON.stringify({ type: "api-request", timestamp: iso(0) }), asst(5, [call("a", "Read", { file_path: "/x/a.ts" })]), user(6, result("a")), asst(9, [call("b", "Write", { file_path: "/x/out.ts" })]), user(10, result("b")));
const pendingTool = working + asst(20, [call("c", "Bash", { command: "npm test" })]) + "\n";
const finished = working + asst(30, [{ type: "text", text: "Done: shipped." }], "end_turn") + "\n";

const facts = (raw: string, mtimeS = 0) => transcriptFacts(raw, T0 + mtimeS * 1000);
const at = (s: number) => T0 + s * 1000;
const view = (status: NonNullable<TaskView>["status"], reason?: string): TaskView => ({ status, at: T0, ...(reason ? { reason } : {}) });

describe("transcriptFacts", () => {
  it("counts calls, tracks the last tool, the open call and files written", () => {
    const f = facts(pendingTool);
    expect(f.toolCalls).toBe(3);
    expect(f.lastTool).toMatchObject({ name: "Bash", brief: "npm test" });
    expect(f.pending?.name).toBe("Bash");
    expect(f.files).toEqual(["/x/out.ts"]);
    expect(f.startedAt).toBe(at(0));
    expect(f.lastAt).toBe(at(20));
    expect(f.endedClean).toBe(false);
  });
  it("sees a finished reply, and survives a torn last line", () => {
    const f = facts(finished + '{"type":"assistant","timest');
    expect(f.endedClean).toBe(true);
    expect(f.lastSaid).toBe("Done: shipped.");
  });
});

describe("deriveState", () => {
  it("running: recent activity, nothing open", () => expect(deriveState(facts(working), view("running"), at(30))).toBe("running"));
  it("waiting on a tool: a call is open", () => expect(deriveState(facts(pendingTool), view("running"), at(60))).toBe("waiting-tool"));
  it("idle: quiet beyond the limit, even with a call open", () => {
    expect(deriveState(facts(pendingTool), view("running"), at(20 + 11 * 60))).toBe("idle");
    expect(deriveState(facts(working), view("running"), at(10 + 11 * 60))).toBe("idle");
  });
  it("finished: the transcript ends in a report", () => expect(deriveState(facts(finished), view("running"), at(60))).toBe("finished"));
  it("finished even when a stop notice (a restart) said otherwise: evidence wins", () => expect(deriveState(facts(finished), view("stopped", "worker_restart"), at(60))).toBe("finished"));
  it("an interim notice is waiting on background work, never finished", () => {
    expect(deriveState(facts(finished), view("interim"), at(60))).toBe("waiting-background");
    expect(deriveState(facts(finished), view("interim"), at(20 * 60))).toBe("idle");
  });
  it("a worker whose own background work still runs is waiting on it, however long that takes; idle once none is left", () => {
    const t = new ClaudeTranslator();
    const sys = (m: Record<string, unknown>) => t.step({ type: "system", session_id: "s", uuid: "u", ...m } as any);
    const tests = { task_id: "b1", task_type: "local_bash", description: "the tests", parent_task_id: "w1" };
    sys({ subtype: "task_started", task_id: "w1", description: "Fix it", task_type: "local_agent" });
    sys({ subtype: "task_started", ...tests });
    sys({ subtype: "background_tasks_changed", tasks: [tests] });
    sys({ subtype: "task_notification", task_id: "w1", status: "completed", summary: 'Agent "Fix it" is waiting on its own background work' });
    expect(deriveState(facts(finished), t.taskView("w1"), at(40 * 60))).toBe("waiting-background");
    sys({ subtype: "background_tasks_changed", tasks: [] });
    expect(deriveState(facts(finished), t.taskView("w1"), at(40 * 60))).toBe("idle");
  });
  it("interrupted: stopped by a restart with no report", () => expect(deriveState(facts(pendingTool), view("stopped", "worker_restart"), at(60))).toBe("interrupted"));
  it("interrupted: a task this process never saw, quiet and unfinished (its process is gone)", () => {
    expect(deriveState(facts(pendingTool), null, at(20 + 120))).toBe("interrupted");
    expect(deriveState(facts(pendingTool), null, at(25))).toBe("running");
  });
  it("failed and stopped", () => {
    expect(deriveState(facts(working), view("failed"), at(30))).toBe("failed");
    expect(deriveState(facts(working), view("stopped"), at(30))).toBe("stopped");
  });
});

describe("readWorkers over fixture transcripts", () => {
  const root = mkdtempSync(join(tmpdir(), "vc-workers-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "projects", "-some-cwd", "sess-1", "subagents");
  mkdirSync(dir, { recursive: true });
  // Each transcript's file time is its last entry's, on the fixture's clock: readWorkers counts a
  // file touched after its last entry as activity, so the real "now" of the run must not leak in.
  const put = (id: string, raw: string, title: string, lastS: number) => {
    const file = join(dir, `agent-${id}.jsonl`);
    writeFileSync(file, raw);
    utimesSync(file, new Date(at(lastS)), new Date(at(lastS)));
    writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ description: title }));
  };
  put("run0000000000001", working, "Still going", 10);
  put("old0000000000002", pendingTool, "Cut by restart", 20);
  put("fin0000000000003", finished, "Shipped", 30);
  const tasks: Record<string, TaskView> = { run0000000000001: view("running"), fin0000000000003: view("stopped", "worker_restart") };

  it("lists each with its state, and the resume line for the interrupted one", () => {
    const rows = readWorkers(root, "sess-1", (id) => tasks[id] ?? null, at(600) + 0);
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by.run0000000000001!.state).toBe("running");
    expect(by.old0000000000002!.state).toBe("interrupted");
    expect(by.fin0000000000003!.state).toBe("finished");
    expect(by.fin0000000000003!.note).toMatch(/marked stopped by a restart, but its transcript ends in a finished report/);
    const text = formatWorkers(rows, at(600));
    expect(text).toMatch(/old0000000000002 "Cut by restart": INTERRUPTED/);
    expect(text).toMatch(/SendMessage \{to: "old0000000000002"/);
    expect(text).not.toMatch(/resume: SendMessage \{to: "fin/);
    expect(formatWorker(by.old0000000000002!, at(600))).toMatch(/Last tool call: Bash npm test[\s\S]*To resume it/);
    expect(formatWorker(by.run0000000000001!, at(600))).toMatch(/Files written: \/x\/out.ts/);
  });
  it("no session or no transcripts: nothing", () => {
    expect(readWorkers(root, "nope", () => null)).toEqual([]);
  });
});

describe("notification kinds", () => {
  it("an interim notice reads as NOT finished", () => {
    expect(noticeKind("completed", 'Agent "x" is waiting on its own background work')).toBe("interim");
    expect(workerNoticeText("x", "completed", "is waiting on its own background work")).toMatch(/NOT finished/);
    expect(noticeKind("completed", 'Agent "x" finished')).toBe("finished");
    expect(noticeKind("failed", "")).toBe("failed");
    expect(noticeKind("stopped", "", "worker_restart")).toBe("interrupted");
    expect(workerNoticeText("x", "stopped", "", "worker_restart")).toMatch(/^Worker interrupted by a restart/);
  });
  it("the translator remembers what it saw of each task", () => {
    const t = new ClaudeTranslator();
    t.step({ type: "system", subtype: "task_started", task_id: "w1", description: "do w1", task_type: "local_agent" });
    expect(t.taskView("w1")?.status).toBe("running");
    expect(t.openWorkers()).toEqual([{ id: "w1", title: "do w1" }]);
    const out = t.step({ type: "system", subtype: "task_notification", task_id: "w1", status: "completed", summary: 'Agent "do w1" is waiting on its own background work' });
    expect(out[0]).toMatchObject({ kind: "workerNotice", noticeKind: "interim" });
    expect(t.taskView("w1")?.status).toBe("interim");
    expect(t.openWorkers().length).toBe(1);
    t.step({ type: "system", subtype: "task_notification", task_id: "w1", status: "completed", summary: 'Agent "do w1" finished' });
    expect(t.taskView("w1")?.status).toBe("completed");
    expect(t.openWorkers()).toEqual([]);
    expect(t.taskView("never")).toBeNull();
  });
});

// No silent dead worker (report 37, lever 4): what the box's 15 s watch (backend.ts watchWorkers) calls dead.
describe("stallOf", () => {
  const apiReq = (s: number) => JSON.stringify({ type: "api-request", timestamp: iso(s) });
  const interim = finished; // it ended its turn ("waiting on its own work"); the notice said interim
  const v = (status: NonNullable<TaskView>["status"]) => ({ status, at: T0 });
  it("an interim worker whose own background work ended and that did not go on is dead after a minute", () => {
    const f = facts(interim);
    expect(stallOf({ view: v("interim"), children: 1 }, f, at(30) + 10 * 60_000)).toBeNull();
    expect(stallOf({ view: v("interim"), children: 0 }, f, at(30) + STALL_MS - 1000)).toBeNull();
    expect(stallOf({ view: v("interim"), children: 0 }, f, at(30) + STALL_MS)).toMatch(/background work.*ended/);
    // Resumed by its child's end and mid-call: at work, not dead.
    expect(stallOf({ view: v("interim"), children: 0 }, facts(pendingTool), at(20) + 2 * 60_000)).toBeNull();
  });
  it("a worker that stopped right after vault-chat refused its call is blocked; a plain finished one is not", () => {
    const f = facts(finished);
    expect(stallOf({ view: v("completed"), children: 0 }, f, at(30) + 5 * 60_000)).toBeNull();
    expect(stallOf({ view: v("completed"), children: 0, refused: { at: at(25), why: "Not on a live call" } }, f, at(30) + 30_000)).toBeNull();
    expect(stallOf({ view: v("completed"), children: 0, refused: { at: at(25), why: "Not on a live call" } }, f, at(30) + STALL_MS)).toMatch(/refused.*Not on a live call/);
    // A refusal long before its end is not why it stopped.
    expect(stallOf({ view: v("completed"), children: 0, refused: { at: at(25) - 20 * 60_000, why: "x" } }, f, at(30) + STALL_MS)).toBeNull();
  });
  it("a worker that made another call after the refusal went on past it: its end is not a block (12-25: 2 false alarms)", () => {
    const part = (s: number, id: string, c: unknown) => JSON.stringify({ type: "assistant", timestamp: iso(s), message: { id, role: "assistant", stop_reason: "tool_use", content: [c] } }) + "\n";
    const end = asst(30, [{ type: "text", text: "Done." }], "end_turn") + "\n";
    const w = { view: v("completed"), children: 0, refused: { at: at(21), why: "wait in the background" } };
    const refused = working + part(20, "m1", call("r", "Bash", {})) + user(21, result("r")) + "\n";
    expect(stallOf(w, facts(refused + part(25, "m2", call("s", "Bash", {})) + user(26, result("s")) + "\n" + end), at(30) + STALL_MS)).toBeNull();
    // A call of the same reply, written after the refusal came, is not going on.
    expect(stallOf(w, facts(refused + part(22, "m1", call("s", "Read", {})) + user(23, result("s")) + "\n" + end), at(30) + STALL_MS)).toMatch(/refused/);
  });
  it("a forked worker's transcript has no request lines: thinking after a tool's answer is a model call, hung after 5 min (12-25: 9 false alarms)", () => {
    const launch = asst(0, [call("l", "Agent", { subagent_type: "fork" })]) + "\n" + user(1, result("l")) + "\n";
    const fork = launch + asst(5, [call("a", "Read", {})]) + "\n" + user(6, result("a")) + "\n";
    for (const [raw, s] of [[launch, 1], [fork, 6]] as const) {
      expect(stallOf({ view: v("running"), children: 0 }, facts(raw), at(s) + 4 * 60_000)).toBeNull();
      expect(stallOf({ view: v("running"), children: 0 }, facts(raw), at(s) + 5 * 60_000)).toMatch(/model call/);
    }
    // One that ended its turn to wait, and whose work is over, is still dead after a minute.
    const ended = facts(fork + asst(30, [{ type: "text", text: "Waiting." }], "end_turn") + "\n");
    expect(stallOf({ view: v("interim"), children: 0 }, ended, at(30) + STALL_MS)).toMatch(/background work.*ended/);
  });
  it("a running worker: a long tool call is fine up to Bash's own cap, a model call up to 5 min, nothing open is idle at a minute", () => {
    expect(stallOf({ view: v("running"), children: 0 }, facts(pendingTool), at(20) + 9 * 60_000)).toBeNull();
    expect(stallOf({ view: v("running"), children: 0 }, facts(pendingTool), at(20) + 12 * 60_000)).toMatch(/stuck on one tool call \(Bash npm test\)/);
    // A chat read aloud hears of it sooner.
    expect(stallOf({ view: v("running"), children: 0 }, facts(pendingTool), at(20) + 60_000, true)).toBeNull();
    expect(stallOf({ view: v("running"), children: 0 }, facts(pendingTool), at(20) + 2 * 60_000, true)).toMatch(/on one step for 2 min \(Bash npm test\)/);
    const thinking = facts(working + apiReq(12) + "\n");
    expect(thinking.inferring).toBe(true);
    expect(stallOf({ view: v("running"), children: 0 }, thinking, at(12) + 3 * 60_000)).toBeNull();
    expect(stallOf({ view: v("running"), children: 0 }, thinking, at(12) + 6 * 60_000)).toMatch(/model call/);
    expect(facts(working).inferring).toBe(false);
    expect(stallOf({ view: v("running"), children: 0 }, facts(working), at(10) + STALL_MS)).toMatch(/done nothing/);
    // Its report is on the way.
    expect(stallOf({ view: v("running"), children: 0 }, facts(finished), at(30) + STALL_MS)).toBeNull();
  });
});

describe("the line Carl reads about a stuck worker", () => {
  it("never has the tool, the command or the refusal in it; the agent's has", () => {
    const w = (status: NonNullable<TaskView>["status"], refused?: string) => ({ view: { status, at: T0 }, children: 0, ...(refused ? { refused: { at: at(25), why: refused } } : {}) });
    const cases = [
      [stall(w("running"), facts(pendingTool), at(20) + 12 * 60_000), /Bash npm test/, "has been on one step for 12 min"],
      [stall(w("running"), facts(working), at(10) + 2 * 60_000), /no tool call/, "has been quiet for 2 min"],
      [stall(w("interim"), facts(finished), at(30) + 2 * 60_000), /background work/, "stopped 2 min ago before it was done"],
      [stall(w("completed", "run this wait in the background"), facts(finished), at(30) + 2 * 60_000), /run this wait/, "stopped 2 min ago and may be blocked"],
    ] as const;
    for (const [s, why, shown] of cases) {
      expect(s!.why).toMatch(why);
      expect(s!.shown).toBe(shown);
    }
  });
});

describe("a worker summarizing its own context (12-23: every \"done nothing\" alarm so far was one)", () => {
  const apiReq = (s: number) => JSON.stringify({ type: "api-request", timestamp: iso(s) });
  const boundary = (s: number) => JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: iso(s) });
  const running = { view: { status: "running" as const, at: T0 }, children: 0 };
  it("is at work while the summary is written, hung after 5 min, and weighed as before once the next call is written", () => {
    const w = { ...running, compacting: at(10) + 5 };
    expect(stallOf(w, facts(working), at(10) + 80_000)).toBeNull();
    // ae8ee14f371f0641a, 12-23: it began within milliseconds of its last answer's own stamp.
    const same = facts(working + apiReq(11) + "\n" + asst(20, [call("c", "Bash", {})]) + "\n" + user(20, result("c")) + "\n");
    expect(stallOf({ ...running, compacting: at(20) - 8 }, same, at(20) + 80_000)).toBeNull();
    expect(stallOf(w, facts(working), at(10) + 5 * 60_000)).toMatch(/model call/);
    for (const next of [boundary(90), apiReq(90) + "\n" + asst(91, [call("d", "Bash", {})]) + "\n" + user(92, result("d"))]) {
      const f = facts(working + next + "\n");
      expect(stallOf(w, f, f.lastAt + STALL_MS)).toMatch(/done nothing/);
    }
  });
  it("is heard from Claude Code's PreCompact hook, for a worker only (2.1.357 names it; the chat's own has no agent_id)", async () => {
    const heard: string[] = [];
    const session = new ClaudeSession({ cli: "x", cwd: "/", model: "haiku", configDir: "/", env: {}, onMessage: () => {}, onClosed: () => {}, onWorkerCompacting: (id) => heard.push(id) });
    const [hook] = (session as any).hooks().PreCompact[0].hooks;
    expect(await hook({ hook_event_name: "PreCompact", trigger: "auto", agent_id: "w1" })).toEqual({});
    expect(await hook({ hook_event_name: "PreCompact", trigger: "auto" })).toEqual({});
    expect(heard).toEqual(["w1"]);
  });
  it("is known across a server update", () => {
    const t = new ClaudeTranslator();
    t.step({ type: "system", subtype: "task_started", task_id: "w1", description: "x", task_type: "local_agent" } as any);
    t.compactionStarted("w1", at(11));
    const next = new ClaudeTranslator();
    next.restore(JSON.parse(JSON.stringify(t.snapshot())));
    expect(stallOf(next.workerViews()[0]!, facts(working), at(10) + 80_000)).toBeNull();
  });
});

describe("the translator's view of a worker's own background work", () => {
  const sys = (m: Record<string, unknown>) => ({ type: "system", session_id: "s", uuid: "u", ...m });
  it("counts a worker's live children, and a restart takes an interim worker up for resuming", () => {
    const t = new ClaudeTranslator();
    t.step(sys({ subtype: "task_started", task_id: "w1", description: "Ship the fix", task_type: "local_agent" }) as any);
    t.step(sys({ subtype: "task_started", task_id: "m1", description: "gates finish", task_type: "monitor", parent_task_id: "w1" }) as any);
    t.step(sys({ subtype: "background_tasks_changed", tasks: [{ task_id: "m1", task_type: "monitor", description: "gates finish", parent_task_id: "w1" }] }) as any);
    t.step(sys({ subtype: "task_notification", task_id: "w1", status: "completed", summary: 'Agent "Ship the fix" is waiting on its own background work', output_file: "/tmp/w1" }) as any);
    expect(t.workerViews()).toEqual([{ id: "w1", title: "Ship the fix", view: expect.objectContaining({ status: "interim" }), children: 1 }]);
    // Its monitor dies with the process: the cut names the worker to resume, not only the command.
    const cut = t.takeRunning();
    expect(cut.workers).toEqual([{ id: "w1", title: "Ship the fix" }]);
    expect(cut.commands).toEqual([{ id: "m1", title: "gates finish" }]);
    expect(t.takeRunning().workers).toEqual([]);
  });
  it("a worker Claude Code says finished is finished, though its live list still names a child for a moment (12-22)", () => {
    const t = new ClaudeTranslator();
    t.step(sys({ subtype: "task_started", task_id: "w1", description: "Ship the fix", task_type: "local_agent" }) as any);
    t.step(sys({ subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "a build", parent_task_id: "w1" }] }) as any);
    t.step(sys({ subtype: "task_notification", task_id: "w1", status: "completed", summary: 'Agent "Ship the fix" finished' }) as any);
    t.step(sys({ subtype: "background_tasks_changed", tasks: [] }) as any);
    const [w] = t.workerViews();
    expect(w).toMatchObject({ children: 0, view: { status: "completed" } });
    expect(stallOf(w!, facts(finished), at(30) + 10 * 60_000)).toBeNull();
    // Words that do not say which: a child still running means it waits, as before.
    t.step(sys({ subtype: "background_tasks_changed", tasks: [{ task_id: "b2", task_type: "local_bash", description: "a build", parent_task_id: "w1" }] }) as any);
    t.step(sys({ subtype: "task_notification", task_id: "w1", status: "completed", summary: "some new wording" }) as any);
    expect(t.workerViews()[0]).toMatchObject({ children: 1, view: { status: "interim" } });
  });
  // Claude Code 2.1.356's own stream for this (captured 12-22), ids shortened, the reports as that worker wrote them.
  const waits = () => [
    sys({ subtype: "background_tasks_changed", tasks: [{ task_id: "w1", task_type: "local_agent", description: "Ship the fix" }] }),
    sys({ subtype: "task_started", task_id: "w1", tool_use_id: "t1", description: "Ship the fix", is_backgrounded: true, task_type: "local_agent" }),
    sys({ subtype: "background_tasks_changed", tasks: [{ task_id: "w1", task_type: "local_agent", description: "Ship the fix" }, { task_id: "b1", task_type: "local_bash", description: "wait", parent_task_id: "w1" }] }),
    sys({ subtype: "task_started", task_id: "b1", owned_by_subagent: true, tool_use_id: "t2", description: "wait", parent_task_id: "w1", task_type: "local_bash" }),
    sys({ subtype: "task_updated", task_id: "w1", patch: { status: "completed" } }),
    sys({ subtype: "task_notification", task_id: "w1", tool_use_id: "t1", status: "completed", summary: "It is not on the box yet; I will confirm when it lands." }),
    sys({ subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "wait", parent_task_id: "w1" }], waiting_task_ids: ["w1"] }),
    sys({ subtype: "task_updated", task_id: "b1", patch: { status: "completed" } }),
    sys({ subtype: "task_notification", task_id: "b1", owned_by_subagent: true, tool_use_id: "t2", status: "completed", summary: 'Background command "wait" completed (exit code 0)' }),
    sys({ subtype: "background_tasks_changed", tasks: [], waiting_task_ids: ["w1"] }),
  ];
  const goesOn = (marked: boolean) => [
    sys({ subtype: "background_tasks_changed", tasks: [{ task_id: "w1", task_type: "local_agent", description: "Ship the fix" }] }),
    sys({ subtype: "task_started", task_id: "w1", tool_use_id: "t1", description: "Ship the fix", is_backgrounded: true, task_type: "local_agent" }),
    sys({ subtype: "task_updated", task_id: "w1", patch: { status: "completed" } }),
    sys({ subtype: "task_notification", task_id: "w1", tool_use_id: "t1", status: "completed", summary: "The server is healthy and the 2 background workers are still running.", ...(marked ? { summary_is_report: true } : {}) }),
    sys({ subtype: "background_tasks_changed", tasks: [] }),
  ];
  it.each([["in one server", false, true], ["with a server update while it waited", true, true], ["from a Claude Code that does not mark reports (2.1.276)", true, false]])("a worker that waited, went on by itself and finished is finished, whatever words its report uses: %s", (_, swap, marked) => {
    let t = new ClaudeTranslator();
    expect(waits().flatMap((m) => t.step(m as any))).toEqual([{ kind: "workerNotice", taskId: "w1", text: expect.stringMatching(/^Worker NOT finished.*Ship the fix$/), noticeKind: "interim" }]);
    expect(t.workerViews()).toEqual([{ id: "w1", title: "Ship the fix", view: expect.objectContaining({ status: "interim" }), children: 0 }]);
    // Had it died here, its chat is told after a minute.
    expect(stallOf(t.workerViews()[0]!, facts(finished), at(30) + STALL_MS)).toMatch(/background work.*ended/);
    if (swap) {
      const was = JSON.parse(JSON.stringify(t.snapshot()));
      (t = new ClaudeTranslator()).restore(was);
    }
    const said = goesOn(marked).flatMap((m) => t.step(m as any));
    expect(said).toEqual([{ kind: "workerNotice", taskId: "w1", text: "Worker finished: Ship the fix", noticeKind: "finished" }]);
    expect(t.workerViews()[0]).toMatchObject({ children: 0, view: { status: "completed" } });
    expect(stallOf(t.workerViews()[0]!, facts(finished), at(30) + 10 * 60_000)).toBeNull();
    expect(t.takeRunning().workers).toEqual([]);
  });
});
