// The view-mode side of a `.vc` note (src/plugins/viewer): the same results and embeds as the editor's, drawn into the
// viewer's rendered markdown; the page's own style (style.css), for both modes; and Run all in the header.
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { changedRev, useChangedFiles } from "../changedFiles";
import { hash, isVc, pythonBlocks, vcRoot } from "./blocks";
import { mountEmbed } from "./embeds";
import { mountResult } from "./resultView";
import { holdSession, type VcSession } from "./session";
import { scopeCss } from "./style";

type Ctx = { file: string; session: VcSession; lines: number[]; codes: string[] };
const VcContext = createContext<Ctx | null>(null);

/** Holds the note's session while the view shows it and gives it the note's blocks. */
export function VcProvider({ file, content, children }: { file: string; content: string; children: ReactNode }) {
  const [hold, setHold] = useState<ReturnType<typeof holdSession> | null>(null);
  useLayoutEffect(() => {
    const h = holdSession(file);
    setHold(h);
    return () => h.release();
  }, [file]);
  const blocks = useMemo(() => pythonBlocks(content), [content]);
  useLayoutEffect(() => hold?.session.setCodes(blocks.map((b) => b.code)), [hold, blocks]);
  const session = hold?.session ?? null;
  const ctx = useMemo(() => (session && session.file === file ? { file, session, lines: blocks.map((b) => b.line), codes: blocks.map((b) => b.code) } : null), [session, file, blocks]);
  return <VcContext.Provider value={ctx}>{children}</VcContext.Provider>;
}

/** The viewer's `pre`: a ```python block with its result under it. */
export function VcPre({ node, children, plain: Plain }: ComponentPropsWithoutRef<"pre"> & { node?: any; plain: React.ComponentType<any> }) {
  const ctx = useContext(VcContext);
  const cls = String(node?.children?.[0]?.properties?.className ?? "");
  const pre = <Plain node={node}>{children}</Plain>;
  if (!ctx || !/language-(python|py|python3)\b/i.test(cls)) return pre;
  return (
    <>
      {pre}
      <Result ctx={ctx} />
    </>
  );
}
function Result({ ctx }: { ctx: Ctx }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { session } = ctx;
  useLayoutEffect(() => {
    const host = ref.current!;
    // Its place among the note's python blocks, read off the page: the renderer keeps no line numbers through raw HTML.
    const index = () => Array.from(host.closest("[data-note-widgets]")?.querySelectorAll('[data-vc-block]') ?? []).indexOf(host);
    const v = mountResult(host, session, index);
    return () => v.destroy();
  }, [session]);
  return <div ref={ref} data-vc-block className="not-prose" />;
}

/** The viewer's `img`: whatever the note embeds. */
export function VcImg({ src, alt, title }: ComponentPropsWithoutRef<"img">) {
  const ctx = useContext(VcContext);
  const ref = useRef<HTMLSpanElement | null>(null);
  const file = ctx?.file;
  useEffect(() => {
    if (!ref.current || !file || typeof src !== "string") return;
    const host = document.createElement("span"); // React keeps its own node; the embed owns this one
    ref.current.append(host);
    const end = mountEmbed(host, { src, alt: alt ?? "", title, file });
    return () => (end(), host.remove());
  }, [src, alt, title, file]);
  return <span ref={ref} className="vc-embed-slot not-prose" />;
}

/** The page's own look: Name.vc/style.css, kept to this note (src/vc/style.ts). Wraps either mode. */
export function VcPage({ file, children }: { file: string; children: ReactNode }) {
  const css = `${vcRoot(file)}/style.css`;
  const rev = useChangedFiles((s) => changedRev(s, css));
  const [text, setText] = useState("");
  const id = `vc${hash(vcRoot(file))}`;
  useEffect(() => {
    let live = true;
    invoke<string>("read_text_file", { path: css }).then((t) => live && setText(scopeCss(t, `[data-vc-page="${id}"]`)), () => live && setText(""));
    return () => void (live = false);
  }, [css, rev, id]);
  return (
    <div data-vc-page={id} className="vc-page flex-1 min-h-0 flex flex-col">
      {text && <style>{text}</style>}
      {children}
    </div>
  );
}

/** In the header, only when the note has code: Run all, or Stop while it runs. */
export function VcRunAll({ file, content }: { file: string; content: string }) {
  if (!isVc(file) || !/^ {0,3}(```|~~~)\s*py/im.test(content)) return null;
  return <RunAll file={file} />;
}
function RunAll({ file }: { file: string }) {
  const [s, setS] = useState<VcSession | null>(null);
  useEffect(() => {
    const h = holdSession(file);
    setS(h.session);
    return h.release;
  }, [file]);
  const busy = useSyncExternalStore((f) => s?.subscribe(f) ?? (() => {}), () => !!s?.busy);
  const on = useSyncExternalStore((f) => s?.subscribe(f) ?? (() => {}), () => !!s && s.kernel !== "off");
  const cls = "text-[11px] text-muted-foreground hover:text-foreground transition-colors";
  return (
    <span className="flex items-center gap-3" data-el="vc-run-all">
      <button type="button" data-offer="box:vc.run" className={cls} title={busy ? "Stop what is running" : "Run every block, top to bottom (Ctrl+Shift+Enter)"} onClick={(e) => (e.stopPropagation(), busy ? void s?.stop() : void s?.run("all"))}>
        {busy ? "Stop" : "Run all"}
      </button>
      {on && !busy && (
        <button type="button" data-offer="box:vc.run" className={cls} title="Forget every variable and start Python again; the results on the page stay" onClick={(e) => (e.stopPropagation(), void s?.stop(true))}>
          Restart
        </button>
      )}
    </span>
  );
}
