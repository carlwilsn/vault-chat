// A notebook file: its cells, and their outputs as text worth reading.
type Meta = { metadata?: { vscode?: { languageId?: string }; /** SoS: the kernel the cell runs in. */ kernel?: string } };
export type NbCell = Meta &
  (
    | { cell_type: "markdown"; source: string | string[] }
    | {
        cell_type: "code";
        source: string | string[];
        execution_count: number | null;
        outputs: NbOutput[];
        /** The old format (3) says it on each cell. */
        language?: string;
      }
    | { cell_type: "raw"; source: string | string[] }
  );

export type NbOutput =
  | { output_type: "stream"; name: string; text: string | string[] }
  | {
      output_type: "execute_result" | "display_data";
      data: Record<string, string | string[]>;
      execution_count?: number | null;
    }
  | { output_type: "error"; ename: string; evalue: string; traceback: string[] };

export type Notebook = {
  cells: NbCell[];
  metadata?: { kernelspec?: { name?: string; display_name?: string; language?: string }; language_info?: { name?: string } };
};

/** The file as it is read: format 4, or 3 (2014 and before) put in its shape. Throws when it is neither. */
export function readNotebook(content: string): Notebook {
  const nb = JSON.parse(content);
  const old = !nb?.cells && Array.isArray(nb?.worksheets);
  const cells = old ? nb.worksheets.flatMap((w: { cells?: unknown[] }) => w.cells ?? []) : nb?.cells;
  if (!Array.isArray(cells)) throw new Error("it has no cells");
  return { metadata: nb.metadata, cells: cells.map(old ? fromV3 : (c) => (c.cell_type === "code" ? { ...c, outputs: c.outputs ?? [] } : c)) };
}

const V3_MIME: Record<string, string> = { text: "text/plain", html: "text/html", png: "image/png", jpeg: "image/jpeg", svg: "image/svg+xml", latex: "text/latex", json: "application/json", javascript: "application/javascript" };
function fromV3(c: any): NbCell {
  if (c.cell_type === "heading") return { cell_type: "markdown", source: `${"#".repeat(c.level ?? 1)} ${joinSource(c.source ?? "")}` };
  if (c.cell_type !== "code") return { ...c, source: c.source ?? "" };
  const outputs = (c.outputs ?? []).map((o: any): NbOutput => {
    if (o.output_type === "pyerr") return { ...o, output_type: "error" };
    if (o.output_type === "stream") return { output_type: "stream", name: o.stream ?? "stdout", text: o.text ?? "" };
    return { output_type: "display_data", data: Object.fromEntries(Object.entries(o).filter(([k]) => V3_MIME[k]).map(([k, v]) => [V3_MIME[k], v as string])) };
  });
  return { cell_type: "code", source: c.input ?? "", execution_count: c.prompt_number ?? null, language: c.language, outputs };
}

/** How a cell ended, from what the file says: an error among its results, a run number or results, neither. */
export const endOf = (c: { execution_count?: number | null; outputs: NbOutput[] }): "failed" | "ran" | "not" =>
  c.outputs.some((o) => o.output_type === "error") ? "failed" : c.execution_count != null || c.outputs.length > 0 ? "ran" : "not";

// A first line like %%time says how to run the cell, not what it is written in. Any other %%name is its language.
const HOW = /^(time|timeit|capture|writefile|file|prun|lprun|memit|mprun|cache|debug|skip|script|system|sx|matplotlib|manim|heat|snakeviz|track|wandb|configure|local|spark|send_to_spark|notify|jupyter_\w+|ipytest|run_pytest|run_pytest\W.*)$/i;
/** Another word for a language, as highlight.js knows it. */
const SAME: Record<string, string> = { ir: "r", sh: "bash", zsh: "bash", js: "javascript", node: "javascript", deno: "typescript", ts: "typescript", py: "python", python2: "python", python3: "python", ipython: "python", ipython3: "python", pypy: "python", cython: "python", jl: "julia", rs: "rust", golang: "go", sqlite: "sql", postgresql: "sql", mysql: "sql", bigquery: "sql", duckdb: "sql", svg: "xml", html: "xml", "c++": "cpp", "c#": "csharp", rb: "ruby", pl: "perl", kt: "kotlin" };
const NAMES: Record<string, string> = { sos: "SoS", javascript: "JavaScript", js: "JavaScript", node: "JavaScript", typescript: "TypeScript", ts: "TypeScript", deno: "TypeScript", sql: "SQL", sqlite: "SQL", postgresql: "SQL", mysql: "SQL", bigquery: "SQL", duckdb: "SQL", html: "HTML", css: "CSS", svg: "SVG", latex: "LaTeX", php: "PHP", cpp: "C++", "c++": "C++", csharp: "C#", fsharp: "F#", matlab: "MATLAB", ocaml: "OCaml", cython: "Cython", sh: "Shell", zsh: "Zsh", sas: "SAS" };

export type Lang = { /** As highlight.js knows it ("" when the file says none). */ id: string; /** As the card says it. */ name: string };
export function langOf(word: string | undefined): Lang {
  const w = (word ?? "").trim().toLowerCase();
  if (!w) return { id: "", name: "" };
  const id = SAME[w] ?? w;
  return { id, name: NAMES[w] ?? NAMES[id] ?? id[0]!.toUpperCase() + id.slice(1) };
}

/** The notebook's own language. (A kernel's name alone is often only "python3" or "ir".) */
export const notebookLang = (nb: Notebook): Lang => langOf(nb.metadata?.language_info?.name ?? nb.metadata?.kernelspec?.language ?? nb.metadata?.kernelspec?.name);

/** What a code cell is written in, and its code. A first line that only names the language (%%rust) is said by the card. */
export function codeOf(c: NbCell & { cell_type: "code" }, own: Lang): { lang: Lang; code: string; /** The line that stays above the code: it says more than a name. */ first: string } {
  const src = joinSource(c.source);
  const said = c.language ?? c.metadata?.vscode?.languageId ?? c.metadata?.kernel;
  const m = /^\s*%%([A-Za-z][\w+#.-]*)([^\n]*)(?:\n|$)/.exec(src);
  if (!m || HOW.test(m[1]!)) return { lang: said ? langOf(said) : own, code: src, first: "" };
  return { lang: langOf(m[1]), code: src.slice(m[0].length), first: m[2]!.trim() ? m[0].trim() : "" };
}

export const joinSource = (s: string | string[]): string =>
  Array.isArray(s) ? s.join("") : s;

export const pickMime = (data: Record<string, string | string[]>): { mime: string; value: string } | null => {
  const prefer = ["text/html", "image/svg+xml", "image/png", "image/jpeg", "text/markdown", "text/plain"];
  const tex = joinSource(data["text/latex"] ?? "");
  if (!("image/png" in data || "text/html" in data) && /^\s*\$/.test(tex)) return { mime: "text/markdown", value: tex };
  for (const m of prefer) if (m in data) return { mime: m, value: joinSource(data[m]) };
  // (What only a live notebook draws, a widget or a chart's numbers: say what it was.)
  const keys = Object.keys(data);
  return keys.length > 0 ? { mime: "text/plain", value: `[${keys[0]}]` } : null;
};

/** Drawings inside HTML (Rust's and Go's charts, a graph in a table) are drawn for a light page: each gets a white one. Not an
 *  icon (small, or with no size of its own), nor one that takes the page's own ink. */
export const onPaper = (html: string): string =>
  html.replace(/(<svg\b)([^>]*)(>[^]*?<\/svg>)/gi, (all, open: string, attrs: string, rest: string) => {
    const box = /\sviewBox\s*=\s*["']?\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(attrs);
    const side = (name: string, of?: string) => parseFloat(new RegExp(`(?:\\s${name}\\s*=\\s*["']?|[\\s;"']${name}\\s*:)\\s*([\\d.]+(?!\\d*\\.?\\d*%))`, "i").exec(attrs)?.[1] ?? of ?? "0");
    if (Math.max(side("width", box?.[1]), side("height", box?.[2])) <= 48 || /currentColor|var\(--/i.test(attrs + rest)) return all;
    const named = attrs.replace(/(\sclass\s*=\s*["'])/i, "$1nb-paper ");
    return open + (named === attrs ? ` class="nb-paper"${attrs}` : named) + rest;
  });

export const stripAnsi = (s: string): string =>
  s.replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1B\][^\x07]*\x07/g, "");

/** Progress bars rewrite their line (\r): only what stood there last. */
export const lastWritten = (s: string): string =>
  s.split("\n").map((l) => l.replace(/\r+$/, "")).map((l) => l.slice(l.lastIndexOf("\r") + 1)).join("\n");

/** What was printed in a row is one text, however many pieces the kernel sent it in. */
export function joinStreams(outs: NbOutput[]): NbOutput[] {
  const all: NbOutput[] = [];
  for (const o of outs) {
    const was = all[all.length - 1];
    if (o.output_type === "stream" && was?.output_type === "stream" && was.name === o.name) all[all.length - 1] = { ...was, text: joinSource(was.text) + joinSource(o.text) };
    else all.push(o);
  }
  return all;
}

/** A long text's first and last lines, and the ones left out between them (a print's answer is at its end). */
export function foldLines(text: string): { head: string; rest: string[]; tail: string } | null {
  const lines = text.split("\n");
  return lines.length <= 14 ? null : { head: lines.slice(0, 2).join("\n"), rest: lines.slice(2, -3), tail: lines.slice(-3).join("\n") };
}
