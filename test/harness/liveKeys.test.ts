// The live editor's contract, over every construct a note has: a key does what it says and leaves markdown that means what
// the screen shows; nothing else changes; one undo takes one action back; the caret never stands inside something hidden.
// Written out case by case (`|` is the caret), then by random keys from a fixed seed. All of it on a headless state: the
// look, the mouse and the up / down arrows are the preview's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorSelection, EditorState, type Transaction } from "@codemirror/state";
import { EditorView, keymap, type KeyBinding } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { noteMarkdown } from "../../src/noteMarkdown.ts";
import { liveLists } from "../../src/liveLists.ts";
import { liveKeys } from "../../src/liveKeys.ts";
import { codeBlocks } from "../../src/codeBlocks.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../../src/Markdown.tsx";
import { LineEnds } from "../../src/lineEnds.ts";
import { currentFileField, fencesIn, livePreview, seeCaret } from "../../src/livePreview.ts";
import { reviewMarks, setShown } from "../../src/noteReview.ts";

(globalThis as { window?: unknown }).window ??= { addEventListener() {}, removeEventListener() {} };
// (the parser stops after 20 ms and goes on later: with the clock still it always finishes, on a busy machine too)
Date.now = () => 1_800_000_000_000;
const EXT = [history({ newGroupDelay: 0 }), keymap.of([...defaultKeymap, ...historyKeymap]), indentUnit.of("    "), noteMarkdown(), currentFileField, liveLists, liveKeys, livePreview, codeBlocks(fencesIn)];

function editor(doc: string, anchor: number, head = anchor, onChange?: (tr: Transaction) => void) {
  let state = EditorState.create({ doc, extensions: EXT });
  ensureSyntaxTree(state, state.doc.length, 10_000);
  const view = {
    get state() { return state; },
    composing: false,
    plugin: () => null,
    dispatch(...specs: unknown[]) {
      const tr = specs[0] && (specs[0] as Transaction).startState ? (specs[0] as Transaction) : state.update(...(specs as never[]));
      onChange?.(tr);
      state = tr.state;
    },
  } as unknown as EditorView;
  view.dispatch({ effects: seeCaret.of(null) });
  view.dispatch({ selection: EditorSelection.single(anchor, head) });
  const sets = (facet: unknown) => (state.facet(facet as never) as unknown[]).map((x) => (typeof x === "function" ? x(view) : x)) as { between(a: number, b: number, f: (from: number, to: number, v: { spec: { class?: string } }) => void): void }[];
  /** The replaced stretch a position is strictly inside of (`at`: or, for a marker, before). */
  const hiddenAt = (p: number) => {
    let out: [number, number] | null = null;
    for (const set of sets(EditorView.decorations)) set.between(p, p, (a, b, v) => { if (a < p && b > p && (v as unknown as { point: boolean }).point && b > a) out = [a, b]; });
    for (const set of sets(EditorView.atomicRanges)) set.between(p, p, (a, b) => { if (a === p && b > p) out = [a, b]; });
    return out as [number, number] | null;
  };
  const step = (p: number, dir: 1 | -1) => {
    let n = Math.max(0, Math.min(state.doc.length, p + dir));
    for (const set of sets(EditorView.atomicRanges)) set.between(n, n, (a, b) => { if (a < n && b > n) n = dir > 0 ? b : a; });
    return n;
  };
  const basic: Record<string, () => void> = {
    ArrowLeft: () => view.dispatch({ selection: { anchor: step(state.selection.main.head, -1) }, userEvent: "select" }),
    ArrowRight: () => view.dispatch({ selection: { anchor: step(state.selection.main.head, 1) }, userEvent: "select" }),
    Home: () => view.dispatch({ selection: { anchor: state.doc.lineAt(state.selection.main.head).from }, userEvent: "select" }),
    End: () => view.dispatch({ selection: { anchor: state.doc.lineAt(state.selection.main.head).to }, userEvent: "select" }),
    Backspace: () => { const { from, to } = state.selection.main; if (to > from || from) view.dispatch({ changes: { from: to > from ? from : step(from, -1), to }, userEvent: "delete.backward" }); },
    Delete: () => { const { from, to } = state.selection.main; if (to > from || to < state.doc.length) view.dispatch({ changes: { from, to: to > from ? to : step(to, 1) }, userEvent: "delete.forward" }); },
  };
  const press = (key: string) => {
    const shift = key.startsWith("Shift-"), name = shift ? key.slice(6) : key;
    for (const b of state.facet(keymap).flat() as KeyBinding[]) {
      const own = (b.linux ?? b.key) === key || (b.key === key && !b.linux) ? b.run : shift && b.key === name ? b.shift : null;
      // (these ask the screen where a line is: the preview's)
      if (!own || (basic[name] && /cursorChar|cursorLine|deleteChar/.test(own.name))) continue;
      if (name in basic && !own.toString().includes("fences") && /moveByChar|moveByGroup|bidi|lineBlockAt|moveToLineBoundary/.test(own.toString())) continue;
      if (own(view)) return;
    }
    basic[name]?.();
  };
  const type = (text: string) => {
    for (const ch of text) {
      const { from, to } = state.selection.main;
      const plain = () => state.update(state.replaceSelection(ch), { userEvent: "input.type" });
      if (!state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, plain))) view.dispatch(plain());
    }
  };
  const paste = (text: string) => {
    for (const f of state.facet(EditorView.clipboardInputFilter)) text = f(text, state);
    view.dispatch(state.replaceSelection(text), { userEvent: "input.paste" });
  };
  const text = () => { const s = state.doc.toString(), { from, to } = state.selection.main; return from === to ? s.slice(0, from) + "|" + s.slice(from) : `${s.slice(0, from)}«${s.slice(from, to)}»${s.slice(to)}`; };
  return { view, press, type, paste, text, hiddenAt, get state() { return state; } };
}
const open = (marked: string) => {
  const a = marked.search(/[«|]/), sel = marked[a] === "«", b = sel ? marked.indexOf("»") - 1 : a;
  return editor(sel ? marked.replace("«", "").replace("»", "") : marked.slice(0, a) + marked.slice(a + 1), a, b);
};

const T = "| a | b |\n| --- | --- |\n| 1 | 2 |";
/** `¦` stands for the caret where the note itself has a `|`. */
const CASES: [string, string, string[], string][] = [
  // Quotes.
  ["Enter in a quote stays in it", "> one|", ["Enter", "=x"], "> one\n> x|"],
  ["Enter on an empty quoted line leaves the quote", "> one\n> |", ["Enter", "=x"], "> one\n\nx|"],
  ["Enter on an empty line of a quote in a quote goes out one level", "> > one\n> > |", ["Enter", "=x"], "> > one\n>\n> x|"],
  ["Backspace at the start of a quote's first line takes the quote off", "> |one", ["Backspace"], "|one"],
  ["Backspace at the start of its next line joins the lines", "> one\n> |two", ["Backspace"], "> one|two"],
  ["Delete at the end of a quoted line joins the next without its >", "> one|\n> two", ["Delete"], "> one|two"],
  ["Delete above a quote", "one|\n> two", ["Delete"], "one|two"],
  ["Left from a quote's text goes to the line above", "one\n> |two", ["ArrowLeft"], "one|\n> two"],
  ["Home in a quote is before its words", "> one|", ["Home", "=x"], "> x|one"],
  ["A list in a quote: Enter", "> - one|\n> - two", ["Enter", "=x"], "> - one\n> - x|\n> - two"],
  ["A list in a quote: Enter on an empty item leaves the list, not the quote", "> - one\n> - |", ["Enter", "=x"], "> - one\n>\n> x|"],
  ["A list in a quote: Tab and its numbers", "> 1. a\n> 2. b|\n> 3. c", ["Tab"], "> 1. a\n>     1. b|\n> 2. c"],
  ["A list in a quote: Backspace takes the bullet, not the quote", "> - |one", ["Backspace"], "> |one"],
  ["A list in a quote: a box typed", "> |", ["=[] a"], "> - [ ] a|"],
  ["A list in a quote: Alt+Up", "> - a\n> - b|", ["Alt-ArrowUp"], "> - b|\n> - a"],
  ["A list in a quote is not the list under it", "> 1. a|\n\n1. b", ["Enter"], "> 1. a\n> 2. |\n\n1. b"],
  ["Lines pasted into a quote are quoted", "> a|", ["+b\nc"], "> ab\n> c|"],
  // What markdown would read otherwise.
  ["Delete joins a sub-item: what was under it comes along", "- a|\n    - b\n        - c", ["Delete"], "- a|b\n    - c"],
  ["Shift+Tab makes a list under words start at 1", "- a\n    1. b\n    2. c|", ["Shift-Tab", "Tab"], "- a\n    1. b\n    2. c|"],
  ["A numbered list right under a line of words", "Three things:\n1. a|", ["Enter", "=b"], "Three things:\n1. a\n2. b|"],
  // Code.
  ["``` and Enter: a block, the cursor in it", "|", ["=```py", "Enter", "=x"], "```py\nx|\n```"],
  ["``` above words leaves them words", "|\nwords", ["=```", "Enter", "=x"], "```\nx|\n```\nwords"],
  ["``` in a list item", "- a\n- |", ["=```", "Enter", "=x"], "- a\n- ```\n  x|\n  ```"],
  ["Enter keeps the code's indent and goes in after a colon", "```py\ndef f():|\n```", ["Enter", "=x", "Enter"], "```py\ndef f():\n    x\n    |\n```"],
  ["Enter twice at the end leaves the block", "```\na|\n```", ["Enter", "Enter", "Enter", "=x"], "```\na\n```\nx|"],
  ["``` typed at the end leaves it too", "```\na\n|\n```\n", ["=```", "=x"], "```\na\n```\nx|"],
  ["Backspace at the code's start takes the box off and keeps the words", "w\n\n```py\n|a\n\n  b\n```\n\nx", ["Backspace"], "w\n\n|a\n\n  b\n\nx"],
  ["one undo brings the box back", "w\n\n```py\n|a\nb\n```\nx", ["Backspace", "=c", "Mod-z", "Mod-z"], "w\n\n```py\n|a\nb\n```\nx"],
  ["the next Backspace joins the line above, as in any text", "w\n```\n|a\n```", ["Backspace", "Backspace"], "w|a"],
  ["on its second line Backspace only joins lines", "```\na\n|b\n```", ["Backspace"], "```\na|b\n```"],
  ["a block with no closing line", "w\n\n```\n|a\nb", ["Backspace"], "w\n\n|a\nb"],
  ["code in a quote: the words stay in the quote", "> w\n> ```\n> |a\n> b\n> ```\n> x", ["Backspace"], "> w\n> |a\n> b\n> x"],
  ["code in a list item: the words stay in the item, the numbers as they are", "1. a\n   ```\n   |x\n   y\n   ```\n1. b", ["Backspace"], "1. a\n   |x\n   y\n1. b"],
  ["code that is the list item", "- ```r\n  |x\n  y\n  ```\n- b", ["Backspace"], "- |x\n  y\n- b"],
  ["Ctrl+Backspace there too", "```\n|a\n```", ["Mod-Backspace"], "|a"],
  ["Backspace in an empty block deletes it", "w\n\n```\n|\n```", ["Backspace"], "w\n\n|"],
  ["Delete before a block goes into it", "w|\n```\na\n```", ["Delete", "=x"], "w\n```\nx|a\n```"],
  ["Tab in code", "```\n|a\n```", ["Tab"], "```\n    |a\n```"],
  ["``` pasted in code: the block's own fence grows", "```\n|\n```", ["+a\n```\nb"], "````\na\n```\nb|\n````"],
  ["Ctrl+Backspace in a list item's code keeps the line in the block", "- a\n  ```\n    |x\n  ```", ["Mod-Backspace"], "- a\n  ```\n  |x\n  ```"],
  ["Code in a quote", "> ```\n> a|\n> ```", ["Enter", "=b"], "> ```\n> a\n> b|\n> ```"],
  // Tables.
  ["Tab: the next cell, its words selected", T.replace("a", "¦a"), ["Tab"], T.replace("b", "«b»")],
  ["Tab goes over the line under the header", T.replace(" b", " b¦"), ["Tab"], T.replace("1", "«1»")],
  ["Shift+Tab: the cell before", T.replace("1", "1¦"), ["Shift-Tab"], T.replace("b", "«b»")],
  ["Tab in the last cell: a new row", T.replace("2", "2¦"), ["Tab", "=x"], T + "\n| x¦ |  |"],
  ["Enter: a row under this one", T.replace("a", "a¦"), ["Enter", "=x"], T.replace("\n| 1", "\n| x¦ |  |\n| 1")],
  ["Enter on an empty last row leaves the table", T + "\n| ¦ |  |", ["Enter", "=x"], T + "\n\nx¦"],
  // Rules, headings, maths.
  ["--- under a line of text is a rule, not that line's heading", "text\n|", ["=---", "Enter", "=x"], "text\n\n---\nx|"],
  ["Enter after a heading: text", "# One|", ["Enter", "=x"], "# One\nx|"],
  ["Delete before a heading joins its words only", "one|\n## two", ["Delete"], "one|two"],
  ["$$ brings its pair, Enter opens it", "|\n\n$$a$$", ["=$$", "Enter", "=x"], "$$\nx|\n$$\n\n$$a$$"],
  ["$$x$$ typed through", "|", ["=$$x$$"], "$$x$$|"],
  ["$$ typed again at the end goes on below", "|", ["=$$", "Enter", "=x", "Enter", "=$$"], "$$\nx\n$$|"],
  ["Backspace takes the pair", "|", ["=$$", "Backspace"], "$|"],
  ["money is money", "|", ["=$5 and $6"], "$5 and $6|"],
  ["A box without its space keeps being one", "- [ ]|", ["=a"], "- [ ] a|"],
  // Words.
  ["Tab in a paragraph does not make it code", "|word", ["Tab"], "|word"],
  ["Tab in an empty line does nothing", "a\n\n|", ["Tab"], "a\n\n|"],
  ["** over selected words", "a «b» c", ["=**"], "a **«b»** c"],
  ["` over selected words", "a «b» c", ["=`"], "a `«b»` c"],
  ["Another letter still replaces them", "a «b» c", ["=x"], "a x| c"],
  ["Undo after [] : the letters are back", "|", ["=[] ", "Mod-z"], "[]|"],
  ["Enter keeps 1. 1. 1. as it is", "1. a\n1. b|\n1. c\n1. d", ["Enter"], "1. a\n1. b\n1. |\n1. c\n1. d"],
  ["The front matter is not a list", "---\ntags:\n  - a|\n---\n", ["Enter", "=x"], "---\ntags:\n  - a\n  x|\n---\n"],
];
for (const [name, from, keys, want] of CASES)
  test(name, () => {
    const caret = from.includes("¦"), a = from.indexOf("¦"), e = caret ? editor(from.replace("¦", ""), a) : open(from);
    for (const k of keys) k[0] === "=" ? e.type(k.slice(1)) : k[0] === "+" ? e.paste(k.slice(1)) : e.press(k);
    const s = e.state.doc.toString(), m = e.state.selection.main;
    assert.equal(want.includes("¦") ? s.slice(0, m.head) + "¦" + s.slice(m.head) : e.text(), want);
  });

test("a file keeps its own line ends", () => {
  const raw = "a\r\nb\nc\r\n\r\nd", ends = new LineEnds(raw);
  const doc = EditorState.create({ doc: raw });
  assert.equal(ends.raw(doc.doc), raw);
  const tr = doc.update({ changes: [{ from: 1, insert: "x\ny" }, { from: 4, to: 6, insert: "" }] });
  ends.update(tr.changes, doc.doc);
  assert.equal(ends.raw(tr.newDoc), "ax\r\ny\r\nb\n\r\nd");
});

// ---- random keys

const NOTE = [
  "---\ntitle: a note\ntags: [x]\n---", "# Title *here*", "Words with **bold**, *it*, ~~gone~~, `code`, a [link](b.md \"t\") and $x_1$.\nA second line \\\nand a third \\* &amp; é 🙂.",
  "- one\n- two\n    - [ ] sub\n    - [x] done\n        1. deep\n        2. er\n- three\n  more", "3. c\n4. d\n5. e", "> quoted\n> > twice\n>\n> - [ ] in it\n>     - sub", "```python\ndef f(x):\n    return x\n```",
  "| a | b |\n| --- | ---: |\n| 1 | **2** |\n| 3 | 4 |", "$$\nx = \\frac12\n$$", "- item\n\n  ```r\n  y <- 1\n  ```\n- next", "---", "Under\n=====", "    indented\n    code", "<div>\nhtml\n</div>", "![p](a.png) and [[Wiki|name]]", "last",
].join("\n\n");
const KEYS = ["Enter", "Enter", "Shift-Enter", "Backspace", "Backspace", "Delete", "Tab", "Shift-Tab", "ArrowLeft", "ArrowRight", "ArrowRight", "Home", "End", "Alt-ArrowUp", "Alt-ArrowDown", "Mod-Enter", "Mod-Backspace"];
const TYPED = ["a", "b ", " ", "- ", "1. ", "# ", "> ", "*", "`", "$", "[", "] ", "|", "\\", "é"];
test("(the check below sees a hidden mark, and a marker)", () => {
  const e = open("|a\n\n**b**\n\n- c");
  assert.deepEqual([e.hiddenAt(1), e.hiddenAt(4), e.hiddenAt(3), e.hiddenAt(10)], [null, [3, 5], null, [10, 12]]);
});
test("random keys: one undo takes each back, nothing far away changes, the caret is never inside something hidden", () => {
  let seed = Number(process.env.SEED ?? 20261225);
  const rnd = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), Math.floor((seed / 2 ** 32) * n));
  const blocks = (s: string, p: number) => { // the text more than a block away on either side, numbers aside
    const a = s.lastIndexOf("\n\n", Math.max(0, s.lastIndexOf("\n\n", Math.max(0, p - 1)) - 1)), i = s.indexOf("\n\n", p), b = i < 0 ? -1 : s.indexOf("\n\n", i + 2);
    return [a < 0 ? "" : s.slice(0, a), b < 0 ? "" : s.slice(b).replace(/\d+(?=[.)] )/g, "#")] as const;
  };
  for (let run = 0; run < Number(process.env.RUNS ?? 24); run++) {
    const raw = NOTE.replace(/\n/g, run % 3 ? "\n" : "\r\n"), ends = new LineEnds(raw), start = NOTE.length;
    const at = rnd(start), e = editor(NOTE, at, at, (tr) => tr.docChanged && ends.update(tr.changes, tr.startState.doc));
    const log = [`run ${run} at ${at}`];
    for (let k = 0; k < 25; k++) {
      const before = e.state, pick = rnd(10);
      const act = pick < 6 ? KEYS[rnd(KEYS.length)] : pick < 9 ? "=" + TYPED[rnd(TYPED.length)] : "@" + rnd(before.doc.length + 1);
      log.push(act);
      const say = (what: string) => `${what}: ${log.join(" ")}\n${JSON.stringify(before.doc.toString())}\n→ ${JSON.stringify(e.text())}`;
      if (act[0] === "@") e.view.dispatch({ selection: { anchor: Number(act.slice(1)) }, userEvent: "select.pointer" });
      else if (act[0] === "=") e.type(act.slice(1)[0]);
      else e.press(act);
      ensureSyntaxTree(e.state, e.state.doc.length, 10_000);
      const p = e.state.selection.main.head;
      assert.equal(e.hiddenAt(p), null, say("the caret is inside something hidden"));
      if (!e.state.doc.eq(before.doc)) {
        const was = before.doc.toString(), now = e.state.doc.toString(), [a, b] = blocks(was, before.selection.main.head);
        assert.ok(now.startsWith(a) && now.replace(/\d+(?=[.)] )/g, "#").endsWith(b), say("text far from the caret changed"));
        const after = e.state;
        e.press("Mod-z");
        assert.equal(e.state.doc.toString(), was, say("one undo does not take it back"));
        assert.equal(e.state.selection.main.head, before.selection.main.head, say("undo leaves the caret elsewhere"));
        e.press("Mod-y");
        assert.equal(e.state.doc.toString(), after.doc.toString(), say("redo"));
      }
    }
    if (run % 3 === 0) assert.ok(!/[^\r]\n/.test(ends.raw(e.state.doc)), "every line end is still \\r\\n");
  }
});

/** Everything drawn, as text. */
function drawing(state: EditorState): string[] {
  const out: string[] = [];
  const put = (kind: string) => (from: number, to: number, v: { spec?: { class?: string; attributes?: unknown; widget?: object } }) => { const spec = v.spec ?? {}, w = spec.widget; out.push(`${from}-${to} ${kind} ${spec.class ?? ""} ${JSON.stringify((v as { attributes?: unknown }).attributes ?? spec.attributes ?? "")} ${w ? w.constructor.name + JSON.stringify(w) : ""}`); };
  for (const set of state.facet(EditorView.decorations)) if (typeof set !== "function") set.between(0, state.doc.length, put("d"));
  for (const set of state.facet(EditorView.blockWrappers)) if (typeof set !== "function") set.between(0, state.doc.length, put("w") as never);
  for (const f of fencesIn(state)) out.push(JSON.stringify(f));
  return out.sort();
}
test("a letter typed redraws only its block, and it comes out as if all had been drawn again", () => {
  let seed = Number(process.env.SEED ?? 3);
  const rnd = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), Math.floor((seed / 2 ** 32) * n));
  for (let run = 0; run < Number(process.env.RUNS ?? 30); run++) {
    const e = editor(NOTE, rnd(NOTE.length)), log: string[] = [];
    for (let k = 0; k < 8; k++) {
      const act = rnd(4) ? "=" + "ab .-1"[rnd(6)] : rnd(2) ? "Backspace" : "ArrowRight";
      log.push(act);
      act[0] === "=" ? e.type(act[1]) : e.press(act);
      const m = e.state.selection.main, all = editor(e.state.doc.toString(), m.anchor, m.head);
      const got = drawing(e.state), want = drawing(all.state), odd = [...got.filter((x) => !want.includes(x)).map((x) => "+ " + x), ...want.filter((x) => !got.includes(x)).map((x) => "- " + x)];
      assert.equal(odd.length || got.length - want.length, 0, `${log.join(" ")}\n${JSON.stringify(e.text())}\n${odd.slice(0, 6).join("\n")}`);
    }
  }
});

/** The words the live editor shows before the cursor is anywhere: hidden marks out, a drawn number or name in. */
function shown(doc: string): string {
  const state = EditorState.create({ doc, extensions: EXT });
  const cuts: [number, number, string][] = [];
  for (const set of state.facet(EditorView.decorations)) {
    if (typeof set === "function") continue;
    set.between(0, doc.length, (a, b, v) => {
      const w = (v.spec as { widget?: { text?: string; cls?: string; entity?: boolean } }).widget;
      if (b > a && (v as unknown as { point: boolean }).point) cuts.push([a, b, w?.entity ? "" : w?.cls === "cm-link" ? w.text! : ""]);
    });
  }
  cuts.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  let out = "", at = 0;
  for (const [a, b, t] of cuts) { if (a < at) continue; out += doc.slice(at, a) + t; at = b; }
  return out + doc.slice(at);
}
const words = (s: string) => s.replace(/[\s\u200b]+/g, "");
const read = (doc: string) => {
  const html = renderToStaticMarkup(createElement(Markdown, { source: doc, profile: "note" }));
  return html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
};
test("reading and writing show the same words, whatever was typed", () => {
  const PLAIN = "# Title *here*\n\nWords with **bold**, *it*, ~~gone~~, `code`, a [link](b.md \"t\").\nA second line \\\nand a third \\* é 🙂.\n\n- one\n- two\n    - [ ] sub\n    - [x] done\n        1. deep\n        2. er\n- three\n  more\n\n3. c\n4. d\n5. e\n\n> quoted\n> > twice\n>\n> - [ ] in it\n>     - sub\n\n```python\ndef f(x):\n    return x\n```\n\n- item\n\n  ```r\n  y <- 1\n  ```\n- next\n\nUnder\n=====\n\n[[Wiki|name]] last";
  assert.equal(words(shown(PLAIN)), words(read(PLAIN)));
  let seed = Number(process.env.SEED ?? 7);
  const rnd = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), Math.floor((seed / 2 ** 32) * n));
  let off = 0;
  for (let run = 0; run < Number(process.env.RUNS ?? 40); run++) {
    const at = rnd(PLAIN.length), e = editor(PLAIN, at), log: string[] = [];
    for (let k = 0; k < 6; k++) {
      const act = rnd(3) ? KEYS[rnd(KEYS.length)] : "=" + ["a", "b ", " ", "é"][rnd(4)][0];
      log.push(act);
      const was = e.text();
      act[0] === "=" ? e.type(act[1]) : e.press(act);
      const doc = e.state.doc.toString(), a = words(shown(doc)), b = words(read(doc));
      if (/^[ >]*([-*+]|\d+[.)]) *$/m.test(doc)) break; // (markdown and the eye differ on an item with no words yet)
      if (a !== b) { off++; let p = 0; while (a[p] === b[p]) p++; if (process.env.SHOW) { let i = 0; const now = e.text(); while (was[i] === now[i]) i++; console.log(JSON.stringify([log.join(" "), "was", was.slice(Math.max(0, i - 40), i + 40), "now", now.slice(Math.max(0, i - 40), i + 40), "edit", a.slice(Math.max(0, p - 10), p + 20), "view", b.slice(Math.max(0, p - 10), p + 20)])); } else assert.fail(`${log.join(" ")}\n${JSON.stringify(e.text())}\nediting ${a.slice(p - 10, p + 20)}\nreading ${b.slice(p - 10, p + 20)}`); break; }
    }
  }
  assert.equal(off, 0);
});

test("under review, words added to code are tinted alone, as in a code file", () => {
  const code = "```python\nt += gap(lam)\nend\n```\n", at = code.indexOf("t +="), now = "t += gap(lam)  # the next arrival comes after a gap";
  const s = EditorState.create({ doc: code, extensions: [reviewMarks, ...EXT] }).update({ changes: { from: at, to: at + 13, insert: now }, effects: setShown.of([{ from: at, to: at + now.length, other: "t += gap(lam)", cls: "now", fresh: false }]) }).state;
  const tinted: string[] = [];
  for (const d of s.facet(EditorView.decorations)) if (typeof d !== "function") d.between(at, at + now.length, (a, b, v) => { if (String(v.spec.class ?? "").startsWith("vc-w")) tinted.push(s.sliceDoc(a, b)); });
  assert.deepEqual(tinted, ["# the next arrival comes after a gap"]);
});
