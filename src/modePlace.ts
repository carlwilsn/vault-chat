// Reading and writing a note space blank lines differently, so switching between them would move the text under Carl's
// eyes. The line he is looking at stays where it is on the screen instead: the caret's when it shows, else the first line
// that shows. Lines are the source's, 1-based; `y` is from the top of the scroller.
import { EditorView } from "@codemirror/view";
import { sourceLineOf } from "./mdPipeline";

export type ModePlace = { line: number; y: number };

/** Where the first text of `el` is drawn, or `el` itself when it has none. */
function textTop(el: Element): number | null {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const r = document.createRange();
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    if (!n.nodeValue?.trim()) continue;
    r.selectNodeContents(n);
    const box = r.getClientRects()[0];
    if (box?.height) return box.top;
  }
  const box = el.getBoundingClientRect();
  return box.height ? box.top : null;
}

function codeRows(pre: Element): { rows: number; height: number } {
  const code = pre.querySelector("code") ?? pre;
  return { rows: (code.textContent ?? "").replace(/\n$/, "").split("\n").length, height: parseFloat(getComputedStyle(code).lineHeight) || 0 };
}

/** Every line the rendered note says it draws, top to bottom. */
function drawnLines(root: HTMLElement, content: string): ModePlace[] {
  const source = sourceLineOf(content);
  const top = root.getBoundingClientRect().top;
  const out: ModePlace[] = [];
  const add = (line: number, y: number | null) => {
    if (y !== null && !(out.length && out[out.length - 1].line >= line)) out.push({ line, y: y - top });
  };
  for (const el of root.querySelectorAll<HTMLElement>("[data-line]")) {
    if (el.parentElement?.closest("pre")) continue;
    const from = Number(el.dataset.line);
    const y = textTop(el);
    add(source(from), y);
    if (el.tagName === "PRE" && y !== null) {
      // The fence, then a line each.
      const { rows, height } = codeRows(el);
      for (let k = 1; k < rows; k++) add(source(from) + 1 + k, y + k * height);
      continue;
    }
    let n = 0;
    // A single newline is a line of its own in a note (`<br>`).
    for (const br of el.querySelectorAll("br")) {
      if (br.closest("[data-line]") !== el) continue;
      const next = br.nextSibling?.nodeValue?.trim() ? br.nextSibling : br.nextSibling?.nextSibling;
      const r = document.createRange();
      if (next) r.selectNode(next);
      add(source(from + ++n), next ? (r.getClientRects()[0]?.top ?? null) : null);
    }
  }
  return out;
}

/** Where line `line` is among the drawn ones, between two of them when it has no mark of its own (inside code). */
function yOf(drawn: ModePlace[], line: number): number | null {
  let i = drawn.length - 1;
  while (i >= 0 && drawn[i].line > line) i--;
  const a = drawn[i], b = drawn[i + 1];
  if (!a) return b?.y ?? null;
  return a.line === line || !b ? a.y : a.y + ((b.y - a.y) * (line - a.line)) / (b.line - a.line);
}

export function placeInView(root: HTMLElement | null, content: string): ModePlace | null {
  if (!root) return null;
  const drawn = drawnLines(root, content);
  return drawn.find((d) => d.y >= 0) ?? drawn[drawn.length - 1] ?? null;
}
export function showInView(root: HTMLElement, content: string, place: ModePlace): void {
  const y = yOf(drawnLines(root, content), place.line);
  if (y !== null) root.scrollTop += y - place.y;
}

/** Where the editor draws a line's text: null when it is not drawn now. */
function lineTop(view: EditorView, line: number): number | null {
  const { doc } = view.state, own = doc.line(Math.max(1, Math.min(doc.lines, line)));
  // A code block's ``` line is not drawn: the viewer counts its first line of code for it.
  const at = view.lineBlockAt(own.from).height < 1 && own.number < doc.lines ? doc.line(own.number + 1).from : own.from;
  const block = view.lineBlockAt(at);
  if (at < view.viewport.from || at > view.viewport.to) return null;
  const top = view.scrollDOM.getBoundingClientRect().top;
  for (const el of view.contentDOM.querySelectorAll<HTMLElement>(":scope > :not(.cm-line, .cm-gap, .cm-cb-panel)"))
    if (view.posAtDOM(el) === block.from) return (textTop(el) ?? el.getBoundingClientRect().top) - top;
  const box = view.coordsAtPos(at, 1);
  return box ? box.top - top : null;
}
export function placeInEditor(view: EditorView): ModePlace | null {
  const height = view.scrollDOM.clientHeight;
  const doc = view.state.doc, head = view.state.selection.main.head;
  if (view.hasFocus || head > 0) {
    const line = doc.lineAt(head).number, y = lineTop(view, line), caret = view.coordsAtPos(head);
    const top = view.scrollDOM.getBoundingClientRect().top;
    if (y !== null && caret && caret.bottom > top && caret.top < top + height) return { line, y };
  }
  // A blank line is not drawn when reading, and a formula does not say which line it is.
  for (const b of view.viewportLineBlocks) {
    const line = doc.lineAt(b.from), y = line.length && !/^[ \t>]*(\$\$|\\\[)/.test(line.text) ? lineTop(view, line.number) : null;
    if (y !== null && y >= 0 && b.height >= 1) return { line: line.number, y };
  }
  return null;
}
export function showInEditor(view: EditorView, place: ModePlace): void {
  const at = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, place.line))).from;
  view.dispatch({ effects: EditorView.scrollIntoView(at, { y: "start", yMargin: place.y }) });
  // The lines above are measured only once drawn: put it right then.
  let left = 3;
  const settle = () =>
    view.requestMeasure({
      key: "mode-place",
      read: () => lineTop(view, place.line),
      write: (y) => {
        if (y === null || Math.abs(y - place.y) < 0.5) return;
        view.scrollDOM.scrollTop += y - place.y;
        if (--left) requestAnimationFrame(settle);
      },
    });
  settle();
}
