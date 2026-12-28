// Turns the box sends the agent (a restart's resume of workers, a retry, a wake) are never drawn as Carl's message
// (src/convlog/boxInputs.ts). Carl saw the restart's "Resume each of these Agent-tool workers NOW …" as his own big
// bubble (2026-12-09): the entry was pointed to by a feed that had no expectation for it, so it lost its kind. Now
// the kind rides on the entry itself; entries from before are known by the box's own fixed texts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PiFeed } from "../../server/engine/piFeed.ts";
import { appendEntries, newSessionFile } from "../../server/convlog/piSession.ts";
import { readChatText } from "../../server/context/tools.ts";
import type { EventBody, LogRecord } from "../../src/convlog/protocol.ts";
import { fold } from "../../src/convlog/reduce.ts";
import { messagesOf } from "../../src/convlog/view.ts";
import { boxInputOf, CUT_HEAD, LIMIT_TEXT, LIMIT_SHOWN, RESUME_TEXT } from "../../src/convlog/boxInputs.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "vc-boxinputs-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const CUT = [
  CUT_HEAD,
  "Resume each of these Agent-tool workers NOW, in this turn, one SendMessage call each (…):",
  '- SendMessage {to: "a20ec9c1f194ccb4c", message: "The box restarted under you"}  (Deep design)',
  "Then end your turn with at most one short line; nothing else needs saying.",
].join("\n");
const SHORT = 'The box restarted (an update) while background work ran: resuming 1 background worker ("Deep design")';

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text", text }] });
const rec = (seq: number, b: EventBody): LogRecord => ({ seq, conv: "c", at: seq, ...(b as any) });
const view = (recs: LogRecord[]) => messagesOf(fold(recs, "c")).map((m) => `${m.hidden ? "hidden" : m.system ? "system" : m.role}:${m.content}`);

test("a box input's kind rides on its entry: shown as a quiet line even with no feed expecting it", () => {
  const file = newSessionFile(path.join(TMP, "s1.jsonl"), TMP);
  const out: EventBody[] = [];
  // No expect(): the feed that points to it is not the one the engine told (the race Carl hit).
  const feed = new PiFeed({ file, emit: (b) => out.push(b), pointed: new Set(), flushMs: 0 });
  appendEntries(file, [
    { type: "message", message: { ...user(CUT), vcRequest: { v: 1, clientId: "box-1", via: "resume", shown: SHORT } } as any },
    { type: "message", message: { ...user("hi"), vcRequest: { v: 1, clientId: "m1", via: "chat" } } as any },
  ]);
  feed.sync(true);
  feed.dispose();
  const recs = out.map((b, i) => rec(i + 1, b));
  assert.equal((recs[0] as any).via, "resume");
  assert.equal((recs[0] as any).shown, SHORT);
  // The agent's transcript keeps the whole instruction.
  assert.match(JSON.stringify((recs[0] as any).entry), /Resume each of these Agent-tool workers/);
  assert.deepEqual(view(recs), [`system:↻ ${SHORT}`, "user:hi"]);
});

test("old chats: an entry with no kind that is the box's own text shows as a quiet line, Carl's words stay his", () => {
  const recs: LogRecord[] = [CUT, RESUME_TEXT, LIMIT_TEXT, "Wake: check the run", "The box's server restarted, did it?"].map((t, i) =>
    rec(i + 1, { type: "entry", file: "f", entry: { type: "message", id: `e${i}`, message: user(t) } as any }),
  );
  assert.deepEqual(view(recs), [
    "system:↻ The box restarted (an update) while background work ran: resuming 1 background worker",
    "system:↻ The box restarted: picking up where the last turn stopped",
    `system:↻ ${LIMIT_SHOWN}`,
    "hidden:⏰ check the run",
    "user:The box's server restarted, did it?",
  ]);
  assert.equal(boxInputOf("please resume the workers"), null);
});

test("box:chats read names a box line as [box], not Carl", () => {
  const convs = [{ id: "x", title: "t", messages: [{ role: "user", system: true, content: `↻ ${SHORT}` }, { role: "user", content: "hi" }] }];
  const r = readChatText(convs as any, "self", "x");
  assert.match(r.text, /\[box\] ↻ The box restarted/);
  assert.match(r.text, /\[Carl\] hi/);
});

test("a picture folded before the kind rode on the entry (a checkpoint keeps it as Carl's): drawn as the box's line", () => {
  // Carl saw this job's end as his own dark bubble (2026-12-10): the box had folded it with via "chat" and kept that fold.
  const JOB = "Job job-dollar-verify-mxg8nftv finished: exit 0.\n--- last output ---\nindirect=[] len=[] pid=[$]\n[exit 0]";
  const entry = (i: number, t: string, extra: Record<string, unknown>) =>
    rec(i, { type: "entry", file: "f", entry: { type: "message", id: `e${i}`, message: user(t) } as any, ...extra } as any);
  const recs = [entry(1, JOB, { via: "chat" }), entry(2, "Wake: check the run", { via: "chat" }), entry(3, "Wake: my own words", { via: "chat", device: "laptop" })];
  const msgs = messagesOf(fold(recs, "c"));
  assert.deepEqual(msgs.map((m) => `${m.hidden ? "hidden" : m.system ? "system" : m.role}:${m.content}`), [
    "system:Job finished · job dollar verify",
    "hidden:⏰ check the run",
    "user:Wake: my own words",
  ]);
  assert.match(msgs[0]!.job!.output, /indirect=\[\]/);
});
