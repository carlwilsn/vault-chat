// The live editor's part for a `.vc` note (src/LiveEditor.tsx takes it as extra extensions; a plain .md gets none of it):
// a result under each ```python block, Shift+Enter in one to run it, and the note's embeds. The words are never
// touched: results stand beside the text as widgets, so typing, undo, copy and the saved bytes are the plain editor's.
import { EditorState, Prec, StateField, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import { embedFacet } from "../livePreview";
import { pythonBlocks, type Block } from "./blocks";
import { embedHeight, embedKind, mountEmbed } from "./embeds";
import { mountResult, resultHeight, type ResultView } from "./resultView";
import { holdSession, sessionOf, type VcSession } from "./session";

const views = new WeakMap<HTMLElement, ResultView>();

class ResultWidget extends WidgetType {
  constructor(readonly file: string, readonly n: number) {
    super();
  }
  // The nth result: it stays the same element while he types anywhere, and follows its block (session.rows) by itself.
  eq(o: ResultWidget) {
    return o.file === this.file && o.n === this.n;
  }
  get estimatedHeight() {
    return resultHeight(sessionOf(this.file)?.rows[this.n]?.result ?? null);
  }
  toDOM(view: EditorView) {
    const host = document.createElement("div");
    host.className = "cm-vc-result";
    const s = sessionOf(this.file);
    if (s) views.set(host, mountResult(host, s, () => this.n, () => view.requestMeasure()));
    return host;
  }
  destroy(dom: HTMLElement) {
    views.get(dom)?.destroy();
    views.delete(dom);
  }
  // Its button, scrolling and selecting text in an output are its own; the editor's cursor stays put.
  ignoreEvent() {
    return true;
  }
}

const ends = new WeakMap<HTMLElement, () => void>();
class EmbedWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string, readonly title: string | undefined, readonly file: string) {
    super();
  }
  eq(o: EmbedWidget) {
    return o.src === this.src && o.alt === this.alt && o.title === this.title && o.file === this.file;
  }
  get estimatedHeight() {
    return embedHeight(embedKind(this.src), this.title);
  }
  toDOM(view: EditorView) {
    const host = document.createElement("span");
    ends.set(host, mountEmbed(host, this, () => view.requestMeasure()));
    return host;
  }
  destroy(dom: HTMLElement) {
    ends.get(dom)?.();
    ends.delete(dom);
  }
  // An image is the editor's (a click puts the cursor there); a player, a PDF or a page takes its own input.
  ignoreEvent() {
    return embedKind(this.src) !== "image";
  }
}

type Val = { blocks: Block[]; deco: DecorationSet };
function vcField(file: string) {
  const build = (state: EditorState): Val => {
    const blocks = pythonBlocks(state.doc.toString());
    const at: Range<Decoration>[] = blocks.map((b, n) => Decoration.widget({ widget: new ResultWidget(file, n), block: true, side: 1 }).range(b.to));
    return { blocks, deco: Decoration.set(at) };
  };
  return StateField.define<Val>({
    create: build,
    update(v, tr) {
      if (!tr.docChanged) return v;
      // Typing in the words (no fence near, outside every block) only moves the blocks: nothing is parsed again.
      let plain = true;
      const old = tr.startState.doc;
      tr.changes.iterChanges((from, to, _a, _b, ins) => {
        if (!plain) return;
        if (v.blocks.some((b) => from <= b.to && to >= b.from) || ins.length > 2000) return void (plain = false);
        const l = old.lineAt(from), text = tr.state.doc.lineAt(tr.changes.mapPos(from, -1)).text;
        if (to > l.to || ins.lines > 1 || /[`~]/.test(l.text) || /[`~]/.test(text)) plain = false;
      });
      if (!plain) return build(tr.state);
      const m = (p: number) => tr.changes.mapPos(p, 1);
      return { blocks: v.blocks.map((b) => ({ ...b, from: m(b.from), to: m(b.to), codeFrom: m(b.codeFrom), codeTo: m(b.codeTo) })), deco: v.deco.map(tr.changes) };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  });
}

/** Everything a `.vc` note adds to the editor. `file`: its words' path (…/Name.vc/note.md). */
export function vcEditor(file: string): Extension {
  const field = vcField(file);
  const here = (view: EditorView): number => {
    const p = view.state.selection.main.head;
    return view.state.field(field).blocks.findIndex((b) => p >= b.from && p <= b.to);
  };
  const step = (view: EditorView, down: boolean): boolean => {
    const { state } = view, m = state.selection.main;
    if (!m.empty || here(view) >= 0) return false;
    const line = state.doc.lineAt(m.head), next = line.number + (down ? 1 : -1);
    if (next < 1 || next > state.doc.lines) return false;
    const edge = state.doc.line(next), b = state.field(field).blocks.find((x) => (down ? x.from === edge.from : x.to === edge.to));
    if (!b) return false;
    const at = view.moveVertically(m, down).head;
    if (at >= line.from && at <= line.to && at !== m.head) return false; // more rows of this wrapped line first
    const to = down ? b.codeFrom : state.doc.lineAt(b.codeTo).from;
    view.dispatch({ selection: { anchor: to }, scrollIntoView: true, userEvent: "select" });
    return true;
  };
  let session: VcSession | null = null;
  return [
    // The session is held before the first widget asks for it.
    ViewPlugin.define((view) => {
      const h = holdSession(file);
      session = h.session;
      const sync = (s: EditorState) => session!.setCodes(s.field(field).blocks.map((b) => b.code));
      sync(view.state);
      let was = view.state.field(field).blocks;
      return {
        update(u) {
          const now = u.state.field(field).blocks;
          if (now === was) return;
          was = now;
          if (u.docChanged) sync(u.state);
        },
        destroy: () => h.release(),
      };
    }),
    field,
    embedFacet.of((src, alt, title) => (embedKind(src) === "web" ? null : new EmbedWidget(src, alt, title, file))),
    Prec.high(
      keymap.of([
        {
          key: "Shift-Enter",
          run: (view) => {
            const i = here(view);
            if (i < 0) return false; // in the words it is what it is in any note
            void session?.run([i]);
            return true;
          },
        },
        // The arrows walk into a rendered code block (in a plain note they step over it: only a click gets in).
        { key: "ArrowDown", run: (view) => step(view, true) },
        { key: "ArrowUp", run: (view) => step(view, false) },
        { key: "Mod-Shift-Enter", run: (view) => (view.state.field(field).blocks.length ? (void session?.run("all"), true) : false) },
      ]),
    ),
  ];
}
