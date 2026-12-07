// The phone's Send: photos Carl takes go into a chat as his own message (the laptop composer's send intent, the
// pictures inline as a paste's), never a note. The agent's way to put pictures in a chat is box:chats post {images}.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup } from "./helpers";
import { makeRig, until, type Rig } from "./longRig";

// A 1×1 JPEG's first bytes are enough: the box stores what arrives and hands the path to the turn.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]).toString("base64");

let rig: Rig;
beforeAll(async () => {
  rig = await makeRig();
});
afterAll(() => {
  rig?.engine?.stop();
  cleanup(rig?.root);
});

const allTurns = () => [...rig.backend.turns, ...rig.backend.followUps];

describe("Send from the phone", () => {
  it("lands in the chat as Carl's message from his phone, the photos as its pictures", async () => {
    const { convId, tid } = await rig.start("studying for the exam");
    rig.backend.end(tid);
    const before = allTurns().length;
    const out = await rig.engine.intent({ type: "send", convId, clientId: "phone-t1", text: "is 3b right?", images: [{ mime: "image/jpeg", dataBase64: JPEG }, { mime: "image/jpeg", dataBase64: JPEG }], client: "phone" });
    expect(out).toMatchObject({ ok: true, convId, images: 2 });
    await until(() => allTurns().length > before);
    const t = allTurns().find((x) => JSON.stringify(x).includes("is 3b right?"));
    expect(t?.threadId).toBe(tid);
    expect(t.images).toHaveLength(2);
    for (const p of t.images as string[]) {
      expect(p).toContain(join(rig.vault, ".vault-chat", "captures"));
      expect(existsSync(p)).toBe(true);
    }
    expect(String(t.context)).toContain("[Carl, on his phone]");
    expect(t.request).toMatchObject({ device: "phone" });
  });

  it("box:chats post carries images by vault path, as the phone's pictures arrive", async () => {
    const { convId, tid } = await rig.start("a second chat");
    rig.backend.end(tid);
    const rel = ".vault-chat/attachments/2026-12-06/board.jpg";
    mkdirSync(join(rig.vault, ".vault-chat", "attachments", "2026-12-06"), { recursive: true });
    writeFileSync(join(rig.vault, ...rel.split("/")), Buffer.from(JPEG, "base64"));
    const ctl = (rig.engine as any).chatsCtl(rig.vault, "", {});
    const before = allTurns().length;
    const r = await ctl.post(convId, "check this board photo", [rel, "nope.jpg"]);
    expect(r.ok, r.text).toBe(true);
    expect(r.text).toContain("with 1 of 2 image(s)");
    await until(() => allTurns().length > before);
    const t = allTurns().find((x) => JSON.stringify(x).includes("check this board photo"));
    expect(t.images).toEqual([join(rig.vault, ...rel.split("/"))]);
  });
});
