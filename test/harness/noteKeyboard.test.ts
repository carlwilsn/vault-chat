// The note does not take the keyboard from the Ctrl+K box (src/noteKeyboard.ts): with the cursor where a long line wraps,
// CodeMirror sets the browser's cursor only while the keyboard is in the note.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";

const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><body></body></html>");
G.window ??= G;
G.document = document;
(document as any).defaultView ??= lw;
for (const k of ["addEventListener", "removeEventListener"]) G[k] ??= () => {};
G.getComputedStyle ??= (lw as any).getComputedStyle ?? (() => ({ getPropertyValue: () => "" }));
(lw as any).getComputedStyle ??= G.getComputedStyle;
G.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
G.MutationObserver ??= class { observe() {} disconnect() {} takeRecords() { return []; } };
G.ResizeObserver ??= class { observe() {} disconnect() {} };
G.requestAnimationFrame ??= () => 0;
G.cancelAnimationFrame ??= () => {};
let set = 0;
const sel = { rangeCount: 0, anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, removeAllRanges() {}, addRange() {}, collapse: () => void set++, modify() {} };
(document as any).getSelection = () => sel;
(document as any).hasFocus ??= () => true;

const { EditorView } = await import("@codemirror/view");
const { EditorSelection, EditorState } = await import("@codemirror/state");
const { leaveKeyboard } = await import("../../src/noteKeyboard.ts");

test("the cursor at a wrap: put in the page while he is in the note, left alone while he types elsewhere", () => {
  const view = new EditorView({ state: EditorState.create({ doc: "one two three four" }), parent: document.body as never });
  view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(8, -1)]) });
  leaveKeyboard(view);
  leaveKeyboard(view); // (a second editor)
  // The line wraps at the cursor: nothing is laid out here.
  const dv = (view as any).docView;
  assert.equal(typeof dv.enforceCursorAssoc, "function", "CodeMirror still has the step this holds back");
  dv.coordsAt = (_: number, side: number) => (side < 0 ? { top: 0, bottom: 10 } : { top: 20, bottom: 30 });
  dv.posFromDOM = () => 8;
  const at = (el: unknown) => Object.defineProperty(document, "activeElement", { configurable: true, get: () => el });
  at(document.createElement("textarea"));
  set = 0;
  dv.enforceCursorAssoc();
  assert.equal(set, 0, "the box has the keyboard");
  at(view.contentDOM);
  dv.enforceCursorAssoc();
  assert.equal(set, 1, "he is in the note");
});
