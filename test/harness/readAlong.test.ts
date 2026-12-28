// Speak out loud, the text in time with the voice (src/readAlong.ts): what the chat draws of a reply not said to its end.
import test from "node:test";
import assert from "node:assert/strict";
import { checkVoice, cutText, holds, inTime, reached, readAlong, showAll, type Along } from "../../src/readAlong.ts";

const ink = (t: string) => t.replace(/\s+/g, "").length;
const said = (line: string | null, words: string, whole = words, n = 1): Along => ({ n, line, head: whole.replace(/\s+/g, "").slice(0, 80), shown: ink(words) });
const you = (mid: string, more = {}) => ({ role: "user", content: mid, mid, ...more });
const it = (content: string, more = {}) => ({ role: "assistant", content, mid: content.slice(0, 5), ...more });
const texts = (r: { messages: readonly any[]; live: string }) => [...r.messages.filter((m) => m.role === "assistant" && !m.hidden).map((m) => m.display ?? m.content), ...(r.live ? [`live:${r.live}`] : [])];

test("a cut text reads as it will: bold, code, italics and links that go on are closed", () => {
  const at = (t: string, upTo: string) => cutText(t, ink(upTo));
  assert.equal(at("A **bold move** here", "A **bold"), "A **bold**");
  assert.equal(at("A **bold move** here", "A **bold move**"), "A **bold move**");
  assert.equal(at("Run `npm run build` now", "Run `npm"), "Run `npm`");
  assert.equal(at("An *old idea* of it", "An *old"), "An *old*");
  assert.equal(at("See [the long page](a.md) now", "See [the long"), "See the long");
  assert.equal(at("* one item\n* **two** more", "* one item\n* **two**"), "* one item\n* **two**");
  assert.equal(at("snake_case_name is 2*3 and more", "snake_case_name is 2*3"), "snake_case_name is 2*3");
  assert.equal(at("All of it.", "All of it."), "All of it.");
});

test("the reply being said shows up to the voice; the newest one stays the live text until it is said", () => {
  const m = [you("A"), it("One two three."), you("B", { waiting: true })];
  const r = inTime(m, "", [said("A", "One two", "One two three.")]);
  assert.deepEqual(texts(r), ["live:One two"]);
  assert.deepEqual(r.held, [1]);
  assert.equal(m[1]!.content, "One two three.", "the message itself is whole");
  assert.deepEqual(texts(inTime([you("A")], "One two three. Fo", [said("A", "One", "One two three. Fo")])), ["live:One"]);
  assert.deepEqual(texts(inTime(m, "", [said("A", "One two three.")])), ["One two three."]);
  assert.deepEqual(texts(inTime([you("A"), it("First part."), it("", { toolCalls: [{}] })], "Then more", [said("A", "First part. Then", "First part. Then more")])), ["First part.", "", "live:Then"]);
  assert.deepEqual(texts(inTime([you("A"), it("Let me look now."), it("", { toolCalls: [{}] })], "Then more", [said("A", "Let me", "Let me look now. Then more")])), ["Let me", ""], "the steps show, the text after them waits");
});

test("three stacked: each waits for the voice; one that is not named is whole", () => {
  const m = [you("A"), it("One two."), you("B"), it("Three four."), you("C")];
  const all = [said("A", "One", "One two.", 1), said("B", "", "Three four.", 2), said("C", "", "Five six", 3)];
  assert.deepEqual(texts(inTime(m, "Five six", all)), ["One"]);
  assert.deepEqual(inTime(m, "Five six", all).held, [1, 2, 3]);
  assert.deepEqual(texts(inTime(m, "Five six", all.slice(1))), ["One two."]);
  assert.deepEqual(texts(inTime(m, "Five six", null)), ["One two.", "Three four.", "live:Five six"]);
});

test("a turn he did not start is found by how it begins; an older reply is left whole", () => {
  const m = [you("A"), it("Old reply."), { role: "user", system: true, content: "Worker finished", mid: "w" }, it("The worker is done.")];
  assert.deepEqual(texts(inTime(m, "", [said(null, "The worker", "The worker is done.")])), ["Old reply.", "live:The worker"]);
  assert.deepEqual(texts(inTime(m, "", [said("Z", "", "Elsewhere.")])), ["Old reply.", "The worker is done."]);
});

test("a voice that is silent shows the text within about two seconds; talking over it does at once; the next reply is in time again", async () => {
  readAlong("main");
  reached([said("A", "", "One two.")]);
  holds([1]);
  assert.equal(checkVoice(-Infinity), false);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(checkVoice(performance.now()), false, "it sounds");
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(checkVoice(-Infinity), true);
  assert.equal(checkVoice(-Infinity), false, "once");
  showAll();
  readAlong(null);
});
