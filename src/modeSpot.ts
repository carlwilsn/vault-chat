// Between reading and editing a note, he stays at the same words: what was at the top of the window is there again, and
// going back to editing his cursor, his keys and his undo are as he left them. The two draw the same note at different
// heights, so a place is said by what both have (its headings, paragraphs, tables, code blocks) and how far along it is
// between two of them.
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { useStore } from "./store";

/** A block of the note: which one it is, and its top in the scrolled page. */
export type Mark = { id: string; y: number };
export type Spot = { marks: Mark[]; top: number; height: number };
type Kept = { spot: Spot; /** Where the page was put for it: if he has not scrolled there, the place is still this one. */ put?: number; editor?: { json: unknown; focused: boolean } };
const kept = new Map<string, Kept>();

/** The nth of its kind; a paragraph by how it begins (its letters: the marks around them are not on the page). */
const number = (kinds: string[]) => {
  const n: Record<string, number> = {};
  return kinds.map((k) => `${k}${(n[k] = (n[k] ?? 0) + 1)}`);
};
const begins = (text: string) => "p:" + text.replace(/\]\([^)]*\)/g, "").replace(/[^\p{L}\p{N}]/gu, "").slice(0, 24);
/** Where the window's top goes among `marks` to show what it showed in `s`. Null: nothing in common. */
export function topFor(marks: Mark[], s: Spot): number | null {
  if (s.top < 2) return 0;
  const now = new Map(marks.map((m) => [m.id, m.y]));
  const both = s.marks.filter((m) => now.has(m.id));
  if (!both.length) return null;
  const i = both.findIndex((m) => m.y >= s.top), below = i < 0 ? null : both[i]!, above = i < 0 ? both[both.length - 1]! : both[i - 1] ?? null;
  const was = above?.y ?? 0, is = above ? now.get(above.id)! : 0;
  // The next one can be seen: that one stays exactly where it is.
  if (below && below.y - s.top < s.height) return now.get(below.id)! - (below.y - s.top);
  return below ? is + ((s.top - was) / Math.max(1, below.y - was)) * (now.get(below.id)! - is) : is + s.top - was;
}

// ---- the two sides

function pageMarks(scroller: HTMLElement): Mark[] {
  const at = scroller.getBoundingClientRect().top - scroller.scrollTop;
  const els = Array.from(scroller.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, pre, p, table")).filter((e) => !e.closest("[data-ln-block], .ln-embed, .ln-embed-slot, li, blockquote"));
  const ids = number(els.map((e) => (e.tagName === "PRE" ? "code" : e.tagName === "TABLE" ? "table" : e.tagName === "P" ? begins(e.textContent ?? "") : "head")));
  return els.map((e, i) => ({ id: ids[i]!, y: e.getBoundingClientRect().top - at })).filter((m) => m.id !== "p:1");
}
function textMarks(state: EditorState): { id: string; pos: number }[] {
  const out: { kind: string; pos: number }[] = [];
  for (let c = syntaxTree(state).topNode.firstChild; c; c = c.nextSibling) {
    if (/Heading\d$/.test(c.name)) out.push({ kind: "head", pos: c.from });
    else if (c.name === "Paragraph") out.push({ kind: begins(state.sliceDoc(c.from, Math.min(c.to, c.from + 400))), pos: c.from });
    else if (c.name === "Table") out.push({ kind: "table", pos: c.from });
    else if (c.name === "FencedCode" && !/^[`~]+\s*math\b/.test(state.sliceDoc(c.from, c.from + 20))) out.push({ kind: "code", pos: c.from });
  }
  const ids = number(out.map((m) => m.kind));
  return out.map((m, i) => ({ id: ids[i]!, pos: m.pos }));
}
const editorMarks = (view: EditorView): Mark[] => textMarks(view.state).filter((m) => m.id !== "p:1").map((m) => ({ id: m.id, y: view.lineBlockAt(m.pos).top + view.documentPadding.top }));

/** The file is still open: only the way it is shown changes (a file closed and opened again starts at its top, as ever). */
const stays = (file: string) => {
  const s = useStore.getState();
  return s.panes.some((p) => p.file === file) || s.currentFile === file;
};
function keep(file: string, k: Kept): void {
  kept.delete(file);
  if (!stays(file)) return;
  kept.set(file, k);
  if (kept.size > 20) kept.delete(kept.keys().next().value!);
}

export function leavePage(file: string, scroller: HTMLElement): void {
  const was = kept.get(file);
  const same = was?.put !== undefined && Math.abs(scroller.scrollTop - was.put) < 2;
  keep(file, same ? was : { spot: { marks: pageMarks(scroller), top: scroller.scrollTop, height: scroller.clientHeight }, editor: was?.editor });
}
export function enterPage(file: string, scroller: HTMLElement): void {
  const k = kept.get(file), s = k?.spot;
  if (!s) return;
  let last = -1;
  const go = () => {
    const y = topFor(pageMarks(scroller), s);
    if (y !== null) (scroller.scrollTop = y), (last = k.put = scroller.scrollTop);
  };
  go();
  // Charts and pages above it may still be taking their room: held there for a moment, unless he scrolls.
  scroller.style.overflowAnchor = "none"; // (the browser's own way of it would count as his scrolling)
  const done = () => (ro.disconnect(), (scroller.style.overflowAnchor = ""));
  const ro = new ResizeObserver(() => (Math.abs(scroller.scrollTop - last) < 2 ? go() : done()));
  for (const e of Array.from(scroller.children)) ro.observe(e);
  for (const t of ["wheel", "pointerdown", "keydown"]) scroller.addEventListener(t, done, { once: true, passive: true });
  setTimeout(done, 2000);
}
export function leaveEditor(file: string, view: EditorView, fields: Parameters<EditorState["toJSON"]>[0]): void {
  keep(file, { spot: { marks: editorMarks(view), top: view.scrollDOM.scrollTop, height: view.scrollDOM.clientHeight }, editor: { json: view.state.toJSON(fields), focused: view.hasFocus } });
}
/** What the editor of this file was when he left it for the page (once). */
export function heldEditor(file: string): Kept["editor"] {
  const k = kept.get(file), e = k?.editor;
  if (k) delete k.editor;
  return e;
}
export function enterEditor(file: string, view: EditorView): boolean {
  const s = kept.get(file)?.spot;
  if (!s) return false;
  // (heights far from the window are guesses until drawn: again, until it holds)
  for (let i = 0; i < 6; i++) {
    view.requestMeasure();
    view.coordsAtPos(view.viewport.from);
    const y = topFor(editorMarks(view), s);
    if (y === null) return false;
    if (Math.abs(view.scrollDOM.scrollTop - y) < 1) break;
    view.scrollDOM.scrollTop = y;
  }
  return true;
}
