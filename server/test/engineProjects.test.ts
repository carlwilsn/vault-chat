// Projects are plain groupings, and the agent works directly (Carl, 2026-10-18).
// On a fake pi, through the real engine and the box's voice routes:
//   - no agent tool makes a project on its own or moves a chat (pi or voice; voice's Ask
//     carries only Carl's request; his explicit ask is OpenProject, openProject.test.ts);
//     Carl's own choice in the app applies directly (box:chats move is his ask, chatMove.test.ts);
//   - a project is context, not a boundary: a chat in project X edits a file
//     of project Y like any vault file;
//   - every thread is told the size rule, do-it-now and read-back;
//   - the notes tools (list, create, update in place, resolve, reopen, delete)
//     are pi's, read back from the file; voice reaches them through pi (Ask);
//   - ScheduleWake never adds the same wake twice.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, seedProject } from "./helpers";
import { makeRig, until, type Rig } from "./longRig";

let rig: Rig;
beforeAll(async () => {
  rig = await makeRig();
});
afterAll(async () => {
  rig?.engine?.stop();
  cleanup(rig?.root);
});

const out = (r: any) => String(r?.text ?? "");
const toolNames = (i: number) => ((rig.backend.threads[i]?.tools ?? []) as any[]).map((t) => t.name);
const settle = async (s: { convId: string; tid: string }) => {
  rig.backend.end(s.tid);
  await until(async () => (await rig.readConv(s.convId))?.state !== "running");
};
const sideCall = (convId: string, name: string, args: any) => rig.backend.h.sideTool(convId, name, args);

describe("projects: only Carl decides what is a project", () => {
  it("pi has no tool that makes a project or moves a chat; box:chats reads them", async () => {
    const s = await rig.start("Fix the typo in notes/a.md.");
    const names = toolNames(rig.backend.threads.length - 1);
    for (const t of ["SetProject", "ProjectMemory", "Plan", "ProjectCost"]) expect(names).not.toContain(t);
    expect(names).not.toContain("ListProjects");
    // A model that calls one anyway: refused, nothing made, the chat untouched.
    const r = await rig.backend.call(s.tid, "SetProject", { name: "Typos" });
    expect(r.ok).toBe(false);
    expect(existsSync(join(rig.vault, "agent-projects", "typos"))).toBe(false);
    expect((await rig.readConv(s.convId)).project).toBeUndefined();
    await settle(s);
  });

  it("no auto-project: an ordinary message (laptop, phone or voice) makes none", async () => {
    const s = await rig.start("Start a big new research effort on coconut detection.");
    expect((await rig.readConv(s.convId)).project).toBeUndefined();
    await settle(s);
    expect(existsSync(join(rig.vault, "agent-projects"))).toBe(false);
  });

  it("Carl's own choice (+ New project, then the list's Move to project…) makes the project and moves the chat, directly", async () => {
    const s = await rig.start("A chat with no project.");
    await settle(s);
    const { createProjectWithThread } = await import("../projectRoutes");
    expect(await createProjectWithThread(rig.vault, { name: "Coconut" })).toMatchObject({ ok: true, slug: "coconut" });
    expect(await rig.engine.intent({ type: "moveConversation", convId: s.convId, project: "Coconut" })).toEqual({ ok: true, convId: s.convId, project: "coconut" });
    expect((await rig.readConv(s.convId)).project).toBe("coconut");
    // A project is a folder with its own conversation: a new folder of that name, its memory file, nothing else.
    expect(existsSync(join(rig.vault, "Coconut", ".vault-chat", "project-memory.md"))).toBe(true);
    for (const f of ["plan.md", "progress.md", "project.md"]) expect(existsSync(join(rig.vault, "Coconut", ".vault-chat", f))).toBe(false);
    expect(existsSync(join(rig.vault, "agent-projects"))).toBe(false);
    // box:chats (pi) now shows it with this chat.
    const t = await rig.start("Which projects do I have?");
    const r = await rig.backend.call(t.tid, "PluginRead", { plugin: "box:chats", state: "projects" });
    expect(out(r).replace(/\\"/g, '"')).toMatch(/- Coconut \(coconut\), the folder \S.*Coconut: 2 chat\(s\): "Coconut", "A chat with no project."/);
    await settle(t);
  });

  it("a project is context, not a boundary: a chat in project X edits a file of project Y", async () => {
    const psych = seedProject(rig.vault, "psych-221", { folder: "Psych 221", agents: "Essays in APA style.\n" });
    writeFileSync(join(psych, "reading-list.md"), "- Kahneman\n");
    const threads = rig.backend.threads.length;
    const s = await rig.start("Add Tversky to the Psych 221 reading list.", { project: "coconut" });
    const th = rig.backend.threads[threads];
    // The project's one thread (src/threads.ts).
    expect(s.convId).toBe("project-coconut");
    expect((await rig.readConv(s.convId)).project).toBe("coconut");
    // The working directory is the project's folder; the instructions say the rest is open to it.
    expect(th.cwd).toBe((await import("../projectFolders")).registeredFolder(rig.vault, "coconut"));
    expect(th.instructions).toContain('This is the thread of Carl\'s project "Coconut"');
    expect(th.instructions).toContain("A project is context, not a wall: from any thread you may read and write anywhere the sandbox lets you");
    // pi's own write/edit tools: the path guard lets a project-X chat write project Y's files.
    const { guardToolCall } = await import("../engine/policy.mjs" as any);
    const opts = { cwd: rig.vault, home: rig.root, denyRead: [join(rig.root, "secrets")], denyWrite: [join(rig.vault, ".vault-chat", "conversations")] };
    expect(guardToolCall("edit", { path: "agent-projects/psych-221/reading-list.md" }, opts)).toBeNull();
    expect(guardToolCall("write", { path: join(rig.vault, "agent-projects", "psych-221", "project.md") }, opts)).toBeNull();
    await settle(s);
  });
});

describe("direct action, sized to the ask, read back", () => {
  it("every thread is told: where the constitution is, small asks in place (git is the undo), long work in the background, read back before claiming", async () => {
    const s = await rig.start("Make the section 7 figure clearer in course-notes.html.");
    const instr = String(rig.backend.threads.at(-1).instructions);
    expect(instr).toContain("Changing vault-chat's own code: read its constitution first");
    expect(instr).not.toContain("1. Code is fluid.");
    expect(instr).toContain("One worker per change, started the moment he asks, never queued behind another change: up to 3 run at once");
    expect(instr).toContain("A small vault ask (an edit, a fix, a note, a quick question) is done now, directly, in the real file, in place: no copy of the file, no sandbox, no plan or progress files, no test suite, browser checks or hashes");
    expect(instr).toContain("the vault autosaves to git, so git is the undo.");
    expect(instr).toContain("Long work runs in the background, never inside your turn");
    expect(instr).toContain("Read back before you claim: confirm an edit from the tool's output or by re-reading the file");
    // One rule each: no "not as a background job" against "over half a minute → background"; no removed tools.
    expect(instr).not.toMatch(/not as a mission, a schedule or a background job|WaitFor|Ledger|Delegate|PluginWrite|quick fan-out|headless/);
    // No ceremony tools or modes: no keep-going, no Done verifier, no project tools ("Done means …" is the constitution's).
    expect(instr).not.toMatch(/KeepWorking|keep-going|\bDone\b(?! means)|\bBlocked\b|Done means proved|SetProject|ProjectMemory|plan\.md/);
    await settle(s);
  });

  it("a reminder the agent sets itself: Carl's chat shows none of its words, waiting or fired; the agent still reads them", async () => {
    // One that reads like a line the box writes for Carl: still the agent's own.
    const reason = "Worker finished? Carl asked for hours of good work overnight: check what landed";
    const s = await rig.start("Work through the night.");
    expect(out(await rig.backend.call(s.tid, "ScheduleWake", { in: "1h", reason }))).toContain(reason);
    await settle(s);
    const { conversationsSummary } = await import("../phoneData");
    const row = () => (conversationsSummary(rig.vault) as any).conversations.find((c: any) => c.id === s.convId);
    expect(row().state).toBe("sleeping");
    expect(JSON.stringify(row())).not.toContain("overnight");
    const { readWakes, wakesPath } = await import("../engine/wakes");
    const turns = rig.backend.turns.length;
    writeFileSync(wakesPath(rig.vault), JSON.stringify(readWakes(rig.vault).map((w) => (w.conv === s.convId ? { ...w, at: Date.now() - 1 } : w))));
    await until(() => rig.backend.turns.length > turns);
    expect(rig.backend.turns.at(-1).texts.join("\n")).toContain(`Wake: ${reason}`);
    const mine = async () => ((await rig.readConv(s.convId)).messages as any[]).filter((m) => String(m.content).includes("overnight"));
    await until(async () => (await mine()).length > 0);
    expect((await mine()).map((m) => [m.system, m.hidden])).toEqual([[true, true]]);
    expect(JSON.stringify(row())).not.toContain("overnight");
    const { readChatText } = await import("../context/tools");
    expect(readChatText([await rig.readConv(s.convId)], "self", s.convId).text).toContain(reason);
    await settle({ convId: s.convId, tid: rig.backend.turns.at(-1).threadId });
  });

  it("ScheduleWake never sets the same wake twice", async () => {
    const s = await rig.start("Remind me to check the run.");
    const a = await rig.backend.call(s.tid, "ScheduleWake", { in: "1h", reason: "check the run" });
    expect(out(a)).toMatch(/^Wake set for/);
    await settle(s);
    const t = await rig.start("Check the run in an hour.", { convId: s.convId });
    const b = await rig.backend.call(t.tid, "ScheduleWake", { in: "2h", reason: "Check the run" });
    expect(out(b)).toMatch(/^A wake is already set for .* \("check the run"\); no second one was added/);
    const c = await rig.backend.call(t.tid, "ScheduleWake", { in: "1h", reason: "something else" });
    expect(out(c)).toMatch(/no second one was added/);
    const { readWakes } = await import("../engine/wakes");
    expect(readWakes(rig.vault).filter((w) => w.conv === s.convId)).toHaveLength(1);
    await settle(t);
  });
});

it("validates existing wait targets against the owning native conversation, never arbitrary ids", async () => {
  const { writeJobs } = await import("../engine/jobs");
  const { addWake } = await import("../engine/wakes");
  const s = await rig.start("Keep working on owned native wait fixture");
  const t = await rig.start("Different conversation");
  writeJobs({ logDir: join(rig.root, "jobs"), wrap: null, env: {} }, [{ id: "known-job", conv: s.convId, name: "owned", command: "inert", startedAt: Date.now(), timeoutS: 60, state: "running" }]);
  const wake = addWake(rig.vault, { conv: s.convId, at: Date.now() + 60000, reason: "User-requested reminder" });
  expect(await rig.backend.h.continuationWait(s.tid, { kind: "job", id: "known-job" })).toBe(true);
  expect(await rig.backend.h.continuationWait(t.tid, { kind: "job", id: "known-job" })).toBe(false);
  expect(await rig.backend.h.continuationWait(s.tid, { kind: "job", id: "forged" })).toBe(false);
  expect(await rig.backend.h.continuationWait(s.tid, { kind: "wake", id: wake.id })).toBe(true);
  expect(await rig.backend.h.continuationWait(t.tid, { kind: "wake", id: wake.id })).toBe(false);
  await settle(s); await settle(t);
});

describe("notes: one thing, editable in place, on pi and on voice", () => {
  const file = () => join(rig.vault, ".vault-chat", "notes.jsonl");
  const notes = async () => (await import("../../src/notes")).readNotes(rig.vault);

  it("pi reaches notes as the box's state (box:notes), not six note tools, and is told where notes live", async () => {
    const s = await rig.start("add a note: buy chalk");
    const names = toolNames(rig.backend.threads.length - 1);
    for (const t of ["PluginRead", "PluginAct"]) expect(names).toContain(t);
    for (const t of ["ListNotes", "CreateNote", "UpdateNote", "ResolveNote", "ReopenNote", "DeleteNote"]) expect(names).not.toContain(t);
    expect(String(rig.backend.threads.at(-1).instructions)).toContain(".vault-chat/notes.jsonl");
    expect(String(rig.backend.threads.at(-1).instructions)).toContain("the box's noun box:notes (PluginRead reads them; PluginAct add");
    const added = await rig.backend.call(s.tid, "PluginAct", { plugin: "box:notes", action: "add", args: { text: "buy chalk" } });
    expect(added.ok).toBe(true);
    const read = out(await rig.backend.call(s.tid, "PluginRead", { plugin: "box:notes" }));
    expect(read).toContain("buy chalk");
    const id = /"id": "([^"]+)"/.exec(read)![1]!;
    expect((await rig.backend.call(s.tid, "PluginAct", { plugin: "box:notes", action: "delete", args: { id } })).ok).toBe(true);
    await settle(s);
  });

  // The notes noun (server/model/notes.ts): the old note tool names are gone; box:notes is the one way.
  it("pi: add, edit in place (no second note), resolve, reopen, delete through box:notes — each read back from the file", async () => {
    const s = await rig.start("Make me a list note of what to bring.");
    const act = (action: string, args: Record<string, unknown>) => rig.backend.call(s.tid, "PluginAct", { plugin: "box:notes", action, args });
    expect((await rig.backend.call(s.tid, "CreateNote", { text: "x" })).ok).toBe(false);
    let r = await act("add", { text: "Bring: chalk" });
    expect(r.ok).toBe(true);
    const id = /Saved note (\S+) /.exec(out(r))![1]!;
    expect(out(r)).toContain(".vault-chat/notes.jsonl");
    expect(out(await rig.backend.call(s.tid, "PluginRead", { plugin: "box:notes" }))).toContain("Bring: chalk");
    // "NO! The LIST THE LIST YOU MADE": the fix goes into the same note.
    r = await act("edit", { id, text: "Bring: chalk, eraser, laptop charger" });
    expect(r.ok).toBe(true);
    expect(out(r)).toContain(`Updated note ${id} in place`);
    let all = await notes();
    expect(all.filter((n) => n.status !== "cleared")).toHaveLength(1);
    expect(all.find((n) => n.id === id)!.user_draft).toBe("Bring: chalk, eraser, laptop charger");
    expect(out(await act("resolve", { id }))).toContain(`Resolved note ${id} in .vault-chat/notes.jsonl.`);
    expect(out(await act("reopen", { id }))).toContain(`Reopened note ${id} in .vault-chat/notes.jsonl.`);
    expect(out(await act("delete", { id }))).toMatch(new RegExp(`Deleted note ${id} in \\.vault-chat/notes\\.jsonl\\. It is gone from the Notes panel`));
    expect(out(await rig.backend.call(s.tid, "PluginRead", { plugin: "box:notes" }))).not.toContain(id);
    // Errors say nothing changed.
    r = await act("edit", { id: "nope", text: "x" });
    expect(r.ok).toBe(false);
    expect(out(r)).toMatch(/Error: no note with id "nope".*nothing changed/);
    all = await notes();
    expect(all.find((n) => n.id === id)!.status).toBe("cleared");
    expect(readFileSync(file(), "utf8")).toContain(id);
    await settle(s);
  });

});

it("a native timer completion waits for foreground settlement, never steering or interrupting it", async () => {
  const s = await rig.start("Foreground work owns this turn");
  const before = rig.backend.turns.length, queued = rig.backend.followUps.length;
  await rig.engine.fireWake({ conv: s.convId, id: "owned-wake-priority", at: Date.now(), reason: "Owned completion" });
  expect(rig.backend.turns).toHaveLength(before);
  expect(rig.backend.followUps).toHaveLength(queued);
  expect(rig.backend.interrupts).not.toContain(s.tid);
  // There need not be an observable idle gap: the existing turn-end waiter
  // starts the queued callback immediately after foreground settlement.
  rig.backend.end(s.tid);
  await until(() => rig.backend.turns.length === before + 1);
  expect(rig.backend.turns.at(-1).completion).toEqual({ kind: "wake", id: "owned-wake-priority" });
  await settle(s);
});
