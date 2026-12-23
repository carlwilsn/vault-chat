// What someone else does to a note he is writing in (an agent's edit, a run's result) never moves the line he is on. The
// editor by itself holds only the top of the window still; this holds his caret's line, or the block whose Run he pressed.
import { Annotation, MapMode, type ChangeSet } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/** Marks a change that came from outside this editor (the file changed underneath it), not from his keys. */
export const ExternalSet = Annotation.define<boolean>();

/** Where he looks when it is not his caret: a place that follows the text, until he types or moves the caret. */
const looking = new WeakMap<EditorView, () => number | null>();
export const lookAt = (view: EditorView, at: () => number | null) => void looking.set(view, at);
const place = (view: EditorView) => looking.get(view)?.() ?? view.state.selection.main.head;
/** What he writes in, inside the editor: a Ctrl+K box (it stands in the text, src/askPlace.ts), else the text at his caret. */
export function writing(view: EditorView): Node | null {
  const on = document.activeElement;
  if (on && on !== view.contentDOM && view.contentDOM.contains(on)) return on.closest(".cm-ask-place") ?? on;
  const n = getSelection()?.focusNode;
  return n && view.contentDOM.contains(n) ? n : null;
}
/** Its top on the screen as the page is now, nothing measured again. */
function drawnTop(view: EditorView): number | null {
  const n = writing(view);
  if (!n) return null;
  if (n instanceof HTMLElement && n !== view.contentDOM && !n.classList.contains("cm-line")) return n.getBoundingClientRect().top;
  const r = document.createRange(), sel = getSelection()!;
  r.setStart(n, n === sel.focusNode ? sel.focusOffset : 0);
  const q = r.getClientRects()[0] ?? (n instanceof HTMLElement ? n : n.parentElement!).getBoundingClientRect();
  return q.top;
}
const inView = (view: EditorView, y: number | null | undefined) => {
  const box = view.scrollDOM.getBoundingClientRect();
  return y !== undefined && y !== null && y >= box.top - 1 && y < box.bottom ? y : null; // (off screen: the top of the window stays, as ever)
};
const topOf = (view: EditorView) => {
  const n = writing(view);
  const at = view.coordsAtPos(Math.min(place(view), view.state.doc.length))?.top;
  return n instanceof HTMLElement && n.classList.contains("cm-ask-place") ? n.getBoundingClientRect().top : at;
};
/** Where what he writes in stood when last seen, and the scroll then. Whatever grows above it later (a page or a picture
 *  loading, an answer, a chart), it goes back there before that is painted: only his own keys and scrolling move it. */
const known = new WeakMap<EditorView, { y: number; scroll: number }>();
function see(view: EditorView): void {
  const y = inView(view, drawnTop(view));
  if (y === null) known.delete(view);
  else known.set(view, { y, scroll: view.scrollDOM.scrollTop });
}
/** Measure now (the editor's own scroll correction included), then put what he writes in back to `was`. */
function back(view: EditorView, was: number, top: () => number | null | undefined): void {
  view.requestMeasure();
  view.coordsAtPos(view.viewport.from);
  const now = top();
  if (now !== undefined && now !== null && Math.abs(now - was) > 0.5) view.scrollDOM.scrollTop += now - was;
  known.delete(view); // (seen anew below)
  see(view);
}

/** Run `change` (it changes the text or what is drawn) with his line kept where it is on the screen. */
export function keepPlace(view: EditorView, change: () => void): void {
  const was = inView(view, topOf(view));
  change();
  if (was !== null) back(view, was, () => topOf(view));
}
/** The same for a change that may take his own line away: then the nearest line in sight that is still there afterwards keeps
 *  its place, and his cursor goes to that side of what is new. `dispatch` gets which side: before (-1) or after (1). */
export function keepNearest(view: EditorView, set: ChangeSet, dispatch: (side: -1 | 1) => void): void {
  const { doc, selection } = view.state, { head } = selection.main, own = doc.lineAt(head), empty = !own.length;
  const stays = (from: number, to: number) => set.mapPos(from, 1, MapMode.TrackDel) !== null && !set.touchesRange(from, to);
  if (empty ? set.mapPos(head, 1, MapMode.TrackDel) !== null : stays(own.from, own.to)) return keepPlace(view, () => dispatch(empty ? 1 : -1));
  const y = view.coordsAtPos(head)?.top ?? 0;
  let best: { pos: number; far: number } | null = null;
  for (const { from, to } of view.visibleRanges)
    for (let l = doc.lineAt(from); ; l = doc.line(l.number + 1)) {
      const top = l.text.trim() && stays(l.from, l.to) ? inView(view, view.coordsAtPos(l.from)?.top) : null;
      if (top !== null && (!best || Math.abs(top - y) < best.far)) best = { pos: l.from, far: Math.abs(top - y) };
      if (l.to >= to || l.number === doc.lines) break;
    }
  const side = best && best.pos > head ? 1 : -1;
  if (!best) return keepPlace(view, () => dispatch(side));
  let at = best.pos;
  const was = view.coordsAtPos(at)!.top, top = () => view.coordsAtPos(at)?.top;
  dispatch(side);
  at = set.mapPos(at, 1);
  back(view, was, top);
}
/** Scroll by what `by` says is missing, softly; asked again at each frame (more may come meanwhile). He scrolls: it stops. */
const gliding = new WeakMap<EditorView, { by: () => number }>();
export function glide(view: EditorView, by: () => number, moved: () => void = () => {}): void {
  const had = gliding.get(view);
  if (had) return void (had.by = by);
  const me = { by }, at = view.scrollDOM, still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  gliding.set(view, me);
  let last = 0, left = 160, top = 0;
  const step = (now: number) => {
    const dt = last ? now - last : 16, d = last && Math.abs(at.scrollTop - top) > 2 ? 0 : me.by(); // (he scrolled: it ends)
    last = now;
    if (d <= 1) return void gliding.delete(view);
    at.scrollTop += still || dt >= left ? d : Math.max(1, d * (1 - ((left - dt) / left) ** 2));
    left -= dt;
    top = at.scrollTop;
    didScroll(view);
    moved();
    if (left > 0 && !still) requestAnimationFrame(step);
    else gliding.delete(view);
  };
  requestAnimationFrame(step);
}

/** Moving the cursor keeps a few lines in sight past it, above and below. A click takes it where he clicked, near the edge
 *  too: the page does not move for that, and typing there keeps the distance it had. */
const LINES = 72;
const edge = new WeakMap<EditorView, { top: number; bottom: number }>();
const marginOf = (view: EditorView) => {
  const most = Math.min(LINES, view.scrollDOM.clientHeight / 5), e = edge.get(view);
  return { top: Math.min(most, e?.top ?? most), bottom: Math.min(most, e?.bottom ?? most) };
};
const margin = EditorView.scrollMargins.of(marginOf);
/** His own key took the cursor past that margin: the editor is about to scroll, and where that ends is his place. */
const scrolling = new WeakSet<EditorView>();
function goes(view: EditorView): void {
  const box = view.scrollDOM.getBoundingClientRect(), y = drawnTop(view), m = marginOf(view);
  if (y === null || (y >= box.top + m.top + 4 && y + 24 <= box.bottom - m.bottom - 4)) return;
  scrolling.add(view);
  requestAnimationFrame(() => setTimeout(() => scrolling.delete(view) && see(view)));
}
/** Something in the page has another height now (called before it is painted): what he writes in goes back to its place. */
export function hold(view: EditorView): void {
  // (his scrolling has been told by now, `scrolled`: a scroll since is the editor's own correction, and only what he sees counts)
  const k = known.get(view), now = k && writing(view) ? drawnTop(view) : null;
  if (!k || now === null) return;
  // (the block whose Run he pressed counts for more than his cursor, as long as he looks at it)
  if (!looking.has(view) && !scrolling.has(view) && Math.abs(now - k.y) > 0.5) back(view, k.y, () => drawnTop(view));
  else see(view);
}
/** The page scrolled: his place goes with it by just that much. More, and something grew in the same moment: not his doing. */
function didScroll(view: EditorView): void {
  const k = known.get(view), now = k && writing(view) ? drawnTop(view) : null;
  if (!k || now === null || scrolling.has(view) || Math.abs(now - k.y) < 1) return see(view);
  const scroll = view.scrollDOM.scrollTop, y = k.y - (scroll - k.scroll);
  if (Math.abs(now - y) < 1 || inView(view, y) === null) return see(view);
  known.set(view, { y, scroll });
  hold(view);
}
const keeper = ViewPlugin.define((view) => {
  let head = view.state.selection.main.head;
  const scrolled = () => didScroll(view);
  const grew = () => hold(view);
  const ro = new ResizeObserver(grew);
  ro.observe(view.contentDOM);
  view.scrollDOM.addEventListener("scroll", scrolled, { passive: true });
  view.contentDOM.addEventListener("focusin", scrolled);
  return {
    update(u: ViewUpdate) {
      if (u.transactions.some((t) => (t.docChanged || t.selection) && !t.annotation(ExternalSet))) looking.delete(view);
      if (!u.selectionSet && !u.docChanged) return;
      const click = u.transactions.some((t) => t.isUserEvent("select.pointer")), k = known.get(view);
      // Something grew just before this key and is not painted yet (here the page is still as it was before the key).
      const now = k && !click && head === u.startState.selection.main.head && !u.transactions.some((t) => t.annotation(ExternalSet)) && writing(view) ? drawnTop(view) : null;
      const late = now === null || Math.abs(now - k!.y) < 1 ? 0 : now - k!.y + view.scrollDOM.scrollTop - k!.scroll;
      head = u.state.selection.main.head;
      known.delete(view);
      queueMicrotask(() => {
        see(view);
        const k = known.get(view);
        if (k && Math.abs(late) > 30) (known.set(view, { ...k, y: k.y - late }), grew());
        else if (u.transactions.some((t) => t.scrollIntoView)) goes(view);
      });
      if (click)
        view.requestMeasure({
          key: known,
          read: (v) => ({ at: v.coordsAtPos(v.state.selection.main.head), box: v.scrollDOM.getBoundingClientRect() }),
          write: ({ at, box }, v) => at && edge.set(v, { top: Math.max(0, at.top - box.top - 5), bottom: Math.max(0, box.bottom - at.bottom - 5) }), // (the editor adds 5 of its own)
        });
      // Gone to another line by the keys: from here on the few lines are kept.
      if (!click && edge.has(view) && !u.transactions.some((t) => t.annotation(ExternalSet)) && u.state.doc.lineAt(u.state.selection.main.head).from !== u.changes.mapPos(u.startState.doc.lineAt(u.startState.selection.main.head).from)) edge.delete(view);
    },
    destroy: () => (ro.disconnect(), view.scrollDOM.removeEventListener("scroll", scrolled), view.contentDOM.removeEventListener("focusin", scrolled)),
  };
});
export const placeKeeper = [keeper, margin];
