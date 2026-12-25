// Lists in the live editor: what a key does to the text and the caret (`|`), over the markdown the note keeps
// (src/liveLists.ts). The commands run on a headless state; a real editor's look and its mouse are the preview's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorSelection, EditorState, type Transaction } from "@codemirror/state";
import { keymap, type EditorView, type KeyBinding } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { liveLists, parseLists } from "../../src/liveLists.ts";
import { noteMarkdown } from "../../src/noteMarkdown.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../../src/Markdown.tsx";
import { sourceLineOf } from "../../src/mdPipeline.ts";

function editor(marked: string) {
  const at = marked.indexOf("|");
  let state = EditorState.create({ doc: marked.replace("|", ""), selection: EditorSelection.cursor(at), extensions: [history(), noteMarkdown(), liveLists] });
  ensureSyntaxTree(state, state.doc.length, 10_000);
  const view = {
    get state() { return state; },
    dispatch(...specs: (Transaction | Parameters<EditorState["update"]>[0])[]) {
      for (const s of specs) state = "state" in s && "startState" in s ? (s as Transaction).state : state.update(s as never).state;
    },
  };
  const press = (key: string) => {
    const shift = key.startsWith("Shift-");
    const name = shift ? key.slice(6) : key;
    for (const b of state.facet(keymap).flat() as KeyBinding[]) {
      const run = b.key === key ? b.run : shift && b.key === name ? b.shift : null;
      if (run?.(view as unknown as EditorView)) return true;
    }
    return false;
  };
  return { view, press, type: (t: string) => view.dispatch(state.replaceSelection(t)), text: () => { const s = state.doc.toString(), h = state.selection.main.head; return s.slice(0, h) + "|" + s.slice(h); } };
}
const CASES: [string, string, string[], string][] = [
  ["Enter starts the next item", "- [x] one|\n- [ ] two", ["Enter", "=x"], "- [x] one\n- [ ] x|\n- [ ] two"],
  ["Enter splits an item", "- one t|wo", ["Enter"], "- one t\n- |wo"],
  ["Enter before an item's text puts an empty one above", "- [ ] |one", ["Enter"], "- [ ] \n- [ ] |one"],
  ["Enter on an empty item leaves the list, the text after it its own paragraph", "- [ ] a\n- [ ] |", ["Enter", "=x"], "- [ ] a\n\nx|"],
  ["Enter on an empty sub-item goes out one level", "- [ ] a\n    - [ ] b\n    - [ ] |", ["Enter"], "- [ ] a\n    - [ ] b\n- [ ] |"],
  ["Enter at the end of an item with sub-items makes the first of them", "- a|\n    - b", ["Enter"], "- a\n    - |\n    - b"],
  ["Enter keeps the numbers in order", "9. a|\n10. b", ["Enter"], "9. a\n10. |\n11. b"],
  ["Shift+Enter: a line in the same item", "- [ ] one|\n- [ ] two", ["Shift-Enter", "=x"], "- [ ] one\n  x|\n- [ ] two"],
  ["Tab takes the sub-items along", "- a\n- b|\n    - c\n- d", ["Tab"], "- a\n    - b|\n        - c\n- d"],
  ["Tab on a first item does nothing", "- on|e\n- two", ["Tab"], "- on|e\n- two"],
  ["Tab renumbers both lists", "1. a\n2. b|\n3. c", ["Tab"], "1. a\n    1. b|\n2. c"],
  ["Shift+Tab takes the sub-items along", "- a\n    - b|\n        - c\n- d", ["Shift-Tab"], "- a\n- b|\n    - c\n- d"],
  ["Backspace before the text: out one level", "- a\n    - |b", ["Backspace"], "- a\n- |b"],
  ["Backspace before a top item's text: a paragraph", "- a\n- |b", ["Backspace"], "- a\n\n|b"],
  ["Backspace in an empty item removes it", "- a\n- [ ] |", ["Backspace"], "- a|"],
  ["Delete joins the next item's text", "- a|\n- [ ] b", ["Delete"], "- a|b"],
  ["Alt+Up moves an item with its sub-items", "1. a\n2. b|\n    - c", ["Alt-ArrowUp"], "1. b|\n    - c\n2. a"],
  ["Alt+Down past an item with sub-items", "- a|\n- b\n    - c", ["Alt-ArrowDown"], "- b\n    - c\n- a|"],
  ["Left from the text goes to the line above", "- a\n- |b", ["ArrowLeft"], "- a|\n- b"],
  ["Ctrl+Enter ticks", "- [ ] a|b", ["Mod-Enter"], "- [x] a|b"],
  ["Ctrl+Enter makes a box", "- a|b", ["Mod-Enter"], "- [ ] a|b"],
];
for (const [name, from, keys, to] of CASES)
  test(`lists: ${name}`, () => {
    const e = editor(from);
    for (const k of keys) k[0] === "=" ? e.type(k.slice(1)) : assert.ok(e.press(k), `${k} is the list's`);
    assert.equal(e.text(), to);
    if (keys.length === 1 && from !== to && !/Arrow(Left|Right)/.test(keys[0])) {
      undo(e.view as unknown as EditorView);
      assert.equal(e.text(), from, "one undo takes it back, caret included");
    }
  });

test("lists: the caret never lands in a marker; a selection over lines keeps it", () => {
  const e = editor("- [ ] one|\n- [ ] two");
  e.view.dispatch({ selection: { anchor: 12 } });
  assert.equal(e.text(), "- [ ] one\n- [ ] |two");
  e.view.dispatch({ selection: { anchor: 0, head: 19 } });
  assert.equal(e.view.state.selection.main.from, 0);
});

test("lists: deleting a numbered line closes the gap; code, rules and long numbers in prose are no list", () => {
  const e = editor("1. a\n2. b|\n3. c");
  e.view.dispatch({ changes: { from: 4, to: 9 }, userEvent: "delete.line" });
  assert.equal(e.view.state.doc.toString(), "1. a\n2. c");
  const kinds = (s: string) => parseLists(s.split("\n"), s.split("\n").map(() => false)).map((x) => x?.kind ?? "-").join(" ");
  assert.equal(kinds("- a\n- - -\nin\n2026. was"), "li - - -");
  assert.equal(kinds("- a\n  more\n\n  para\n\ntext"), "li cont - cont - -");
});

test("switching modes: each block names its source line, past frontmatter and formulas that grew lines", () => {
  const src = "---\na: 1\n---\n# T\n\ntext $$x^2$$\n$$y$$\n\n- [ ] one\n- two\n\nend";
  const line = sourceLineOf(src);
  const at = [...renderToStaticMarkup(createElement(Markdown, { source: src, profile: "note" })).matchAll(/data-line="(\d+)"[^>]*>(?:<input[^>]*>)?\s*(T|one|two|end)/g)].map((m) => [m[2], line(Number(m[1]))]);
  assert.deepEqual(at, [["T", 4], ["one", 9], ["two", 10], ["end", 12]]);
});
