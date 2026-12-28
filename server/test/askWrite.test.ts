// Ctrl+K changing the app (Carl, 2026-11-17: "turn off the snail, make it say shail" ended in "ask me again in
// Main"). The box's agent changes the app's state with the same model actions the app calls (PluginAct box:pages,
// box:settings, box:workspace); what is too big for the box it says, and starts no other chat. No vault-plugin overlay (constitution 2.1, 2026-11-23).
// The side runner here is a stand-in for the model: it calls the tools the engine bound to the request, as the CLI would.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRig, until, type Rig } from "./longRig";
import { cleanup } from "./helpers";

let rig: Rig;
const sides: any[] = [];
/** What the "model" does with a request: called with the engine's tool handler and the request. */
let script: (call: (name: string, args: unknown) => Promise<{ ok: boolean; text: string }>, o: any) => Promise<string> = async () => "ok";
const results = new Map<string, { text: string; done: boolean }>();

const CURSOR = (word: string) =>
  `<!doctype html><title>${word} cursor</title><meta name="vc-mount" content="in-process">\n<script type="module">export function mount(el, api) {}</script>\n`;

beforeAll(async () => {
  rig = await makeRig();
  const b = rig.backend as any;
  b.paths = { sessionsDir: join(rig.root, "pi", "sessions"), instrDir: join(rig.root, "pi", "instr") };
  b.threadSource = () => null;
  b.side = {
    start: async (o: any) => {
      sides.push(o);
      const id = `side${sides.length}`;
      results.set(id, { text: "", done: false });
      const call = async (name: string, args: unknown) => {
        if (!o.hostTools.some((t: any) => t.name === name)) return { ok: false, text: `${name} is not bound` };
        return b.h.sideTool(o.you?.convId ?? null, name, args, new AbortController().signal);
      };
      void script(call, o).then((text) => results.set(id, { text, done: true }));
      return { id, text: "", v: 0, done: false, error: null, file: null };
    },
    wait: async (id: string) => {
      await until(() => results.get(id)!.done, 30_000);
      return { id, text: results.get(id)!.text, v: 1, done: true, error: null, file: null };
    },
  };
});
afterAll(() => {
  rig?.engine.stop();
  cleanup(rig?.root);
});

const ask = async (text: string, path?: string) => {
  const r = await rig.engine.sideStart({ kind: "inline", text, editable: true, doc: { text: "Hi\n", from: 0, to: 0, ...(path ? { path } : {}) } });
  expect(r.ok).toBe(true);
  return (rig.backend as any).side.wait(r.id);
};
const plugins = () => join(rig.vault, "pages");

describe("Ctrl+K on the box", () => {
  it("what he asked reaches the edit: it decides whether one may go past his selection", async () => {
    script = async () => "Done.";
    const doc = { text: "Hi\n", from: 0, to: 0, ask: "organize this file" };
    const r = await rig.engine.sideStart({ kind: "inline", text: "organize this file", editable: true, doc });
    await (rig.backend as any).side.wait(r.id);
    expect(sides.at(-1).doc).toEqual(doc);
  });
});

describe("Ctrl+K can change the app", () => {
  it("lists the model actions for the box; nothing that starts another chat, no plugin-writing overlay", async () => {
    script = async () => "ok";
    await ask("what tools?");
    const names = sides.at(-1).hostTools.map((t: any) => t.name);
    for (const n of ["PluginAct", "ProposeEdit"]) expect(names).toContain(n);
    expect(names).not.toContain("Handoff");
    expect(names).not.toContain("PluginWrite");
  });

  it("\"turn off the snail cursor\": the same box:pages action the app calls", async () => {
    mkdirSync(plugins(), { recursive: true });
    writeFileSync(join(plugins(), "snail-cursor.html"), CURSOR("snail"));
    script = async (call) => {
      const off = await call("PluginAct", { plugin: "box:pages", action: "disable", args: { plugin: "snail-cursor" } });
      expect(off.ok).toBe(true);
      return "Done: the snail cursor is off.";
    };
    const done = await ask("turn off the snail cursor");
    expect(done.text).not.toMatch(/Main/);
    const { pluginDesired } = await import("../supervisor");
    expect(pluginDesired(rig.vault, "pages/snail-cursor.html").state).toBe("stopped");
  });
});
