// His cursor around a Ctrl+K edit in a note (src/noteReview.ts, src/openAsks.ts): seen while the edit shows over the
// text he is in, after the last change on screen once accepted, and never taken from somewhere else he types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";

const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><body></body></html>");
G.window ??= G;
G.document = document;
(document as any).defaultView ??= lw;
(lw as any).getComputedStyle ??= () => ({ getPropertyValue: () => "" });
for (const k of ["addEventListener", "removeEventListener"]) G[k] ??= () => {};
G.getComputedStyle ??= (lw as any).getComputedStyle;
G.matchMedia ??= () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
G.MutationObserver ??= class { observe() {} disconnect() {} takeRecords() { return []; } };
G.ResizeObserver ??= class { observe() {} disconnect() {} };
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
G.cancelAnimationFrame ??= (t: any) => clearTimeout(t);
(document as any).getSelection ??= () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {} });
(document as any).hasFocus ??= () => false;

const { EditorView } = await import("@codemirror/view");
const { EditorState } = await import("@codemirror/state");
const { NoteSurface, cursorField, reviewMarks } = await import("../../src/noteReview.ts");
const { OpenAsks } = await import("../../src/openAsks.ts");

// Nothing is laid out here: `below` is the first offset off screen.
let below = Infinity;
EditorView.prototype.coordsAtPos = (at: number) => (at < below ? { left: 0, right: 0, top: 0, bottom: 0 } : { left: 0, right: 0, top: 900, bottom: 920 });
const { StateEffect } = await import("@codemirror/state");
EditorView.prototype.scrollSnapshot = () => StateEffect.define<never>().of(undefined as never) as never;
let focused = false;
Object.defineProperty(EditorView.prototype, "hasFocus", { get: () => focused });

const TEXT = "one two\n\nthree four\n\nfive six\n";
const CHANGES = [
  { from: 0, to: 3, old: "one", neu: "first" },
  { from: 21, to: 25, old: "five", neu: "fifth" },
];
function note(head: number) {
  const host = document.createElement("div") as unknown as HTMLElement;
  document.body.append(host as never);
  const copies: any[] = [];
  const spy = EditorView.updateListener.of((u) => void (copies.includes(u.view) || copies.push(u.view)));
  const view = new EditorView({ state: EditorState.create({ doc: TEXT, selection: { anchor: head }, extensions: reviewMarks }), parent: host });
  const s = new NoteSurface(view, () => [reviewMarks, spy], () => true);
  return { view, s, cursor: () => copies.at(-1).state.field(cursorField) as number | null };
}

test("an edit shows while he is in the text: his cursor is drawn in it, and follows him", () => {
  focused = true;
  const n = note(15);
  n.s.show(CHANGES as never, 0, []);
  assert.equal(n.cursor(), 17, "his place, past the longer first word");
  n.view.dispatch({ selection: { anchor: 9 } });
  n.s.cursor(true);
  assert.equal(n.cursor(), 11);
  focused = false;
  n.s.cursor();
  assert.equal(n.cursor(), null, "the keyboard went elsewhere");
});

test("the keyboard in the box: no cursor in the text", () => {
  focused = false;
  const n = note(15);
  n.s.show(CHANGES as never, 0, []);
  assert.equal(n.cursor() ?? null, null);
});

test("accepted: the cursor is after the last change on screen, or the last one when none is", () => {
  for (const [edge, at] of [[Infinity, 28], [20, 5], [0, 28]] as const) {
    below = edge;
    const n = note(0);
    n.s.show(CHANGES as never, 0, []);
    n.s.accept();
    assert.equal(n.view.state.doc.toString(), "first two\n\nthree four\n\nfifth six\n");
    assert.equal(n.view.state.selection.main.head, at);
  }
  below = Infinity;
});

test("what he asked about stays tinted when it is replaced whole under the box, and not on a bullet", () => {
  const n = note(9);
  const tinted = () => {
    const out: string[] = [];
    for (const d of n.view.state.facet(EditorView.decorations)) (typeof d === "function" ? d(n.view) : d).between(0, n.view.state.doc.length, (from: number, to: number, v: any) => void (v.spec.class === "vc-asked" && out.push(n.view.state.sliceDoc(from, to))));
    return out;
  };
  const on = { moved() {}, grew() {}, changed() {}, pick() {}, press() {} };
  const off = n.s.open(on, { from: 9, to: 19 });
  assert.deepEqual(tinted(), ["three four"]);
  n.view.dispatch({ changes: { from: 9, to: 19, insert: "- three\n- four" } });
  assert.deepEqual(tinted(), ["three", "four"]);
  off();
  assert.deepEqual(tinted(), []);
});

test("a box that closes gives the note the keyboard, unless he types somewhere else", () => {
  const was = Object.getOwnPropertyDescriptor(document, "activeElement");
  const at = (html: string, sel: string) => {
    const d = document.createElement("div");
    d.innerHTML = html;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => d.querySelector(sel) });
    let took = false;
    const asks = new OpenAsks();
    asks.open("a", {} as never, { leave() {}, focus: () => (took = true) } as never);
    asks.close(asks.all()[0]!.id);
    return took;
  };
  assert.equal(at('<div class="vc-ask"><textarea></textarea></div>', "textarea"), true, "from the box");
  assert.equal(at('<div class="vc-ask"><button>Accept</button></div>', "button"), true);
  assert.equal(at("<p></p>", "textarea"), true, "from nowhere");
  assert.equal(at("<textarea></textarea>", "textarea"), false, "from the chat");
  if (was) Object.defineProperty(document, "activeElement", was);
});
