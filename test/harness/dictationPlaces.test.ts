// Dictation wherever he can type (src/dictation): what the place is (prose, code, inside a formula), and words put into code as they are.
import { test } from "node:test";
import assert from "node:assert/strict";
import { around } from "../../src/dictation/around.ts";
import { movedBy } from "../../src/dictation/codeFile.ts";
import { dictatingIn, dropIn, finishIn, running, type Target } from "../../src/dictation/target.ts";

(globalThis as { localStorage?: unknown }).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const { Passage } = await import("../../src/dictation/passage.ts");

/** `text` with the cursor at "|". */
const at = (text: string, file: string | null) => {
  const pos = text.indexOf("|");
  const a = around(text.replace("|", ""), pos, file);
  return [a.kind, a.of];
};

test("a note: words, a formula, or code in its fence's language", () => {
  const note = "a.md";
  for (const s of ["So |", "|", "It is $x$ |", "costs $5 and |", "$x$|", "```r\nx\n```\n|", "| ```r"]) assert.equal(at(s, note)[0], "prose", s);
  for (const s of ["so $x + |$ is", "$|$", "$$\n|\n$$", "$$\n\\hat\\lambda = |\n$$"]) assert.equal(at(s, note)[0], "math", s);
  assert.deepEqual(at("```r\nx <- 1\n|\n```\n", note), ["code", "r"]);
  assert.deepEqual(at("```{r}\n|\n```\n", "a.Rmd"), ["code", "r"]);
  assert.equal(at("run `mean(|)` now", note)[0], "code");
  const a = around("before\n```python\nx = 1\ny\n```\nafter", "before\n```python\nx = 1\n".length, note);
  assert.deepEqual([a.left, a.right], ["x = 1\n", "y"], "only the block's own text goes with it");
});

test("a file is what its name says", () => {
  assert.deepEqual(at("x = |", "/v/code/fit.py"), ["code", "fit.py"]);
  assert.equal(at("|", "C:\\v\\Makefile")[0], "code");
  assert.equal(at("|", ".gitignore")[0], "code");
  assert.equal(at("Dear |", "letter.txt")[0], "prose");
  assert.equal(at("Dear |", null)[0], "prose");
  assert.equal(at("Let $x_|$ be", "a.tex")[0], "math");
  assert.equal(at("\\begin{align}\n  a &= |\n\\end{align}", "a.tex")[0], "math");
  assert.equal(at("\\begin{align}\n  a\n\\end{align}\n  So |", "a.tex")[0], "prose");
});

test("the place in a code file moves with edits before it, and stays between the same characters", () => {
  const ch = (rangeOffset: number, rangeLength: number, text: string) => [{ rangeOffset, rangeLength, text }];
  assert.equal(movedBy(ch(0, 0, "abc"), 5, false), 8);
  assert.equal(movedBy(ch(9, 0, "abc"), 5, false), 5);
  assert.equal(movedBy(ch(5, 0, "abc"), 5, false), 5);
  assert.equal(movedBy(ch(5, 0, "abc"), 5, true), 8);
  assert.equal(movedBy(ch(3, 4, "z"), 5, false), 3, "the text it was in is replaced");
  assert.equal(movedBy([...ch(6, 0, "zz"), ...ch(0, 2, "")], 7, false), 7, "two cursors");
});

/** A place with `text`, the cursor at its end, `right` after it. */
function place(text: string, file: string, asked: unknown[] = [], right = "") {
  let last: string | null = null;
  const t: Target = {
    grey() {},
    put: (w, exact) => ((text += exact ? w : `${text && !/\s$/.test(text) ? " " : ""}${w}`), (last = w)),
    last: () => last,
    replaceLast: (w) => ((text = text.slice(0, -last!.length) + w), (last = w)),
    edited: () => null,
    fixEdited: () => false,
    close() {},
    around: () => around(text + right, text.length, file),
  };
  return {
    text: () => text,
    say: async (said: string[], answers: (string | null)[]) => {
      const clean = async (before: string, heard: string, a: unknown) => {
        asked.push({ before, heard, left: (a as { left: string }).left });
        const r = answers.shift();
        if (r == null) throw new Error("not cleaned");
        return r;
      };
      const p = new Passage(Promise.resolve(), () => t, { clean });
      for (const s of said) p.sentence(s);
      await p.finish();
    },
  };
}

test("code goes in as it is, line breaks and all, and a correction changes what was just typed", async () => {
  const asked: unknown[] = [];
  const f = place("x = 1", "a.py", asked);
  await f.say(["Print x.", "Print y.", "No, wait, z."], ["\nprint(x)", "\nprint(x)\nprint(y)", "\nprint(z)"]);
  assert.equal(f.text(), "x = 1\nprint(x)\nprint(z)");
  assert.deepEqual(asked[1], { before: "\nprint(x)", heard: "Print y.", left: "x = 1" }, "what was just typed is sent once");
  const g = place("x = 1", "a.py");
  await g.say(["Um, whatever."], [null]);
  assert.equal(g.text(), "x = 1 Um, whatever.", "not typed as code: his words stand");
});

test("words after a formula in a note get their space; inside one nothing is added", async () => {
  const n = place("So $x$", "a.md");
  await n.say(["is two."], ["is two."]);
  assert.equal(n.text(), "So $x$ is two.");
  const m = place("$\\frac{1}{n}", "a.md", [], "$");
  await m.say(["Sum of x."], ["\\sum x"]);
  assert.equal(m.text(), "$\\frac{1}{n}\\sum x");
});

test("a box ends or drops only its own dictation", async () => {
  const did: string[] = [];
  running.now = { place: { kind: "ask", where: null, key: "ask:1", open: () => { throw new Error("not opened here"); } }, stop: async () => void did.push("stop"), cancel: () => void did.push("cancel") };
  try {
    assert.equal(dictatingIn("ask:2"), false);
    dropIn("ask:2");
    await finishIn("ask:2");
    assert.deepEqual(did, []);
    await finishIn("ask:1");
    dropIn("ask:1");
    assert.deepEqual(did, ["stop", "cancel"]);
  } finally {
    running.now = null;
  }
});
