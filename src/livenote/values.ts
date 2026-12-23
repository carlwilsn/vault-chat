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
  return () => { s!.subs.delete(fn); if (!s!.subs.size) (s!.off(), stores.delete(path)); };
}

/** Fill `host` with the value `said` ("rate:.2f") and keep it true. */
export function mountValue(host: HTMLElement, said: string, file: string): () => void {
  const m = new RegExp(VALUE.source).exec(said);
  if (!m) return () => {};
  const at = m[1]!.lastIndexOf("."), note = at > 0 ? m[1]!.slice(0, at).trim() : "", name = m[1]!.slice(at + 1), me = norm(file);
  const vault = norm(useStore.getState().vaultPath ?? "");
  const paths = note ? [...new Set([`${me.replace(/\/[^/]*$/, "")}/${note}.files/shared.json`, `${vault}/${note}.files/shared.json`])] : [`${dataRoot(me)}/shared.json`];
  const draw = () => {
    const vals = paths.map((p) => stores.get(p)?.vals).find((v) => v && name in v), has = vals?.[name] !== undefined;
    const s = sessionOf(file), late = !note && !!s?.rows.some((r, i) => r.why && /\bshare\s*\(/.test(s.codes[i] ?? ""));
    host.className = `ln-value${has ? "" : " ln-value-none"}${late ? " ln-old" : ""}`;
    host.textContent = has ? format(vals![name], m[2]) : said;
    host.title = has ? `${name}, from ${note || "this note"}'s code${late ? ". It changed since it ran" : ""}` : `${note || "This note"} shares no ${name} yet: share(${name}=…) in its code, and run it`;
  };
  const offs = paths.map((p) => hold(p, draw)), s = sessionOf(file);
  if (s) offs.push(s.subscribe(draw));
  draw();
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
  update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged) this.deco = this.make(u.view); }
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
    return Decoration.set(out);
  }
}, { decorations: (p) => p.deco });
