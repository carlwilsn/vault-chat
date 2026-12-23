// A page, an app, a player or a PDF in a note: it is alive (a game going, a form half filled, a song playing), and a frame starts
// afresh whenever its element leaves the page. The editor takes elements out of the page all the time: a thing moved to the
// side, words edited around it, a line scrolled far away. So the living thing never stands in the text. In the text is its
// seat, an empty box of its size, and the thing lies over that seat, held there by the browser itself (CSS anchors: the same
// layout, never a frame behind). The seat may come and go; the thing waits for the next one.
// In the view it stands in its slot; between the two modes it is moved without being taken out (moveBefore).
import type { EditorView } from "@codemirror/view";
import { hold } from "../keepPlace";

/** What was drawn: its end, and the same thing told another label or size. */
export type Drawn = { end(): void; show?(alt: string, title?: string): void };
type Guest = { key: string; el: HTMLElement; drawn: Drawn; seat: HTMLElement | null; view: EditorView | null; h: number; born: number; left: number };
const guests = new Set<Guest>(), bySeat = new WeakMap<HTMLElement, Guest>();
/** How tall each stood last: its seat takes that room at once. */
const heights = new Map<string, number>();
export const heightOf = (key: string): number | undefined => heights.get(key);
const MOST = 8;
/** Out of the text this long (cut, to be pasted elsewhere), or out of the note (between its two modes), and it ends. */
const CUT = 10_000, GONE = 2_000;

let can: boolean | null = null;
/** An older browser: the thing stands in the text itself, as it did. */
export const canSit = (): boolean => (can ??= typeof CSS !== "undefined" && !!CSS.supports?.("top", "anchor(top)") && "moveBefore" in Element.prototype);

const lot = (): HTMLElement => {
  let e = document.getElementById("ln-lot");
  if (!e) document.body.append((e = Object.assign(document.createElement("div"), { id: "ln-lot" })));
  return e;
};
function into(parent: HTMLElement, el: HTMLElement): void {
  if (el.parentElement === parent) return;
  try {
    (parent as unknown as { moveBefore(n: Node, at: Node | null): void }).moveBefore(el, null);
    for (const m of el.querySelectorAll<HTMLMediaElement>("audio[controls], video[controls]")) (m.controls = false), (m.controls = true); // (it plays on, but Chromium forgets to draw them)
  } catch {
    parent.append(el); // (one of the two is not in the page: it starts again)
  }
}

const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((es) => {
  const views = new Set<EditorView>();
  for (const e of es) for (const g of guests) if (g.el === e.target && fit(g)) views.add(g.view!);
  for (const v of views) v.requestMeasure(), hold(v);
});
/** Its seat is as tall as it is. (Shown large it stands over the app, and its room is kept.) */
function fit(g: Guest): boolean {
  if (!g.seat || !g.view || g.el.querySelector("[data-big]")) return false;
  const now = g.el.offsetHeight, h = performance.now() - g.born < 400 ? Math.max(now, heights.get(g.key) ?? 0) : now;
  if (!h || (h === g.h && g.seat.style.height === `${h}px`)) return false;
  g.h = h;
  if (now > 40) heights.set(g.key, h);
  g.seat.style.height = `${h}px`;
  return true;
}

let names = 0;
function take(key: string, make: (el: HTMLElement) => Drawn): Guest {
  let g = [...guests].find((x) => x.key === key && !x.seat);
  if (!g) {
    const el = document.createElement("span");
    el.className = "ln-guest";
    lot().append(el);
    g = { key, el, seat: null, view: null, h: 0, born: performance.now(), left: 0, drawn: { end() {} } };
    guests.add(g);
    g.drawn = make(el);
    const made = g;
    setTimeout(() => fit(made) && (made.view!.requestMeasure(), hold(made.view!)), 420);
  }
  return g;
}
function rise(g: Guest): void {
  g.seat = null;
  g.left = performance.now();
  const s = g.el.style;
  s.width = `${g.el.offsetWidth || 600}px`;
  s.top = s.left = "";
  s.removeProperty("position-anchor");
  g.el.dataset.away = "";
}

/** In the editor: `seat` (in the text, or about to be) is where this thing stands now. */
export function sit(view: EditorView, seat: HTMLElement, key: string, room: number, make: (el: HTMLElement) => Drawn, told?: (d: Drawn) => void): void {
  seat.style.height = `${heights.get(key) ?? room}px`;
  // After the editor is done: the seat it had, if it is being replaced, is empty by then.
  queueMicrotask(() => {
    if (seat.dataset.left !== undefined) return;
    const g = take(key, make), name = (seat.style.getPropertyValue("anchor-name") || `--ln-seat-${++names}`);
    seat.style.setProperty("anchor-name", name);
    bySeat.set(seat, g);
    g.seat = seat;
    g.view = view;
    into(view.scrollDOM, g.el);
    delete g.el.dataset.away;
    const s = g.el.style;
    s.setProperty("position-anchor", name);
    s.top = "anchor(top)";
    s.left = "anchor(left)";
    s.width = "anchor-size(width)";
    told?.(g.drawn);
    sizes?.observe(g.el);
    if (fit(g)) view.requestMeasure();
  });
}
/** The seat is out of the text. */
export function stand(seat: HTMLElement): void {
  seat.dataset.left = "";
  const g = bySeat.get(seat);
  if (g?.seat === seat) rise(g), later(CUT);
}
export const guestOf = (seat: HTMLElement): Drawn | undefined => bySeat.get(seat)?.drawn;
export const seatOf = (el: HTMLElement): HTMLElement => [...guests].find((g) => g.el === el)?.seat ?? el;

/** The editor is about to leave the page: what lives in it waits for the note's other mode. */
export function leave(view: EditorView): void {
  for (const g of guests) if (g.view === view) rise(g), (g.view = null), into(lot(), g.el);
  later(GONE);
}
/** In the view: it stands in `slot` itself. Returns the way out, to be called while the slot is still in the page. */
export function lodge(slot: HTMLElement, key: string, make: (el: HTMLElement) => Drawn, told?: (d: Drawn) => void): () => void {
  const g = take(key, make);
  g.seat = slot;
  g.view = null;
  const s = g.el.style;
  s.width = s.top = s.left = "";
  s.removeProperty("position-anchor");
  delete g.el.dataset.away;
  g.el.dataset.lodged = "";
  into(slot, g.el);
  told?.(g.drawn);
  return () => {
    if (g.seat !== slot) return;
    if (g.el.offsetHeight > 40) heights.set(key, g.el.offsetHeight);
    rise(g);
    delete g.el.dataset.lodged;
    into(lot(), g.el);
    later(GONE);
  };
}

const later = (ms: number) => void setTimeout(sweep, ms + 50);
function sweep(): void {
  const now = performance.now(), away = [...guests].filter((g) => !g.seat).sort((a, b) => b.left - a.left);
  away.forEach((g, i) => {
    const age = now - g.left;
    if (i < MOST && (g.view ? age < CUT || written(g) : age < GONE)) return;
    guests.delete(g);
    sizes?.unobserve(g.el);
    g.drawn.end();
    queueMicrotask(() => queueMicrotask(() => g.el.remove()));
  });
}
/** Still in the note's words (scrolled away, or its line is being edited). */
function written(g: Guest): boolean {
  const name = g.key.split(/[\\/]/).pop()!, text = g.view!.state.doc.toString();
  return text.includes(name) || text.includes(encodeURI(name)) || text.includes(encodeURIComponent(name));
}

/** A page beside the note, live (InlineHtmlFrame's NotePageEmbed). */
export const pageKey = (path: string): string => `page|${path}`;
export const pageGuest = (path: string, alt?: string, sizeHint?: string) => (el: HTMLElement): Drawn => {
  let root: { unmount(): void; show(path: string, alt?: string, sizeHint?: string): void } | null = null, gone = false, now = [alt, sizeHint];
  // Loaded when drawn: the headless tests of the editor never pull in React and the app.
  void import("../InlineHtmlFrame").then(({ mountNotePage }) => {
    if (!gone) root = mountNotePage(el, path, ...(now as [string?, string?]));
  });
  return {
    show: (alt, size) => ((now = [alt, size]), root?.show(path, alt, size)),
    // (not inside the editor's own update: React warns on an unmount during a render it did not start)
    end: () => ((gone = true), queueMicrotask(() => root?.unmount())),
  };
};
