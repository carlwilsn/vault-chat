// Heard-only record (Carl 12-01): what he did not hear of a spoken reply is in no record — the agent's session file
// (server/engine/claude/heard.ts), the chat (src/convlog/reduce.ts saidReply) and the chat's captions while it talks
// (src/voiceGate.ts captionReply).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CUT_MARK, keepHeard } from "../../server/engine/claude/heard.ts";
import { captionAt, captionReply } from "../../src/voiceGate.ts";
import { heardSoFar } from "../../server/engine/saying.ts";

const j = (o: unknown) => JSON.stringify(o);
const session = [
  j({ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "Explain attention" } }),
  j({ type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s" }] } }),
  j({ type: "assistant", uuid: "a2", parentUuid: "a1", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Attention mixes tokens. ```board\neq #a softmax```\nEach query scores every key." }] } }),
  j({ type: "assistant", uuid: "a3", parentUuid: "a2", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Then the values are averaged." }] } }),
  j({ type: "system", uuid: "s1", parentUuid: "a3", subtype: "turn_duration" }),
];

test("keepHeard: the last reply is what he heard and the cut mark; later text goes and the chain holds", () => {
  const out = keepHeard(session, "Attention mixes tokens.")!.map((l) => JSON.parse(l));
  assert.equal(out.length, 4);
  assert.deepEqual(out[2].message.content, [{ type: "text", text: `Attention mixes tokens. ${CUT_MARK}` }]);
  assert.equal(out[1].message.content[0].type, "thinking");
  // The dropped entry's child points past it.
  assert.equal(out[3].uuid, "s1");
  assert.equal(out[3].parentUuid, "a2");
  assert.ok(!JSON.stringify(out).includes("values are averaged"));
  assert.ok(!JSON.stringify(out).includes("Each query"));
});

test("keepHeard: nothing heard says so; no reply to cut is null", () => {
  const out = keepHeard(session, "")!.map((l) => JSON.parse(l));
  assert.match(out[2].message.content[0].text, /before any of this reply/);
  assert.equal(keepHeard(session.slice(0, 1), "x"), null);
});

test("heardSoFar: the piece playing counts only the words its time reached", () => {
  const s = { text: "One two. Three four five six.", last: { piece: "Three four five six.", at: 1000, ms: 1000 } };
  assert.equal(heardSoFar(s, 1500), "One two. Three four");
  assert.equal(heardSoFar(s, 9000), s.text);
  assert.equal(heardSoFar({ text: "a b", last: null }), "a b");
});

test("captionReply: the reply gives way to its captions; a said reply and other turns stay; no voice: unchanged", () => {
  const msgs = [
    { role: "user", content: "hi", mid: "u0" },
    { role: "assistant", content: "Old reply.", mid: "x0", caption: "done" },
    { role: "user", content: "Explain", mid: "u1" },
    { role: "assistant", content: "```board\neq #a x```\nLong reply ahead of the voice.", mid: "x1" },
    { role: "assistant", content: "More.", mid: "x2" },
  ];
  const none = captionReply(msgs, "live", null, "", false);
  assert.equal(none.messages, msgs);
  const s = { text: "Long reply", at: 1, ms: 1000, after: "u1", last: "Long reply" };
  const c = captionReply(msgs, "streaming tail", s, "Long", true);
  assert.deepEqual(c.messages.map((m: any) => m.display ?? m.content), ["hi", "Old reply.", "Explain", "Long"]);
  assert.equal(c.live, "");
  // Voice on, nothing said yet: the reply shows nothing.
  const q = captionReply(msgs, "x", null, "", true);
  assert.deepEqual(q.messages.map((m: any) => m.mid), ["u0", "x0", "u1"]);
  // The page the reply shows stays (it is the board); only the words give way.
  const page = [{ role: "user", content: "Explain", mid: "u1" }, { role: "assistant", content: "![](.vault-chat/local/pages/lesson.html)\n\nAhead of the voice.", mid: "x1" }];
  assert.equal((captionReply(page, "", s, "Long", true).messages[1] as any).display, "![](.vault-chat/local/pages/lesson.html)\n\nLong");
  // Still streaming: the captions stay in the live text.
  const st = captionReply([page[0]!], "![](.vault-chat/local/pages/lesson.html)\n\nAhead", s, "Long", true);
  assert.equal(st.live, "![](.vault-chat/local/pages/lesson.html)\n\nLong");
});

test("captionAt: the last piece word by word with its sound", () => {
  const s = { text: "A b. C d e f.", at: 0, ms: 1000, after: null, last: "C d e f." };
  assert.equal(captionAt(s, 0, 0), "A b. C");
  assert.equal(captionAt(s, 0, 600), "A b. C d e");
  assert.equal(captionAt(s, 0, 5000), "A b. C d e f.");
});
