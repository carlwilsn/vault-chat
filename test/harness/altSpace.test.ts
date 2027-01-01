// What the native app says of Alt+Space (src/dictation/altSpace.ts): an app without it and one that has not claimed it
// yet are told apart, and in both Win+Alt dictates until it is ready.
import { test } from "node:test";
import assert from "node:assert/strict";

const calls = new Map<string, (e: { payload: string }) => void>();
const sent: string[] = [];
const G = globalThis as any;
Object.defineProperty(G, "navigator", { configurable: true, value: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" } });
G.window ??= G;
let n = 0;
const back = new Map<number, (e: { payload: string }) => void>();
G.window.__TAURI_INTERNALS__ = {
  transformCallback: (fn: (e: { payload: string }) => void) => (back.set(++n, fn), n),
  invoke: async (cmd: string, a: any) => {
    if (cmd === "plugin:event|listen") calls.set(a.event, back.get(a.handler)!);
    if (cmd === "plugin:event|emit") sent.push(a.event);
    return 1;
  },
};
const { altSpaceReady, altSpaceState, hearAltSpace } = await import("../../src/dictation/altSpace.ts");

test("no answer, not claimed yet, taken, ready: each says so, and only ready stops Win+Alt", async () => {
  let pressed = 0;
  hearAltSpace(() => pressed++);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sent, ["alt-space-ask"]);
  assert.match(altSpaceState(), /no answer from the native app.*Win\+Alt dictates/);
  for (const [said, state, ready] of [["waiting", /not claimed Alt\+Space yet.*Win\+Alt dictates/, false], ["HotKey already registered", /taken by another program.*Win\+Alt dictates/, false], ["ready", /^ready$/, true]] as const) {
    calls.get("alt-space-key")!({ payload: said });
    assert.match(altSpaceState(), state);
    assert.equal(altSpaceReady(), ready, said);
  }
  calls.get("alt-space")!({ payload: "main" });
  calls.get("alt-space")!({ payload: "win-2" });
  assert.equal(pressed, 1, "only this window's press");
});
