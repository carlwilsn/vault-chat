// The voice reads the reply as written (server/speakable.ts): one pure markdown → speech rendering, the same
// whole or streamed. Fixtures: real replies of pi's on the box (voiceReplies.json), plus the block kinds they lack.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { OPEN_MARK, PAGE_MARK, Speakable, isCuePiece, toSpeech } from "../speakable";
import { speechReady } from "../speakMath";

const REAL: string[] = JSON.parse(readFileSync(join(__dirname, "voiceReplies.json"), "utf8"));

const CODE_REPLY = "Here's the fix:\n\n```python\ndef f(x):\n    return x * 2\n```\n\nRun it again and it should pass.";
const TABLE_REPLY = "Compare them:\n\n| Model | Speed |\n|---|---|\n| A | fast |\n| B | slow |\n\nA wins.";
const LINKS = "See [the syllabus](https://canvas.example.edu/s/1) or https://example.com/a/b?c=1 and ![a graph of sin x](plot.png). 🎉";
const VISUALS = "Here's the comparison:\n\n| Model | Speed |\n|---|---|\n| A | fast |\n\nThe loss curve ![loss](figs/loss.png) falls fast. The proof is on [page 12 of the lecture notes](Lectures/L7.pdf#page=12), after the lemma.";

/** Stream `md` in chunks of `n` characters; everything said, joined. */
function streamed(md: string, n: number): string {
  const s = new Speakable();
  const out: string[] = [];
  for (let i = 0; i < md.length; i += n) out.push(...s.push(md.slice(i, i + n)));
  out.push(...s.flush());
  return out.filter((p) => !isCuePiece(p)).join(" ").replace(/\s+/g, " ").trim();
}

beforeAll(async () => {
  await speechReady();
});

describe("markdown → speech (one rule, deterministic)", () => {
  it("a real list reply: bold markers off, each item a sentence", () => {
    const s = toSpeech(REAL[0]!);
    expect(s).not.toMatch(/\*\*|^-|\n/);
    expect(s).toContain("Typed, with a circuit diagram.");
    expect(s).toMatch(/Title: .White Board Assignment 10\..?\s+First problem: Find the equivalent capacitance/);
  });

  it("a real plain reply is read as written", () => {
    expect(toSpeech(REAL[1]!)).toContain("Four models organize it: Anatomy (structures), Evidence (methods and lesions)");
  });

  it("a real math-heavy reply: headings and items as sentences, every formula in words, no LaTeX left", () => {
    const s = toSpeech(REAL[2]!);
    expect(s).not.toMatch(/\\\(|\\\)|\\[a-zA-Z]+|\$|\*\*|###/);
    expect(s).toMatch(/^Part 1 . Ordered field\. 1\.1: The additive identity 0 is unique\./);
    expect(s).toMatch(/less than or equal to/);
  });

  it("a code block and a table are never said (each a cue, shown in its place); the prose around them is read", () => {
    expect(toSpeech(CODE_REPLY)).toBe(`Here's the fix: Run it again and it should pass.`);
    expect(toSpeech("```\nx\n```")).toBe("");
    expect(toSpeech(TABLE_REPLY)).toBe("Compare them: A wins.");
  });

  it("links by their text, a bare URL by its host, an image by its alt text, no emoji", () => {
    expect(toSpeech(LINKS)).toBe("See the syllabus or a link to example.com and.");
  });

  it("is deterministic", () => {
    for (const r of [...REAL, CODE_REPLY, TABLE_REPLY]) expect(toSpeech(r)).toBe(toSpeech(r));
  });
});

describe("streaming says exactly the whole rendering", () => {
  for (const [name, md] of [
    ["list", REAL[0]!],
    ["plain", REAL[1]!],
    ["math", REAL[2]!],
    ["code", CODE_REPLY],
    ["table", TABLE_REPLY],
    ["links", LINKS],
    ["visuals", VISUALS],
  ] as const) {
    it(`${name}: chunks of 1, 7 and 40 characters`, () => {
      const whole = toSpeech(md);
      for (const n of [1, 7, 40]) expect(streamed(md, n)).toBe(whole);
    });
  }

  it("the first sentence goes before the line ends (the voice starts early)", () => {
    const s = new Speakable();
    expect(s.push("Sure. The longer part")).toEqual(["Sure."]);
    expect(s.push(" comes next.")).toEqual([]);
    expect(s.push(" And more")).toEqual(["The longer part comes next."]);
  });

  it("the reply's first piece may end at a clause once it has some length (the voice starts sooner); later ones end at sentences", () => {
    const s = new Speakable();
    expect(s.push("No, it is")).toEqual([]);
    expect(s.push(" a one-way statement only, because the converse")).toEqual(["No, it is a one-way statement only,"]);
    expect(s.push(" fails, as shown")).toEqual([]);
    expect(s.push(" here. Next")).toEqual(["because the converse fails, as shown here."]);
    const li = new Speakable();
    expect(li.push("- First item, longer than the minimum, still")).toEqual([]);
  });

  it("never cuts inside math or a code block", () => {
    const s = new Speakable();
    expect(s.push("It is $\\frac{1}{2}. x$")).toEqual([]);
    expect(s.push(" here. ")).toHaveLength(1);
    const c = new Speakable();
    expect(c.push("```\nprint('a. b')\n")).toEqual([]);
    expect(c.push("```\n")).toEqual([PAGE_MARK + "```\nprint('a. b')\n```"]);
  });
});

describe("fenced blocks: cues in their places, never said", () => {
  const reply = "```math\nm_t = \\beta_1 m_{t-1}\n```\nAdam keeps a running average of the gradient.\n```math\nv_t = g_t^2\n```\nThe second, v, averages squares.";
  it("each block is a cue of its own, in its place, streamed or whole; the speech around it is read, the block never", () => {
    expect(toSpeech(reply)).toBe("Adam keeps a running average of the gradient. The second, v, averages squares.");
    for (const size of [1, 3, 7, 40]) {
      const s = new Speakable();
      const out: string[] = [];
      for (let i = 0; i < reply.length; i += size) out.push(...s.push(reply.slice(i, i + size)));
      out.push(...s.flush());
      expect(out.filter(isCuePiece)).toEqual([PAGE_MARK + "```math\nm_t = \\beta_1 m_{t-1}\n```", PAGE_MARK + "```math\nv_t = g_t^2\n```"]);
      expect(out.filter((p) => !isCuePiece(p)).join(" ")).toBe(toSpeech(reply));
    }
    expect(PAGE_MARK.startsWith("\u0000")).toBe(true); // no text a model writes starts so
  });
});

describe("what a call shows at a word: a table, an image, a vault file", () => {
  it("each is a cue in its place, never said; a link to a vault file is said and opens at its first word", () => {
    for (const size of [1, 5, 9, 400]) {
      const s = new Speakable();
      const out: string[] = [];
      for (let i = 0; i < VISUALS.length; i += size) out.push(...s.push(VISUALS.slice(i, i + size)));
      out.push(...s.flush());
      const at = (p: string) => out.indexOf(p);
      const table = PAGE_MARK + "| Model | Speed |\n|---|---|\n| A | fast |";
      const image = PAGE_MARK + "![loss](figs/loss.png)";
      const open = OPEN_MARK + "Lectures/L7.pdf#page=12";
      expect(out.filter(isCuePiece)).toEqual([table, image, open]);
      // In order, each after the words that introduce it; the link's cue right after its first word ("page").
      const words = (k: number) => out.slice(0, k).filter((p) => !isCuePiece(p)).join(" ").replace(/\s+/g, " ").trim();
      expect(words(at(table))).toBe("Here's the comparison:");
      expect(words(at(image))).toBe("Here's the comparison: The loss curve");
      expect(words(at(open))).toMatch(/The proof is on page$/);
    }
    expect(toSpeech(VISUALS)).toBe("Here's the comparison: The loss curve falls fast. The proof is on page 12 of the lecture notes, after the lemma.");
  });

  it("a web link is only said", () => {
    const s = new Speakable();
    expect([...s.push("Read [the docs](https://x.org/a) now."), ...s.flush()].some(isCuePiece)).toBe(false);
  });
});
