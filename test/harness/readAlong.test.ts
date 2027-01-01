// Speak out loud, the text in time with the voice (src/readAlong.ts): what the chat draws of a reply not said to its end.
import test from "node:test";
import assert from "node:assert/strict";
import { alongNow, checkVoice, cutText, holds, inTime, named, reached, readAlong, showAll, type Along } from "../../src/readAlong.ts";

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

test("a reply is held from its name on, before its sound is heard here; what shows of the others stays", () => {
  readAlong("main");
  reached([said("A", "One", "One two.")]);
  named([said("A", "One two", "One two."), said(null, "Your page", "Your page is ready.", 2)]);
  assert.deepEqual(alongNow()!.map((r) => [r.n, r.shown]), [[1, 3], [2, 0]]);
  const m = [you("A"), it("One two."), { role: "user", system: true, content: "Worker finished", mid: "w" }];
  assert.deepEqual(texts(inTime(m, "Your page is ready.", alongNow())), ["One"]);
  // An earlier word of the box, heard only now, does not know the new one: it stays held.
  reached([said("A", "One two", "One two.")]);
  assert.deepEqual(alongNow()!.map((r) => [r.n, r.shown]), [[1, 6], [2, 0]]);
  // Said to its end on the box and not yet here: it goes on as it was.
  named([said(null, "Your", "Your page is ready.", 2)]);
  assert.deepEqual(alongNow()!.map((r) => [r.n, r.shown]), [[1, 6], [2, 0]]);
  reached([said(null, "Your", "Your page is ready.", 2)]);
  assert.deepEqual(alongNow()!.map((r) => [r.n, r.shown]), [[2, 4]]);
  readAlong(null);
});

test("a voice that is silent shows the text within about three seconds, not in a pause between sentences; talking over it does at once; the next reply is in time again", async () => {
  readAlong("main");
  reached([said("A", "", "One two.")]);
  holds([1]);
  assert.equal(checkVoice(-Infinity), false);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(checkVoice(-Infinity), false, "a pause");
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(checkVoice(-Infinity), true);
  assert.equal(checkVoice(-Infinity), false, "once");
  // A file said aloud, a line beside the steps: what is written after it waits while the voice sounds.
  reached([said("B", "", "The end of the chapter.", 2)]);
  holds([2]);
  await new Promise((r) => setTimeout(r, 4100));
  assert.equal(checkVoice(performance.now()), false, "it sounds");
  assert.equal(checkVoice(performance.now() - 3100), true);
  showAll();
  readAlong(null);
});

test("a finished reply shown word by word: at each word only its last block is drawn again, not all of it", async () => {
  const { installFakeTauri, makeTempVault } = await import("./fakes.ts");
  installFakeTauri(makeTempVault("vc-readalong-"));
  const React = (await import("react")).default;
  (globalThis as any).React = React;
  const { parseHTML } = await import("linkedom");
  const { document, window } = parseHTML("<!doctype html><html><body><div id=a></div></body></html>");
  const G = globalThis as any;
  G.window ??= G;
  G.window.addEventListener ??= () => {};
  G.window.removeEventListener ??= () => {};
  G.document = document;
  (window as any).getComputedStyle ??= () => ({ getPropertyValue: () => "" });
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const { MessageBubble } = await import("../../src/ChatPane.tsx");
  const whole = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} of it.`).join("\n\n");
  const m = [you("A"), it(whole), you("B")];
  const at = (words: string) => inTime(m, "", [said("A", words, whole)]).messages[1] as any;
  const paged = `${whole}\n\n![a page](p.html)`;
  assert.equal((inTime([you("A"), it(paged), you("B")], "", [said("A", "Paragraph", paged)]).messages[1] as any).growing, false, "a page in it is not loaded again at the end");
  const el = document.getElementById("a") as any;
  const root = createRoot(el);
  const draw = (message: any) => flushSync(() => root.render(React.createElement(MessageBubble, { message, index: 1 } as any)));
  const upTo = (i: number) => whole.slice(0, whole.indexOf(`${i} of it.`) + String(i).length);
  // Each paragraph the pipeline makes anew is counted.
  const { chatComponents } = (await import("../../src/plugins/chat-rows/rows.tsx")) as any;
  const was = chatComponents.p;
  let made = 0;
  chatComponents.p = ({ children }: any) => (made++, React.createElement("p", null, children));
  try {
    draw(at(upTo(20)));
    assert.equal(el.querySelectorAll(".prose-chat p").length, 21);
    made = 0;
    draw(at(`${upTo(20)} of`));
    assert.match(el.querySelector(".prose-chat").textContent, /20 of$/);
    assert.ok(made >= 1 && made <= 2, `${made} paragraphs made again for one word`);
    draw(m[1]);
    assert.equal(el.querySelectorAll(".prose-chat p").length, 30, "said to its end: whole");
  } finally {
    chatComponents.p = was;
    root.unmount();
  }
});

test("he cuts in on a reply that said a line, then called a tool: the line counts as said, and what he did not hear goes", async () => {
  const { emptyPicture, reduce } = await import("../../src/convlog/reduce.ts");
  const call = { type: "toolCall", id: "t1", name: "PluginAct", arguments: {} };
  const entries = [
    { type: "message", message: { role: "user", timestamp: 1, content: [{ type: "text", text: "Keep reading." }] } },
    { type: "message", message: { role: "assistant", timestamp: 2, content: [{ type: "text", text: "Going on from there." }, call], stopReason: "toolUse" } },
    { type: "message", message: { role: "assistant", timestamp: 3, content: [{ type: "text", text: "That was the last of it." }], stopReason: "stop" } },
    { type: "custom", customType: "vc-note", data: { kind: "heard", after: "you", head: "Goingonfromthere.", ink: 17, text: "Going on from there." } },
  ];
  let p = emptyPicture("c");
  entries.forEach((entry, i) => (p = reduce(p, { seq: i + 1, conv: "c", at: i + 1, type: "entry", ...(i ? {} : { clientId: "you", shown: "Keep reading." }), id: `e${i}`, entry } as any)));
  assert.deepEqual(p.items.map((x) => x.text ?? x.name), ["Keep reading.", "Going on from there.", "PluginAct"]);
});
