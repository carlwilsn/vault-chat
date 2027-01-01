// Dictation (src/dictation; its keys: dictationHold.test.ts): the composer's draft kept free of the words still being heard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { change, readBack } from "../../src/dictation/composerText.ts";
import { spaced } from "../../src/dictation/target.ts";
import { correction, onlyPlace, registerPlace, turnOnly } from "../../src/dictation/target.ts";

(globalThis as { localStorage?: unknown }).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const { after, dictationBlocked } = await import("../../src/dictation/session.ts");
const { useStore } = await import("../../src/store.ts");
const { Passage } = await import("../../src/dictation/passage.ts");
const { answerWithin } = await import("../../src/dictation/diary.ts");

test("an edit of the box is an edit of the draft, the grey words left out", () => {
  const s = { at: 5, grey: " new words", last: null };
  const d = "Hello there";
  const shown = "Hello new words there";
  assert.deepEqual(readBack(d, s, "Hello new words there!", 22), { draft: "Hello there!", at: 5, dropped: false });
  assert.deepEqual(readBack(d, s, "Oh Hello new words there", 3), { draft: "Oh Hello there", at: 8, dropped: false });
  assert.deepEqual(readBack(d, s, "Hello new wordss there", 16), { draft: "Hellos there", at: 5, dropped: false }, "the same letter typed after the grey stays after it");
  assert.deepEqual(readBack(d, s, "Hello new word there", 14), { draft: "Hello there", at: 5, dropped: true });
  assert.deepEqual(readBack(d, s, "x", 1), { draft: "x", at: 0, dropped: true }, "all replaced");
  assert.equal(shown.length, d.length + s.grey.length);
  assert.deepEqual(change("aab", "aaab", 1), { from: 0, to: 0, insert: "a" });
});

test("spaces between the words and what is there; what a cleaning adds after the sentence before", () => {
  assert.equal(spaced("Hi.", "s", ""), " Hi.");
  assert.equal(spaced("Hi.", " ", "T"), "Hi. ");
  assert.equal(spaced("Hi.", "", ""), "Hi.");
  assert.equal(after("We test it on Friday. Then send it.", "We test it on Friday."), "Then send it.");
  assert.equal(after("We test it on Thursday.", "We test it on Friday."), null);
  assert.equal(after("The category", "The cat"), null);
});

test("a voice call has the mic: dictation does not start during one, or while one connects", () => {
  const off = registerPlace(() => ({ kind: "composer", where: null, type() {}, open: () => ({ grey() {}, put() {}, last: () => null, replaceLast() {}, edited: () => null, fixEdited: () => false, close() {} }) }));
  try {
    assert.equal(dictationBlocked(), null);
    for (const s of [{ voiceMode: true }, { voiceMode: false, voiceConnecting: true }]) {
      useStore.setState(s);
      assert.match(dictationBlocked() ?? "", /voice call/);
    }
  } finally {
    useStore.setState({ voiceMode: false, voiceConnecting: false });
    off();
  }
});

test("a correction of a sentence he edited: the replaced words alone, and only where they still stand once", () => {
  assert.deepEqual(correction("We test it on Friday.", "We test it on Thursday."), { was: "Friday", now: "Thursday", rest: "" });
  assert.deepEqual(correction("We test it on Friday.", "We test it on Thursday. And then send it."), { was: "Friday", now: "Thursday", rest: "And then send it." });
  assert.deepEqual(correction("Send 200 copies to Maya.", "Send 300 copies to Maya. Thanks."), { was: "200", now: "300", rest: "Thanks." });
  assert.equal(correction("We test it.", "We test it. And more."), null);
  assert.equal(onlyPlace("We test it on Friday (or so)", "Friday"), 14);
  assert.equal(onlyPlace("We test it on Monday", "Friday"), -1);
  assert.equal(onlyPlace("Friday or Friday", "Friday"), -1);
  assert.equal(onlyPlace("Fridays", "Friday"), -1);
  for (const t of ["No, wait.", "No.", "Uh, sorry,", "I mean", "Scratch that."]) assert.ok(turnOnly(t), t);
  for (const t of ["No, Thursday.", "Um.", "Wait for me.", "Now"]) assert.ok(!turnOnly(t), t);
});

test("a box that never answers a cleaning is given up on at the limit, and said so once", async () => {
  const said: { outcome: string; ms: number }[] = [];
  const t = performance.now();
  await assert.rejects(answerWithin(() => new Promise(() => {}), 100, (l) => said.push(l)));
  assert.ok(performance.now() - t < 400);
  assert.deepEqual(said.map((l) => l.outcome), ["never answered"]);
  await assert.rejects(answerWithin(() => Promise.reject(Object.assign(new Error("x"), { unreachable: true })), 100, (l) => said.push(l)));
  // The box answered, with a failure: its own log has it.
  await assert.rejects(answerWithin(() => Promise.reject(new Error("HTTP 502")), 100, (l) => said.push(l)));
  assert.equal(await answerWithin(async () => "Hi.", 100, (l) => said.push(l)), "Hi.");
  assert.deepEqual(said.map((l) => l.outcome), ["never answered", "unreachable"]);
});

test("a sentence joined to the one before by a comma keeps the comma and its space when the next one changes it", async () => {
  let text = "";
  let last = "";
  const place = {
    grey() {},
    put(t: string) {
      text += spaced(t, text.slice(-1), "");
      last = t;
    },
    last: () => (last && text.endsWith(last) ? last : null),
    replaceLast(t: string) {
      text = text.slice(0, text.length - last.length) + t;
      last = t;
    },
    edited: () => null,
    fixEdited: () => false,
    close() {},
  };
  const asked: string[] = [];
  const answers = ["like regular Claude Code", "like regular Claude Code, I'm able to talk", "I'm able to talk, and you work."];
  const p = new Passage(Promise.resolve(), () => place, { clean: async (before) => (asked.push(before), answers.shift()!) });
  for (const s of ["like regular Claude Code", "I'm able to talk", "And you work."]) p.sentence(s);
  await p.finish();
  assert.equal(text, "like regular Claude Code, I'm able to talk, and you work.");
  assert.deepEqual(asked, ["", "like regular Claude Code", "I'm able to talk"]);
});
