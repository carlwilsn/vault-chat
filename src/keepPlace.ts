// What someone else does to a note he is writing in (an agent's edit, a run's result) never moves the line he is on. The
// editor by itself holds only the top of the window still; this holds his caret's line, or the block whose Run he pressed.
import { Annotation } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";

/** Marks a change that came from outside this editor (the file changed underneath it), not from his keys. */
export const ExternalSet = Annotation.define<boolean>();

/** Where he looks when it is not his caret: a place that follows the text, until he types or moves the caret. */
const looking = new WeakMap<EditorView, () => number | null>();
export const lookAt = (view: EditorView, at: () => number | null) => void looking.set(view, at);
const place = (view: EditorView) => looking.get(view)?.() ?? view.state.selection.main.head;
const topOf = (view: EditorView) => {
  const y = view.coordsAtPos(Math.min(place(view), view.state.doc.length))?.top;
  const box = view.scrollDOM.getBoundingClientRect();
  return y !== undefined && y >= box.top - 1 && y < box.bottom ? y : null; // (off screen: the top of the window stays, as ever)
};

/** Run `change` (it changes the text or what is drawn) with his line kept where it is on the screen. */
export function keepPlace(view: EditorView, change: () => void): void {
  const was = topOf(view);
  change();
  if (was === null) return;
  // (asking for coordinates makes the editor measure now, its own scroll correction included; only the rest is ours)
  view.requestMeasure();
  const now = view.coordsAtPos(Math.min(place(view), view.state.doc.length))?.top;
  if (now !== undefined && Math.abs(now - was) > 0.5) view.scrollDOM.scrollTop += now - was;
}

export const placeKeeper = ViewPlugin.define(() => ({
  update(u) {
    if (u.transactions.some((t) => (t.docChanged || t.selection) && !t.annotation(ExternalSet))) looking.delete(u.view);
  },
}));
