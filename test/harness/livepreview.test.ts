// The live editor's in-place preview over the markdown corpus: what it shows
// as math is exactly what the viewer renders as math (the same scanner), never
// inside code, and tables / HTML blocks render through the viewer's pipeline
// (sanitised). CodeMirror's state and the markdown parser run headless here.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EditorSelection, EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { buildDecorations, currentFileField } from "../../src/livePreview.ts";
import { noteMarkdown } from "../../src/noteMarkdown.ts";
import { scanMath } from "../../src/mdMath.ts";
import { markdownHtml } from "../../src/mdHtml.ts";
import { shape } from "./mdShape.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORPUS = fs.readFileSync(path.join(HERE, "fixtures", "markdown", "corpus.md"), "utf8").replace(/\r\n/g, "\n");

type Deco = { from: number; to: number; widget: string | null; cls: string | null; text: string };

function decorate(doc: string, cursor = 0): Deco[] {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
    extensions: [noteMarkdown(), currentFileField],
  });
  // The editor parses a long doc in the background; here, all of it at once.
  const tree = ensureSyntaxTree(state, state.doc.length, 10_000)!;
  const out: Deco[] = [];
  buildDecorations(state, tree).between(0, doc.length, (from, to, value) => {
    const spec = value.spec as { widget?: { constructor: { name: string } }; class?: string };
    out.push({ from, to, widget: spec.widget ? spec.widget.constructor.name : null, cls: spec.class ?? null, text: doc.slice(from, to) });
  });
  return out;
}

const decos = decorate(CORPUS, 0);
const math = decos.filter((d) => d.widget === "MathWidget");
const blocks = decos.filter((d) => d.widget === "RenderedBlockWidget");

test("live editor: every formula the viewer renders is a math widget (outside tables / HTML blocks)", () => {
  const spans = scanMath(CORPUS).spans.filter((s) => !blocks.some((b) => s.from >= b.from && s.to <= b.to));
  assert.deepEqual(
    // (a block starts at its line's start: a quote's or a list's prefix is drawn by the block)
    math.filter((d) => !/^[ \t>]*```/.test(d.text)).map((d) => [d.from + /^[ \t>]*/.exec(d.text)![0].length, d.to]),
    spans.map((s) => [s.from, s.to]),
  );
  assert.ok(math.some((d) => d.text.startsWith("```math")), "a ```math fence renders as math, as in the viewer");
  assert.ok(math.length > 30, `the corpus's formulas (${math.length})`);
  for (const t of ["\\(\\alpha_t = \\beta\\)", "\\[\n\\nabla_\\theta J", "$$\\sum_i w_i$$"]) {
    assert.ok(math.some((d) => d.text.startsWith(t)), `rendered: ${t}`);
  }
});

test("live editor: nothing in code is math, and currency / escaped dollars stay text", () => {
  const code = scanMath(CORPUS).code;
  for (const d of math.filter((x) => !x.text.startsWith("```math"))) assert.ok(!code.some(([a, b]) => d.from < b && d.to > a), `math in code: ${d.text}`);
  const at = (needle: string) => CORPUS.indexOf(needle);
  for (const needle of ["$5 and the rerun", "\\$5 and \\$x\\$", "$not math$", "$5 per GPU-hour", "`$PATH`"]) {
    const p = at(needle);
    assert.ok(p > 0, needle);
    assert.ok(!math.some((d) => d.from <= p && d.to > p), `not math: ${needle}`);
  }
});

test("live editor: TeX that reads like emphasis is never hidden as markdown", () => {
  const p = CORPUS.indexOf("$a_1 * b_2 * c_3$");
  const span = math.find((d) => d.from === p);
  assert.ok(span, "the formula is one widget");
  const hidden = decos.filter((d) => d.widget === null && d.cls === null && d.from > span!.from && d.to < span!.to);
  assert.deepEqual(hidden, [], "no emphasis marks hidden inside it");
});

test("live editor: the cursor in a formula shows its source; the others stay rendered", () => {
  const p = CORPUS.indexOf("$x^2 + y_1$") + 2;
  const d = decorate(CORPUS, p);
  assert.ok(!d.some((x) => x.widget === "MathWidget" && x.from <= p && x.to >= p), "the formula under the cursor is source");
  assert.ok(d.some((x) => x.cls === "cm-math-src" && x.from <= p && x.to >= p), "and tokenised as TeX");
  assert.ok(d.some((x) => x.widget === "MathWidget" && x.text.startsWith("\\(\\alpha_t")), "the next formula on the line stays rendered");
});

test("live editor: display math in a list item or a quote renders in place", () => {
  const doc = "1. solve\n   $$\n   a = b\n   $$\n2. next\n\n> $$\n> c = d\n> $$\n";
  const d = decorate(doc, doc.length);
  const w = d.filter((x) => x.widget === "MathWidget");
  assert.equal(w.length, 2);
});

test("live editor: tables and HTML blocks render through the viewer's pipeline, sanitised", () => {
  const tables = blocks.filter((b) => b.text.trimStart().startsWith("|"));
  assert.equal(tables.length, (CORPUS.match(/^\|[-: |]+\|$/gm) ?? []).length, "every table is a widget");
  const t = shape(markdownHtml(tables.find((b) => b.text.includes("absolute value"))!.text));
  assert.equal((t.match(/<tr>/g) ?? []).length, 6);
  assert.match(t, /⟦\\vert\{\}x\\vert\{\}⟧/, "|x| stays in its cell");
  const html = blocks.filter((b) => b.text.startsWith("<")).map((b) => markdownHtml(b.text)).join("");
  assert.ok(html.includes("<details>") && html.includes("Proof sketch"));
  for (const bad of [/<script/i, /onerror/i, /onclick/i, /<iframe/i, /<style/i, /javascript:/i]) assert.doesNotMatch(html, bad);
});

test("live editor: images (spaces in the path too) become widgets, but not in code", () => {
  const imgs = decos.filter((d) => d.widget === "ImageWidget").map((d) => d.text);
  assert.ok(imgs.includes("![Spaces in the name](assets/my plot 1.png)"));
  assert.ok(imgs.includes("![A relative plot](assets/plot.png)"));
  const inCode = decorate("```\n![x](y.png)\n```\n", 0).filter((d) => d.widget === "ImageWidget");
  assert.deepEqual(inCode, []);
});

test("a vault page in image syntax is the live page widget, its src resolved against the note's folder", () => {
  const doc = "intro\n\n![Coin flips](page.html \"height=480\")\n\n![pic](a.png)\n\n![web](https://x.org/p.html)\n";
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(0),
    extensions: [noteMarkdown(), currentFileField.init(() => "/v/Studying/notes.md")],
  });
  const tree = ensureSyntaxTree(state, state.doc.length, 10_000)!;
  const widgets: { name: string; w: Record<string, unknown> }[] = [];
  buildDecorations(state, tree).between(0, doc.length, (_f, _t, value) => {
    const w = (value.spec as { widget?: Record<string, unknown> & { constructor: { name: string } } }).widget;
    if (w) widgets.push({ name: w.constructor.name, w });
  });
  const page = widgets.find((x) => x.name === "PageWidget");
  assert.ok(page, "the page is a PageWidget");
  assert.equal(page!.w.path, "/v/Studying/page.html");
  assert.equal(page!.w.sizeHint, "height=480");
  assert.deepEqual(widgets.filter((x) => x.name === "ImageWidget").map((x) => x.w.src), ["a.png", "https://x.org/p.html"]);
  // A rebuild (typing elsewhere) makes an equal widget, so CodeMirror keeps the one frame.
  const again = buildDecorations(state, tree);
  let same = false;
  again.between(0, doc.length, (_f, _t, value) => {
    const w = (value.spec as { widget?: { eq(o: unknown): boolean; constructor: { name: string } } }).widget;
    if (w?.constructor.name === "PageWidget") same = w.eq(page!.w);
  });
  assert.ok(same);
});

test("live editor: a code block is a panel whose ``` lines are never drawn, wherever the cursor is", () => {
  const doc = "Before\n\n```r\nf <- 1\n```\n\n- item\n\n  ```r\n  g <- 2\n  ```\n\n    x = 1\n\nAfter\n";
  for (const cursor of [0, doc.indexOf("f <-"), doc.indexOf("g <-")]) {
    const d = decorate(doc, cursor);
    const drawn = d.filter((x) => x.cls === null && x.text.includes("```")).map((x) => x.text.trim());
    assert.deepEqual(drawn, ["```r", "```", "```r", "```"], `the fences are hidden, cursor at ${cursor}`);
    assert.equal(d.filter((x) => x.cls === "cm-cb").length >= 2, true);
  }
});

test("live editor: marks are hidden as the viewer hides them, and show while the cursor touches them", () => {
  const hidden = (doc: string, cursor = doc.length) => decorate(doc + "\n\nend", cursor === doc.length ? doc.length + 5 : cursor).filter((d) => d.cls === null && !d.widget && d.to > d.from).map((d) => d.text);
  assert.deepEqual(hidden("a ~~b~~ c"), ["~~", "~~"]);
  assert.deepEqual(hidden("a \\* b\\\nc"), ["\\", "\\"]);
  assert.deepEqual(hidden("[a](b.md \"t\") and [x] and [y][z]\n\n[z]: http://q.org"), ["[", "](b.md \"t\")", "[", "][z]"]);
  assert.deepEqual(hidden("[a](Week 3/my notes.md) b"), ["[", "](Week 3/my notes.md)"]);
  assert.deepEqual(hidden("#   Title ##"), ["#   ", " ##"]);
  assert.deepEqual(hidden("a **b** c", 4), []);
  assert.deepEqual(decorate("see [[A note#Part|this]] ok\n\nend", 31).filter((d) => d.widget).map((d) => [d.widget, d.text]), [["WordsWidget", "[[A note#Part|this]]"]]);
  assert.equal(decorate("---\ntitle: x\n---\n\n# A", 18).filter((d) => d.cls === "cm-front").length, 3);
});

test("live editor: the cursor on an image shows its source with the image still there, under it; elsewhere on the line, the image", () => {
  for (const src of ["![a duck](.vault-chat/visuals/duck.svg)", "![[duck.svg]]"]) {
    const doc = `See ${src} here.\n`;
    const at = (p: number) => decorate(doc, p).filter((d) => d.widget === "ImageWidget");
    for (const p of [4, 9, 4 + src.length]) assert.deepEqual(at(p).map((d) => [d.from, d.to]), [[4 + src.length, 4 + src.length]], `${src} at ${p}`);
    assert.deepEqual(at(0).map((d) => d.text), [src]);
  }
});
