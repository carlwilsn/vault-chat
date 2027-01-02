import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import julia from "highlight.js/lib/languages/julia";
import { common, createLowlight } from "lowlight";
import { Markdown } from "./Markdown";
import "katex/dist/katex.min.css";
import "./notebook.css";
import { plotOnDark } from "./plotInk";
import { codeOf, endOf, foldLines, joinSource, joinStreams, lastWritten, notebookLang, onPaper, pickMime, readNotebook, stripAnsi, type Lang, type NbCell, type NbOutput, type Notebook } from "./notebookCells";
import { foldsMoved, registerFolds } from "./plugins/viewer/folds";
import { useStore } from "./store";
import { reportScroll } from "./scrollTarget";
import { decodeTarget, landCell } from "./viewTarget";
import { lettersIn, markPlace, marksIn, NOT_YET } from "./voiceMark";

const lowlight = createLowlight({ ...common, julia });
type Hast = { type: string; value?: string; properties?: { className?: unknown }; children?: Hast[] };
const spans = (nodes: Hast[]): ReactNode[] =>
  nodes.map((n, i) => (n.type === "text" ? n.value : <span key={i} className={(n.properties?.className as string[] | undefined)?.join(" ")}>{spans(n.children ?? [])}</span>));
/** Code in its language's colours; one highlight.js does not know stays plain. */
const coloured = (code: string, id: string): ReactNode => (lowlight.registered(id) ? spans(lowlight.highlight(id, code).children as Hast[]) : code);

export function NotebookView({ content, path }: { content: string; path?: string | null }) {
  const nb = useMemo<Notebook | { error: string }>(() => {
    try {
      return readNotebook(content);
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [content]);

  // Show / ScrollTo: a cell (1-based) or the first cell holding a phrase, scrolled to and outlined for a moment.
  const hostRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => (path ? registerFolds(path, () => hostRef.current) : undefined), [path]);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const fit = () => void host.toggleAttribute("data-narrow", host.clientWidth <= 520);
    fit();
    const sizes = new ResizeObserver(fit);
    sizes.observe(host);
    return () => sizes.disconnect();
  }, ["error" in nb]);
  const pendingScrollAnchor = useStore((s) => s.pendingScrollAnchor);
  useEffect(() => {
    const req = pendingScrollAnchor;
    if (!req || !path || req.path !== path || "error" in nb) return;
    useStore.getState().clearScrollAnchor();
    const r = landCell(decodeTarget(req.anchor), nb.cells.map((c) => joinSource(c.source)), path);
    if ("error" in r) {
      reportScroll(path, r.error);
      return;
    }
    requestAnimationFrame(() => {
      const el = hostRef.current?.querySelector<HTMLElement>(`[data-cell="${r.cell}"]`);
      if (!el) {
        reportScroll(path, `Error: cell ${r.cell} is not on screen; try again in a moment.`);
        return;
      }
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      el.classList.add("vc-cell-flash");
      setTimeout(() => el.classList.remove("vc-cell-flash"), 1600);
      reportScroll(path, r.said);
    });
  }, [pendingScrollAnchor, path, nb]);

  // Where a voice is in it: the words of a text cell, else the cell.
  useEffect(() => (path && !("error" in nb) ? marksIn(path, async (t) => {
    const host = hostRef.current;
    if (!host) return NOT_YET;
    const why = await markPlace(host, t, lettersIn);
    return why && t?.text && t.cell ? markPlace(host, { cell: t.cell }, lettersIn) : why;
  }) : undefined), [path, nb]);

  if ("error" in nb) {
    return (
      <div className="flex-1 overflow-auto p-8 text-destructive text-sm font-mono">
        Failed to parse notebook: {nb.error}
      </div>
    );
  }

  const own = notebookLang(nb);

  return (
    <div ref={hostRef} className="nb-scroll flex-1 overflow-auto">
      <div className="nb">
        {nb.cells.map((cell, i) => (
          <div key={i} data-cell={i + 1}>
            <Cell cell={cell} lang={own.name} id={own.id} />
          </div>
        ))}
      </div>
    </div>
  );
}

const ENDS = { ran: ["Ran", "M2.5 6.5 5 9l4.5-6"], failed: ["Failed", "M3 3l6 6M9 3l-6 6"], not: ["Not run", "M6 2.2a3.8 3.8 0 1 0 .01 0"] } as const;

/** `lang`, `id`: the notebook's own language. */
const Cell = memo(function Cell({ cell, lang: name, id }: { cell: NbCell; lang: string; id: string }) {
  if (cell.cell_type === "markdown") {
    return (
      <div className="nb-words prose-md">
        <Markdown source={joinSource(cell.source)} profile="chat" />
      </div>
    );
  }
  if (cell.cell_type === "raw") return <pre className="nb-words nb-text font-mono">{joinSource(cell.source)}</pre>;
  const { lang, code, first } = codeOf(cell, { name, id } satisfies Lang);
  const end = endOf(cell);
  const outs = joinStreams(cell.outputs);
  return (
    <div className="nb-card" data-end={end}>
      <div className="nb-strip">
        <span>{lang.name}</span>
        <span className="nb-n">{cell.execution_count ?? ""}</span>
        <svg className="nb-end" viewBox="0 0 12 12" role="img" aria-label={ENDS[end][0]}>
          <path d={ENDS[end][1]} />
        </svg>
      </div>
      <pre className="nb-code font-mono">
        <code>
          {first && <span className="hljs-comment">{first + "\n"}</span>}
          {coloured(code, lang.id)}
        </code>
      </pre>
      {outs.length > 0 && (
        <div className="nb-outs">
          {outs.map((out, j) => (
            <OutputView key={j} out={out} n={j + 1} />
          ))}
        </div>
      )}
    </div>
  );
});

/** Lines out of sight until he opens them. */
function More({ lines, n }: { lines: string[]; n: number }) {
  return (
    <details className="nb-more" data-output={n} data-lines={lines.length} onToggle={foldsMoved}>
      <summary data-offer="app/viewer.fold">
        <span className="nb-shut">{lines.length} more lines</span>
        <span className="nb-open">Fewer lines</span>
      </summary>
      <pre className="nb-text font-mono">{lines.join("\n")}</pre>
    </details>
  );
}

function Text({ text, stream, n }: { text: string; stream?: string; n: number }) {
  const all = stripAnsi(lastWritten(text)).replace(/^\n+|\s+$/g, "");
  if (!all) return null;
  const fold = foldLines(all);
  const pre = (t: string) => <pre className="nb-text font-mono" data-stream={stream}>{t}</pre>;
  if (!fold) return pre(all);
  return (
    <div>
      {pre(fold.head)}
      <More lines={fold.rest} n={n} />
      {pre(fold.tail)}
    </div>
  );
}

/** `n`: which of its cell's outputs (1-based), as its fold is named. */
function OutputView({ out, n }: { out: NbOutput; n: number }) {
  if (out.output_type === "stream") return <Text text={joinSource(out.text)} stream={out.name} n={n} />;
  if (out.output_type === "error") {
    const trace = (out.traceback ?? []).map(stripAnsi).join("\n").trim();
    return (
      <div>
        <pre className="nb-error font-mono">{stripAnsi([out.ename, out.evalue].filter(Boolean).join(": "))}</pre>
        {trace && <More lines={trace.split("\n")} n={n} />}
      </div>
    );
  }
  const picked = pickMime(out.data);
  return picked && renderMime(picked.mime, picked.value, n);
}

/** A plot: on the dark page without its white one, when that changes nothing it says (./plotInk.ts). Looked at only as
 *  he comes near it: a notebook of a hundred plots opens at once. */
function Plot({ src }: { src: string }) {
  const dark = useStore((s) => s.theme) !== "light";
  const [ink, setInk] = useState<string | null | undefined>(undefined);
  const at = useRef<HTMLImageElement | null>(null);
  useEffect(() => {
    if (!dark) return;
    let live = true;
    setInk(undefined);
    const near = new IntersectionObserver((seen) => {
      if (!seen.some((e) => e.isIntersecting)) return;
      near.disconnect();
      void plotOnDark(src).then((x) => live && setInk(x));
    }, { root: at.current!.closest(".nb-scroll"), rootMargin: "1200px 0px" });
    near.observe(at.current!);
    return () => void ((live = false), near.disconnect());
  }, [src, dark]);
  const shown = dark ? ink : null;
  return <img ref={at} src={shown ?? src} alt="output" className={shown ? "nb-plot" : "nb-plot nb-paper"} style={shown === undefined ? { visibility: "hidden" } : undefined} />;
}

/** A data table (pandas, R), and nothing else: the card draws it. Other HTML brings its own look. */
const TABLE = /^\s*(<div>\s*)?(<style[^>]*>[^]*?<\/style>\s*)?<table/;

function renderMime(mime: string, value: string, n: number) {
  const src = value.startsWith("data:") ? value : `data:${mime};base64,${value.trim()}`;
  if (mime === "image/png") return <Plot src={src} />;
  if (mime === "image/jpeg") return <img src={src} alt="output" className="nb-plot" />;
  if (mime === "image/svg+xml") return <div className="nb-paper w-fit max-w-full overflow-x-auto" dangerouslySetInnerHTML={{ __html: value }} />;
  if (mime === "text/html") return <div className={TABLE.test(value) ? "nb-html nb-table" : "nb-html"} dangerouslySetInnerHTML={{ __html: onPaper(value) }} />;
  if (mime === "text/markdown") {
    return (
      <div className="prose-md">
        <Markdown source={value} profile="chat" />
      </div>
    );
  }
  return <Text text={value} n={n} />;
}
