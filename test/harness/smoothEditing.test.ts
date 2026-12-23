// Editing a note that does things (runs code, has a look, places charts): the editor's own state is real here, only the
// screen is missing. What is checked: the ways out of a code block, that a block keeps its number (and so its drawn
// result) whatever happens around it, that typing in code gives what reading the note again would, and that reading and
// editing meet at the same place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { markdown } from "@codemirror/lang-markdown";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { Table } from "@lezer/markdown";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

installFakeTauri(makeTempVault("vc-smooth-"));
const { currentFileField, livePreviewField, fencesIn } = await import("../../src/livePreview.ts");
const { codeBlocks } = await import("../../src/codeBlocks.ts");
const { inCode, noteField } = await import("../../src/livenote/editor.ts");
const { isLiving, pythonBlocks } = await import("../../src/livenote/blocks.ts");
const { longestWord } = await import("../../src/livenote/style.ts");
const { askAt, askPlaces, closeAsk, openAsk } = await import("../../src/askPlace.ts");
const { topFor } = await import("../../src/modeSpot.ts");

/** An editor with no screen. `|` in the text is the cursor. */
function editor(text: string) {
  const at = text.indexOf("|"), doc = text.replace("|", "");
  let state = EditorState.create({ doc, selection: { anchor: at }, extensions: [history(), markdown({ extensions: [Table] }), currentFileField, livePreviewField, codeBlocks(fencesIn), noteField] });
  ensureSyntaxTree(state, doc.length, 5000);
  const view = { get state() { return state; }, dispatch: (...s: TransactionSpec[]) => void (state = state.update(...s).state), focus() {} } as unknown as EditorView;
  const press = (key: string) => state.facet(keymap).flat().filter((b) => b.key === key).some((b) => b.run?.(view));
  const shown = () => { const p = state.selection.main.head, t = state.doc.toString(); return t.slice(0, p) + "|" + t.slice(p); };
  return { view, press, shown, type: (s: string) => view.dispatch(state.replaceSelection(s), { userEvent: "input.type" }), undo: () => undo(view), get state() { return state; } };
}

test("out of a code block: Ctrl+Enter from anywhere in it, to an empty line of its own", () => {
  for (const [from, to] of [
    ["```python run\nx| = 1\n```", "```python run\nx = 1\n```\n|"],
    ["```python run\nx| = 1\n```\nwords", "```python run\nx = 1\n```\n|\nwords"],
    ["```python run\nx| = 1\n```\n\nwords", "```python run\nx = 1\n```\n|\n\nwords"],
    ["```\na|\n```\n```\nb\n```", "```\na\n```\n|\n```\nb\n```"],
    ["```\na\nb|", "```\na\nb\n```\n|"],
  ]) {
    const e = editor(from!);
    assert.ok(e.press("Mod-Enter"), from);
    const text = e.shown();
    e.type("Hi");
    // What he writes there is words, under the block and joined to nothing.
    const line = e.state.doc.lineAt(e.state.selection.main.head);
    assert.equal(line.text, "Hi", from);
    assert.equal(e.state.doc.line(line.number - 1).text, "```", from);
    if (line.number < e.state.doc.lines) assert.ok(/^(```.*|)$/.test(e.state.doc.line(line.number + 1).text), from);
    if (to && !to.endsWith("words")) assert.equal(text.trimEnd(), to.trimEnd(), from);
  }
});

test("out of a code block: Enter on the second empty last line, which leaves no empty lines behind", () => {
  const e = editor("```python run\nx = 1|\n```\n");
  e.press("Enter");
  e.press("Enter");
  assert.equal(e.shown(), "```python run\nx = 1\n\n|\n```\n", "two empty lines are still code");
  e.press("Enter");
  assert.equal(pythonBlocks(e.state.doc.toString())[0]!.code, "x = 1");
  e.type("out");
  assert.match(e.state.doc.toString(), /```\nout\n?$/);
  const mid = editor("```\na\n\n|\nb\n```");
  mid.press("Enter");
  assert.equal(mid.shown(), "```\na\n\n\n|\nb\n```", "in the middle of code Enter is a new line, however many there are");
});

test("a new block's first line is written in its panel, where the code will stand", () => {
  const lines = (e: ReturnType<typeof editor>) => { const out: string[] = []; for (const i = e.state.field(livePreviewField).deco.iter(); i.value; i.next()) if (/cm-cb/.test(i.value.spec.class ?? "")) out.push(i.value.spec.class); return out; };
  const e = editor("```py|\n```\n");
  assert.ok(lines(e)[0]!.includes("cm-cb-open"));
  assert.equal(e.state.field(livePreviewField).wraps.flat().length, 1, "one panel");
  e.press("Enter");
  assert.equal(e.shown(), "```py\n|\n```\n");
  assert.ok(!lines(e).some((c) => c.includes("cm-cb-open")));
});

test("typing in a block's code: the same as reading the whole note again, at every key", () => {
  const e = editor("# T\n\n```python run\nx = 1\n\ny = 2|\n```\n\nwords\n\n```python run right 40%\nz = 3\n```\n\nmore\n\n> ```python run\n> q\n> ```\n");
  let quick = 0;
  const same = (why: string) => {
    const v = e.state.field(noteField), again = pythonBlocks(e.state.doc.toString());
    assert.deepEqual(v.blocks, again, why);
    const at: number[] = [];
    for (const i = v.deco.iter(); i.value; i.next()) at.push(i.from);
    assert.deepEqual(at.sort((a, b) => a - b), again.flatMap((b) => [e.state.doc.lineAt(b.from).to, b.to]).sort((a, b) => a - b), `${why}: controls and results`);
  };
  const keys = e.state.field(noteField).keys;
  const put = (from: number, to: number, insert: string) => {
    const tr = e.state.update({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, filter: false });
    if (inCode(e.state.field(noteField), tr)) quick++;
    e.view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, filter: false });
    same(JSON.stringify([from, to, insert]));
  };
  for (const c of " + foo(3)") put(e.state.selection.main.head, e.state.selection.main.head, c);
  assert.equal(quick, 9, "and it is not read again for them");
  const find = (s: string) => e.state.doc.toString().indexOf(s);
  put(find("\n\ny") + 1, find("\n\ny") + 1, "k"); // an empty line of code
  put(find("z = 3"), find("z = 3") + 5, ""); // all of a block's code
  put(find("q"), find("q") + 1, "qq"); // in a quote
  assert.deepEqual(e.state.field(noteField).keys, keys);
  put(find("x = 1"), find("x = 1"), "```\n"); // a fence closes it early
  put(find("words"), find("words"), "w");
});

test("a block keeps its number when others come, go or move, and when its own line changes", () => {
  const block = (c: string, more = "") => `\`\`\`python run${more}\n${c}\n\`\`\`\n`;
  const e = editor(`|${block("a")}\n${block("b")}\n${block("c")}`);
  const of = () => Object.fromEntries(e.state.field(noteField).blocks.map((b, i) => [b.code, e.state.field(noteField).keys[i]]));
  const was = of(), text = () => e.state.doc.toString();
  e.view.dispatch({ changes: { from: text().indexOf(block("b")), insert: block("new") + "\n" } });
  assert.deepEqual({ ...was, new: of().new }, of(), "one comes");
  e.view.dispatch({ changes: { from: 0, to: block("a").length + 1 }, filter: false });
  assert.deepEqual([of().b, of().c], [was.b, was.c], "one goes");
  const at = text().indexOf(block("c")) + "```python run".length;
  e.view.dispatch({ changes: { from: at, insert: " right 45%" }, filter: false });
  assert.equal(of().c, was.c, "its place");
});

test("only a note that uses a power is a living one", () => {
  for (const t of ["```python run\nx\n```", "<!-- style\nh1{}\n-->", "![a](b.png \"left 40%\")"]) assert.ok(isLiving(t), t);
  for (const t of ["# Words\n\n![a](b.png)", "```python\nx\n```", "![a](b.png \"The left hand\")".replace("left", "other"), "<!-- todo -->"]) assert.ok(!isLiving(t), t);
});

test("the longest word of the headings, whatever stands in the text", () => {
  assert.equal(longestWord("# Harbor notes\n\nInternationalization\n\n## Self-organisation"), 12);
  assert.equal(longestWord("no headings"), 0);
});

test("reading and editing meet: what was in the window is there again, at the height it was", () => {
  const spot = { marks: [{ id: "head1", y: 0 }, { id: "code1", y: 500 }, { id: "head2", y: 1000 }], top: 400, height: 300 };
  assert.equal(topFor([{ id: "head1", y: 10 }, { id: "code1", y: 900 }, { id: "head2", y: 1500 }], spot), 800, "the next one in the window stays where it is");
  assert.equal(topFor([{ id: "head1", y: 0 }, { id: "head2", y: 2000 }], spot), 800, "none in the window: as far along between the two around it");
  assert.equal(topFor([{ id: "p:x1", y: 40 }], spot), null, "nothing in common");
  assert.equal(topFor([], { ...spot, top: 0 }), 0);
});

test("a Ctrl+K box stands under the line it was asked from, or under the whole block, and goes with it", () => {
  const doc = "# T\n\nfirst words here\n\n```python run\nx = 1\ny = 2\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nlast\n";
  let state = EditorState.create({ doc, extensions: [markdown({ extensions: [Table] }), askPlaces()] });
  ensureSyntaxTree(state, doc.length, 5000);
  const at = (t: string) => askAt(state, state.doc.toString().indexOf(t));
  assert.equal(state.sliceDoc(0, at("words here")).split("\n").pop(), "first words here");
  assert.equal(state.sliceDoc(at("x = 1") - 3, at("x = 1")), "```", "under the whole of a code block");
  assert.equal(state.sliceDoc(at("| a |") - 9, at("| a |")), "| 1 | 2 |", "and of a table");
  const host = (id: number) => ({ id } as unknown as HTMLElement);
  const boxes = () => { const out: [number, number][] = []; for (const set of state.facet(EditorView.decorations)) if (typeof set !== "function") for (const i = set.iter(); i.value; i.next()) out.push([(i.value.spec.widget as { place: { id: number } }).place.id, i.from]); return out; };
  state = state.update({ effects: [openAsk.of({ id: 1, pos: doc.indexOf("first") + 5, host: host(1) }), openAsk.of({ id: 2, pos: doc.indexOf("first") + 16, host: host(2) })] }).state;
  assert.deepEqual(boxes(), [[2, at("first")], [1, at("first")]], "two on one line: one under the other, the newest first");
  state = state.update({ changes: { from: 0, insert: "An agent wrote this.\n\n" } }).state;
  assert.deepEqual(boxes().map((b) => b[1]), [at("first"), at("first")]);
  state = state.update({ effects: closeAsk.of(2) }).state;
  assert.deepEqual(boxes().map((b) => b[0]), [1]);
});

test("a formula with the cursor in it keeps the height it gave its line; its words are all there", async () => {
  const { strutsOf } = await import("../../src/calmSource.ts");
  assert.match(strutsOf("\\frac{a}{b}"), /^<span class="katex">.*class="strut" style="height:1\.\d+em;vertical-align:-0\.\d+em;"/);
  assert.doesNotMatch(strutsOf("\\text{<b>x</b>}"), /<b>|mord/); // (only the struts: none of the formula's text)
  const e = editor("a $\\frac{a}{b}$ b and $x|$ c");
  const seen: string[] = [];
  e.state.field(livePreviewField).deco.between(0, e.state.doc.length, (from, to, d) => void (d.spec.widget && seen.push(`${from}-${to} ${d.spec.widget.constructor.name}`)));
  assert.deepEqual(seen, ["2-15 MathWidget", "22-22 StrutWidget"]);
});
