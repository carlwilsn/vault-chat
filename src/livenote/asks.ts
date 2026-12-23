// Asks sent from a note while its people go on (Ctrl+K, a few words, Ctrl+Enter). Each stands as one quiet line where it was
// asked until its answer lands. The answer was written against the note as it was then: every change since is kept, so its
// edit lands on the same words wherever they are now, and is asked again if somebody changed those very words. The cursor,
// the line it is on and the typing never move for it. One Ctrl+Z takes one answer back.
import { isolateHistory } from "@codemirror/commands";
import { ChangeSet, EditorSelection, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import { boxGet, boxLinkFor, boxPost } from "../boxChat";
import { useStore } from "../store";
import { currentFileField } from "../livePreview";
import { pythonBlocks } from "./blocks";
import { sessionOf } from "./session";

type Ask = { key: number; prompt: string; pos: number; since: ChangeSet; say: string; at: number; failed?: string; /** Another answer rewrote most of the page since. */ old?: boolean };
type Edit = { newText: string; from?: number; to?: number; removed?: string };
type Done = { prompt: string; removed: string; inserted: string };

const put = StateEffect.define<Ask>();
const say = StateEffect.define<{ key: number; say?: string; failed?: string }>();
const drop = StateEffect.define<number>();
const did = StateEffect.define<Done & { most: boolean }>();

class Line extends WidgetType {
  constructor(readonly a: { key: number; prompt: string; say: string; failed?: string; at: number }) { super(); }
  eq(o: Line) { return o.a.key === this.a.key && o.a.say === this.a.say && o.a.failed === this.a.failed; }
  toDOM(view: EditorView) {
    const e = document.createElement("div"), { a } = this;
    e.className = "ln-ask";
    e.dataset.state = a.failed ? "failed" : "working";
    const p = document.createElement("span"), s = document.createElement("span"), x = document.createElement("button");
    p.textContent = a.prompt;
    s.className = "ln-ask-say";
    s.textContent = a.failed ? `did not work: ${a.failed}` : a.say;
    x.type = "button";
    x.textContent = "×";
    x.title = a.failed ? "Take this line away" : "Stop this ask";
    x.dataset.offer = "app/ask.close";
    x.onmousedown = (ev) => ev.preventDefault();
    // data-offer="app/ask.close"
    x.onclick = () => { stops.get(a.key)?.(); view.dispatch({ effects: drop.of(a.key) }); };
    e.append(p, s);
    if (a.failed) { // his question stands here until he sends it again or takes it away
      const again = document.createElement("button");
      again.type = "button";
      again.textContent = "Ask again";
      again.onmousedown = (ev) => ev.preventDefault();
      // data-offer="app/ask.submit"
      again.onclick = () => {
        const now = view.state.field(field).asks.find((o) => o.key === a.key);
        view.dispatch({ effects: drop.of(a.key) });
        if (now) sendAsk(view, now.prompt, { from: now.pos, to: now.pos });
      };
      e.append(again);
    }
    e.append(x);
    return e;
  }
  ignoreEvent() { return true; }
}
type Val = { asks: Ask[]; done: Done[]; deco: DecorationSet };
const field = StateField.define<Val>({
  create: () => ({ asks: [], done: [], deco: Decoration.none }),
  update(v, tr) {
    let { asks, done } = v;
    if (tr.docChanged && asks.length) asks = asks.map((a) => ({ ...a, pos: tr.changes.mapPos(a.pos, -1), since: a.since.compose(tr.changes) }));
    for (const e of tr.effects) {
      if (e.is(put)) asks = [...asks.filter((a) => a.key !== e.value.key), e.value];
      else if (e.is(say)) asks = asks.map((a) => (a.key === e.value.key ? { ...a, say: e.value.say ?? a.say, failed: e.value.failed } : a));
      else if (e.is(drop)) asks = asks.filter((a) => a.key !== e.value);
      else if (e.is(did)) {
        done = [...done, { prompt: e.value.prompt, removed: e.value.removed, inserted: e.value.inserted }].slice(-6);
        if (e.value.most) asks = asks.map((a) => ({ ...a, old: true }));
      }
    }
    if (asks === v.asks && done === v.done) return v;
    return { asks, done, deco: asks.length ? Decoration.set(asks.map((a) => Decoration.widget({ widget: new Line(a), block: true, side: 2 }).range(tr.newDoc.lineAt(a.pos).to)), true) : Decoration.none };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});
const stops = new Map<number, () => void>();

/** While answers land and their charts load, the line he types on stays where it is on the screen. */
const still = ViewPlugin.define((view) => {
  let till = 0, want: number | null = null, head = -1, raf = 0;
  const y = () => (view.hasFocus ? view.coordsAtPos(view.state.selection.main.head)?.top ?? null : null);
  const seen = (t: number | null) => { const r = view.scrollDOM.getBoundingClientRect(); return t !== null && t >= r.top && t <= r.bottom ? t : null; };
  const tick = () => {
    raf = 0;
    if (Date.now() > till) return void (want = null);
    const now = y(), at = view.state.selection.main.head;
    if (want === null || now === null || head !== at) want = seen(now);
    else if (Math.abs(now - want) >= 1) view.scrollDOM.scrollTop += now - want;
    head = at;
    raf = requestAnimationFrame(tick);
  };
  const his = () => void (want = null);
  view.scrollDOM.addEventListener("wheel", his, { passive: true });
  return {
    hold() { want = seen(y()); head = view.state.selection.main.head; till = Date.now() + 8000; raf ||= requestAnimationFrame(tick); },
    update(u: import("@codemirror/view").ViewUpdate) { if (u.transactions.some((t) => t.isUserEvent("input.type") || t.isUserEvent("delete") || t.isUserEvent("select"))) want = null; else if (u.docChanged) head = u.state.selection.main.head; },
    destroy() { cancelAnimationFrame(raf); view.scrollDOM.removeEventListener("wheel", his); },
  };
});

/** Only the lines that really differ: a rewrite of the whole page leaves the cursor and the other asks where they are. */
function small(from: number, was: string, now: string): { from: number; to: number; insert: string }[] {
  const a = was.split(/(?<=\n)/), b = now.split(/(?<=\n)/), w = b.length + 1;
  if (a.length * b.length > 400_000) return [{ from, to: from + was.length, insert: now }];
  const L = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i * w + j] = a[i] === b[j] ? L[(i + 1) * w + j + 1]! + 1 : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
  const out: { from: number; to: number; insert: string }[] = [];
  let p = from, cut = from, ins = "";
  const flush = () => { if (cut < p || ins) out.push({ from: cut, to: p, insert: ins }); ins = ""; };
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    if (i < a.length && j < b.length && a[i] === b[j]) { flush(); p += a[i++]!.length; j++; cut = p; }
    else if (j < b.length && (i === a.length || L[i * w + j + 1]! >= L[(i + 1) * w + j]!)) ins += b[j++];
    else p += a[i++]!.length;
  }
  flush();
  return out;
}

/** Put the edit where its words are now. False: somebody changed them meanwhile. */
function land(view: EditorView, key: number, e: Edit): boolean {
  const a = view.state.field(field).asks.find((x) => x.key === key);
  if (!a) return true;
  const { state } = view, { doc } = state, f0 = e.from ?? 0, t0 = e.to ?? f0, head = state.selection.main.head;
  let changes: { from: number; to: number; insert: string }[], inserted = e.newText;
  if (f0 === t0) {
    // New lines: after the line they follow, on lines of their own with air around them.
    let p = a.since.mapPos(f0, -1);
    const l = doc.lineAt(p);
    if (p !== l.from || p === doc.length) p = p === l.from && !l.length ? p : l.to;
    const before = doc.sliceString(Math.max(0, p - 2), p), after = doc.sliceString(p, p + 2), body = e.newText.replace(/^\n+|\s+$/g, "");
    const list = /^\s*(?:(?:[-*+]|\d+[.)])\s|\|)/, up = p ? doc.lineAt(p === l.from && p ? p - 1 : p).text : "";
    const tight = list.test(body) && list.test(up);
    const lead = p === 0 ? "" : tight ? (before.endsWith("\n") ? "" : "\n") : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    const here = p === head && !doc.lineAt(head).length;
    const tail = after === "" ? (here ? "\n\n" : "\n") : after.startsWith("\n\n") || (tight && after.startsWith("\n")) ? "" : after.startsWith("\n") ? (doc.lineAt(p).length ? "\n" : "\n") : "\n\n";
    changes = [{ from: p, to: p, insert: (inserted = lead + body + tail) }];
  } else {
    if (a.since.touchesRange(f0, t0)) return false;
    const from = a.since.mapPos(f0, 1), to = a.since.mapPos(t0, -1);
    changes = small(from, doc.sliceString(from, to), e.newText);
  }
  const set = state.changes(changes), had = new Set(pythonBlocks(doc.toString()).map((b) => b.code));
  // Most of the page is new ("pull it together"): it is read from its top. Else his line stays where it is.
  const out = changes.reduce((n, c) => n + c.to - c.from, 0), most = f0 !== t0 && changes.reduce((n, c) => n + c.insert.length, out) > doc.length * 0.5; // (a page made over, not one that got its first answers)
  const anew = doc.length > 1500 && out > doc.length * 0.5;
  if (!anew) view.plugin(still)?.hold();
  const sel = state.selection.main, empty = !doc.lineAt(head).length;
  view.dispatch({
    changes: set,
    // On an empty line where the answer goes, he is about to write what comes next: his line stays under it.
    selection: EditorSelection.single(set.mapPos(sel.anchor, empty ? 1 : -1), set.mapPos(sel.head, empty ? 1 : -1)),
    effects: [drop.of(key), did.of({ prompt: a.prompt, removed: (e.removed ?? "").slice(0, 4000), inserted: inserted.trim().slice(0, 4000), most })],
    annotations: isolateHistory.of("full"),
    userEvent: "ask", // (not "input": the guards on typing would drop an answer that moves a code block)
  });
  if (view.state.field(field).asks.some((x) => x.key === key)) throw new Error("the editor did not take the answer");
  if (anew) requestAnimationFrame(() => (view.scrollDOM.scrollTop = 0));
  // The code it brought runs: he asked for its answer.
  const file = view.state.field(currentFileField, false) ?? "", runs = pythonBlocks(view.state.doc.toString()).flatMap((b, i) => (had.has(b.code) ? [] : [i]));
  if (runs.length) setTimeout(() => { if (!anew) view.plugin(still)?.hold(); void sessionOf(file)?.run(runs, true); }, 60);
  return true;
}

/** The first ask of a page that asks something: what the question itself stands on is looked at once, beside it. */
const PREMISE = "Look at the question at the top, not at my other asks. What does it take for granted that could settle it by itself: a rule, a date, who is allowed, whether an option exists at all? Pick the one most likely to, and look it up at its source. If it could change the answer, put one or two lines right under the title that start with **Check first:**, with the link and what we should find out about ourselves. If nothing like that turns up, put nothing in.";
const looked = new WeakSet<object>();
function premise(view: EditorView): void {
  const { doc } = view.state, first = /^(?:<!--[\s\S]*?-->\s*)?#\s+.*\?[ \t]*$/m.exec(doc.toString());
  if (looked.has(view) || !first || doc.length > 2500 || /check first/i.test(doc.toString())) return;
  looked.add(view);
  const at = first.index + first[0].length;
  sendAsk(view, PREMISE, { from: at, to: at }, "what does the question itself stand on?");
}

let keys = 0;
/** Send an ask from here and go on. */
export function sendAsk(view: EditorView, prompt: string, at: { from: number; to: number } = view.state.selection.main, name = prompt): void {
  if (name === prompt) queueMicrotask(() => premise(view));
  const key = ++keys, vault = (useStore.getState().vaultPath ?? "").replace(/\\/g, "/"), file = (view.state.field(currentFileField, false) ?? "").replace(/\\/g, "/");
  const note = file.replace(`${vault}/`, ""), t0 = Date.now();
  const go = async (tries: number, sent = ""): Promise<void> => {
    const { doc } = view.state, { asks, done } = view.state.field(field), mine = asks.find((a) => a.key === key);
    const pos = mine?.pos ?? at.to, from = mine ? pos : at.from;
    const open = asks.filter((a) => a.key !== key && !a.failed).map((a) => a.prompt);
    view.dispatch({ effects: put.of({ key, prompt: name, pos, since: ChangeSet.empty(doc.length), say: "sent", at: t0 }) });
    const link = await boxLinkFor(useStore.getState().vaultPath);
    const fail = (why: string) => void (view.dom.isConnected && view.dispatch({ effects: name === prompt ? say.of({ key, failed: why }) : drop.of(key) })); // (a question he did not ask himself goes quietly)
    if (!link) return fail("this app is not connected to the box");
    const r = await boxPost(link, "/api/v1/python/ask", { note, prompt, doc: { text: doc.toString(), from, to: pos }, open, done, ...(tries ? { again: sent ? `The page was rewritten while you worked: this is the note now. You had sent: ${JSON.stringify(sent.slice(0, 4000))}. Put in only what the page still lacks of it, where it belongs now; if it lacks nothing, put nothing in. Do not look things up again.` : "The words you were changing were changed by somebody while you worked: this is the note now. Do it again on this." } : {}) });
    if (!r.ok || !r.data) return fail(r.error ?? "the box did not answer");
    let s = r.data as { id: string; v: number; say: string; done: boolean; error: string | null; edit: Edit | null; none?: boolean };
    stops.set(key, () => void boxPost(link, "/api/v1/python/ask", { note, stop: s.id }));
    while (!s.done) {
      s = (await boxGet(link, `/api/v1/python/asked?note=${encodeURIComponent(note)}&id=${s.id}&after=${s.v}`, 35_000)) as typeof s;
      if (!view.dom.isConnected || !view.state.field(field).asks.some((a) => a.key === key)) return;
      if (!s.done && s.say) view.dispatch({ effects: say.of({ key, say: s.say }) });
    }
    stops.delete(key);
    if (s.none) return view.dispatch({ effects: drop.of(key) });
    if (s.error || !s.edit) return fail(s.error ?? "nothing came back");
    if (!sent && tries < 2 && view.state.field(field).asks.find((a) => a.key === key)?.old) return go(tries + 1, s.edit.newText || "(lines taken out)"); // written for a page that is gone: once more, on this one
    if (!land(view, key, s.edit)) return tries < 2 ? go(tries + 1) : fail("the same words kept changing");
  };
  // Sent from low on the screen: its line goes up to the middle, once, so there is room to see the answer under it.
  view.contentDOM.parentElement!.classList.add("ln-asked");
  const y = view.coordsAtPos(at.to)?.top, box = view.scrollDOM.getBoundingClientRect();
  if (y !== undefined && y > box.top + box.height * 0.6) view.scrollDOM.scrollTop += y - box.top - box.height * 0.45;
  void go(0).catch((e) => view.dom.isConnected && view.dispatch({ effects: say.of({ key, failed: String((e as Error).message ?? e) }) }));
}
export const noteAsks = (): Extension => [field, still];
