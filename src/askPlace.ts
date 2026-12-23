// Where a Ctrl+K box stands in a note: in the text itself, under the line it was asked from. So it scrolls with that line, two
// never overlap, and none covers a line: what is below makes room. Asked in a code block, a table or a formula, it stands
// under the whole of it. A box opening, growing or closing never moves what he is writing.
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { glide, hold } from "./keepPlace";

/** The end of the line (or of the whole block) an ask from `pos` stands under. */
export function askAt(state: EditorState, pos: number): number {
  let end = pos;
  for (const side of [-1, 1] as const) for (let n = syntaxTree(state).resolveInner(pos, side); n.parent; n = n.parent) if (/^(?:FencedCode|Table|HTMLBlock|CommentBlock|DisplayMath)$/.test(n.name)) end = Math.max(end, n.to);
  return state.doc.lineAt(end).to;
}

type Place = { id: number; pos: number; host: HTMLElement };
/** A box opens under the line of `pos`; `host` is what it is drawn in. */
export const openAsk = StateEffect.define<Place>({ map: (p, m) => ({ ...p, pos: m.mapPos(p.pos, -1) }) });
export const closeAsk = StateEffect.define<number>();

class Box extends WidgetType {
  constructor(readonly place: Place) {
    super();
  }
  eq(o: Box) {
    return o.place.host === this.place.host;
  }
  get estimatedHeight() {
    return this.place.host.offsetHeight || 80;
  }
  /** The same element for as long as the box is open: scrolled away and back, or moved, it is as he left it. */
  toDOM(view: EditorView) {
    const { host } = this.place, on = host.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    if (on) queueMicrotask(() => host.isConnected && !host.contains(document.activeElement) && on.focus({ preventScroll: true }));
    view.plugin(room)?.watch(host);
    return host;
  }
  ignoreEvent() {
    return true;
  }
}
const field = StateField.define<{ places: Place[]; deco: DecorationSet }>({
  create: () => ({ places: [], deco: Decoration.none }),
  update(v, tr) {
    let { places } = v;
    if (places.length && tr.docChanged) places = places.map((p) => ({ ...p, pos: tr.changes.mapPos(p.pos, -1) }));
    for (const e of tr.effects) {
      if (e.is(openAsk)) places = [...places, e.value];
      else if (e.is(closeAsk)) places = places.filter((p) => p.id !== e.value);
    }
    if (places === v.places && (!places.length || syntaxTree(tr.state) === syntaxTree(tr.startState))) return v;
    // (two on one line: the newest is next to it)
    return { places, deco: Decoration.set(places.map((p) => Decoration.widget({ widget: new Box(p), block: true, side: 9000 - (p.id % 8000) }).range(askAt(tr.state, p.pos))), true) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

/** The box he is in stays in view as it opens and as its answer comes, as long as the line it is about does too. */
const room = ViewPlugin.define((view) => {
  const ro = new ResizeObserver((es) => {
    view.requestMeasure();
    hold(view);
    const p = view.state.field(field).places.find((x) => x.host.contains(document.activeElement));
    if (!p || !es.some((e) => e.target === p.host)) return;
    glide(view, () => {
      if (!p.host.isConnected) return 0;
      const pane = view.scrollDOM.getBoundingClientRect(), box = p.host.getBoundingClientRect();
      return Math.min(box.bottom + 12 - pane.bottom, box.top - pane.top - 60);
    });
  });
  return { watch: (host: HTMLElement) => ro.observe(host), destroy: () => ro.disconnect() };
});
export const askPlaces = (): Extension => [field, room];
