// A vault .html linked in a chat message, live and interactive in the bubble
// (src/inlineHtml.ts): a sandboxed srcdoc iframe (scripts, no same-origin, CSP:
// nothing from the network), sized to its content by its own reports; its header drags it into the tiles (Carl 12-24: no
// "Open in viewer" button). The page's bytes come the way ChatImage's do (box
// conversation: the box's file route; local: the vault on disk).
import { createElement, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { inlineChanged, registerInlineFrame } from "./inlineFrames";
import { invoke } from "@tauri-apps/api/core";
import { createRoot } from "react-dom/client";
import { Maximize2, Minimize2, PanelRight } from "lucide-react";
import { useStore } from "./store";
import { readChatImage } from "./chatImage";
import { localPathFromUrl } from "./mdPipeline";
import { aloud, watchAloud } from "./speakAloud";
import { boxLinkFor, fetchBoxFile } from "./boxChat";
import { insideVault, LIVE_CONV_ATTR, pageIsLive, parseLiveMount, vaultRelative } from "./liveBridge";
import { useChatScope } from "./chatScope";
import { taskState } from "./backgroundTasks";
import { PluginMount } from "./PluginMount";
import { PluginOff } from "./PluginOff";
import { usePluginDesired } from "./pluginSupervisorApp";
import { isNewestEmbed, newestEmbed, registerEmbed, subscribeEmbeds } from "./inlineEmbeds";
import { changedRev, useChangedFiles } from "./liveReload";
import { appPageTheme, PAGE_FRAME_ATTR, PAGE_FRAME_ALLOW } from "./pageTheme";
import { isTheme } from "./firstTheme";
import { useHeldDoc } from "./pageHold";
import { embedRelativeImages, joinPagePath, relativeAssetRefs, planPageAssets, pageMediaRequest, assetMime, PAGE_MEDIA_MSG, frameHeight, inlineHtmlCollapses, inlineHtmlDocument, inlineHtmlReport, inlineHtmlThrew, parseFrameHint, parseFrameHintFromHtml, HTML_MAX_H, HTML_MIN_FRAME_H, type FrameHint, type FrameReport } from "./inlineHtml";

let appStyles: Promise<string> | null = null;

/** The running app's own stylesheet, as text, with its latin Inter/JetBrains faces as data: URLs
 *  (the frame's CSP allows fonts only from data:). Read once per app run. */
export function appStylesText(): Promise<string> {
  if (appStyles) return appStyles;
  appStyles = (async () => {
    const parts: string[] = [];
    const fonts: Promise<string>[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSFontFaceRule) {
          if (/url\(["']?data:/.test(rule.cssText)) { parts.push(rule.cssText); continue; }
          const m = /url\(["']?([^"')]+-latin-\d+-normal[^"')]*\.woff2)["']?\)/.exec(rule.cssText);
          if (!m) continue;
          const href = new URL(m[1]!, sheet.href ?? location.href).href;
          fonts.push(fetch(href).then((r) => r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))).then((b) => new Promise<string>((ok) => {
            const fr = new FileReader();
            fr.onload = () => ok(rule.cssText.replace(/src:[^;}]+/, `src: url(${String(fr.result)}) format("woff2")`));
            fr.onerror = () => ok("");
            fr.readAsDataURL(b);
          })).catch(() => ""));
          continue;
        }
        parts.push(rule.cssText);
      }
    }
    return [...(await Promise.all(fonts)), ...parts].join("\n");
  })();
  return appStyles;
}

const themeNow = () => { const t = document.documentElement.dataset.theme; return isTheme(t) ? t : "graphite"; };

/** The frame's height (src/inlineHtml.ts frameHeight): the page's request (meta / markdown title), else a 16:10 default
 *  that a full-height page keeps and a short content-sized page shrinks from; a drag overrides all of it. */
function useFrameHeight(frame: React.RefObject<HTMLIFrameElement | null>, hint: FrameHint | null, drag: number | null, fallback: FrameHint | null = null): number {
  const [report, setReport] = useState<FrameReport | null>(null);
  const [width, setWidth] = useState(0);
  const [vh, setVh] = useState(() => window.innerHeight);
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const r = inlineHtmlReport(e.data);
      if (r) setReport(r);
    };
    const onResize = () => setVh(window.innerHeight);
    window.addEventListener("message", onMsg);
    window.addEventListener("resize", onResize);
    const el = frame.current;
    const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => setWidth(el.clientWidth)) : null;
    if (el) { ro?.observe(el); setWidth(el.clientWidth); }
    return () => { window.removeEventListener("message", onMsg); window.removeEventListener("resize", onResize); ro?.disconnect(); };
  }, [frame]);
  return drag ?? frameHeight({ width, vh, report, hint: hint ?? report?.hint ?? fallback });
}

const focusFrame = (f: HTMLIFrameElement | null) => { f?.focus(); try { f?.contentWindow?.focus(); } catch { /* sandboxed: the page focuses itself on click */ } };

function Frame({ doc, title, live, conv, hint, fallback, big, drag }: { doc: string; title: string; live?: string; conv?: string | null; hint: FrameHint | null; fallback?: FrameHint | null; big: boolean; drag: number | null }) {
  const ref = useRef<HTMLIFrameElement | null>(null);
  const h = useFrameHeight(ref, hint, drag, fallback);
  return (
    <iframe
      ref={ref}
      srcDoc={doc}
      title={title}
      sandbox="allow-scripts"
      allow={PAGE_FRAME_ALLOW}
      allowFullScreen
      referrerPolicy="no-referrer"
      data-el="chat-html"
      {...{ [PAGE_FRAME_ATTR]: "" }}
      {...(live ? { "data-vc-live": live } : {})}
      {...(live && conv ? { [LIVE_CONV_ATTR]: conv } : {})}
      className={`w-full block border-0 bg-background ${big ? "flex-1 min-h-0" : ""}`}
      style={big ? undefined : { height: h }}
    />
  );
}

/** The vault path the viewer knows this page by. */
function viewerPath(src: string, vault: string | null): string {
  const cleaned = localPathFromUrl(src).replace(/^\.\/+/, "");
  const absolute = /^([a-zA-Z]:[\/\\]|[\/\\])/.test(cleaned);
  return absolute || !vault ? cleaned : `${vault}${vault.includes("\\") ? "\\" : "/"}${cleaned}`;
}

const samePath = (a: string | null | undefined, b: string) => !!a && a.replace(/\\/g, "/") === b.replace(/\\/g, "/");

/** The page opens in the file viewer like a file clicked in the tree (HtmlView renders it live); fullscreen chat leaves
 *  fullscreen, which has no viewer. `html`: the bytes the chat already read (box or disk). */
function openInViewer(src: string, html: string, vault: string | null): void {
  const path = viewerPath(src, vault);
  const st = useStore.getState();
  if (st.chatFullscreen) st.toggleChatFullscreen();
  // Already open in a pane: bring that pane forward instead of loading the page a second time.
  const pane = st.panes.find((p) => samePath(p.file, path));
  if (pane) st.setActivePane(pane.id);
  else st.setCurrentFile(path, html);
}

/** What the inline-html renderer decides (its options, src/plugins/chat-rows/options.ts); absent: as it always was. */
export type InlineHtmlChoices = {
  /** "viewer": only a line that opens it in the viewer, never the live page here. */
  placement?: "inline" | "viewer";
  /** Fold to that line while the viewer shows the same page beside the chat. */
  foldInViewer?: boolean;
  /** The frame's size when the page and the reply ask none ("auto", or "aspect=W/H" / "height=N"). */
  size?: string;
};

/** The one-line row that stands for a page in the chat: opens (or brings forward) the page in the viewer. */
function OpenInViewerRow({ name, onOpen }: { name: string; onOpen: () => void }) {
  return (
    <button data-offer="app/chat-rows.inline" type="button" onClick={onOpen} className="flex items-center gap-1.5 my-2 px-2 py-1 rounded-md border border-border/60 bg-muted/40 text-[11.5px] text-muted-foreground hover:text-foreground max-w-full" data-el="chat-html-in-viewer" title="Bring it to the front in the viewer">
      <PanelRight className="h-3 w-3 shrink-0" /> <span className="truncate">In the viewer: {name}</span>
    </button>
  );
}

/** How a page in a note reads its bytes: the note is a file on this disk, so the page and its siblings are read from it
 *  first (as the note's images are), the box's copy only for one the sync has not brought yet (readForPane's order). */
function noteIo(vaultPath: string | null) {
  const box = async (path: string) => {
    const link = await boxLinkFor(vaultPath);
    return link ? fetchBoxFile(link, vaultRelative(path, vaultPath)).catch(() => null) : null;
  };
  return {
    local: async (path: string): Promise<ArrayLike<number>> => {
      try { return await invoke<number[]>("read_binary_file", { path }); } catch (e) {
        const bytes = insideVault(path, vaultPath) ? await box(path) : null;
        if (!bytes) throw e;
        return bytes;
      }
    },
    box: async () => null,
  };
}

function LiveInlineHtml({ src, alt, sizeHint, placement = "inline", foldInViewer = true, size = "auto", inNote = false }: { src: string; alt?: string; sizeHint?: string; inNote?: boolean } & InlineHtmlChoices) {
  const [big, setBig] = useState(false);
  const [drag, setDrag] = useState<number | null>(null);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const vaultPath = useStore((s) => s.vaultPath);
  const files = useStore((s) => s.files);
  // The chat this copy is shown in (a chat tile's own, else the open one): the page's vc.chat follows it, and the box
  // reads the page from that chat's files.
  const scope = useChatScope();
  const convId = useStore((s) => scope ?? s.activeConversationId);
  // Collapse only while chat and the viewer showing this file are on screen together (inlineHtmlCollapses).
  const inViewer = useStore((s) => {
    if (!foldInViewer) return false;
    const path = viewerPath(src, s.vaultPath);
    return inlineHtmlCollapses(s, samePath(s.currentFile, path) || s.panes.some((p) => samePath(p.file, path)));
  });
  // `raw`: the file as written (the viewer gets it when media is handed off, it reads the files itself); `media`: too-big video/audio the frame asks for (pageMediaScript).
  const [state, setState] = useState<{ key: string; html: string | null; css: string; raw?: string | null; media?: Map<string, ArrayLike<number>> } | null>(null);
  // A note's copy reads from the disk, whichever chat is open (noteIo).
  const key = JSON.stringify([src, vaultPath, inNote ? null : convId]);
  // The page changed under us (an edit saved in the viewer, the agent's write, a box sync): re-read it, once the
  // writes settle. The previous page stays on screen meanwhile and the frame keeps its height, so it is one quiet reload.
  const rev = useChangedFiles((s) => changedRev(s, viewerPath(src, vaultPath)));
  // Read aloud, a page is in the chat before its worker has written it: looked for until it is there.
  const making = useSyncExternalStore(watchAloud, () => aloud().chat !== null && aloud().chat === convId);
  const [look, setLook] = useState(0);
  // The viewer's own copy of this page (an unsaved or just-saved edit there), the freshest there is.
  const shown = useStore((s) => {
    const path = viewerPath(src, s.vaultPath);
    const pane = s.panes.find((p) => samePath(p.file, path));
    return pane ? pane.content : samePath(s.currentFile, path) ? s.currentContent : null;
  });
  useEffect(() => {
    if (shown === null) return;
    const t = setTimeout(() => setState((st) => (st && st.html !== shown ? { ...st, html: shown } : st)), 400);
    return () => clearTimeout(t);
  }, [shown]);

  useEffect(() => {
    let cancelled = false;
    const wait = rev && !look ? 300 : 0;
    const timer = setTimeout(() => void (async () => {
      const cleaned = localPathFromUrl(src);
      const io = inNote ? noteIo(vaultPath) : { local: (path: string) => invoke<number[]>("read_binary_file", { path }), box: async () => { const link = await boxLinkFor(vaultPath); return link ? (path: string) => (convId ? fetchBoxFile(link, path, convId) : Promise.resolve(null)) : null; } };
      const [page, css] = await Promise.all([
        readChatImage(cleaned, vaultPath, files, io).catch(() => null),
        appStylesText().catch(() => ""),
      ]);
      if (cancelled) return;
      let html = page ? new TextDecoder().decode(new Uint8Array(page.bytes)) : null;
      const raw = html;
      const media = new Map<string, ArrayLike<number>>();
      if (html) {
        // Relative images, video and audio beside the page: small ones become data: URIs (the frame's CSP loads nothing
        // else); too-big media is handed to the frame on its request (planPageAssets, the message listener below).
        const dir = cleaned.replace(/[?#].*$/, "").split("/").slice(0, -1).join("/");
        const read = new Map<string, ArrayLike<number>>();
        const refs = relativeAssetRefs(html);
        await Promise.all(refs.map(async (ref) => {
          const at = joinPagePath(dir, ref);
          const r = at === null ? null : await readChatImage(at, vaultPath, files, io).catch(() => null);
          if (r) read.set(ref, r.bytes);
        }));
        if (cancelled) return;
        // In the page's order, so the budget goes to what comes first.
        const sizes = new Map(refs.filter((r) => read.has(r)).map((r) => [r, read.get(r)!.length] as const));
        const plan = planPageAssets(sizes);
        for (const ref of plan.handoff) media.set(ref, read.get(ref)!);
        html = embedRelativeImages(html, new Map([...read].filter(([r]) => plan.inline.has(r))), plan.handoff);
      }
      // A failed re-read keeps the page that is showing; an identical one changes nothing.
      setState((st) => (st && st.key === key && (html === null || st.html === html) ? st : { key, html, css, raw, media }));
    })(), wait);
    return () => { cancelled = true; clearTimeout(timer); };
    // `files` only helps a local chat find a moved file; a new index is not a new page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, rev, look]);
  const missing = making && state?.key === key && state.html === null;
  useEffect(() => {
    if (!missing) return;
    const t = setTimeout(() => setLook((n) => n + 1), 1_500);
    return () => clearTimeout(t);
  }, [missing, look]);

  // The frame's request for a handed-off video/audio file: a copy of its bytes, only to this page's own frame.
  const media = state?.key === key ? state.media : undefined;
  useEffect(() => {
    if (!media?.size) return;
    const onMsg = (e: MessageEvent) => {
      const frame = wrapRef.current?.querySelector("iframe");
      const ref = pageMediaRequest(e.data);
      if (!frame || e.source !== frame.contentWindow || ref === null) return;
      const bytes = media.get(ref);
      if (!bytes) return;
      const buf = Uint8Array.from(bytes).buffer;
      frame.contentWindow?.postMessage({ type: PAGE_MEDIA_MSG, ref, buf, mime: assetMime(ref) }, "*", [buf]);
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [media]);

  // A page in the vault (a relative path, no ..) is a live page (src/liveBridge.ts), manifest or not: window.vc, its
  // state, and Carl's input in it recorded for the agent (PluginRead {plugin: <its path>}).
  const pagePath = (() => { const p = localPathFromUrl(src); return pageIsLive(p, vaultPath) ? p : null; })();
  const live = state?.key === key ? state : null;
  const fresh = useMemo(() => (live?.html != null ? inlineHtmlDocument(live.html, { css: live.css, theme: themeNow(), pageTheme: appPageTheme(), live: pagePath !== null }) : null), [live, pagePath]);
  // Not swapped under him while he is using it (src/pageHold.ts).
  const doc = useHeldDoc(() => wrapRef.current?.querySelector("iframe"), fresh, key);
  // Read aloud, a first version that throws as it starts stays "Making…" while a worker is still on it: the next one shows.
  const [threw, setThrew] = useState<string | null>(null);
  useEffect(() => {
    if (!making || !doc) return;
    const onMsg = (e: MessageEvent) => {
      const frame = wrapRef.current?.querySelector("iframe");
      if (frame && e.source === frame.contentWindow && inlineHtmlThrew(e.data)) setThrew(doc);
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [making, doc]);
  const working = useStore((s) => making && (s.conversations.find((c) => c.id === convId)?.subagents ?? []).some((t) => taskState(t) === "running"));
  const unready = working && doc !== null && threw === doc;
  const name = src.split(/[\\/]/).pop()?.split(/[?#]/)[0] ?? src;
  const title = alt || name;
  // A vault page is a plugin: stopped by the supervisor (src/pluginSupervisorApp.ts), its copy here is taken down too.
  const desired = usePluginDesired(pagePath);
  // What it shows and its buttons, for app/chat-rows' inline state and action (src/inlineFrames.ts).
  const idRef = useRef(`html:${Math.random().toString(36).slice(2, 9)}`);
  const liveRef = useRef({ src, title, big, drag, inViewer, placement, live, vaultPath, inNote });
  liveRef.current = { src, title, big, drag, inViewer, placement, live, vaultPath, inNote };
  useEffect(
    () =>
      registerInlineFrame({
        id: idRef.current,
        kind: "html",
        state: () => {
          const l = liveRef.current;
          return { page: l.src, title: l.title, larger: l.big, height: l.drag, inViewer: l.inViewer || l.placement === "viewer", ...(l.inNote ? { in: "note" } : {}) };
        },
        act: {
          larger: (a) => {
            setBig(a.on !== false);
            setTimeout(() => focusFrame(wrapRef.current?.querySelector("iframe") ?? null), 0);
          },
          resize: (a) => setDrag(Math.max(HTML_MIN_FRAME_H, Math.min(HTML_MAX_H, Math.round(Number(a.height))))),
          openInViewer: () => {
            const l = liveRef.current;
            openInViewer(l.src, (l.live?.media?.size ? l.live.raw : l.live?.html) ?? "", l.vaultPath);
          },
        },
      }),
    [],
  );
  useEffect(() => inlineChanged());
  if (pagePath !== null && desired?.state === "stopped") {
    return (
      <span className="block my-2 rounded-md border border-border/60 bg-muted/40" data-el="chat-html-wrap">
        <PluginOff path={pagePath} desired={desired} />
      </span>
    );
  }

  if (!live || (pagePath !== null && desired === null)) return <span className="block text-[11.5px] text-muted-foreground italic" data-el="chat-html-loading">Loading {name}…</span>;
  // Read aloud, the page is shown before its worker has written it: it appears here by itself (changedRev).
  if (doc === null && making) return <span className="block text-[11.5px] text-muted-foreground italic" data-el="chat-html-making">Making {title}…</span>;
  if (doc === null) {
    return (
      <span className="text-muted-foreground italic text-[11.5px] border border-dashed border-border/60 rounded px-1.5 py-0.5 inline-block">
        ⚠ page not found: {src}{alt ? ` (${alt})` : ""}
      </span>
    );
  }
  // Chat and viewer both showing this file: one live copy, not two. Closing the file or hiding either side brings the
  // inline page back. Placed in the viewer: always this one row.
  if (inViewer || placement === "viewer") return <OpenInViewerRow name={name} onOpen={() => openInViewer(src, (live.media?.size ? live.raw : live.html) ?? "", vaultPath)} />;
  const inProcess = live.html != null && parseLiveMount(live.html) === "in-process";
  const hint = parseFrameHint(sizeHint) ?? parseFrameHintFromHtml(live.html ?? "");
  // The renderer's size: only when neither the reply nor the page (its meta, or what it reports) asks one.
  const fallback = size === "auto" ? null : parseFrameHint(size);
  const toggleBig = () => {
    setBig((v) => !v);
    // The same element stays mounted (only its layout changes), so the page keeps its state; give it the keys.
    setTimeout(() => focusFrame(wrapRef.current?.querySelector("iframe") ?? null), 0);
  };
  const startDrag = (e: React.PointerEvent<HTMLSpanElement>) => {
    const f = wrapRef.current?.querySelector("iframe");
    if (!f) return;
    e.preventDefault();
    const y0 = e.clientY, h0 = f.getBoundingClientRect().height;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => setDrag(Math.max(HTML_MIN_FRAME_H, Math.min(HTML_MAX_H, Math.round(h0 + ev.clientY - y0))));
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
  };
  return (<>
    {unready && <span className="block text-[11.5px] text-muted-foreground italic" data-el="chat-html-making">Making {title}…</span>}
    <span ref={wrapRef} style={unready ? { display: "none" } : undefined} className={big ? "fixed inset-3 top-12 z-[60] flex flex-col rounded-md border border-border bg-background shadow-2xl overflow-hidden" : "block my-2 rounded-md border border-border/60 overflow-hidden"} data-el="chat-html-wrap" data-big={big ? "" : undefined}>
      {/* The header bar drags the page into the tiles (src/tileDrag.ts startPageDrag), as the docked chat's header. */}
      <span className="flex items-center gap-2 px-2 py-1 border-b border-border/60 bg-muted/40 text-[11px] text-muted-foreground shrink-0 cursor-grab" data-el="chat-html-head" data-page={viewerPath(src, vaultPath)} data-title={title}>
        <span className="truncate flex-1" title={`${src} (drag into the viewer)`}>{title}</span>
        {!inProcess && <button data-offer="app/chat-rows.inline" type="button" onClick={toggleBig} className="inline-flex items-center gap-1 hover:text-foreground" data-el="chat-html-larger" title={big ? "Back to the chat" : "Show the page large"}>
          {big ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />} {big ? "Smaller" : "Larger"}
        </button>}
      </span>
      {inProcess ? (
        // A page that declares an in-process mount runs in the app itself (src/mountHost.ts), not in a frame.
        <PluginMount html={live.html ?? ""} path={pagePath ?? localPathFromUrl(src)} className="block bg-background" />
      ) : (
        <Frame doc={doc} title={title} live={pagePath ?? undefined} conv={convId} hint={hint} fallback={fallback} big={big} drag={drag} />
      )}
      {!big && !inProcess && (
        <span className="block h-1.5 cursor-ns-resize bg-muted/40 hover:bg-muted border-t border-border/40 touch-none" data-el="chat-html-resize" title="Drag to resize" onPointerDown={startDrag} onDoubleClick={() => setDrag(null)} />
      )}
    </span>
  </>);
}

/** One live copy of a file in the feed: the newest embed is live (follows edits and the theme); older embeds of the same
 *  file are a static row that jumps to the live one. */
export const InlineHtmlFrame = memo(function InlineHtmlFrame({ src, alt, sizeHint, ...choices }: { src: string; alt?: string; sizeHint?: string } & InlineHtmlChoices) {
  const vaultPath = useStore((s) => s.vaultPath);
  const file = viewerPath(src, vaultPath);
  const ref = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => (ref.current ? registerEmbed(file, ref.current) : undefined), [file]);
  const newest = useSyncExternalStore(subscribeEmbeds, () => isNewestEmbed(file, ref.current));
  const name = src.split(/[\\/]/).pop()?.split(/[?#]/)[0] ?? src;
  return (
    <span ref={ref} className="block" data-el="chat-html-embed">
      {newest ? (
        <LiveInlineHtml src={src} alt={alt} sizeHint={sizeHint} {...choices} />
      ) : (
        <button data-offer="app/chat-rows.scrollTo" type="button" onClick={() => ref.current && newestEmbed(file, ref.current)?.scrollIntoView({ block: "center", behavior: "smooth" })} className="flex items-center gap-1.5 my-2 px-2 py-1 rounded-md border border-border/60 bg-muted/40 text-[11.5px] text-muted-foreground hover:text-foreground max-w-full" data-el="chat-html-older" title="A newer copy of this page is further down: that one is live">
          <PanelRight className="h-3 w-3 shrink-0" /> <span className="truncate">{alt || name} · older version, go to the latest</span>
        </button>
      )}
    </span>
  );
});

/** A vault .html in a Markdown note (`![label](page.html)`, in edit mode src/livePreview.ts, in view mode the viewer's
 *  image renderer): the same live page a chat shows, its src resolved against the note's folder. Inside the vault it is
 *  known by its vault path, as everywhere else (its vc.state, the record of Carl's input, PluginRead). Not one of the
 *  chat's embeds (src/inlineEmbeds.ts): a note's copy never folds into an "older version" row. */
export function NotePageEmbed({ path, alt, sizeHint }: { path: string; alt?: string; sizeHint?: string }) {
  const vaultPath = useStore((s) => s.vaultPath);
  const src = insideVault(path, vaultPath) ? vaultRelative(path, vaultPath) : path;
  return (
    <span className="block" data-el="note-html-embed">
      <LiveInlineHtml src={src} alt={alt} sizeHint={sizeHint} foldInViewer={false} inNote />
    </span>
  );
}

/** NotePageEmbed in an element of its own (the live editor's widget, src/livePreview.ts PageWidget). */
export function mountNotePage(el: HTMLElement, path: string, alt?: string, sizeHint?: string): { unmount(): void } {
  const root = createRoot(el);
  root.render(createElement(NotePageEmbed, { path, alt, sizeHint }));
  return root;
}
