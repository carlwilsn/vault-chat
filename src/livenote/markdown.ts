// What a note's powers need of the viewer's markdown pipeline (src/mdPipeline.ts, the note profile): a ```python run fence
// says so on its <code>, and what stands beside a placed chart or image, or belongs to a styled section, is one element.
// A note with none of these comes out exactly as before.
import { noteStyle, placeOf, runInfo } from "./blocks";
import { VALUE } from "./format";
import { GATE } from "./questions";
import { proseNumbers, urlKey } from "./trust";
import { sectionsIn } from "./style";

type Node = { type: string; tagName?: string; value?: string; lang?: string | null; meta?: string | null; properties?: Record<string, unknown>; children?: Node[]; data?: Record<string, unknown> };

export function remarkRun() {
  const walk = (n: Node) => {
    if (n.type === "code" && n.lang && n.meta) {
      const run = runInfo(`${n.lang} ${n.meta}`), p = run?.place;
      if (run) n.data = { ...n.data, hProperties: { className: ["language-python", "ln-run-code", ...(p ? [`ln-at-${p.side}${p.width ? `-${p.width}` : ""}`] : [])] } };
    }
    if (n.type === "code" && n.lang === "ask" && n.meta) n.data = { ...n.data, hProperties: { className: ["ln-question"], dataAsk: n.meta.trim() } };
    // <!-- open after y9 -->: an empty mark, that rehypeNotePage gathers what follows into (a comment itself is dropped).
    const g = n.type === "html" ? GATE.exec(n.value!.trim()) : null;
    if (g) Object.assign(n, { type: "paragraph", children: [], value: undefined, data: { hName: "div", hProperties: { dataLnOpen: g[1] ?? "" } } });
    n.children?.forEach(walk);
  };
  return (tree: Node) => walk(tree);
}

const el = (cls: Record<string, unknown>, children: Node[]): Node => ({ type: "element", tagName: "div", properties: cls, children });
const level = (n: Node) => (n.type === "element" && /^h[1-6]$/.test(n.tagName!) ? Number(n.tagName![1]) : 0);
const solid = (n: Node) => (n.children ?? []).filter((c) => !(c.type === "text" && !c.value!.trim()) && c.tagName !== "br");
/** Does this stand at a side, with the words after it beside it? */
function aside(n: Node): boolean {
  if (n.tagName === "pre") return /^ln-at-(left|right)/.test(([] as string[]).concat((n.children?.[0]?.properties?.className as string[]) ?? []).find((c) => c.startsWith("ln-at-")) ?? "");
  const kids = n.tagName === "p" ? solid(n) : [];
  return kids.length === 1 && kids[0]!.tagName === "img" && /left|right/.test(placeOf(kids[0]!.properties?.title as string)?.side ?? "");
}
/** What the words beside something never run past: the next heading, code, rule or table. */
const stops = (n: Node) => level(n) > 0 || n.tagName === "pre" || n.tagName === "hr" || (n.tagName === "div" && String(n.properties?.className ?? "").includes("tablewrap"));

function group(list: Node[]): Node[] {
  const out: Node[] = [];
  for (let i = 0; i < list.length; i++) {
    const n = list[i]!;
    if (n.type !== "element" || !aside(n)) {
      out.push(n);
      continue;
    }
    let e = i + 1;
    while (e < list.length && !stops(list[e]!)) e++;
    out.push(el({ className: ["ln-beside"] }, list.slice(i, e)));
    i = e - 1;
  }
  return out;
}
/** {{name:.2f}} in the words: a <data> element the viewer fills (src/livenote/values.ts). Never in code or math. */
const data = (value: string, text = ""): Node => ({ type: "element", tagName: "data", properties: { value }, children: text ? [{ type: "text", value: text }] : [] });
/** And what the words before it can be trusted for (trust.ts): a mark after a link, a guess, a number a result once said. */
function values(n: Node, runs: boolean): void {
  if (n.tagName === "code" || n.tagName === "pre" || /katex/.test(String(n.properties?.className ?? "")) || !n.children) return;
  n.children = n.children.flatMap((c): Node[] => {
    if (c.tagName === "a") {
      const u = String(c.properties?.href ?? "");
      if (u === "guess") return [{ type: "element", tagName: "span", properties: {}, children: c.children ?? [] }, data(`guess:${c.properties?.title ?? ""}`)];
      return /^https?:/.test(u) ? [c, data(`src:${urlKey(u)}`), ...(c.properties?.title === "disagrees" ? [data("clash:")] : [])] : [c];
    }
    if (c.type !== "text") return values(c, runs && level(c) === 0), [c];
    return c.value!.split(/(\{\{[^{}\n]+\}\})/).filter(Boolean).flatMap((t): Node[] => {
      if (new RegExp(`^${VALUE.source}$`).test(t) || /^\{\{\s*when\s/.test(t)) return [data(t, t)];
      const out: Node[] = [];
      let at = 0;
      for (const m of runs ? proseNumbers(t) : []) {
        const e = m.index + m[0].length;
        out.push({ type: "text", value: t.slice(at, e) }, data(`num:${m[0]}`));
        at = e;
      }
      return at < t.length ? [...out, { type: "text", value: t.slice(at) }] : out;
    });
  });
}
/** What stands after an `open after` mark, up to the next one, in one element that waits (Questions.tsx). */
function gates(list: Node[]): Node[] {
  const out: Node[] = [];
  let into: Node[] | null = null;
  for (const n of list) {
    const when = n.type === "element" ? n.properties?.dataLnOpen : undefined;
    if (typeof when !== "string") (into ?? out).push(n);
    else if (!when) into = null;
    else out.push({ type: "element", tagName: "div", properties: { dataLnWhen: when }, children: (into = []) });
  }
  return out;
}
export function rehypeNotePage() {
  return (tree: Node, file: { value?: unknown }) => {
    const kids = tree.children;
    if (!kids) return;
    values(tree, /^[ \t>]*(?:`{3,}|~{3,})python3? run/m.test(String(file?.value ?? "")));
    if (kids.some((n) => n.type === "element" && aside(n))) tree.children = group(kids);
    const ids = new Set(sectionsIn(noteStyle(String(file?.value ?? ""))?.css ?? ""));
    if (!ids.size) return void (tree.children = gates(tree.children!));
    const wrap = (list: Node[]): Node[] => {
      const out: Node[] = [];
      for (let i = 0; i < list.length; i++) {
        const n = list[i]!, l = level(n);
        if (!l || !ids.has(String(n.properties?.id))) {
          out.push(n);
          continue;
        }
        let e = i + 1;
        while (e < list.length && !(level(list[e]!) && level(list[e]!) <= l)) e++;
        out.push(el({ dataLnSection: String(n.properties!.id) }, [n, ...wrap(list.slice(i + 1, e))]));
        i = e - 1;
      }
      return out;
    };
    tree.children = gates(wrap(tree.children!));
  };
}
