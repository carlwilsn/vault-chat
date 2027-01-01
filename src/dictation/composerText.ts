// Dictation in a text box: a composer (src/plugins/composer/Composer.tsx), the Ctrl+K box, the Notes panel's. A text box can only show its own value, so the box is given
// the draft with the grey words in it (`shown`) while the draft itself never holds them: what is sent is the draft. An
// edit in the box is read back as an edit of the draft (`setShown`).
import { useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";
import { create } from "zustand";
import { onlyPlace, registerPlace, spaced, type Heard, type Place, type Target } from "./target";

/** Where the last sentence is in the draft, and what was put there (he may have edited it since). */
type Last = { from: number; to: number; text: string };
export type Spot = { at: number; grey: string; last: Last | null };

/** The one replaced span between two texts; `caret`: where the cursor is after it (which of two equal letters is new). */
export function change(prev: string, next: string, caret = next.length): { from: number; to: number; insert: string } {
  const tailMax = Math.min(prev.length, next.length, Math.max(0, next.length - caret));
  let b = 0;
  while (b < tailMax && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++;
  let a = 0;
  const headMax = Math.min(prev.length, next.length) - b;
  while (a < headMax && prev[a] === next[a]) a++;
  while (b < Math.min(prev.length, next.length) - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++;
  return { from: a, to: prev.length - b, insert: next.slice(a, next.length - b) };
}

/** An edit of what the box shows (the draft with `grey` at `at`), as an edit of the draft. `dropped`: it cut into the grey. */
export function readBack(draft: string, s: Spot, value: string, caret: number): { draft: string; at: number; dropped: boolean } {
  const shown = draft.slice(0, s.at) + s.grey + draft.slice(s.at);
  const c = change(shown, value, caret);
  const end = s.at + s.grey.length;
  if (c.to <= s.at) return { draft: value.slice(0, value.length - (shown.length - s.at)) + draft.slice(s.at), at: s.at + c.insert.length - (c.to - c.from), dropped: false };
  if (c.from >= end) return { draft: draft.slice(0, s.at) + value.slice(end), at: s.at, dropped: false };
  const head = shown.slice(0, Math.min(c.from, s.at));
  return { draft: head + c.insert + shown.slice(Math.max(c.to, end)), at: head.length, dropped: true };
}

/** `l` after the change `c` of the draft; null when nothing of it is left. */
function moved(l: Last | null, c: { from: number; to: number; insert: string }): Last | null {
  if (!l) return null;
  const by = c.insert.length - (c.to - c.from);
  const from = l.from < c.from ? l.from : l.from >= c.to ? l.from + by : c.from + c.insert.length;
  const to = l.to <= c.from ? l.to : l.to >= c.to ? l.to + by : c.from;
  return to > from ? { ...l, from, to } : null;
}

type DraftStore = { getState(): { input: string }; subscribe(fn: (s: { input: string }, prev: { input: string }) => void): () => void };
type Step = { before: string; after: string; at: number };

const useSpots = create<Record<string, Spot | undefined>>(() => ({}));

type Box = HTMLTextAreaElement | null | undefined;
/** The text boxes on screen, by composer (its chat; "": the chat panel's). */
const shownBoxes = new Map<string, RefObject<HTMLTextAreaElement | null>[]>();
const boxWatchers = new Set<() => void>();
/** The composer's text box on screen now, if any. */
export const boxOf = (key: string): Box => shownBoxes.get(key)?.slice(-1)[0]?.current;
/** Told when a composer comes on screen or leaves it. */
export function watchBoxes(fn: () => void): () => void {
  boxWatchers.add(fn);
  return () => void boxWatchers.delete(fn);
}
const editors = new Set<(key: string, draft: string) => void>();
/** Told of each change he makes himself in a box that takes spoken words: the draft after it. */
export function onEdited(fn: (key: string, draft: string) => void): () => void {
  editors.add(fn);
  return () => void editors.delete(fn);
}

/** Spoken words are being put into a draft right now: the change is not his typing. */
let putting = false;
export const puttingWords = (): boolean => putting;

export type DictatedIn = ReturnType<typeof makeDictatedIn>;
const made = new WeakMap<object, DictatedIn>();
/** Spoken words into one draft, whether its composer is on screen or not: one per draft, so the place, and what can be
 *  undone, outlive the composer. */
export function dictatedIn(key: string, draft: DraftStore, write: (v: string) => void): DictatedIn {
  let d = made.get(draft);
  if (!d) {
    made.set(draft, (d = makeDictatedIn(key, draft, write)));
    d.follow();
  }
  return d;
}

function makeDictatedIn(key: string, draft: DraftStore, setInput: (v: string) => void) {
  const box = () => boxOf(key);
  const get = () => useSpots.getState()[key];
  const set = (s: Spot | undefined) => useSpots.setState({ [key]: s });
  let steps: Step[] = [];
  let on: Heard | null = null;
  /** A change of the draft made here: the place is already moved for it. */
  let mine = false;
  const write = (v: string, typed = false) => {
    mine = true;
    putting = !typed;
    try {
      setInput(v);
    } finally {
      mine = putting = false;
    }
  };
  /** Redraw with the cursor kept: `from`..`to` of what is shown became `size` long. */
  const paint = (from: number, to: number, size: number, run: () => void) => {
    const el = box();
    const move = (p: number) => (p < from || (p === from && to > from) ? p : p >= to ? p + size - (to - from) : from + size);
    const sel = el && ([move(el.selectionStart), move(el.selectionEnd)] as const);
    // Words coming in at the end of a text taller than its box: the end stays in view, unless he scrolled away.
    const follow = el && to >= el.value.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
    flushSync(run);
    if (el && sel) el.setSelectionRange(sel[0], sel[1]);
    if (el && follow) el.scrollTop = el.scrollHeight;
  };
  const target: Target = {
    grey(text) {
      const s = get();
      if (!s) return;
      const d = draft.getState().input;
      const next = text && spaced(text, d.slice(Math.max(0, s.at - 1), s.at), d.slice(s.at, s.at + 1));
      if (next !== s.grey) paint(s.at, s.at + s.grey.length, next.length, () => set({ ...s, grey: next }));
    },
    put(text) {
      const s = get();
      if (!s) return;
      const d = draft.getState().input;
      const said = spaced(text, d.slice(Math.max(0, s.at - 1), s.at), d.slice(s.at, s.at + 1));
      const from = s.at + said.indexOf(text);
      const after = d.slice(0, s.at) + said + d.slice(s.at);
      steps.push({ before: d, after, at: s.at });
      paint(s.at, s.at + s.grey.length, said.length, () => {
        set({ at: from + text.length, grey: "", last: { from, to: from + text.length, text } });
        write(after);
      });
    },
    last() {
      const s = get();
      return s?.last && s.last.to === s.at && draft.getState().input.slice(s.last.from, s.last.to) === s.last.text ? s.last.text : null;
    },
    edited() {
      const l = get()?.last;
      return l && draft.getState().input.slice(l.from, l.to) !== l.text ? l.text : null;
    },
    fixEdited(was, now) {
      const s = get();
      const l = s?.last;
      const d = draft.getState().input;
      const at = l && onlyPlace(l.text, was) >= 0 ? onlyPlace(d.slice(l.from, l.to), was) : -1;
      if (!s || !l || at < 0) return false;
      const from = l.from + at;
      const c = { from, to: from + was.length, insert: now };
      const after = d.slice(0, c.from) + now + d.slice(c.to);
      const place = s.at >= c.to ? s.at + now.length - was.length : s.at;
      steps.push({ before: d, after, at: s.at });
      // What the box shows has the grey words before this place when he moved on from it.
      const shift = c.from >= s.at ? s.grey.length : 0;
      paint(c.from + shift, c.to + shift, now.length, () => {
        set({ ...s, at: place, last: moved(l, c) });
        write(after);
      });
      return true;
    },
    replaceLast(text) {
      const s = get();
      if (!s?.last) return;
      const d = draft.getState().input;
      const { from } = s.last;
      const after = d.slice(0, from) + text + d.slice(s.at);
      steps.push({ before: d, after, at: s.at });
      paint(from, s.at + s.grey.length, text.length, () => {
        set({ at: from + text.length, grey: "", last: { from, to: from + text.length, text } });
        write(after);
      });
    },
    close() {
      on = null;
      const s = get();
      if (s) paint(s.at, s.at + s.grey.length, 0, () => set(undefined));
    },
  };
  return {
    /** `at`: a place in the draft; left out: where his cursor is, or the end when it is in no such box. */
    open(h: Heard, at?: number): Target {
      const el = at === undefined && box() === globalThis.document?.activeElement ? box() : null;
      on = h;
      let pos = at ?? el?.selectionStart ?? draft.getState().input.length;
      if (el && el.selectionEnd > pos) {
        // Words over a selection replace it, as typing does.
        const d = draft.getState().input;
        const after = d.slice(0, pos) + d.slice(el.selectionEnd);
        steps.push({ before: d, after, at: pos });
        paint(pos, el.selectionEnd, 0, () => write(after));
      }
      pos = Math.min(pos, draft.getState().input.length);
      set({ at: pos, grey: "", last: null });
      return target;
    },
    /** The next words go at the end of the text, wherever he typed since (nothing is being heard now). */
    toEnd(): void {
      const s = get();
      const end = draft.getState().input.length;
      if (s && !s.grey && s.at !== end) set({ at: end, grey: "", last: null });
    },
    /** The box's new text (typed, picked from a menu): the draft's edit, and the place moved with it. */
    setShown(value: string): void {
      const s = get();
      if (!s) return write(value, true);
      const d = draft.getState().input;
      if (value !== d.slice(0, s.at) + s.grey + d.slice(s.at)) queueMicrotask(() => editors.forEach((f) => f(key, draft.getState().input)));
      const r = readBack(d, s, value, box()?.selectionStart ?? value.length);
      set({ at: r.at, grey: r.dropped ? "" : s.grey, last: moved(s.last, change(d, r.draft, r.dropped ? r.at : box()?.selectionStart)) });
      if (r.dropped) on?.dropped();
      write(r.draft, true);
    },
    /** Ctrl+Z right after a dictated sentence takes back that sentence. False: not one, the box undoes its own. */
    undo(): boolean {
      const t = steps[steps.length - 1];
      const d = draft.getState().input;
      if (!t || t.after !== d) return false;
      steps.pop();
      const s = get();
      flushSync(() => {
        if (s) set({ ...s, at: t.at, last: null });
        write(t.before);
      });
      const end = t.at + (s?.grey.length ?? 0);
      box()?.setSelectionRange(end, end);
      return true;
    },
    /** The draft changed some other way (sent, set by the agent): the place moves with it. */
    follow: () =>
      draft.subscribe((now, was) => {
        if (now.input === was.input) return;
        if (!now.input) steps = [];
        const s = get();
        if (mine || !s) return;
        const c = change(was.input, now.input);
        // At the end of the text it stays at the end (a chat's kept text put back in an empty box).
        const to = s.at < c.from || (s.at === c.from && s.at < was.input.length) ? s.at : s.at >= c.to ? s.at + c.insert.length - (c.to - c.from) : c.from;
        set({ ...s, at: Math.min(to, now.input.length), last: null });
      }),
  };
}

/** The text of a box that keeps it in its own state, as a draft. */
export function useDraftOf(input: string, setInput: (v: string) => void) {
  const set = useRef(setInput);
  set.current = setInput;
  const [draft] = useMemo(() => {
    let now = input;
    const fns = new Set<(s: { input: string }, prev: { input: string }) => void>();
    const draft = {
      getState: () => ({ input: now }),
      subscribe: (fn: (s: { input: string }, prev: { input: string }) => void) => (fns.add(fn), () => void fns.delete(fn)),
      write: (v: string) => {
        now = v;
        set.current(v);
      },
      /** What it is by now, whoever changed it. */
      is: (v: string) => {
        if (v === now) return;
        const prev = now;
        now = v;
        fns.forEach((f) => f({ input: v }, { input: prev }));
      },
    };
    return [draft];
  }, []);
  useLayoutEffect(() => draft.is(input), [input]);
  return draft;
}

/** The composer's side of it. `box`: its text box. */
export const useDictatedText = (chatId: string | null, draft: DraftStore, setInput: (v: string) => void, input: string, box: RefObject<HTMLTextAreaElement | null>) =>
  useDictatedBox(chatId ?? "", { kind: "composer", where: chatId }, draft, setInput, input, box);

/** The same for any text box. `key`: its own, among all of them. */
export function useDictatedBox(key: string, place: Pick<Place, "kind" | "where">, draft: DraftStore, setInput: (v: string) => void, input: string, box: RefObject<HTMLTextAreaElement | null>) {
  const { kind, where } = place;
  const spot = useSpots((s) => s[key]);
  const at = spot ? Math.min(spot.at, input.length) : 0;
  const grey = spot?.grey ? { from: at, to: at + spot.grey.length } : null;
  const ctl = useMemo(() => dictatedIn(key, draft, setInput), [key, draft]);

  useLayoutEffect(() => {
    shownBoxes.set(key, [...(shownBoxes.get(key) ?? []), box]);
    boxWatchers.forEach((f) => f());
    return () => {
      const rest = (shownBoxes.get(key) ?? []).filter((b) => b !== box);
      if (rest.length) shownBoxes.set(key, rest);
      else shownBoxes.delete(key);
      boxWatchers.forEach((f) => f());
    };
  }, [key, box]);
  useEffect(
    () => registerPlace(() => (box.current && box.current === document.activeElement && !box.current.disabled ? { kind, where, key, open: ctl.open, type: (t) => void document.execCommand("insertText", false, t) } : null)),
    [ctl, key, kind, where],
  );
  return { shown: spot?.grey ? input.slice(0, at) + spot.grey + input.slice(at) : input, grey, setShown: ctl.setShown, undo: ctl.undo };
}
