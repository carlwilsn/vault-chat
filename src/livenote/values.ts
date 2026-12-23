// {{rate:.2f}} in a sentence: a value this note's code shared (share(rate=…)), or another's ({{Rent.rent:,.0f}}), as it
// is now. The words then never say another number than the code. It reads the notes' shared.json; nothing runs.
import { syntaxTree } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { onFileChanged } from "../changedFiles";
import { currentFileField } from "../livePreview";
import { useStore } from "../store";
import { format, VALUE } from "./format";
import { dataRoot, isNote } from "./blocks";
import { sessionOf } from "./session";
import { given, GUESS, guessesUnder, numbersIn, proseNumbers, setNumbers, unheld, urlKey, WHEN } from "./trust";

const norm = (p: string) => p.replace(/\\/g, "/");

type Store = { vals: Record<string, unknown> | null; subs: Set<() => void>; off: () => void };
const stores = new Map<string, Store>();
function hold(path: string, fn: () => void): () => void {
  let s = stores.get(path);
  if (!s) {
    const n: Store = { vals: null, subs: new Set(), off: () => {} };
    const load = async () => {
      try {
        const raw = JSON.parse(await invoke<string>("read_text_file", { path })) as Record<string, string>;
        n.vals = Object.fromEntries(Object.entries(raw).map(([k, t]) => { try { return [k, (JSON.parse(t) as { value?: unknown }).value]; } catch { return [k, /nan/i.test(t) ? "not a number" : undefined]; } }));
      } catch { n.vals = null; }
      for (const f of [...n.subs]) f();
    };
    n.off = onFileChanged(path, () => void load());
    void load();
    stores.set(path, (s = n));
  }
  s.subs.add(fn);
  return () => { s!.subs.delete(fn); if (!s!.subs.size) setTimeout(() => { if (!s!.subs.size && stores.get(path) === s) (s!.off(), stores.delete(path)); }, 60_000); }; // (kept a minute: scrolled back to, it is there at once)
}

/** What a mark says of the words before it (trust.ts). "src:<url>", "guess:<why>", "num:<8.33>", "{{when a=1}}". */
export const isMark = (said: string): boolean => /^(?:src:|guess:|num:|clash:|\{\{\s*when\s)/.test(said);
function mountMark(host: HTMLElement, said: string, file: string): () => void {
  const me = norm(file), root = dataRoot(me), s = sessionOf(file), offs: (() => void)[] = [];
  const show = (text: string, title: string, cls = "") => { host.className = `ln-mark${text ? "" : " ln-mark-none"}${cls && ` ${cls}`}`; host.textContent = text; host.title = title; };
  if (said.startsWith("clash:")) show("sources disagree", "This source and another on the page say different things");
  else if (said.startsWith("guess:")) show("guess", said.slice(6) || "Nobody looked this up");
  else if (said.startsWith("src:")) {
    const p = `${root}/sources.json`, u = urlKey(said.slice(4));
    const draw = () => { const how = stores.get(p)?.vals?.[u]; how === "search" ? show("not opened", "Only seen in a search result: nobody opened this page") : show("", ""); };
    offs.push(hold(p, draw));
    draw();
  } else if (said.startsWith("num:")) {
    const n = said.slice(4);
    const draw = () => {
      const rs = s?.rows.flatMap((r) => (r.result ? [r.result] : [])) ?? [], now = () => numbersIn(rs.flatMap((r) => r.out.flatMap((o) => (o.type === "text" ? [o.text] : o.type === "table" ? o.rows.flat() : []))));
      rs.some((r) => r.was && given(n, r.was)) && !given(n, now()) ? show("old number", `A result here said ${n} before it last changed. None does now`, "ln-unsaid") : show("", "");
    };
    if (s) offs.push(s.subscribe(draw));
    draw();
  } else {
    const p = `${root}/shared.json`, want = said.replace(/^\{\{\s*when\s+|\}\}$/g, "");
    const draw = () => { const no = unheld(want, stores.get(p)?.vals ?? null); no ? show(`written before a change: ${no}.`, "Read this again: it was written for other values", "ln-unsaid") : show("", ""); };
    offs.push(hold(p, draw));
    draw();
  }
  return () => offs.forEach((f) => f());
}
/** Fill `host` with the value `said` ("rate:.2f") and keep it true. */
export function mountValue(host: HTMLElement, said: string, file: string): () => void {
  if (isMark(said)) return mountMark(host, said, file);
  const m = new RegExp(VALUE.source).exec(said);
  if (!m) return () => {};
  const at = m[1]!.lastIndexOf("."), note = at > 0 ? m[1]!.slice(0, at).trim() : "", name = m[1]!.slice(at + 1), me = norm(file);
  const vault = norm(useStore.getState().vaultPath ?? "");
  const paths = note ? [...new Set([`${me.replace(/\/[^/]*$/, "")}/${note}.files/shared.json`, `${vault}/${note}.files/shared.json`])] : [`${dataRoot(me)}/shared.json`];
  const draw = () => {
    const s = sessionOf(file), plain = note ? undefined : setNumbers(s?.codes ?? []).get(name); // (a number the code sets by name needs no share())
    const vals = plain ? { [name]: plain.value } : paths.map((p) => stores.get(p)?.vals).find((v) => v && name in v), has = vals?.[name] !== undefined;
    const late = !note && !plain && !!s?.rows.some((r, i) => r.why && /\bshare\s*\(/.test(s.codes[i] ?? ""));
    // Before its code ran there is no number to say, and no fault either: said so in words, not in braces.
    const yet = !has && (note ? paths.every((q) => !stores.get(q)?.vals) : !!s?.codes.length && s.rows.some((r) => !r.result));
    host.className = `ln-value${yet ? " ln-value-yet" : ""}${has ? "" : " ln-value-none"}${late ? " ln-old" : ""}`;
    host.textContent = has ? format(vals![name], m[2]) : yet ? "not run yet" : said;
    const on = note ? [] : guessesUnder(name, s?.codes ?? []);
    if (!plain?.guess && has && on.length) { const g = document.createElement("span"); g.className = "ln-mark"; g.textContent = "estimate"; g.title = `Worked out from guesses: ${on.map((x) => x.replace(/_/g, " ")).join(", ")}`; host.append(g); }
    if (plain?.guess) { const g = document.createElement("span"); g.className = "ln-mark"; g.textContent = "guess"; host.append(g); }
    host.title = yet ? `${said}: ${note ? `run the note ${note}` : "run the code"} to fill this in` : has ? `${name}, from ${note || "this note"}'s code${late ? ". It changed since it ran" : ""}` : `${note || "This note"} shares no ${name} yet: share(${name}=…) in its code, and run it`;
  };
  const offs = paths.map((p) => hold(p, draw)), s = sessionOf(file);
  if (s) offs.push(s.subscribe(draw));
  draw();
  return () => offs.forEach((f) => f());
}

/** The values and marks inside a drawn fragment (a table in the editor). */
export function fillMarks(host: HTMLElement, file: string): () => void {
  const offs = [...host.querySelectorAll<HTMLElement>("data[value]")].flatMap((d) => {
    const said = d.getAttribute("value")!, e = document.createElement("span");
    if (!said.startsWith("{{") && !isMark(said)) return [];
    d.replaceWith(e);
    return [mountValue(e, said, file)];
  });
  return () => offs.forEach((f) => f());
}
class Value extends WidgetType {
  private end = () => {};
  constructor(readonly said: string, readonly file: string) { super(); }
  eq(o: Value) { return o.said === this.said && o.file === this.file; }
  toDOM() { const e = document.createElement("span"); this.end = mountValue(e, this.said, this.file); return e; }
  destroy() { this.end(); }
  ignoreEvent() { return false; } // a click puts the cursor there: the words {{…}} show
}
/** In the editor: the value, and its words where the cursor is. */
export const noteValues = (): Extension => ViewPlugin.fromClass(class {
  deco: DecorationSet;
  constructor(v: EditorView) { this.deco = this.make(v); }
  update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state) || u.startState.field(currentFileField, false) !== u.state.field(currentFileField, false)) this.deco = this.make(u.view); }
  make(v: EditorView): DecorationSet {
    const file = v.state.field(currentFileField, false) ?? "", out = [];
    if (!isNote(file)) return Decoration.none;
    for (const { from, to } of v.visibleRanges) for (const m of v.state.sliceDoc(from, to).matchAll(VALUE)) {
      const a = from + m.index, b = a + m[0].length;
      if (v.state.selection.ranges.some((r) => r.from <= b && r.to >= a)) continue;
      let n: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(v.state).resolveInner(a + 1, 0);
      while (n && !/Code|Math|Comment|URL/.test(n.name)) n = n.parent;
      if (!n) out.push(Decoration.replace({ widget: new Value(m[0], file) }).range(a, b));
    }
    const runs = !!sessionOf(file)?.codes.length;
    for (const { from, to } of [v.viewport]) { // (visibleRanges leaves out what is hidden: half of every link)
      const text = v.state.sliceDoc(from, to), tree = syntaxTree(v.state);
      const plain = (p: number, but = /Code|Math|Comment|URL/) => { let n: typeof tree.topNode | null = tree.resolveInner(p, 0); while (n && !but.test(n.name)) n = n.parent; return !n; };
      const mark = (p: number, said: string, side = 1) => out.push(Decoration.widget({ widget: new Value(said, file), side }).range(p));
      for (const m of text.matchAll(WHEN)) {
        const a = from + m.index, b = a + m[0].length;
        if (plain(a + 1) && !v.state.selection.ranges.some((r) => r.from <= b && r.to >= a)) out.push(Decoration.replace({ widget: new Value(m[0], file) }).range(a, b));
      }
      for (const m of text.matchAll(GUESS)) if (plain(from + m.index + 1)) mark(from + m.index + m[0].indexOf("]("), `guess:${m[2] ?? ""}`, -1); // (inside the link's end: what follows it is hidden)
      for (const m of text.matchAll(/(?<!!)\[[^\]\n]+\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)(?:\s+"([^"\n]*)")?\)/g)) if (plain(from + m.index + 1)) { mark(from + m.index + m[0].indexOf("]("), `src:${m[1]}`, -1); if (m[2] === "disagrees") mark(from + m.index + m[0].indexOf("]("), "clash:", -1); }
      if (runs) for (const m of proseNumbers(text)) if (plain(from + m.index + 1, /Code|Math|Comment|URL|Link|Heading/)) mark(from + m.index + m[0].length, `num:${m[0]}`);
    }
    return Decoration.set(out, true);
  }
}, { decorations: (p) => p.deco });
