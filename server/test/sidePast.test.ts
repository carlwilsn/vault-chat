import { expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatAsText, sessionTokens } from "../engine/sidePast";
import { historyNoun } from "../model/history";
import type { ChatMessage } from "../../src/store";

const m = (role: string, content: string, more: object = {}) => ({ role, content, ...more }) as ChatMessage;

it("a chat as text: all that was said, in order, steps in a line and only the last ones with what they gave", () => {
  const steps = Array.from({ length: 10 }, (_, i) => ({ name: "Read", input: { path: `f${i}` }, result: `R${i}-` }));
  const t = chatAsText([m("user", "Call it Marigold."), m("assistant", "Done.", { toolCalls: steps }), m("system", "a line", { system: true }), m("user", "due March 14", { attachments: [{}] })], "c1");
  expect(t.indexOf("Carl: Call it Marigold.")).toBeLessThan(t.indexOf("You: Done."));
  expect(t).toMatch(/due March 14\n\[1 attached, not shown here\]/);
  expect(t).toContain('[Read {"path":"f0"}]');
  expect(t).not.toContain("R1-");
  expect(t).toContain("R2-");
  expect(t).not.toContain("a line");
  expect(chatAsText([], "c1")).toBe("");
});

it("a long one keeps its newest part and the last summary before the cut, within its size", () => {
  const many = Array.from({ length: 400 }, (_, i) => m(i % 2 ? "assistant" : "user", `#${i} ${"x".repeat(1000)}`));
  many.splice(100, 0, m("system", "", { system: true, compaction: { summary: "OLD SUMMARY" } }));
  many.splice(390, 0, m("system", "", { system: true, compaction: { summary: "NEWER, all of it still here as said" } }));
  const t = chatAsText(many, null);
  expect(t.length).toBeLessThan(125_000);
  expect(t).toContain("#399 ");
  expect(t).not.toContain("#99 ");
  expect(t).toContain("OLD SUMMARY");
  expect(t).not.toContain("NEWER");
});

it("a session's size: its last answer's count and what came since, a summary starts it over, unknown is long", () => {
  const f = join(mkdtempSync(join(tmpdir(), "vc-size-")), "s.jsonl");
  const put = (...e: object[]) => writeFileSync(f, e.map((x) => `${JSON.stringify(x)}\n`).join(""));
  const answer = (n: number, more: object = {}) => ({ type: "assistant", message: { usage: { input_tokens: 10, cache_read_input_tokens: n, output_tokens: 5 } }, ...more });
  put(answer(1000), answer(300_000), { type: "attachment", pad: "é".repeat(3 << 20) });
  expect(sessionTokens(f)).toBeGreaterThan(300_000);
  put(answer(300_000), { type: "user", message: { content: "y".repeat(4000) } });
  expect(sessionTokens(f)).toBeGreaterThan(301_000);
  expect(sessionTokens(f)).toBeLessThan(301_200);
  put(answer(300_000), { type: "system", subtype: "compact_boundary", compactMetadata: { postTokens: 9000 } }, answer(400_000, { isSidechain: true }));
  expect(sessionTokens(f)).toBe(9000);
  expect(sessionTokens(`${f}.gone`)).toBe(Infinity);
});

// 12-28: it named box:chats read, which gives at most the last 50 messages: nothing old was in reach.
it("what is left out can be reached: the search over the whole chat, never a read of its last messages", () => {
  const many = Array.from({ length: 400 }, (_, i) => m(i % 2 ? "assistant" : "user", i === 2 ? "booked at Harbour Cycles" : `#${i} ${"x".repeat(1000)}`));
  const t = chatAsText(many, "c1");
  expect(t).not.toContain("Harbour");
  const [, plugin, action, args] = /PluginAct \{plugin: "([^"]+)", action: "([^"]+)", args: \{(\w+):/.exec(t)!;
  expect([plugin, action, args]).toEqual(["box:history", "transcript", "query"]);
  const noun = historyNoun({ vault: "/nowhere", conv: "c1" });
  expect(noun.actions![action!]).toMatchObject({ readOnly: true, args: { required: [args] } });
});
