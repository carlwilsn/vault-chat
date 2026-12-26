// Captions of a call (src/voiceCaptions.ts): while a voice says a reply, the chat shows exactly the conversation's
// `saying` (the words the voice has reached, with what it shows at its words), never the reply's own text; a chat with
// no voice is untouched (the same objects).
import { test } from "node:test";
import assert from "node:assert/strict";
import { captionReply, type Saying } from "../../src/voiceCaptions.ts";

type M = { role: string; content: string; display?: string; mid?: string; caption?: "done" | "cut"; toolCalls?: unknown[] };
const REPLY = "Here's the comparison:\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nThe proof is on page 12.";
const chat = (): M[] => [
  { role: "user", content: "earlier", mid: "u0" },
  { role: "assistant", content: "An earlier reply, said whole.", mid: "a0", caption: "done" },
  { role: "user", content: "how did adam do?", mid: "u1" },
  { role: "assistant", content: "Let me look.", mid: "a1", toolCalls: [{ name: "Lookup" }] },
  { role: "assistant", content: REPLY, mid: "a2" },
];
const saying = (text: string): Saying => ({ text, at: 1, ms: 0, after: "u1" });

test("a chat with no voice is unchanged: the same objects", () => {
  const m = chat();
  const out = captionReply(m, "streaming…", null, "", false);
  assert.equal(out.messages, m);
  assert.equal(out.live, "streaming…");
});

test("on a call, before the voice has said a word, nothing of the reply shows (its tool row stays)", () => {
  const out = captionReply(chat(), "", null, "", true);
  const reply = out.messages.slice(3);
  assert.deepEqual(reply.map((m) => m.content), [""]);
  assert.ok(reply[0]!.toolCalls);
  assert.equal(out.messages[1]!.content, "An earlier reply, said whole.");
});

test("while the voice says it, the reply is exactly the captions: no word, table or line of the reply ahead of them", () => {
  for (const said of ["Here's", "Here's the comparison:\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nThe proof"]) {
    const out = captionReply(chat(), "", saying(said), said, true);
    const texts = out.messages.slice(3).map((m) => m.content).filter(Boolean);
    assert.deepEqual(texts, [said]);
    assert.ok(!JSON.stringify(out.messages.slice(3)).includes("page 12"));
  }
});

test("a reply still streaming (only live text) shows the captions in its place", () => {
  const m = chat().slice(0, 3);
  const out = captionReply(m, REPLY, saying("Here's the"), "Here's the", true);
  assert.equal(out.live, "Here's the");
});

test("a reply's record (cut where he barged in) shows as it is", () => {
  const m = chat();
  m[4] = { role: "assistant", content: "Here's the comparison:", mid: "a2", caption: "cut" };
  m.splice(3, 1);
  const out = captionReply(m, "", null, "", true);
  assert.equal(out.messages.at(-1)!.content, "Here's the comparison:");
});

test("the voice finished it: its record is in while `saying` clears a moment later, and the reply is on screen once", () => {
  // As the box writes it (Carl's call, 12-26 09:27:02): the record, then 5 ms later saying: null. In between the whole
  // reply went to the live row under its record and faded in a second time.
  const said = "You're right, I mixed those up. I'll look at that list.";
  for (const [caption, text] of [["done", said], ["cut", "You're right, I mixed"]] as const) {
    const m: M[] = [...chat().slice(0, 3), { role: "assistant", content: text, mid: "a2", caption }];
    const out = captionReply(m, "", saying(said), said, true);
    assert.equal(out.live, "", caption);
    assert.deepEqual(out.messages, m, "the record as it is");
    // His next line may be in already.
    const next = captionReply([...m, { role: "user", content: "ok", mid: "u2" }], "", saying(said), said, true);
    assert.deepEqual(next.messages.map((x) => x.content), [...m.map((x) => x.content), "ok"]);
  }
});

test("more said after a record (the same line, a later step): its captions show, the record stays", () => {
  const m: M[] = [...chat().slice(0, 3), { role: "assistant", content: "On it.", mid: "a1", caption: "done" }];
  assert.equal(captionReply(m, "On it. The worker is back", saying("On it. The"), "On it. The", true).live, "On it. The");
  const landed = [...m, { role: "assistant", content: "On it. The worker is back.", mid: "a3" }];
  assert.deepEqual(captionReply(landed, "", saying("On it. The"), "On it. The", true).messages.slice(3).map((x) => x.content), ["On it.", "On it. The"]);
});
