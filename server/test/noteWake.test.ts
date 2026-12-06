// A note addressed to the agent wakes it (reports/21-design, decision 3: the phone is notifications + notes, so a
// note is how Carl reaches the agent from it). A new open note starting "@agent", "agent:" or "claude," becomes a
// turn in Main once (the one conversation every surface continues); other notes, old notes and seen notes start nothing.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { cleanup } from "./helpers";
import { makeRig, until, type Rig } from "./longRig";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addressedAsk, newNotesForAgent } from "../noteWake";
import { notesNoun } from "../model/notes";

const addNote = (vault: string, text: string) => notesNoun(vault).actions.add!.run({ text }, "test");

let rig: Rig;
beforeAll(async () => {
  rig = await makeRig();
});
afterAll(() => {
  rig?.engine?.stop();
  cleanup(rig?.root);
});

describe("a note to the agent", () => {
  it("is told apart from a plain note", () => {
    const n = (t: string, status = "open") => ({ id: "x", status, user_draft: t });
    expect(addressedAsk(n("@agent rename hw4 to hw5"))).toBe("rename hw4 to hw5");
    expect(addressedAsk(n("Agent: what's due friday?"))).toBe("what's due friday?");
    expect(addressedAsk(n("claude, summarize lecture 7"))).toBe("summarize lecture 7");
    expect(addressedAsk(n("buy chalk"))).toBeNull();
    expect(addressedAsk(n("agenda for monday"))).toBeNull();
    expect(addressedAsk(n("@agent do it", "resolved"))).toBeNull();
    expect(addressedAsk(n("@agent"))).toBeNull();
    // Sent to a chat (the phone's Send to): addressed without the name, and a photo alone is enough.
    const photo = [{ source_path: ".vault-chat/attachments/d/p.jpg", source_kind: "image" }];
    expect(addressedAsk({ id: "x", status: "open", user_draft: "is 3b right?", to: "c1" })).toBe("is 3b right?");
    expect(addressedAsk({ id: "x", status: "open", user_draft: null, to: "c1", anchors: photo })).toBe("");
    expect(addressedAsk({ id: "x", status: "open", user_draft: "@agent", anchors: photo })).toBe("");
    expect(addressedAsk({ id: "x", status: "open", user_draft: null, anchors: photo })).toBeNull();
    expect(addressedAsk({ id: "x", status: "open", user_draft: null, to: "c1" })).toBeNull();
  });

  it("the first look only marks; a new addressed note starts one turn in Main, once", async () => {
    await addNote(rig.vault, "@agent an old ask from before");
    const other = `${rig.root}/other-vault`;
    expect(newNotesForAgent(other, [{ id: "pre", status: "open", user_draft: "@agent x" }])).toEqual([]);
    expect(newNotesForAgent(other, [{ id: "pre", status: "open", user_draft: "@agent x" }, { id: "new", status: "open", user_draft: "@agent y" }])).toEqual([{ id: "new", ask: "y" }]);
    await rig.engine.notesToAgent(); // marks what exists
    const turns = rig.backend.turns.length;
    await addNote(rig.vault, "buy chalk");
    await addNote(rig.vault, "@agent put hw4.md in the left pane");
    await rig.engine.notesToAgent();
    await until(() => rig.backend.turns.length > turns);
    expect(rig.backend.turns.length).toBe(turns + 1);
    const t = rig.backend.turns[turns];
    expect(String(t.texts?.join("\n") ?? t.text)).toContain('Carl left you a note');
    expect(String(t.texts?.join("\n") ?? t.text)).toContain("put hw4.md in the left pane");
    await rig.engine.notesToAgent();
    expect(rig.backend.turns.length).toBe(turns + 1);
  });

  it("a note sent to a chat with a photo starts a turn in that chat, the photo with it", async () => {
    const { convId, tid } = await rig.start("studying for the exam");
    rig.backend.end(tid);
    await rig.engine.notesToAgent();
    const rel = ".vault-chat/attachments/2026-12-06/phone-1.jpg";
    mkdirSync(join(rig.vault, ".vault-chat", "attachments", "2026-12-06"), { recursive: true });
    writeFileSync(join(rig.vault, ...rel.split("/")), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    const bad = await notesNoun(rig.vault).actions.add!.run({ text: "x", photos: ["nope.jpg"] }, "test");
    expect(bad.ok).toBe(false);
    const turns = rig.backend.turns.length + rig.backend.followUps.length;
    const r = await notesNoun(rig.vault).actions.add!.run({ text: "my answer to 3b", photos: [rel], to: convId }, "test");
    expect(r.ok, r.text).toBe(true);
    expect(r.text).toContain(`Sent to chat ${convId}`);
    await rig.engine.notesToAgent();
    await until(() => rig.backend.turns.length + rig.backend.followUps.length > turns);
    const t = [...rig.backend.turns, ...rig.backend.followUps].find((x) => JSON.stringify(x).includes("my answer to 3b"));
    expect(t?.threadId).toBe(tid);
    expect(JSON.stringify(t)).toContain(join(rig.vault, ...rel.split("/")));
    const open = (await (await import("../model/notes")).notesNoun(rig.vault).state.open!.read()) as any[];
    expect(open.find((n) => n.text === "my answer to 3b")).toMatchObject({ photos: [rel], to: convId });
  });
});
