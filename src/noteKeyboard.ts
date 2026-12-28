// The note never takes the keyboard back by itself. With the cursor where a long line wraps (End on it, a click past its
// end), CodeMirror puts the browser's own cursor there again a frame after any focus change (DocView.enforceCursorAssoc),
// whoever has the keyboard by then, and Chromium moves the keyboard to where that cursor is: Ctrl+K there opened its box
// and his words went into the note. Not in the note: nothing to put right (it is done again when the keyboard is back).
import type { EditorView } from "@codemirror/view";

type DocView = { view: EditorView; enforceCursorAssoc(): void };
const done = new WeakSet<object>();

/** For every editor, from the first one made. */
export function leaveKeyboard(view: EditorView): void {
  const proto = Object.getPrototypeOf((view as unknown as { docView: DocView }).docView) as DocView;
  const put = proto.enforceCursorAssoc;
  if (done.has(proto) || typeof put !== "function") return;
  done.add(proto);
  proto.enforceCursorAssoc = function (this: DocView) {
    if (this.view.root.activeElement === this.view.contentDOM) put.call(this);
  };
}
