// Dictation in a code or text file (src/MonacoEditor.tsx): the grey words are drawn at the place and never part of the text.
import type * as monaco from "monaco-editor";
import { around } from "./around";
import { leftText } from "./leftText";
import { onlyPlace, registerPlace, spaced, type Heard, type Target } from "./target";

type Editor = monaco.editor.IStandaloneCodeEditor;
type Spot = { pos: number; last: { from: number; to: number; text: string } | null };
type Change = { rangeOffset: number; rangeLength: number; text: string };

/** Where `p` is after the changes (all in the text before them). `after`: words put right at it go before it. */
export function movedBy(changes: readonly Change[], p: number, after: boolean): number {
  let by = 0;
  for (const c of [...changes].sort((a, b) => a.rangeOffset - b.rangeOffset)) {
    const end = c.rangeOffset + c.rangeLength;
    if (end < p || (end === p && (c.rangeLength > 0 || after))) by += c.text.length - c.rangeLength;
    else if (c.rangeOffset < p) return c.rangeOffset + by + (after ? c.text.length : 0);
  }
  return p + by;
}

type Gone = { fn: (() => void) | null };

function fileTarget(editor: Editor, model: monaco.editor.ITextModel, file: string | null, gone: Gone, on: Heard): Target {
  const LF = 1 as monaco.editor.EndOfLinePreference;
  let left: ReturnType<typeof leftText> | null = null;
  let mine = false;
  let s: Spot = { pos: model.getOffsetAt(editor.getPosition()!), last: null };
  const grey = editor.createDecorationsCollection();
  const range = (from: number, to: number) => {
    const a = model.getPositionAt(from);
    const b = model.getPositionAt(to);
    return { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column };
  };
  const text = (from: number, to: number) => model.getValueInRange(range(from, to), LF);
  const near = (from: number, to: number) => [text(Math.max(0, from - 1), from), text(to, Math.min(model.getValueLength(), to + 1))] as const;
  const watch = model.onDidChangeContent((e) => {
    if (mine) return;
    const l = s.last && { ...s.last, from: movedBy(e.changes, s.last.from, true), to: movedBy(e.changes, s.last.to, false) };
    s = { pos: movedBy(e.changes, s.pos, false), last: l && l.to > l.from ? l : null };
  });
  /** One undo step. How long `insert` is in the file (its line ends are the file's). */
  const edit = (from: number, to: number, insert: string): number => {
    const size = model.getValueLength();
    mine = true;
    try {
      editor.pushUndoStop();
      editor.executeEdits("dictate", [{ range: range(from, to), text: insert, forceMoveMarkers: true }]);
      editor.pushUndoStop();
    } finally {
      mine = false;
    }
    return model.getValueLength() - size + (to - from);
  };
  const write = (from: number, to: number, insert: string, said: string) => {
    const sel = editor.getSelection()!;
    const a = model.getOffsetAt(sel.getStartPosition());
    const b = model.getOffsetAt(sel.getEndPosition());
    // A cursor at the place goes on after the words; one he moved stays where it is.
    const goes = a >= from && b <= to;
    grey.clear();
    const lead = insert.indexOf(said);
    const size = edit(from, to, insert);
    const end = from + size - (insert.length - lead - said.length);
    s = { pos: end, last: { from: from + lead, to: end, text: said } };
    if (!goes) return;
    editor.setPosition(model.getPositionAt(end));
    editor.revealPosition(model.getPositionAt(end));
  };
  /** Where the next words go. Over a selection they replace it, as typing does. */
  const where = (): [number, number] => {
    const sel = editor.getSelection()!;
    const from = model.getOffsetAt(sel.getStartPosition());
    const to = model.getOffsetAt(sel.getEndPosition());
    return !s.last && from !== to && (s.pos === from || s.pos === to) ? [from, to] : [s.pos, s.pos];
  };
  const now = () => (s.last ? text(s.last.from, s.last.to) : null);
  const end = () => {
    watch.dispose();
    grey.clear();
    gone.fn = null;
  };
  gone.fn = () => {
    left = leftText(file, model.getValue(), s.pos);
    end();
    on.gone();
  };
  return {
    around() {
      if (left) return left.around();
      const [a, b] = where();
      const before = text(0, a);
      return around(before + text(b, model.getValueLength()), before.length, file);
    },
    grey(words) {
      if (left) return;
      if (!words) return grey.clear();
      const [before, after] = near(s.pos, s.pos);
      grey.set([{ range: range(s.pos, s.pos), options: { showIfCollapsed: true, before: { content: spaced(words, before, after), inlineClassName: "dictated-grey", inlineClassNameAffectsLetterSpacing: true } } }]);
    },
    put(words, exact) {
      if (left) return left.put(words, exact);
      if (!words) return;
      const [a, b] = where();
      write(a, b, exact ? words : spaced(words, ...near(a, b)), words);
    },
    last: () => (!left && s.last && s.last.to === s.pos && now() === s.last.text ? s.last.text : null),
    replaceLast(words) {
      if (!left && s.last) write(s.last.from, s.last.to, words, words);
    },
    edited: () => (!left && s.last && now() !== s.last.text ? s.last.text : null),
    fixEdited(was, to) {
      const l = left ? null : s.last;
      const at = l && onlyPlace(l.text, was) >= 0 ? onlyPlace(now()!, was) : -1;
      if (!l || at < 0 || now()!.slice(0, at).includes("\n")) return false;
      const from = l.from + at;
      const by = edit(from, from + was.length, to) - was.length;
      s = { pos: s.pos >= from + was.length ? s.pos + by : s.pos, last: { ...l, to: l.to + by } };
      return true;
    },
    close() {
      if (!left) end();
    },
  };
}

/** The editor as a place. `gone`: it shows another file now; `off`: it goes. */
export function registerFileEditor(editor: Editor, file: () => string | null): { gone: () => void; off: () => void } {
  const gone: Gone = { fn: null };
  const off = registerPlace(() => {
    const model = editor.getModel();
    if (!model || !editor.hasTextFocus() || editor.getRawOptions().readOnly) return null;
    return { kind: "file", where: file(), open: (on) => fileTarget(editor, model, file(), gone, on), type: (text) => editor.trigger("keyboard", "type", { text }) };
  });
  return {
    gone: () => gone.fn?.(),
    off: () => {
      gone.fn?.();
      off();
    },
  };
}
