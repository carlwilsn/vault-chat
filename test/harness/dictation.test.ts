// Dictation (src/dictation): the Win+Alt key's rules, and the composer's draft kept free of the words still being heard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Chord, type ChordKey } from "../../src/dictation/chord.ts";
import { change, readBack } from "../../src/dictation/composerText.ts";
import { spaced } from "../../src/dictation/target.ts";
import { correction, onlyPlace, registerPlace, turnOnly } from "../../src/dictation/target.ts";

(globalThis as { localStorage?: unknown }).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const { after, dictationBlocked } = await import("../../src/dictation/session.ts");
const { useStore } = await import("../../src/store.ts");
const { Passage } = await import("../../src/dictation/passage.ts");
const { answerWithin } = await import("../../src/dictation/diary.ts");

/** "W+ A+ 600 A- W-": keys down and up, a number waits. */
function run(seq: string, c = new Chord(), can = true): string[] {
  const out: string[] = [];
  let at = 0;
  let alt = false;
  let meta = false;
  for (const t of seq.split(" ")) {
    if (/^\d+$/.test(t)) {
      at += Number(t);
      continue;
    }
    const down = t[1] === "+";
    if (t[0] === "A") alt = down;
    if (t[0] === "W") meta = down;
    const key = t[0] === "A" ? "Alt" : t[0] === "W" ? "Meta" : t[0]!.toLowerCase();
    const e: ChordKey = { type: down ? "down" : "up", key, code: key, alt, meta, other: false, at };
    const r = c.key(e, () => can);
    if (r.act) out.push(r.act);
    at += 10;
  }
  return out;
}

test("held: starts when both are down, ends when either comes up, in every order", () => {
  for (const s of ["W+ A+ 600 A- W-", "W+ A+ 600 W- A-", "A+ W+ 600 W- A-", "A+ W+ 600 A- W-"]) assert.deepEqual(run(s), ["start", "end"], s);
  assert.deepEqual(run("W+ A+ 200 A+ 200 A+ 200 A- W-"), ["start", "end"], "a held key's repeats");
});

test("tapped: stays on until the next tap; typing between does not end it", () => {
  const c = new Chord();
  assert.deepEqual(run("W+ A+ 80 A- W-", c), ["start", "keep"]);
  assert.deepEqual(run("2000 H+ H- I+ I- 500", c), []);
  assert.deepEqual(run("A+ W+ 80 W- A-", c), ["end"]);
  assert.deepEqual(run("500 A+ W+ 80 W- A-", c), ["start", "keep"], "and on again");
});

test("a third key was a Windows shortcut: cancelled, also when only its release arrives", () => {
  assert.deepEqual(run("W+ A+ 100 K+ K- A- W-"), ["start", "cancel"]);
  assert.deepEqual(run("W+ A+ 100 K- A- W-"), ["start", "cancel"], "Windows kept the K down");
  assert.deepEqual(run("W+ A+ 60 A- W- 80 K-"), ["start", "keep", "cancel"], "K let go last");
  assert.deepEqual(run("W+ K+ A+ 100 K- A- W-"), [], "Win+K first");
  assert.deepEqual(run("K+ W+ A+ 100 K- 400 A- W-"), ["start", "end"], "a letter still going up from typing");
  const c = new Chord();
  run("W+ A+ 80 A- W-", c);
  assert.deepEqual(run("3000 W+ A+ 100 K+ K- A- W-", c), [], "a shortcut while tapped on leaves it on");
  assert.equal(c.latched, true);
});

test("a lost release ends a hold, not a tapped-on dictation; elsewhere it is nothing", () => {
  const c = new Chord();
  run("W+ A+ 600", c);
  assert.equal(c.lost(), "end");
  run("W+ A+ 80 A- W-", c);
  assert.equal(c.lost(), null);
  assert.equal(c.latched, true);
  assert.deepEqual(run("W+ A+ 600 A- W-", new Chord(), false), []);
  assert.deepEqual(run("A+ 100 A-"), []);
});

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
  const off = registerPlace(() => ({ kind: "composer", where: null, open: () => ({ grey() {}, put() {}, last: () => null, replaceLast() {}, edited: () => null, fixEdited: () => false, close() {} }) }));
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
