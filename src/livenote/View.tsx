// The view-mode side of what a note can do (src/plugins/viewer): the same results and embeds as the editor's, drawn into
// the viewer's rendered markdown; the page's own style, for both modes; and Run all in the header. A note that uses none
// of it is drawn exactly as before.
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef, type ComponentType, type ReactNode } from "react";
import { shortcutHint } from "../shortcuts";
import { isNote, isVc, noteStyle, placeOf, pythonBlocks, type Place } from "./blocks";
import { embedGuest, embedKind, guestKey, isAlive, mountEmbed } from "./embeds";
import { canSit, lodge } from "./guests";
import { applyPlace } from "./place";
import { mountControls, mountResult } from "./resultView";
import { holdSession, type NoteSession } from "./session";
import { isMark, mountValue } from "./values";
import { longestWord, scopeCss } from "./style";
import { useStore } from "../store";
import { NoteAnswers, Question, Waits } from "./Questions";

type Ctx = { file: string; session: NoteSession | null };
const CodeContext = createContext<Ctx | null>(null);

/** Holds the note's session while the view shows its code and gives it the note's blocks. */
export function NoteCode({ file, content, children }: { file: string; content: string; children: ReactNode }) {
  const [session, setSession] = useState<NoteSession | null>(null);
  const blocks = useMemo(() => pythonBlocks(content), [content]);
  const runs = blocks.length > 0;
  useLayoutEffect(() => {
    if (!runs) return setSession(null);
    const h = holdSession(file);
    setSession(h.session);
    return () => h.release();
  }, [file, runs]);
  useLayoutEffect(() => session?.setCodes(blocks.map((b) => b.code), blocks.map((b) => b.live)), [session, blocks]);
  const ctx = useMemo(() => ({ file, session: session?.file === file ? session : null }), [session, file]);
  return <CodeContext.Provider value={ctx}><NoteAnswers file={file} content={content}>{children}</NoteAnswers></CodeContext.Provider>;
}

const textOf = (n: any): string => (n?.type === "text" ? String(n.value ?? "") : (n?.children ?? []).map(textOf).join(""));

/** The viewer's `pre`: a ```python run block has its control in its corner and its output under or beside it. */
export function CodePre({ node, children, plain: Plain }: ComponentPropsWithoutRef<"pre"> & { node?: any; plain: ComponentType<any> }) {
  const ctx = useContext(CodeContext);
  const cls = ([] as string[]).concat(node?.children?.[0]?.properties?.className ?? []);
  if (cls.includes("ln-question")) return <Question id={String(node.children[0].properties.dataAsk ?? "")} body={textOf(node)} />;
  const pre = <Plain node={node}>{children}</Plain>;
  if (!ctx?.session || !cls.includes("ln-run-code")) return pre;
  const at = cls.find((c) => c.startsWith("ln-at-"));
  return <Running session={ctx.session} code={textOf(node).replace(/\n$/, "")} place={at ? placeOf(at.slice(6).replace("-", " ")) : null}>{pre}</Running>;
}
function Running({ session, code, place, children }: { session: NoteSession; code: string; place: Place | null; children: ReactNode }) {
  const bar = useRef<HTMLSpanElement | null>(null);
  const out = useRef<HTMLDivElement | null>(null);
  const said = placeKey(place);
  useLayoutEffect(() => {
    const host = out.current!;
    // Which block it is: the same code, and as many of its twins above it on the page as in the note.
    const index = () => {
      const twins = Array.from(host.closest("[data-note-widgets]")?.querySelectorAll<HTMLElement>("[data-ln-block]") ?? []).filter((e) => (e as Coded).lnCode === code);
      const nth = twins.indexOf(host);
      return session.indexOf(code, Math.max(0, nth));
    };
    (host as Coded).lnCode = code;
    applyPlace(host, place);
    const a = mountControls(bar.current!, session, index), b = mountResult(host, session, index);
    return () => (a.destroy(), b.destroy());
  }, [session, code, said]);
  return (
    <>
      <div className="ln-code">
        {children}
        <span ref={bar} />
      </div>
      <div ref={out} data-ln-block className="not-prose" />
    </>
  );
}
/** The viewer's `div`: a part of the note that waits for an answer; any other as it is. */
export function NoteDiv({ node, ...p }: ComponentPropsWithoutRef<"div"> & { node?: any }) {
  const when = node?.properties?.dataLnWhen;
  return typeof when === "string" ? <Waits when={when}>{p.children}</Waits> : <div {...p} />;
}
/** {{rate:.2f}} in the words (src/livenote/values.ts). */
export function NoteValue({ value, children }: { value?: unknown; children?: ReactNode }) {
  const ctx = useContext(CodeContext), ref = useRef<HTMLSpanElement | null>(null), said = String(value ?? ""), ours = said.startsWith("{{") || isMark(said);
  useLayoutEffect(() => (ctx && ref.current && ours ? mountValue(ref.current, said, ctx.file) : undefined), [ctx, said]);
  return ours ? <span ref={ref} /> : <data value={said}>{children}</data>;
}
type Coded = HTMLElement & { lnCode?: string };
const placeKey = (p: Place | null) => (p ? `${p.side}${p.width ?? ""}` : "");

/** The viewer's `img`: whatever the note embeds, where its title says it stands. Any other image is the viewer's own. */
export function EmbedImg({ plain: Plain, ...props }: ComponentPropsWithoutRef<"img"> & { plain: ComponentType<any> }) {
  const ctx = useContext(CodeContext);
  const kind = typeof props.src === "string" ? embedKind(props.src) : "image";
  const place = placeOf(props.title);
  const own = kind === "image" || kind === "page" || kind === "web";
  if (!ctx || (own && !place && !isVc(ctx.file))) return <Plain {...props} />;
  if (own && !isVc(ctx.file))
    return (
      <Placed place={place}>
        <Plain {...props} title={kind === "page" ? props.title?.match(/(?:height|file)=\S+/g)?.join(" ") : undefined} />
      </Placed>
    );
  return <Embed file={ctx.file} src={props.src as string} alt={props.alt} title={props.title} />;
}
function Placed({ place, children }: { place: Place | null; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => applyPlace(ref.current!, place), [placeKey(place)]);
  return <span ref={ref} className="ln-placed">{children}</span>;
}
function Embed({ file, src, alt, title }: { file: string; src: string; alt?: string; title?: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const o = { src, alt: alt ?? "", title, file };
    const host = document.createElement("span"); // React keeps its own node; the embed owns this one
    ref.current.append(host);
    if (canSit() && isAlive(embedKind(src))) {
      host.className = "cm-page-widget";
      applyPlace(host, placeOf(title));
      const out = lodge(host, guestKey(o), embedGuest(o), (d) => d.show?.(o.alt, title));
      return () => (out(), host.remove());
    }
    const end = mountEmbed(host, o);
    return () => (end(), host.remove());
  }, [src, alt, title, file]);
  return <span ref={ref} className="ln-embed-slot not-prose" />;
}

let pages = 0;
/** The notes read without their code (this window's memory): the header's button and app/viewer's hideCode set it. */
const bare = new Set<string>(), bareFns = new Set<() => void>();
export function hideCode(file: string, on: boolean): void {
  if (on) bare.add(file);
  else bare.delete(file);
  for (const f of bareFns) f();
}
const useBare = (file: string) => useSyncExternalStore((f) => (bareFns.add(f), () => void bareFns.delete(f)), () => bare.has(file), () => false);
/** The style as he writes it, once he pauses and its braces close: a rule half typed would take the rest of the page's look
 *  away, and every letter of a colour would be a colour. */
function useSettled(css: string, file: string): string {
  const [now, set] = useState({ css, file });
  const mine = now.file === file ? now.css : css;
  useEffect(() => {
    if (now.file === file && now.css === css) return;
    if (now.file !== file) return set({ css, file });
    if (css.split("{").length !== css.split("}").length) return;
    const t = setTimeout(() => set({ css, file }), 250);
    return () => clearTimeout(t);
  }, [css, file, now]);
  return mine;
}
/** The page's own look: the note's `<!-- style … -->`, kept to this page (src/livenote/style.ts). Wraps either mode. */
export function NotePage({ file, content, children }: { file: string; content: string; children: ReactNode }) {
  const [id] = useState(() => `p${++pages}`), isBare = useBare(file), viewing = useStore((st) => st.mode) === "view", noCode = isBare && viewing;
  const css = useSettled(useMemo(() => noteStyle(content)?.css ?? "", [content]), file);
  const word = css ? longestWord(content) : 0;
  const text = useMemo(() => (css ? scopeCss(css, `[data-ln-page="${id}"]`, word) : ""), [css, id, word]);
  return (
    <div data-ln-page={id} data-ln-nocode={noCode ? "" : undefined} className="flex-1 min-h-0 flex flex-col">
      {text && <style>{text}</style>}
      {children}
    </div>
  );
}

/** In the header, only when the note has code that runs: Run all, or Stop while it runs. And, for a note with code or a
 *  look of its own, in the view: the page as a PDF beside it. */
export function NoteRunAll({ file, content }: { file: string; content: string }) {
  const runs = useMemo(() => isNote(file) && pythonBlocks(content).length > 0, [file, content]);
  const paper = useMemo(() => runs || !!noteStyle(content), [runs, content]);
  const view = useStore((st) => st.mode) === "view";
  const [said, setSaid] = useState("");
  const noCode = useBare(file);
  return (
    <>
      {paper && view && (
        <button type="button" data-offer="app/viewer.savePdf" disabled={said === "Printing…"} className="text-[11px] text-muted-foreground hover:text-foreground transition-colors" title="Save this page as a PDF beside the note (the code left out)" onClick={(e) => {
          e.stopPropagation();
          setSaid("Printing…");
          void import("./paper").then((m) => m.savePdf(file)).then(setSaid, (x) => setSaid(String((x as Error).message ?? x)));
        }}>{said || "PDF"}</button>
      )}
      {runs && view && (
        <button type="button" data-offer="app/viewer.hideCode" className="text-[11px] text-muted-foreground hover:text-foreground transition-colors" title="Read the page without its code, or with it" onClick={(e) => {
          e.stopPropagation();
          hideCode(file, !noCode);
        }}>{noCode ? "Show code" : "Hide code"}</button>
      )}
      {runs && <RunAll file={file} />}
    </>
  );
}
function RunAll({ file }: { file: string }) {
  const [s, setS] = useState<NoteSession | null>(null);
  useEffect(() => {
    const h = holdSession(file);
    setS(h.session);
    return h.release;
  }, [file]);
  const busy = useSyncExternalStore((f) => s?.subscribe(f) ?? (() => {}), () => !!s?.busy);
  const on = useSyncExternalStore((f) => s?.subscribe(f) ?? (() => {}), () => !!s && s.kernel !== "off");
  const cls = "text-[11px] text-muted-foreground hover:text-foreground transition-colors";
  const late = useSyncExternalStore((f) => s?.subscribe(f) ?? (() => {}), () => (s?.updating ? "Updating…" : s?.over.filter((n) => n.stale).map((n) => n.note.replace(/^.*\/|\.md$/g, "")).join(", ") ?? ""));
  return (
    <span className="flex items-center gap-3" data-el="ln-run-all">
      {late && (
        <button type="button" onMouseDown={(e) => e.preventDefault()} data-offer="box:python.update" className={`${cls} max-w-[340px] truncate`} title="These notes use what this one shares, and it changed since they ran. Run them again, in order." onClick={(e) => (e.stopPropagation(), void s?.updateOver())}>
          {s?.updating ? late : `Update ${late}`}
        </button>
      )}
      <button type="button" onMouseDown={(e) => e.preventDefault() /* the keys stay with the note */} data-offer="box:python.run" className={cls} title={busy ? "Stop what is running" : `Run every block, top to bottom (${shortcutHint("note.runAll")})`} onClick={(e) => (e.stopPropagation(), busy ? void s?.stop() : void s?.run("all"))}>
        {busy ? "Stop" : "Run all"}
      </button>
      {on && !busy && (
        <button type="button" onMouseDown={(e) => e.preventDefault() /* the keys stay with the note */} data-offer="box:python.stop" className={cls} title="Forget every variable and start Python again; the results on the page stay" onClick={(e) => (e.stopPropagation(), void s?.stop(true))}>
          Restart
        </button>
      )}
    </span>
  );
}
