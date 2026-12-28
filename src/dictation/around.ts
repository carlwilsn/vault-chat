// What the place dictated words go to is: prose, code (and in which language), or the inside of a formula, with the text on
// either side of it. The box writes what he says to fit it (server/dictation.ts). Pure (test/harness/dictationPlaces.test.ts).
import { scanMath } from "../mdMath";

/** server/dictation.ts Spot, and only as much text as it uses. */
export type Around = { kind: "prose" | "code" | "math"; of: string; left: string; right: string };
const LEFT = 3000;
const RIGHT = 800;

const MARKDOWN = new Set(["md", "markdown", "mdx", "rmd", "qmd"]);
const PLAIN = new Set(["", "txt", "text", "log", "rst", "org", "adoc"]);
const CODE_NAMES = /^(\..+|dockerfile|makefile|justfile|rakefile|gemfile)$/i;
const TEX_MATH = /\\(begin|end)\{(?:equation|align|alignat|gather|multline|eqnarray|displaymath|math)\*?\}/g;

export function around(text: string, pos: number, path: string | null): Around {
  const name = (path ?? "note.md").split(/[\\/]/).pop()!;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const at = (kind: Around["kind"], of = name, from = 0, to = text.length): Around => ({ kind, of, left: text.slice(Math.max(from, pos - LEFT), pos), right: text.slice(pos, Math.min(to, pos + RIGHT)) });
  if (MARKDOWN.has(ext)) {
    // A letter where the cursor is: "$|$" is a formula once something is in it.
    const { spans, code } = scanMath(`${text.slice(0, pos)}x${text.slice(pos)}`);
    if (spans.some((m) => m.from < pos && pos < m.to)) return at("math");
    const c = code.find(([a, b]) => a < pos && pos < b);
    if (!c) return at("prose");
    const src = text.slice(c[0], c[1] - 1);
    const fence = /^[ \t]*(?:`{3,}|~{3,})[ \t]*\{?([\w+#.-]*)[^\n]*\n/.exec(src);
    if (!fence) return src.startsWith("`") && !src.startsWith("```") ? at("code", "", c[0] + /^`+/.exec(src)![0].length, c[1] - 1) : at("prose");
    if (pos < c[0] + fence[0].length) return at("prose");
    const end = c[0] + src.replace(/\n[ \t]*(?:`{3,}|~{3,})[ \t]*$/, "").length;
    return fence[1] === "math" ? at("math") : at("code", fence[1] ?? "", c[0] + fence[0].length, Math.max(pos, end));
  }
  if (ext === "tex") {
    const env = [...text.slice(0, pos).matchAll(TEX_MATH)].pop();
    if (env?.[1] === "begin") return at("math");
    const from = text.lastIndexOf("\n\n", pos - 1) + 1;
    const end = text.indexOf("\n\n", pos);
    // (Indented lines are no code here.)
    const head = text.slice(from, pos).replace(/^[ \t]+/gm, "");
    const { spans } = scanMath(`${head}x${text.slice(pos, end < 0 ? undefined : end).replace(/\n[ \t]+/g, "\n")}`);
    return at(spans.some((m) => m.from < head.length && head.length < m.to) ? "math" : "prose");
  }
  return at(PLAIN.has(ext) && !(ext === "" && CODE_NAMES.test(name)) ? "prose" : "code");
}
