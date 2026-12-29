// A Ctrl+K edit shown in a code file itself (src/plugins/ask/surface.ts), for Monaco: as src/noteReview.ts, the review is
// a second, read-only editor over the first, on a model of its own that nothing saves; the file's own editor takes the
// edit, as one step, only on accept.
import type * as Monaco from "monaco-editor";
import { diffMarks, otherText, shownAt, shownText, type Change } from "./plugins/ask/review";
import type { AskSurface, SurfaceEvents } from "./plugins/ask/surface";

type Editor = Monaco.editor.IStandaloneCodeEditor;

/** Line and column of offsets in a text with \n line ends (Monaco's own offsets count \r too). */
function places(text: string): (at: number) => { lineNumber: number; column: number } {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return (at) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= at) lo = mid;
      else hi = mid - 1;
    }
    return { lineNumber: lo + 1, column: at - starts[lo]! + 1 };
  };
}

const applied = (base: string, changes: Change[]): string => {
  let out = "";
  let at = 0;
  for (const c of changes) {
    out += base.slice(at, c.from) + shownText(c);
    at = c.to;
  }
  return out + base.slice(at);
};

export class CodeSurface implements AskSurface {
  prose = false;
  private on: SurfaceEvents | null = null;
  /** Where he asked, moving with the text. */
  private asked: Monaco.editor.IEditorDecorationsCollection | null = null;
  private over: { el: HTMLElement; view: Editor; model: Monaco.editor.ITextModel; marks: Monaco.editor.IEditorDecorationsCollection; changes: Change[] } | null = null;
  private busy = false;
  private off: (() => void) | null = null;
  private keyed = 0;

  constructor(
    private readonly monaco: typeof Monaco,
    private readonly editor: Editor,
    private readonly sameFile: () => boolean,
    readonly file?: string | null,
  ) {}

  private model(): Monaco.editor.ITextModel | null {
    return this.sameFile() ? this.editor.getModel() : null;
  }

  text(): string | null {
    return this.model()?.getValue(this.monaco.editor.EndOfLinePreference.LF) ?? null;
  }

  private range(at: ReturnType<typeof places>, from: number, to: number): Monaco.IRange {
    const a = at(from);
    const b = at(to);
    return { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column };
  }

  /** Where he asked: his selection, with offsets of text(). */
  selection(): { from: number; to: number } {
    const s = this.editor.getSelection();
    const lines = (this.text() ?? "").split("\n");
    const off = (l: number, c: number) => lines.slice(0, l - 1).reduce((n, x) => n + x.length + 1, 0) + c - 1;
    return s ? { from: off(s.startLineNumber, s.startColumn), to: off(s.endLineNumber, s.endColumn) } : { from: 0, to: 0 };
  }

  anchor() {
    const s = this.asked?.getRange(0) ?? this.editor.getSelection();
    if (!s || !this.model()) return null;
    const b = this.bounds();
    const y = b.top - this.editor.getScrollTop();
    const end = s.endColumn === 1 && s.endLineNumber > s.startLineNumber ? s.endLineNumber - 1 : s.endLineNumber;
    return { left: b.left + this.editor.getLayoutInfo().contentLeft, top: y + this.editor.getTopForLineNumber(s.startLineNumber), bottom: y + this.editor.getBottomForLineNumber(end) };
  }

  bounds() {
    return this.editor.getContainerDomNode().getBoundingClientRect();
  }

  idle(): number | null {
    return this.editor.hasTextFocus() ? performance.now() - this.keyed : null;
  }

  focus(): void {
    this.editor.focus();
  }

  leave(): void {
    this.off?.();
  }

  open(on: SurfaceEvents, at: { from: number; to: number }): () => void {
    this.on = on;
    const s = this.monaco.Range.lift(this.range(places(this.text() ?? ""), at.from, at.to));
    const el = this.editor.getContainerDomNode();
    const key = () => (this.keyed = performance.now());
    for (const k of ["keydown", "input"]) el.addEventListener(k, key, true);
    const asked = (this.asked = this.editor.createDecorationsCollection([{ range: s, options: s.isEmpty() ? {} : { inlineClassName: "vc-asked" } }]));
    const offs = [
      this.editor.onDidScrollChange(() => on.moved()),
      this.editor.onDidLayoutChange(() => on.moved()),
      this.editor.onMouseDown(() => on.press()),
      this.editor.onDidChangeModelContent(() => !this.busy && queueMicrotask(() => this.on?.changed())),
    ];
    return (this.off = () => {
      if (!this.on) return;
      this.on = null;
      for (const k of ["keydown", "input"]) el.removeEventListener(k, key, true);
      offs.forEach((o) => o.dispose());
      asked.clear();
      this.asked = null;
      this.clear();
    });
  }

  show(changes: Change[], now: number, fresh: number[]): void {
    const base = this.text();
    if (base === null) return;
    const text = applied(base, changes);
    if (!this.over) {
      const real = this.editor.getModel()!;
      const el = document.createElement("div");
      el.className = "vc-review";
      this.editor.getContainerDomNode().append(el);
      const model = this.monaco.editor.createModel(text, real.getLanguageId());
      model.updateOptions({ tabSize: real.getOptions().tabSize });
      const view = this.monaco.editor.create(el, { ...this.editor.getRawOptions(), model, readOnly: true, domReadOnly: true, renderLineHighlight: "none", occurrencesHighlight: "off", padding: { top: 16, bottom: 160 } });
      view.setScrollPosition({ scrollTop: this.editor.getScrollTop(), scrollLeft: this.editor.getScrollLeft() }, this.monaco.editor.ScrollType.Immediate);
      view.onDidScrollChange(() => this.on?.moved());
      el.addEventListener(
        "mousedown",
        (e) => {
          if ((e.target as Element).closest(".scrollbar")) return;
          e.preventDefault();
          e.stopPropagation();
          const line = view.getTargetAtClientPoint(e.clientX, e.clientY)?.position?.lineNumber;
          const at = places(model.getValue());
          const i = shownAt(this.over?.changes ?? []).findIndex((r) => line !== undefined && line >= at(r.from).lineNumber && line <= at(Math.max(r.from, r.to - 1)).lineNumber);
          if (i >= 0) this.on?.pick(i);
        },
        true,
      );
      this.over = { el, view, model, marks: view.createDecorationsCollection(), changes };
    } else if (this.over.model.getValue() !== text) {
      const top = this.over.view.getScrollTop();
      this.over.model.setValue(text);
      this.over.view.setScrollTop(top, this.monaco.editor.ScrollType.Immediate);
    }
    const o = this.over;
    o.changes = changes;
    const at = places(text);
    o.marks.set(
      shownAt(changes).flatMap((r, i): Monaco.editor.IModelDeltaDecoration[] => {
        const c = changes[i]!;
        const cls = `${i === now ? " now" : ""}${c.off ? " old" : ""}`;
        const shown = shownText(c);
        if (!shown.trim()) return [{ range: this.range(at, r.from, r.from), options: { isWholeLine: true, className: `vc-gone-line${cls}` } }];
        return diffMarks(otherText(c), shown, false).map((m) => ({ range: this.range(at, r.from + m.from, r.from + m.to), options: { inlineClassName: `vc-w${cls}${m.cut ? " vc-cut" : ""}${fresh.includes(i) ? " vc-in" : ""}` } }));
      }),
    );
  }

  private lines(i: number): { top: number; bottom: number } | null {
    const o = this.over;
    const r = o && shownAt(o.changes)[i];
    if (!o || !r) return null;
    const at = places(o.model.getValue());
    const top = o.view.getTopForLineNumber(at(r.from).lineNumber);
    return { top, bottom: shownText(o.changes[i]!).trim() ? o.view.getBottomForLineNumber(at(Math.max(r.from, r.to - 1)).lineNumber) : top };
  }

  reveal(i: number, end: number, smooth: boolean, room: number, tail: boolean): void {
    const first = this.lines(i);
    const last = this.lines(end);
    if (!first || !last) return;
    const l = { top: first.top, bottom: last.bottom };
    const v = this.over!.view;
    const h = v.getLayoutInfo().height;
    const s = v.getScrollTop();
    const tall = l.bottom - l.top + room + 10 > h;
    const least = l.bottom + room - h;
    if (tall && tail ? least <= s && l.bottom > s + 40 : l.top >= s + 16 && (tall ? l.top < s + h / 2 : least <= s)) return;
    v.setScrollTop(Math.max(0, tall ? (tail ? least : l.top - 24) : Math.max(least, l.top - h / 3)), smooth ? this.monaco.editor.ScrollType.Smooth : this.monaco.editor.ScrollType.Immediate);
  }

  at(i: number) {
    const l = this.lines(i);
    if (!l) return null;
    const v = this.over!.view;
    const b = this.bounds();
    const lefts = (of: string) => [...v.getContainerDomNode().querySelectorAll(of)].flatMap((e) => e.getClientRects()[0]?.left ?? []);
    const words = lefts(".vc-w.now:not(.vc-cut)");
    const tints = words.length ? words : lefts(".vc-w.now");
    return { left: tints.length ? Math.min(...tints) : b.left + v.getLayoutInfo().contentLeft, top: b.top + l.top - v.getScrollTop(), bottom: b.top + l.bottom - v.getScrollTop() };
  }

  accept(): number | null {
    const o = this.over;
    const base = this.text();
    if (!o || base === null) return null;
    const at = places(base);
    const top = o.view.getScrollTop();
    const edits = o.changes.filter((c) => !c.off).map((c) => ({ range: this.range(at, c.from, c.to), text: c.neu, forceMoveMarkers: true }));
    this.drop();
    if (!edits.length) return null;
    this.busy = true;
    this.editor.pushUndoStop();
    this.editor.executeEdits("inline-edit", edits);
    this.editor.pushUndoStop();
    this.busy = false;
    this.editor.setScrollTop(top, this.monaco.editor.ScrollType.Immediate);
    return this.selection().to;
  }

  clear(): void {
    this.drop();
  }

  private drop(): void {
    const o = this.over;
    this.over = null;
    o?.view.dispose();
    o?.model.dispose();
    o?.el.remove();
  }
}
