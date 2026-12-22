// The chat's steps (Carl 12-22: "the chain of thoughts and tool calls looks ugly"): every unbroken run of thoughts and
// tool calls between two pieces of visible text is one collapsed row counting its calls, over message boundaries and
// while it streams; the lines the box puts in (a ship's result, a worker's end, a reminder) are that row's own line,
// with one thin icon and no emoji.
import { test } from "node:test";
import assert from "node:assert/strict";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

installFakeTauri(makeTempVault("vc-chatsteps-"));
(globalThis as any).React = React;
const rows = await import("../../src/chatRows.ts");
const { MessageBubble, StepsRow } = await import("../../src/plugins/chat-rows/rows.tsx");
await import("../../src/plugins/chat-rows/tail.tsx");
const { noticeLook } = await import("../../src/plugins/chat-rows/notice.ts");
const { chatRowsOffers } = await import("../../src/plugins/chat-rows/index.ts");
const { useStore } = await import("../../src/store.ts");
const { rowOpenParts } = await import("../../src/rowOpen.ts");

const text = (content: string) => ({ role: "assistant", content }) as any;
const thought = (thinking = "hm") => ({ role: "assistant", content: "", thinking }) as any;
const calls = (...names: string[]) => ({ role: "assistant", content: "", toolCalls: names.map((name, i) => ({ id: `${name}${i}`, name, input: { command: `run ${name}` }, result: "ok" })) }) as any;
const no = () => false;
const shape = (ms: any[], endsAfter?: (i: number) => boolean) => rows.rowItems(ms, no, endsAfter).map((r) => (r.steps ? r.of : r.index));
const html = (messages: any[], of: number[], live?: any) => renderToStaticMarkup(createElement(StepsRow, { messages, of, index: of[0] ?? 0, live }));

test("every unbroken run of thoughts and tool calls is one row; what must stay visible ends it", () => {
  const ms = [text("a"), calls("Bash", "Read"), thought(), calls("Edit"), text("b"), thought(), text("c"), calls("Bash")];
  assert.deepEqual(shape(ms), [0, [1, 2, 3], 4, [5], 6, [7]]);
  const card = { role: "assistant", content: "**Apple or pear?**", askOptions: [{ answer: "pear" }] };
  const error = { role: "assistant", system: true, content: "Couldn't get a reply", failed: true };
  const image = { role: "assistant", content: "", attachments: [{}] };
  assert.deepEqual(shape([calls("AskUser"), card, thought(), error, thought(), image, thought()]), [[0], 1, [2], 3, [4], 5, [6]]);
  assert.deepEqual(shape([calls("Agent"), thought(), calls("Bash")], (i) => i === 0), [[0], [1, 2]], "a worker's row under the first ends its run");
  assert.deepEqual(shape([calls("Bash"), { role: "user", content: "x", hidden: true }, thought()]), [[0, 2]]);
  const undo = rows.registerRow("assistant", () => {}, "a plugin");
  assert.deepEqual(shape([thought(), calls("Bash")]), [0, 1], "a plugin draws each reply itself");
  undo();
});

test("the row counts the calls, says Thought with none, and shows the running call on itself", () => {
  assert.match(html([calls("Bash", "Read"), thought(), calls("Edit")], [1, 2, 3]), /3 tool calls</);
  assert.match(html([calls("Bash")], [1]), /1 tool call</);
  assert.match(html([thought()], [1]), />Thought</);
  const live = { tools: [{ id: "L", name: "Bash", input: { command: "pytest -q" } }], reasoning: "" };
  const out = html([calls("Read"), thought()], [1, 2], live);
  assert.match(out, /2 tool calls</);
  assert.match(out, /pytest -q/);
  assert.equal((out.match(/<details/g) ?? []).length, 1);
  assert.match(html([], [], { tools: [], reasoning: "let me see" }), /Thinking…</);
});

test("the agent reads and opens a grouped row as any other", () => {
  useStore.setState({ activeConversationId: "c" } as any);
  const ms = [text("a"), calls("Bash", "Read"), thought(), text("b")];
  rows.setVisibleRows(ms, 0, no, rows.rowItems(ms, no));
  const offers = chatRowsOffers({} as any) as any;
  assert.deepEqual(offers.state.rows.read().rows.map((r: any) => r.run), [undefined, 1, 1, undefined]);
  offers.actions.toolRows.run({ open: true, index: 2 });
  assert.deepEqual([rowOpenParts(1, "c"), rowOpenParts(2, "c")], [["steps"], ["thought"]], "the thought, and the run it is in");
  offers.actions.toolRows.run({ open: true });
  assert.deepEqual(offers.state.rows.read().rows[1].open, ["steps", "tools"]);
  offers.actions.toolRows.run({ open: false });
  assert.deepEqual(rowOpenParts(1, "c"), []);
});

test("a line from the box: one icon by what it is, its words, no emoji, old lines alike", () => {
  const look = (content: string, o: object = {}) => {
    const l = noticeLook({ role: "user", content, ...o });
    return `${l.icon}: ${l.text}`;
  };
  assert.equal(look("⏰ Shipped to main: The New chat button drags out"), "check: Shipped to main: The New chat button drags out");
  assert.equal(look("⏰ Ship failed: The New chat button drags out"), "x: Ship failed: The New chat button drags out");
  assert.equal(look("⏰ Ship result for newchat-drag is in"), "clock: Ship result: newchat-drag");
  assert.equal(look("⏰ Wake: check the run"), "clock: check the run");
  assert.equal(look("↻ Trying again"), "clock: Trying again");
  assert.equal(look("↗ do this"), "handoff: do this");
  assert.equal(look("Worker finished · Build it"), "check: Worker finished · Build it");
  assert.equal(look("Worker failed · Build it", { failed: true }), "x: Worker failed · Build it");
  assert.equal(look("⚠️ Interrupted by a restart", { role: "assistant", failed: true }), "null: Interrupted by a restart", "an error stays the chat's own red line");
  const out = renderToStaticMarkup(createElement(MessageBubble, { message: { role: "user", system: true, content: "⏰ check the run" } as any, index: 3 }));
  assert.match(out, /data-row="3"/);
  assert.match(out, /data-icon="clock"/);
  assert.ok(!out.includes("⏰"));
});
