// An app dragged over a note being edited: between which two lines it would go in, and putting it there.
import { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";

export type NoteSpot = { view: EditorView; at: number; box: { left: number; top: number; width: number } };

export function noteSpotAt(x: number, y: number): NoteSpot | null {
  const el = document.elementsFromPoint(x, y).find((e) => !(e as HTMLElement).dataset?.dragShield);
  const dom = el?.closest<HTMLElement>(".cm-editor"), pane = dom?.closest<HTMLElement>("[data-file]");
  if (!dom || !/\.(md|markdown)$/i.test(pane?.dataset.file ?? "")) return null;
  const view = EditorView.findFromDOM(dom);
  if (!view || view.state.readOnly) return null;
  const c = view.contentDOM.getBoundingClientRect(), pad = parseFloat(getComputedStyle(view.contentDOM).paddingLeft) || 0;
  if (x < c.left + pad || x > c.right - pad) return null;
  const block = view.lineBlockAtHeight(y - view.documentTop);
  let at = y - view.documentTop > (block.top + block.bottom) / 2 ? block.to : block.from - 1;
  // Never inside a code block, a table or the note's settings: after it.
  for (let n = syntaxTree(view.state).resolveInner(Math.max(0, at), 1); n.parent; n = n.parent) if (/^(FencedCode|Table|HTMLBlock|FrontMatter|YAMLFrontMatter)$/.test(n.name) && n.from < at && n.to > at) at = n.to;
  const top = at < 0 ? view.documentTop : view.documentTop + view.lineBlockAt(at).bottom;
  return { view, at, box: { left: c.left + pad, top, width: c.width - 2 * pad } };
}
export function putInNote(s: NoteSpot, text: string): void {
  const d = s.view.state.doc, at = Math.max(0, s.at), line = d.lineAt(at), next = line.number < d.lines ? d.line(line.number + 1).text : "";
  const insert = s.at < 0 ? `${text}\n\n` : `${line.text.trim() ? "\n\n" : "\n"}${text}${next.trim() ? "\n" : ""}`;
  s.view.dispatch({ changes: { from: at, insert }, userEvent: "input.drop" });
}
