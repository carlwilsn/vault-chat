// What a Ctrl+K edit changes (src/plugins/ask/review.ts): a reply cut into the changes he steps through, which words are
// tinted, and what happens to them when the file changes underneath. No DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { changesOf, diffMarks, docNow, fitScope, rebase, shownAt, shownText, type Change } from "../../src/plugins/ask/review.ts";

const put = (t: string, cs: Change[]) => [...cs].reverse().reduce((s, c) => s.slice(0, c.from) + shownText(c) + s.slice(c.to), t);
const whole = (was: string, now: string, prose = true) => changesOf(was, [{ from: 0, to: was.length, newText: now }], prose);

const WAS = "# Trial\n\nThe the trial had 40 pts.\n\nNothing here changes at all.\n\n- one\n- two\n- three\n\nDosing was dayly for six weeks.\n";
const NOW = "# Trial\n\nThe trial had 40 patients.\n\nNothing here changes at all.\n\n- one\n- three\n\nDosing was daily for six weeks.\n";

test("a long replacement is one change per paragraph that differs, and together they are the reply", () => {
  const cs = whole(WAS, NOW);
  assert.equal(cs.length, 3);
  assert.ok(cs.every((c) => WAS.slice(c.from, c.to) === c.old));
  assert.equal(put(WAS, cs), NOW);
  assert.deepEqual(whole(WAS, NOW), cs, "the same reply splits the same way");
});

test("a stretch of lines: as many as before pair one by one, any other number is one change, joined over one unchanged line", () => {
  const list = (...t: string[]) => t.map((x) => `- ${x}\n`).join("");
  assert.equal(whole(list("a one", "b two", "c three"), list("a 1", "b 2", "c 3")).length, 3);
  assert.equal(whole(list("a one", "b two", "c three", "d four"), list("d four", "c three", "b two", "a one", "e five")).length, 1);
  assert.equal(whole(list("a one", "b two", "keep", "c three", "d four", "end"), list("ab", "keep", "cd", "end")).length, 1);
  assert.equal(whole(list("a one", "b two", "keep", "stay", "c three", "d four", "end"), list("ab", "keep", "stay", "cd", "end")).length, 2);
});

test("a picture that goes is its own change", () => {
  const was = "# T\n\nOld words here.\n\n![](a.png)\n\nMore old text.\n\nend\n";
  const cs = whole(was, "# T\n\nNew words here.\n\nMore new text.\n\nAnd this.\n\nend\n");
  const pic = cs.filter((c) => c.old.includes("a.png"));
  assert.deepEqual(pic.map((c) => [c.old.trim(), c.neu]), [["![](a.png)", ""]]);
  assert.equal(cs.length, 3);
});

test("in a longer change each block is tinted against the block it was", () => {
  const now = "**Due**\n\n- Budget sheet\n- Poster by noon\n- Peer review\n";
  const tinted = diffMarks("- Peer review\n- Poster\n- Budget sheet\n- Slides\n", now, true).map((m) => now.slice(m.from, m.to));
  assert.deepEqual(tinted, ["**Due**", "by noon"]);
});

test("past the selection only by his own words", () => {
  const t = "One.\n\nTwo.\n";
  const e = { from: 0, to: t.length, newText: "All.\n" };
  const at = { text: t, from: 6, to: 6 };
  assert.equal(fitScope(at, e), null);
  assert.equal(fitScope({ ...at, ask: "fix this" }, { ...e, wider: "this file" }), null, "words he did not say");
  assert.deepEqual(fitScope({ ...at, ask: "can you Organize  this file pls" }, { ...e, wider: "organize this file" })?.newText, "All.\n");
  // 12-26: "delete the first check" with nothing selected was refused; words that name the text are enough.
  const list = { text: "- [x] Email\n- [ ] Train\n", from: 24, to: 24, ask: "delete the first check" };
  assert.deepEqual(fitScope(list, { from: 0, to: 12, newText: "", wider: "the first check" }), { from: 0, to: 12, newText: "", wider: "the first check" });
  assert.equal(fitScope(list, { from: 0, to: 12, newText: "" }), null, "without his words, as before");
});

test("a change drawn as it was leaves the others; where each is on screen", () => {
  const cs = whole(WAS, NOW).map((c, i) => (i === 0 ? { ...c, off: true } : c));
  const out = put(WAS, cs);
  assert.match(out, /The the trial had 40 pts\./);
  assert.match(out, /Dosing was daily/);
  assert.equal(put(WAS, cs.map((c) => ({ ...c, off: true }))), WAS);
  // Where they are in the text on screen.
  const at = shownAt(cs);
  cs.forEach((c, i) => assert.equal(out.slice(at[i]!.from, at[i]!.to), shownText(c)));
});

test("every reply comes back whole, whatever it does to the blocks", () => {
  const parts = ["# A\n\n", "one two three\n\n", "- a\n", "- b\n", "| x | y |\n| - | - |\n| 1 | 2 |\n\n", "```r\nx <- 1\n```\n\n", "$$\na=b\n$$\n\n", "last line\n", "\n"];
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const text = () => Array.from({ length: 1 + rnd(8) }, () => parts[rnd(parts.length)]!).join("");
  for (let i = 0; i < 400; i++) {
    const [a, b] = [text(), text()];
    for (const prose of [true, false]) {
      const out = put(a, whole(a, b, prose));
      const same = (s: string) => s.replace(/\s+/g, " ").trim();
      assert.equal(same(out), same(b), JSON.stringify([a, b]));
    }
  }
});

test("the words that changed are tinted: a reworded phrase in one piece, most of a line as the line", () => {
  const words = (was: string, now: string) => diffMarks(was, now, true).map((m) => now.slice(m.from, m.to));
  assert.deepEqual(words("Dosing was dayly for six weeks.", "Dosing was daily for six weeks."), ["daily"]);
  assert.deepEqual(words("We looked at how the drug did over all of the weeks.", "We looked at the drug's effect over all of the weeks."), ["the drug's effect"]);
  assert.deepEqual(words("Bad old words here now.", "Something else entirely was written."), ["Something else entirely was written."]);
  assert.deepEqual(diffMarks("same", "same", true), []);
});

test("only formatting changed: every word it is on is tinted, and no other", () => {
  const words = (was: string, now: string) => diffMarks(was, now, true).map((m) => now.slice(m.from, m.to));
  const was = "She knows roughly when the rushes come. What she can't tell is how many will be critical.";
  const said = "She knows roughly when the rushes come.";
  for (const [a, b] of [["**", "**"], ["*", "*"], ["_", "_"], ["***", "***"], ["~~", "~~"], ["==", "=="], ["<u>", "</u>"], ["[", "](a.md)"]]) {
    const now = was.replace(said, a + said + b);
    assert.deepEqual(words(was, now), [a + said + b]);
    assert.deepEqual(words(now, was), [said], "and off again (Before)");
  }
  assert.deepEqual(words("one two three four five", "**one two three four** five"), ["**one two three four**"], "most of the line is not the line");
  assert.deepEqual(words("one two three four", "**one** two **three** four"), ["**one**", "**three**"]);
  assert.deepEqual(words("a **b c d** e", "a *b c d* e"), ["*b c d*"]);
  assert.deepEqual(words("**one two three** four five six seven", "**one two three** four 5 six seven"), ["5"], "bold that stays is no change");
  assert.deepEqual(words("so 2 * 3 is six and 4 * 5 is 20", "so 2 * 3 is six and 4 * 5 is twenty"), ["twenty"]);
  assert.deepEqual(words("We saw the big red dog run home today.", "We saw **the big old dog** run home today."), ["**the big old dog**"], "bold and reworded");
});

test("the file changes underneath: elsewhere the changes move with it, inside one they are dropped", () => {
  const cs = whole(WAS, NOW);
  const above = "Added above.\n\n" + WAS;
  const moved = rebase(cs, WAS, above)!;
  assert.equal(put(above, moved), "Added above.\n\n" + NOW);
  assert.equal(rebase(cs, WAS, WAS.replace("40 pts", "41 pts")), null);
  assert.equal(rebase(cs, WAS, WAS), cs);
  // What he asked about, for the next ask.
  const from = WAS.indexOf("Dosing");
  const d = docNow({ text: WAS, from, to: WAS.length - 1 }, above);
  assert.equal(above.slice(d.from, d.to), "Dosing was dayly for six weeks.");
});

test("he writes in the paragraph an edit is in: beside the words that change both stay, on them he asks again", () => {
  const was = "Water was the problem. We watered every evening for ten minutes.\n";
  const cs = whole(was, was.replace("evening", "morning"));
  const edit = (at: string, to: string) => was.replace(at, to);
  for (const now of [edit("ten minutes", "ten long minutes"), edit("Water was", "Water, I think, was"), edit("the problem", "problem")]) {
    const r = rebase(cs, was, now)!;
    assert.equal(put(now, r), now.replace("evening", "morning"));
    assert.equal(put(now, r.map((c) => ({ ...c, off: true }))), now);
  }
  for (const now of [edit("evening", "eveningXYZ"), edit("evening", "late evening"), edit("every evening for", "most days for")]) assert.equal(rebase(cs, was, now), null, now);
});

test("the file changed around or at an edit: it goes where its text now is; what the file has already is left out", () => {
  const LINE = "![a duck](duck.svg)\n";
  const put1 = (was: string, at: number, neu: string, now: string) => { const r = rebase([{ from: at, to: at, old: "", neu }], was, now); return r && put(now, r); };
  // Our own agent wrote the same line there.
  assert.deepEqual(rebase([{ from: 7, to: 7, old: "", neu: LINE }], "\n".repeat(7), "\n".repeat(7) + LINE), []);
  // He wrote at the spot: after his words, on a line of its own.
  assert.equal(put1("a\n\n", 3, LINE, "a\n\nhis words"), "a\n\nhis words\n" + LINE);
  assert.equal(put1("a\n\n", 3, LINE, "A!\n\nhis words"), "A!\n\nhis words\n" + LINE, "and above it too");
  assert.equal(put1("a\n\n", 3, LINE, "a\n\nhis words\nmore\n"), "a\n\nhis words\nmore\n" + LINE);
  assert.equal(put1("one\ntwo\nthree\n", 8, LINE, "ONE\ntwo\nTHREE\n"), "ONE\ntwo\n" + LINE + "THREE\n", "he wrote above and below");
  // A rewording, with text changed above and below it; and the words themselves gone.
  const was = "Top.\n\nThe cat sat.\n\nEnd.\n";
  const cs = whole(was, was.replace("cat", "dog"));
  assert.equal(put("Top!\n\nThe cat sat.\n\nEnd!\n", rebase(cs, was, "Top!\n\nThe cat sat.\n\nEnd!\n")!), "Top!\n\nThe dog sat.\n\nEnd!\n");
  assert.equal(rebase(cs, was, "Top!\n\nA bird.\n\nEnd!\n"), null);
});
