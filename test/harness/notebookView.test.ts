// A notebook as it is drawn (src/NotebookView.tsx, its cells in src/notebookCells.ts, its plots in src/plotInk.ts): every
// cell keeps its number (Show, the voice's marks), long prints and traces fold with nothing lost, a plot on the dark page
// loses its white page only when that changes nothing it says.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-notebook-");
installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
(globalThis as any).React = React;
const { NotebookView } = await import("../../src/NotebookView.tsx");
const { codeOf, endOf, foldLines, joinStreams, lastWritten, langOf, notebookLang, onPaper, pickMime, readNotebook } = await import("../../src/notebookCells.ts");
const { inkOnDark } = await import("../../src/plotInk.ts");

const draw = (cells: unknown[]) =>
  parseHTML(`<html><body>${renderToStaticMarkup(createElement(NotebookView, { content: JSON.stringify({ cells }), path: "a.ipynb" }))}</body></html>`).document;
const code = (source: string, outputs: unknown[] = []) => ({ cell_type: "code", source, execution_count: 1, outputs });
const print = (text: string, name = "stdout") => ({ output_type: "stream", name, text });

test("every cell carries its number, its code whole and nothing to type in", () => {
  const d = draw([{ cell_type: "markdown", source: "# Sleep" }, code('"""\n```\nx\n```\n"""\ny = 1'), { cell_type: "raw", source: "raw" }]);
  assert.deepEqual([...d.querySelectorAll("[data-cell]")].map((e) => e.getAttribute("data-cell")), ["1", "2", "3"]);
  assert.equal(d.querySelector('[data-cell="2"] code')!.textContent!.trimEnd(), '"""\n```\nx\n```\n"""\ny = 1');
  assert.equal(d.querySelectorAll("input, textarea, button, [contenteditable]").length, 0);
});

test("the card says how the cell ended, only from the file", () => {
  const error = { output_type: "error", ename: "E", evalue: "x", traceback: [] };
  const d = draw([code("a"), code("b", [error]), { ...code("c"), execution_count: null }]);
  assert.deepEqual([...d.querySelectorAll(".nb-card")].map((c) => [c.getAttribute("data-end"), c.querySelector(".nb-n")!.textContent, c.querySelector("svg")!.getAttribute("aria-label")]), [["ran", "1", "Ran"], ["failed", "1", "Failed"], ["not", "", "Not run"]]);
  assert.equal(endOf({ execution_count: null, outputs: [print("kept, its number stripped")] as never }), "ran");
});

test("each card names its own language and is coloured for it; an unknown one is plain", () => {
  const nb = (metadata: unknown) => notebookLang({ cells: [], metadata } as never).name;
  assert.deepEqual([nb({ language_info: { name: "R" } }), nb({ kernelspec: { name: "ir" } }), nb({ kernelspec: { name: "python3" } }), nb({ kernelspec: { name: "x", language: "julia" } }), nb(undefined)], ["R", "R", "Python", "Julia", ""]);
  const of = (source: string, more = {}) => { const c = codeOf({ ...code(source), ...more } as never, langOf("python")); return [c.lang.name, c.code, c.first]; };
  assert.deepEqual(of("%%rust\nlet x = 1;"), ["Rust", "let x = 1;", ""]);
  assert.deepEqual(of("%%R -i df\nlm(y ~ x, df)"), ["R", "lm(y ~ x, df)", "%%R -i df"]);
  assert.deepEqual(of("%%time\nx = 1"), ["Python", "%%time\nx = 1", ""]);
  assert.deepEqual(of("x <- 1", { metadata: { vscode: { languageId: "r" } } }), ["R", "x <- 1", ""]);
  const samples: [string, string][] = [["python", "def f(): pass"], ["r", "f <- function(x) x"], ["julia", "function f() end"], ["js", "const x = 1"], ["sql", "SELECT 1"], ["bash", "if true; then ls; fi"], ["rust", "fn f() {}"], ["go", "func f() {}"], ["zig", "const x = 1;"]];
  const cards = [...draw(samples.map(([l, s]) => code(`%%${l}\n${s}`))).querySelectorAll(".nb-card")];
  assert.deepEqual(cards.map((c) => c.querySelector(".nb-strip span")!.textContent), ["Python", "R", "Julia", "JavaScript", "SQL", "Bash", "Rust", "Go", "Zig"]);
  assert.deepEqual(cards.map((c) => c.querySelector("code")!.textContent), samples.map(([, s]) => s));
  assert.deepEqual(cards.map((c) => !!c.querySelector(".hljs-keyword")), [true, true, true, true, true, true, true, true, false]);
});

test("the old format reads the same; what is no notebook says so", () => {
  const old = { worksheets: [{ cells: [{ cell_type: "heading", level: 2, source: ["Old"] }, { cell_type: "code", language: "python", input: ["1+1"], prompt_number: 3, outputs: [{ output_type: "pyout", prompt_number: 3, text: ["2"] }, { output_type: "pyerr", ename: "E", evalue: "x", traceback: ["t"] }] }] }] };
  const d = parseHTML(`<html><body>${renderToStaticMarkup(createElement(NotebookView, { content: JSON.stringify(old), path: "o.ipynb" }))}</body></html>`).document;
  assert.equal(d.querySelector("h2")!.textContent, "Old");
  assert.deepEqual([".nb-strip span", ".nb-n", ".nb-code", ".nb-text", ".nb-error"].map((s) => d.querySelector(s)!.textContent), ["Python", "3", "1+1", "2", "E: x"]);
  assert.throws(() => readNotebook("{}"), /no cells/);
});

test("a formula is drawn, a live widget is named and never dumped", () => {
  assert.deepEqual(pickMime({ "text/plain": "x**2", "text/latex": "$x^2$" }), { mime: "text/markdown", value: "$x^2$" });
  assert.deepEqual(pickMime({ "application/vnd.plotly.v1+json": { data: [1] } as never }), { mime: "text/plain", value: "[application/vnd.plotly.v1+json]" });
});

test("a drawing inside HTML stands on white, however deep; icons and the page's own ink stay as they are", () => {
  const paper = (s: string) => (onPaper(s).match(/nb-paper/g) ?? []).length;
  assert.equal(onPaper('<div><svg width="480" height="300"><line stroke="#000"/></svg></div>'), '<div><svg class="nb-paper" width="480" height="300"><line stroke="#000"/></svg></div>');
  assert.equal(onPaper('<svg class="a" viewBox="0 0 640 480"></svg>'), '<svg class="nb-paper a" viewBox="0 0 640 480"></svg>');
  assert.equal(paper('<style>p{}</style><table><tr><td><svg width="400pt" height="200pt"></svg></td><td><svg style="width: 300px; height:90px"></svg></td></tr></table>'), 2);
  assert.equal(paper('<svg width="100%" viewBox="0 0 600 200"></svg>'), 1);
  for (const icon of ['<svg class="icon"><use xlink:href="#i"/></svg>', '<svg height="24px" viewBox="0 -960 960 960" width="24px"></svg>', '<svg style="position: absolute; width: 0; height: 0"></svg>', '<svg width="640" height="400" fill="currentColor"></svg>'])
    assert.equal(onPaper(icon), icon);
  assert.ok(draw([code("x", [{ output_type: "display_data", data: { "text/html": '<p>t</p><svg width="90" height="90"></svg>' } }])]).querySelector(".nb-html svg.nb-paper"));
});

test("a long print keeps its first and last lines; the rest is one fold away, in order", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const d = draw([code("run()", lines.map((l) => print(l + "\n")))]);
  assert.deepEqual([...d.querySelectorAll(".nb-outs pre")].map((p) => p.textContent).join("\n").split("\n"), lines);
  const fold = d.querySelectorAll("details");
  assert.equal(fold.length, 1);
  assert.equal(fold[0]!.hasAttribute("open"), false);
  assert.match(fold[0]!.querySelector("summary")!.textContent!, /15 more lines/);
  assert.equal(foldLines(lines.slice(0, 14).join("\n")), null);
});

test("an error says what went wrong; its trace is folded", () => {
  const d = draw([code("f()", [{ output_type: "error", ename: "ValueError", evalue: "bad \u001b[31mmode\u001b[0m", traceback: ["\u001b[31mTrace\u001b[0m", "ValueError: bad mode"] }])]);
  assert.equal(d.querySelector(".nb-error")!.textContent, "ValueError: bad mode");
  assert.equal(d.querySelector("details pre")!.textContent, "Trace\nValueError: bad mode");
});

test("the agent sees the folds, opens and closes them; what is on screen is the state", async () => {
  const { foldsOf, onFoldsMoved, registerFolds, setFolds } = await import("../../src/plugins/viewer/folds.ts");
  const long = print(Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n"));
  const d = draw([code("a", [long]), code("b", [print("short"), { output_type: "error", ename: "E", evalue: "x", traceback: ["t1", "t2"] }])]);
  assert.equal(foldsOf("C:\\v\\a.ipynb"), null);
  const off = registerFolds("C:\\v\\a.ipynb", () => d.body as never);
  let moved = 0;
  const quiet = onFoldsMoved(() => moved++);
  assert.deepEqual(foldsOf("C:/v/a.ipynb"), [{ cell: 1, output: 1, lines: 15, open: false }, { cell: 2, output: 2, lines: 2, open: false }]);
  assert.deepEqual(setFolds("C:/v/a.ipynb", true, 2).map((f) => f.open), [false, true]);
  assert.equal(moved, 1);
  d.querySelector("details")!.setAttribute("open", ""); // his click
  assert.deepEqual(foldsOf("C:/v/a.ipynb")!.map((f) => f.open), [true, true]);
  assert.deepEqual(setFolds("C:/v/a.ipynb", false).map((f) => f.open), [false, false]);
  assert.throws(() => setFolds("C:/v/a.ipynb", true, 9), /nothing is folded there \(folds: cell 1 output 1, cell 2 output 2\)/);
  quiet(), off();
  assert.equal(foldsOf("C:/v/a.ipynb"), null);
});

test("prints in a row are one text, apart from warnings; a progress bar shows its last state", () => {
  assert.deepEqual(joinStreams([print("a\n"), print("b\n"), print("w\n", "stderr"), print("c\n")] as never).map((o: any) => [o.name, o.text]), [["stdout", "a\nb\n"], ["stderr", "w\n"], ["stdout", "c\n"]]);
  assert.equal(lastWritten("10%\r50%\r100%\ndone\r\nend\r"), "100%\ndone\nend");
});

// 40 x 40, white but for what `at` gives.
const W = 40;
const image = (at: (x: number, y: number) => number[] | null) => {
  const px = new Uint8ClampedArray(W * W * 4).fill(255);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) px.set(at(x, y) ?? [255, 255, 255, 255], (y * W + x) * 4);
  return px;
};
const inside = (x: number, y: number) => x > 9 && x < 30 && y > 9 && y < 30;
const pixel = (px: Uint8ClampedArray, x: number, y: number) => [...px.slice((y * W + x) * 4, (y * W + x) * 4 + 4)];

test("a plot on the dark page: no white, light ink, its colours as they were", () => {
  const px = image((x, y) => (x === 5 ? [0, 0, 0, 255] : inside(x, y) ? [76, 114, 176, 255] : null));
  const out = inkOnDark(px, W, W)!;
  assert.equal(pixel(out, 35, 35)[3], 0);
  assert.deepEqual(pixel(out, 5, 5), [222, 222, 222, 255]);
  assert.deepEqual(pixel(out, 20, 20), [76, 114, 176, 255]);
  assert.deepEqual(pixel(px, 35, 35), [255, 255, 255, 255], "the picture given is not changed");
  // R's words: a red and a blue fringe beside black ink, and no colour anywhere else.
  const r = inkOnDark(image((x, y) => (y > 2 || x < 8 || x > 10 ? null : x === 8 ? [255, 190, 120, 255] : x === 9 ? [0, 0, 0, 255] : [120, 190, 255, 255])), W, W)!;
  assert.deepEqual(pixel(r, 8, 1).slice(0, 3), [222, 222, 222]);
  const green = image((x) => (x === 8 ? [0, 0, 0, 255] : x === 20 ? [0, 100, 0, 255] : null));
  assert.ok(inkOnDark(green, W, W) === null, "a thin dark green line is a colour");
  const clear = image((x) => (x === 5 ? [0, 0, 0, 255] : [0, 0, 0, 0]));
  assert.deepEqual(pixel(inkOnDark(clear, W, W)!, 5, 5), [222, 222, 222, 255], "saved with no page of its own");
});

test("what recolouring would change stays on white: greys, pale areas, a picture, colours too dark to see", () => {
  assert.equal(inkOnDark(image((x, y) => (inside(x, y) ? [x * 6, x * 6, x * 6, 255] : null)), W, W), null, "a grey picture");
  assert.equal(inkOnDark(image((x, y) => (inside(x, y) ? [220, 228, 245, 255] : null)), W, W), null, "a pale band or heatmap");
  assert.equal(inkOnDark(image((x, y) => (x === 5 ? [254, 220, 205, 255] : x === 9 ? [200, 30, 30, 255] : null)), W, W), null, "a faint line beside a strong one");
  assert.equal(inkOnDark(image((x, y) => [x * 6, y * 6, 90, 255]), W, W), null, "a photo");
  assert.equal(inkOnDark(image((x, y) => (inside(x, y) ? [0, 0, 200, 255] : null)), W, W), null, "dark blue");
});
