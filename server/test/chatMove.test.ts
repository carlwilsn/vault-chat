// Moving a chat into a project and out again (box:chats move; the chat list's "Move to project…" is the same engine
// path through the moveConversation intent). On a fake backend, through the real engine:
//   - the chat keeps its id, its log and its thread; only its place (`project`) changes, and the list shows it there;
//   - a move asked for in the middle of the chat's own turn cuts nothing: no interrupt, the turn runs on, and the
//     thread's new instructions are handed to the runtime (retell) to take hold at its next session start;
//   - its next turn carries the project's memory and the one-off line that it moved;
//   - "main" takes it back out; Main, a project's thread and an unknown project are refused.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { cleanup, seedProject } from "./helpers";
import { makeRig, until, type Rig } from "./longRig";

let rig: Rig;
const retold: { tid: string; text: string }[] = [];
beforeAll(async () => {
  rig = await makeRig();
  (rig.backend as any).retell = (tid: string, text: string) => retold.push({ tid, text });
  seedProject(rig.vault, "optics", { folder: "Optics", memory: "- Lens notes live in lenses.md\n" });
});
afterAll(async () => {
  rig?.engine?.stop();
  cleanup(rig?.root);
});

const out = (r: any) => String(r?.text ?? "");
const act = (tid: string, action: string, args: Record<string, unknown>) => rig.backend.call(tid, "PluginAct", { plugin: "box:chats", action, args });

describe("box:chats move", () => {
  it("moves the asking chat mid-turn without cutting it, then its next turn has the project", async () => {
    const s = await rig.start("Fix the YouTube background playback.");
    const before = await rig.readConv(s.convId);
    expect(before.project).toBeUndefined();
    const threadId = before.threadId;
    // Its own turn is running: the move comes from inside it (Carl: "move this chat into Optics").
    const r = await act(s.tid, "move", { project: "Optics" });
    expect(r.ok).toBe(true);
    expect(out(r)).toMatch(/This chat is now in project optics/);
    const after = await rig.readConv(s.convId);
    expect(after.project).toBe("optics");
    // Same chat, same thread, same transcript; nothing was interrupted and the turn still runs.
    expect(after.id).toBe(s.convId);
    expect(after.threadId).toBe(threadId);
    expect(after.messages.some((m: any) => m.role === "user" && /YouTube background/.test(m.content))).toBe(true);
    expect(rig.backend.interrupts).not.toContain(s.tid);
    expect(after.state).toBe("running");
    // The thread's instructions now say where it is, for its next session start.
    expect(retold.at(-1)).toEqual({ tid: threadId, text: expect.stringContaining('project "Optics"') });
    // The list (box:chats) shows it under the project.
    const list = await act(s.tid, "list", { limit: 5 });
    expect(out(list)).not.toContain(s.convId); // the asking chat is not in its own list…
    const p = await act(s.tid, "project", { project: "optics" });
    expect(out(p)).toMatch(/Fix the YouTube background playback/); // …but the project's chats have it
    // The turn ends as usual; the next one carries the project's memory and the line that it moved.
    rig.backend.end(s.tid);
    await until(async () => (await rig.readConv(s.convId))?.state !== "running");
    const n = rig.backend.turns.length;
    await rig.engine.message({ convId: s.convId, text: "Where were we?" });
    await until(() => rig.backend.turns.length > n);
    const t = rig.backend.turns[n];
    expect(t.threadId).toBe(s.tid);
    expect(t.context).toContain("Lens notes live in lenses.md");
    expect(t.context).toMatch(/Carl moved this chat into the project "Optics"/);
    rig.backend.end(s.tid);
    await until(async () => (await rig.readConv(s.convId))?.state !== "running");
  });

  it("the app's intent moves another chat back out (main), and says when nothing changes", async () => {
    const s = await rig.start("A chat in Optics.", { convId: "sep-optics-chat", project: "optics" });
    rig.backend.end(s.tid);
    await until(async () => (await rig.readConv(s.convId))?.state !== "running");
    expect((await rig.readConv(s.convId)).project).toBe("optics");
    expect(await rig.engine.intent({ type: "moveConversation", convId: s.convId, project: "main" })).toMatchObject({ ok: true, project: null });
    expect((await rig.readConv(s.convId)).project).toBeUndefined();
    const t = await rig.start("Another chat.");
    const again = await act(t.tid, "move", { id: s.convId, project: "main" });
    expect(out(again)).toMatch(/already a loose chat/);
    rig.backend.end(t.tid);
    await until(async () => (await rig.readConv(t.convId))?.state !== "running");
  });

  it("refuses Main, a project's own thread and a project that does not exist, and makes none", async () => {
    const s = await rig.start("Move tests.");
    expect(await act(s.tid, "move", { id: "main", project: "optics" })).toMatchObject({ ok: false });
    expect(out(await act(s.tid, "move", { id: "project-optics", project: "main" }))).toMatch(/places themselves/);
    expect(out(await act(s.tid, "move", { project: "Nope" }))).toMatch(/no project "Nope"/);
    expect(out(await act(s.tid, "move", {}))).toMatch(/needs project/);
    expect((await rig.readConv(s.convId)).project).toBeUndefined();
    expect(await rig.engine.intent({ type: "moveConversation", convId: "no-such-chat", project: "optics" })).toMatchObject({ ok: false });
    rig.backend.end(s.tid);
    await until(async () => (await rig.readConv(s.convId))?.state !== "running");
  });
});
