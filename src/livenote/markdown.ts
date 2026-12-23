// What a note's powers need of the viewer's markdown pipeline (src/mdPipeline.ts, the note profile): a ```python run fence
// says so on its <code>, and what stands beside a placed chart or image, or belongs to a styled section, is one element.
// A note with none of these comes out exactly as before.
import { noteStyle, placeOf, runInfo } from "./blocks";
import { VALUE } from "./format";
import { sectionsIn } from "./style";

type Node = { type: string; tagName?: string; value?: string; lang?: string | null; meta?: string | null; properties?: Record<string, unknown>; children?: Node[]; data?: Record<string, unknown> };

export function remarkRun() {
  const walk = (n: Node) => {
    if (n.type === "code" && n.lang && n.meta) {
      const run = runInfo(`${n.lang} ${n.meta}`), p = run?.place;
      if (run) n.data = { ...n.data, hProperties: { className: ["language-python", "ln-run-code", ...(p ? [`ln-at-${p.side}${p.width ? `-${p.width}` : ""}`] : [])] } };
    }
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
function values(n: Node): void {
  if (n.tagName === "code" || n.tagName === "pre" || !n.children) return;
  n.children = n.children.flatMap((c) => {
    if (c.type !== "text" || !c.value!.includes("{{")) return values(c), [c];
    return c.value!.split(/(\{\{[^{}\n]+\}\})/).filter(Boolean).map((t): Node => (new RegExp(`^${VALUE.source}$`).test(t) ? { type: "element", tagName: "data", properties: { value: t }, children: [{ type: "text", value: t }] } : { type: "text", value: t }));
  });
}
export function rehypeNotePage() {
  return (tree: Node, file: { value?: unknown }) => {
    const kids = tree.children;
    if (!kids) return;
    values(tree);
    if (kids.some((n) => n.type === "element" && aside(n))) tree.children = group(kids);
    const ids = new Set(sectionsIn(noteStyle(String(file?.value ?? ""))?.css ?? ""));
    if (!ids.size) return;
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
    tree.children = wrap(tree.children!);
  };
}
