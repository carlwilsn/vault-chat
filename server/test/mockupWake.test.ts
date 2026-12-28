// A change in the Mockup (bin/mockup) that clashes or fails its checks wakes the chat that put it in, each time, by the
// box's own durable wait, until the change is out of it.
import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup } from "./helpers";
import { makeRig, until, type Rig } from "./longRig";
import { ClaudeCodeBackend } from "../engine/claude/backend";
import { readWakes } from "../engine/wakes";

let rig: Rig;
beforeAll(async () => {
  rig = await makeRig();
});
afterAll(async () => {
  rig?.engine?.stop();
  cleanup(rig?.root);
});

it("wakes the chat at each thing the Mockup says about its change, and stops when the change is out", async () => {
  const s = await rig.start("Put the change in the Mockup");
  rig.backend.end(s.tid);
  await until(async () => (await rig.readConv(s.convId))?.state !== "running");
  const told = join(rig.root, "mockup", "told");
  mkdirSync(told, { recursive: true });
  const file = join(told, "voice.result");
  const events: any[] = [];
  const after = (command: string, out: string) => (ClaudeCodeBackend.prototype as any).shipSubmitted.call({ live: new Map(), ev: (e: any) => events.push(e) }, s.tid, "Bash", { command }, out);
  after("grep -n x notes.md", `the box waits on ${file} for you`);
  expect(events).toEqual([]);
  after("bin/mockup add agent/voice", `in agent/voice\nthe box waits on ${file} for you\n`);
  expect(events).toMatchObject([{ kind: "shipSubmitted", name: "voice", mockup: true, result: file }]);
  (rig.engine as any).onEvent(events[0]);

  const mine = () => readWakes(rig.vault).filter((w) => w.ship?.result === file);
  const say = (text: string, at: number) => (writeFileSync(file, text), utimesSync(file, at / 1000, at / 1000));
  const now = Date.now();
  for (const [i, text] of ["agent/voice clashes with agent/notes in src/a.ts", "agent/voice would not pass the ship"].entries()) {
    const before = rig.backend.turns.length;
    say(text, now + (i + 1) * 60_000);
    await (rig.engine as any).tickWakes();
    await until(() => rig.backend.turns.length === before + 1);
    expect(JSON.stringify(rig.backend.turns.at(-1))).toContain(text);
    rig.backend.end(s.tid);
    await until(async () => (await rig.readConv(s.convId))?.state !== "running");
    // Said once, and still waiting for the next.
    await (rig.engine as any).tickWakes();
    expect(rig.backend.turns).toHaveLength(before + 1);
    expect(mine()).toHaveLength(1);
  }
  const before = rig.backend.turns.length;
  say("gone: agent/voice is on main.", now + 300_000);
  await (rig.engine as any).tickWakes();
  expect(mine()).toEqual([]);
  expect(rig.backend.turns).toHaveLength(before);
});
