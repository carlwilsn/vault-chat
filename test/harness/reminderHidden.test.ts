// A reminder the agent set itself (ScheduleWake) is its own business: Carl saw its words over the composer ("carl asked
// for hours of good work overnight …", 2026-12-27). The chat shows none of them while it waits, as it fires, or in the
// steps afterwards; the lines he needs (a ship's end, a worker's, the usage limit) stay.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
const vault = makeTempVault("vc-reminder-");
installFakeTauri(vault);
(globalThis as any).React = React;
after(() => fs.rmSync(vault, { recursive: true, force: true }));

const { ChatPane } = await import("../../src/ChatPane.tsx");
const { StepsRow, MessageBubble } = await import("../../src/plugins/chat-rows/rows.tsx");
const { useRowOpen, rowKey } = await import("../../src/rowOpen.ts");
const { useStore } = await import("../../src/store.ts");
const { fold } = await import("../../src/convlog/reduce.ts");
const { messagesOf } = await import("../../src/convlog/view.ts");

const REASON = "Carl asked for hours of good work overnight (12-26). Check what actually landed: voice chat fb6229e";
const OWN = /hours of good work|what actually landed/i;
const call = { id: "w1", name: "mcp__vault_chat__ScheduleWake", input: { in: "8h", reason: REASON }, result: `Wake set for 2026-12-27T12:00:00Z ("${REASON}").` };
const pane = (messages: any[], conv: Record<string, unknown>) => {
  const c = { id: "c1", title: "Night", messages, createdAt: 1, lastActivityAt: 2, status: "idle", unread: false, source: "manual", ...conv };
  Object.assign(useStore.getInitialState(), { vaultPath: vault, showSettings: false, busy: false, streamingText: "", messages, conversations: [c], activeConversationId: "c1" });
  return renderToStaticMarkup(createElement(ChatPane));
};
const wake = (n: number, text: string, shown: string, via = "wake"): any => ({ seq: n, conv: "c1", at: n, type: "entry", file: "f", clientId: `box-${n}`, shown, via, entry: { type: "message", id: `e${n}`, message: { role: "user", content: [{ type: "text", text }], timestamp: n } } });

test("waiting: no line over the composer", () => {
  const html = pane([{ role: "user", content: "Work overnight.", mid: "u1" }, { role: "assistant", content: "On it.", mid: "a1", toolCalls: [call] }], { state: "sleeping", nextWakeAt: Date.now() + 3600_000 });
  assert.match(html, /On it\./);
  assert.doesNotMatch(html, OWN);
  assert.doesNotMatch(html, /data-ongoing/);
});

test("fired: no row, even when its words read like the box's; a ship's and a worker's line stay", () => {
  const p = fold([
    wake(1, `Wake: ${REASON}`, REASON),
    wake(2, `Wake: Worker finished? ${REASON}`, `Worker finished? ${REASON}`),
    wake(3, "Ship result for x is in", "Shipped to main: The new button"),
    wake(4, 'Wake: Your worker "Build it" (a1) went quiet.', 'Worker "Build it" went quiet'),
  ], "c1");
  const html = pane(messagesOf(p), { state: "running" });
  assert.doesNotMatch(html, OWN);
  assert.match(html, /Shipped to main: The new button/);
  assert.match(html, /Build it&quot; went quiet/);
  // A picture folded before reminders were marked.
  const old = { ...p, items: p.items.map(({ reminder: _, ...it }: any) => it).filter((it: any) => !/^Worker finished\?/.test(it.text)) };
  const was = pane(messagesOf(old as any), { state: "running" });
  assert.doesNotMatch(was, OWN);
  assert.match(was, /Shipped to main: The new button/);
});

test("a worker's line an older box wrote with its command in it is drawn plainly", () => {
  const was = [
    ["has been stuck on one tool call (Bash cd /home/x && npm test (all)) for 12 min", "has been on one step for 12 min"],
    ["has been stuck on one tool call (Bash cd /home/x && a command cut sho", "has been on one step for a while"],
    ["has been stuck on one model call for 6 min", "has been on one step for 6 min"],
    ["has done nothing for 2 min: no tool call or model call open, and no report", "has been quiet for 2 min"],
    ["stopped to wait on its own background work, and that work has ended without it going on (a wait or monitor that died?)", "stopped before it was done"],
    ["stopped after vault-chat refused one of its calls (vault-chat: run this wait in the background), so it is likely blocked, not done", "stopped and may be blocked"],
    ["has been on one step for 3 min", "has been on one step for 3 min"],
  ];
  for (const [old, plain] of was) {
    const [m] = messagesOf(fold([wake(1, "Wake: Your worker (a1) needs a look.", `Worker "Fix \"it\"" ${old}`)], "c1"));
    assert.equal(m.content.replace(/^\W+/, ""), `Worker "Fix \"it\"" ${plain}`);
  }
});

test("the box's other old lines with a command, a path or a log in them are drawn plainly", () => {
  const line = (via: string, text: string) => messagesOf(fold([wake(1, "x", text, via)], "c1"))[0].content.replace(/^\W+/, "");
  assert.equal(line("resume", 'The box restarted (an update) while background work ran: resuming 1 background worker ("Deep design"); 2 background commands ended ("npm run dev", "cd /x (a)")'), 'The box restarted (an update) while background work ran: resuming 1 background worker ("Deep design"); 2 background commands ended');
  assert.equal(line("wake", "Ship result gate-1-2.result:\nexit=1\nbranch=agent/gate-1\nLogs: /home/x/ship-runs"), "Ship failed: gate-1-2");
  assert.equal(line("wake", "Ship result mac-4.result:\nexit=0\npushed=yes"), "Shipped to main: mac-4");
  assert.equal(line("wake", "Worker finished: cd /home/x; ls"), "Worker finished");
  assert.equal(line("wake", "Worker finished: Voice opens apps; says only what happened"), "Worker finished · Voice opens apps; says only what happened");
  const ended = { kind: "notice", id: "n1", status: "done", level: "warn", at: 1, text: "Ended a command: this chat's commands reached their 6 GB memory limit, and it was using the most (about 4.1 GB): node bench.ts --all. The chat and its other work kept running." };
  const p = fold([], "c1");
  const [m] = messagesOf({ ...p, items: [ended] } as any);
  assert.equal(m.content, "Something the agent was running used too much memory and was stopped. The chat and its other work kept running.");
});

test("afterwards, the steps opened: that it set a reminder, not what it says", () => {
  // A static render reads the store's initial state.
  Object.assign(useRowOpen.getInitialState(), { open: { [rowKey(0, "steps", null)!]: true, [rowKey(1, "tools", null)!]: true } });
  const run = renderToStaticMarkup(createElement(StepsRow, { messages: [{ role: "assistant", content: "", toolCalls: [call] }] as any, of: [0], index: 0 }));
  assert.match(run, /data-el="tool-step"[^>]*>Setting a reminder</);
  assert.doesNotMatch(run, OWN);
  const reply = renderToStaticMarkup(createElement(MessageBubble, { message: { role: "assistant", content: "On it.", toolCalls: [call] } as any, index: 1 }));
  assert.match(reply, /Setting a reminder/);
  assert.doesNotMatch(reply, OWN);
});
