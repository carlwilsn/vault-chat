// Dictation in a note being edited (src/LiveEditor.tsx's CodeMirror): the grey words are a widget at the place, never part
// of the document, so the autosave and the sync never see them.
import { StateEffect, StateField, Transaction, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { around } from "./around";
import { leftText } from "./leftText";
import { onlyPlace, registerPlace, spaced, type Heard, type Target } from "./target";

/** `last`: where the last sentence is, and what was put there (he may have edited it since). */
type Spot = { pos: number; grey: string; last: { from: number; to: number; text: string } | null };
const setSpot = StateEffect.define<Spot | null>();

class Grey extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(o: Grey) {
    return o.text === this.text;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "dictated-grey";
    s.textContent = this.text;
    return s;
  }
  updateDOM(dom: HTMLElement) {
    dom.textContent = this.text;
    return true;
  }
  ignoreEvent() {
    return false;
  }
}

const spotField = StateField.define<Spot | null>({
  create: () => null,
  update(s, tr) {
    for (const e of tr.effects) if (e.is(setSpot)) return e.value;
    if (!s || !tr.docChanged) return s;
    const l = s.last;
    let last = l && { ...l, from: tr.changes.mapPos(l.from, 1), to: tr.changes.mapPos(l.to, -1) };
    if (last && last.to <= last.from) last = null; // undone, or deleted
    return { ...s, pos: tr.changes.mapPos(s.pos, -1), last };
  },
  provide: (f) =>
    EditorView.decorations.from(f, (s) => (s?.grey ? Decoration.set(Decoration.widget({ widget: new Grey(s.grey), side: -1 }).range(s.pos)) : Decoration.none)),
});

/** What a running dictation in an editor is told when the editor goes. */
type Gone = { fn: (() => void) | null };

function noteTarget(view: EditorView, file: string | null, gone: Gone, on: Heard): Target {
  /** The editor went: the rest goes into the file itself, at the same place in the text as it was. */
  let left: ReturnType<typeof leftText> | null = null;
  const spot = () => (left ? null : view.state.field(spotField));
  const set = (s: Spot | null) => view.dispatch({ effects: setSpot.of(s) });
  set({ pos: view.state.selection.main.head, grey: "", last: null });
  gone.fn = () => {
    const s = spot();
    if (s) left = leftText(file, view.state.doc.toString(), s.pos);
    gone.fn = null;
    if (s) set(null);
    on.gone();
  };
  const now = (s: Spot | null) => (s?.last ? view.state.doc.sliceString(s.last.from, s.last.to) : null);
  const write = (from: number, to: number, insert: string, said: string) => {
    const changes = view.state.changes({ from, to, insert });
    const at = from + insert.indexOf(said);
    view.dispatch({
      changes,
      // A cursor at the place goes on after the words; one he moved stays where it is.
      selection: view.state.selection.map(changes, 1),
      effects: setSpot.of({ pos: at + said.length, grey: "", last: { from: at, to: at + said.length, text: said } }),
      annotations: [isolateHistory.of("full"), Transaction.userEvent.of("input.dictate")],
    });
  };
  /** Where the next words go. Over a selection they replace it, as typing does. */
  const where = (s: Spot): [number, number] => {
    const { from, to } = view.state.selection.main;
    return !s.last && from !== to && (s.pos === from || s.pos === to) ? [from, to] : [s.pos, s.pos];
  };
  return {
    grey(text) {
      const s = spot();
      if (!s) return;
      const doc = view.state.doc;
      set({ ...s, grey: text && spaced(text, doc.sliceString(Math.max(0, s.pos - 1), s.pos), doc.sliceString(s.pos, s.pos + 1)) });
      if (text && view.state.selection.main.head === s.pos) view.dispatch({ effects: EditorView.scrollIntoView(s.pos) });
    },
    around() {
      if (left) return left.around();
      const s = spot();
      const [a, b] = s ? where(s) : [0, 0];
      const doc = view.state.doc.toString();
      return around(doc.slice(0, a) + doc.slice(b), a, file);
    },
    put(text, exact) {
      if (left) return left.put(text, exact);
      const s = spot();
      if (!s || !text) return;
      const [a, b] = where(s);
      const doc = view.state.doc;
      write(a, b, exact ? text : spaced(text, doc.sliceString(Math.max(0, a - 1), a), doc.sliceString(b, b + 1)), text);
    },
    last() {
      const s = spot();
      return s?.last && s.last.to === s.pos && now(s) === s.last.text ? s.last.text : null;
    },
    replaceLast(text) {
      const s = spot();
      if (s?.last) write(s.last.from, s.last.to, text, text);
    },
    edited() {
      const s = spot();
      return s?.last && now(s) !== s.last.text ? s.last.text : null;
    },
    fixEdited(was, to) {
      const s = spot();
      const at = s?.last && onlyPlace(s.last.text, was) >= 0 ? onlyPlace(now(s)!, was) : -1;
      if (at < 0) return false;
      const from = s!.last!.from + at;
      view.dispatch({ changes: { from, to: from + was.length, insert: to }, annotations: [isolateHistory.of("full"), Transaction.userEvent.of("input.dictate")] });
      return true;
    },
    close() {
      gone.fn = null;
      if (spot()) set(null);
    },
  };
}

/** As CodeMirror does with typed text: its input handlers first. */
function typeIn(view: EditorView, text: string): void {
  const { from, to } = view.state.selection.main;
  const insert = () => view.state.update(view.state.replaceSelection(text), { userEvent: "input.type", scrollIntoView: true });
  if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) view.dispatch(insert());
}

/** The editor's part, and its registration as a place. `off` first tells a running dictation the place goes. */
export const dictationInNote: Extension = spotField;
export function registerNoteEditor(view: EditorView, file: () => string | null): { gone: () => void; off: () => void } {
  const gone: Gone = { fn: null };
  const off = registerPlace(() => (view.hasFocus && !view.state.readOnly ? { kind: "note", where: file(), open: (on) => noteTarget(view, file(), gone, on), type: (t) => typeIn(view, t) } : null));
  return {
    gone: () => gone.fn?.(),
    off: () => {
      gone.fn?.();
      off();
    },
  };
}
