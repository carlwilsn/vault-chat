import { useEffect, useMemo, useRef, useState } from "react";
import { useHeldDoc } from "./pageHold";
import { aloud } from "./speakAloud";
import { rewriteAssetUrls, resolveRelative, pageBaseUrl, withBase } from "./htmlAssets";
import { invoke } from "@tauri-apps/api/core";
import { isUnreadableAsText } from "./fileKind";
import { openUrl, isExternalHref } from "./opener";
import { InlineEditPrompt, type InlineEditRequest } from "./InlineEditPrompt";
import { useStore } from "./store";
import { insideVault, pageIsLive, parseLiveMount, vaultRelative } from "./liveBridge";
import { PluginMount } from "./PluginMount";
import { PluginOff } from "./PluginOff";
import { usePluginDesired } from "./pluginSupervisorApp";
import { reportScroll, scrollHtmlWith } from "./scrollTarget";
import { marksIn } from "./voiceMark";
import { decodeTarget } from "./viewTarget";
import { appPageTheme, PAGE_FRAME_ATTR, PAGE_FRAME_ALLOW } from "./pageTheme";
import { injectHeadScripts } from "./pageHead";
import { useAppMode } from "./useAppMode";
import { usePageDrive } from "./pageDrive";
import { isBoxPath } from "./boxFiles";
import { boxLinkFor, fetchBoxFile } from "./boxChat";
import { embedRelativeImages, joinPagePath, planPageAssets, relativeAssetRefs } from "./inlineHtml";
// The open vault, registered once with the vcpage protocol (vault_page.rs):
// its index in page URLs, or null where there is no protocol (the preview,
// a host without it) and pages keep the markup rewrite.
const pageRoots = new Map<string, Promise<number | null>>();
function pageRoot(vault: string): Promise<number | null> {
  let p = pageRoots.get(vault);
  if (!p) {
    p = invoke<number>("vault_page_root", { root: vault }).then(
      (i) => (typeof i === "number" ? i : null),
      (err) => {
        console.warn("[html] vault pages load without their folder:", err);
        return null;
      },
    );
    pageRoots.set(vault, p);
  }
  return p;
}
const settledRoots = new Map<string, number | null>();

/** The page's folder as its base URL (null: no base); undefined while the vault registers. */
function usePageBase(path: string | null | undefined): string | null | undefined {
  const vault = useStore((s) => s.vaultPath);
  const [, rerender] = useState(0);
  useEffect(() => {
    if (!vault || settledRoots.has(vault)) return;
    let live = true;
    void pageRoot(vault).then((i) => {
      settledRoots.set(vault, i);
      if (live) rerender((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [vault]);
  if (!vault || !path) return null;
  if (!settledRoots.has(vault)) return undefined;
  const i = settledRoots.get(vault);
  return i == null ? null : pageBaseUrl(i, vault, path);
}

/** Ask the page (SCROLL_BRIDGE) and wait for its answer; resent until the page's bridge is up (a page still loading). */
function askFrame<T>(frame: () => HTMLIFrameElement | null, msg: Record<string, unknown>, pick: (d: any) => T | undefined, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: T | null) => {
      if (done) return;
      done = true;
      window.removeEventListener("message", onMsg);
      clearInterval(resend);
      clearTimeout(stop);
      resolve(v);
    };
    const onMsg = (e: MessageEvent) => {
      if (e.source !== frame()?.contentWindow) return;
      const v = pick(e.data);
      if (v !== undefined) finish(v);
    };
    const send = () => {
      try {
        frame()?.contentWindow?.postMessage(msg, "*");
      } catch {
        /* the frame is between documents: the next send */
      }
    };
    window.addEventListener("message", onMsg);
    const resend = setInterval(send, 400);
    const stop = setTimeout(() => finish(null), ms);
    send();
  });
}

let scrollReq = 0;

/** ScrollTo on an HTML page: an id, a section (heading or in-page link) by its text or slug, else the first place the phrase appears. */
export async function scrollHtml(frame: () => HTMLIFrameElement | null, anchor: string, path: string): Promise<string> {
  return scrollHtmlWith((msg, pick, ms) => askFrame(frame, msg, pick, ms), decodeTarget(anchor), path, ++scrollReq);
}

/** A page this laptop does not have (the box's copy, src/boxFiles.ts readForPane: not synced yet, or machine-local
 *  .vault-chat/local/): its relative images and media come from the box as well, embedded as data: URIs the way a page
 *  in a chat gets them (src/InlineHtmlFrame.tsx). null: nothing to add (on this disk, or no such files). */
function useBoxAssets(content: string, path: string | null | undefined, vault: string | null): string | null {
  const [got, setGot] = useState<{ content: string; html: string } | null>(null);
  useEffect(() => {
    const refs = relativeAssetRefs(content);
    if (!path || !vault || isBoxPath(path) || !refs.length || !insideVault(path, vault)) return;
    let cancelled = false;
    void (async () => {
      if (await invoke<boolean>("path_exists", { path }).catch(() => true)) return;
      const link = await boxLinkFor(vault);
      if (!link || cancelled) return;
      const dir = vaultRelative(path, vault).split("/").slice(0, -1).join("/");
      const read = new Map<string, Uint8Array>();
      await Promise.all(refs.map(async (ref) => {
        const at = joinPagePath(dir, ref);
        const bytes = at === null ? null : await fetchBoxFile(link, at).catch(() => null);
        if (bytes) read.set(ref, bytes);
      }));
      if (cancelled || !read.size) return;
      const plan = planPageAssets(new Map(refs.filter((r) => read.has(r)).map((r) => [r, read.get(r)!.length] as const)), { handoff: false });
      setGot({ content, html: embedRelativeImages(content, new Map([...read].filter(([r]) => plan.inline.has(r)))) });
    })();
    return () => {
      cancelled = true;
    };
  }, [content, path, vault]);
  return got && got.content === content ? got.html : null;
}

export function HtmlView({ content, path }: { content: string; path?: string | null }) {
  // The page's last scroll (reported by scrollKeeper); a new path starts at the top.
  const scrollRef = useRef<{ path: string | null | undefined; y: number }>({ path, y: 0 });
  if (scrollRef.current.path !== path) scrollRef.current = { path, y: 0 };
  // The page loads its own files as from its folder: a base at that folder
  // (relative URLs in markup, CSS and script alike); the markup rewrite only
  // for absolute paths, or for a page with no base.
  const base = usePageBase(path);
  // A page inside the vault is a live page, manifest or not: window.vc (src/liveBridge.ts), answered by the app, so its
  // state and Carl's input in it reach the agent.
  const vaultRoot = useStore((s) => s.vaultPath);
  const live = pageIsLive(path, vaultRoot);
  // A page that declares an in-process mount runs in the app itself (src/mountHost.ts), not in a frame.
  const inProcess = parseLiveMount(content) === "in-process";
  // A vault page is a plugin (its id: its vault path): the supervisor may have it stopped (src/pluginSupervisorApp.ts).
  const pluginId = path && insideVault(path, vaultRoot) ? vaultRelative(path, vaultRoot) : null;
  const desired = usePluginDesired(pluginId);
  const off = pluginId !== null && desired?.state === "stopped";
  // Not known yet whether it runs: nothing of it is shown (a plugin turned off is never painted).
  const pending = pluginId !== null && desired === null;
  const fromBox = useBoxAssets(content, path, vaultRoot);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const fresh = useMemo(() => {
    if (base === undefined) return null;
    const page = fromBox ?? content;
    const html = path ? rewriteAssetUrls(page, path, !base) : page;
    return injectHeadScripts(base ? withBase(html, base) : html, appPageTheme(), scrollRef.current.y, live);
  }, [content, fromBox, path, base, live]);
  // Not swapped under him while he is using it (src/pageHold.ts).
  const srcDoc = useHeldDoc(() => iframeRef.current, fresh, path ?? "", () => !!aloud().chat);
  const mode = useAppMode();
  usePageDrive(iframeRef, path, srcDoc);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [marqueeOn, setMarqueeOn] = useState(false);
  const [marquee, setMarquee] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);
  const marqueeStartRef = useRef<{ x: number; y: number } | null>(null);
  const pendingCaptureRef = useRef<{
    anchor: InlineEditRequest["anchor"];
  } | null>(null);
  const [inlineAsk, setInlineAsk] = useState<InlineEditRequest | null>(null);

  useEffect(() => {
    const onToggle = () => setMarqueeOn((v) => !v);
    window.addEventListener("vc-marquee-toggle", onToggle);
    return () => window.removeEventListener("vc-marquee-toggle", onToggle);
  }, []);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) return;
      const sy = (e.data as { __vc_scroll?: unknown } | null)?.__vc_scroll;
      if (typeof sy === "number") {
        scrollRef.current.y = sy;
        return;
      }
      const data = e.data as {
        __vc_open_url?: unknown;
        __vc_open_path?: unknown;
        __vc_marquee_result?: { text?: unknown; before?: unknown; after?: unknown };
      } | null;
      if (typeof data?.__vc_open_path === "string" && path) {
        const rel = data.__vc_open_path.replace(/^file:\/\/\/?/, "").split("#")[0].split("?")[0];
        if (rel) {
          const target = /^([a-zA-Z]:[\/\\]|[\/\\])/.test(rel) ? rel : resolveRelative(path, decodeURIComponent(rel));
          void (async () => {
            try {
              const content = isUnreadableAsText(target) ? "" : await invoke<string>("read_text_file", { path: target });
              useStore.getState().setCurrentFile(target, content);
            } catch (err) {
              console.warn("[html] couldn't open linked file:", target, err);
            }
          })();
        }
        return;
      }
      if (typeof data?.__vc_open_url === "string" && isExternalHref(data.__vc_open_url)) {
        openUrl(data.__vc_open_url).catch((err) =>
          console.error("[opener] failed:", err),
        );
        return;
      }
      const mr = data?.__vc_marquee_result;
      if (mr && typeof mr.text !== "undefined") {
        const pending = pendingCaptureRef.current;
        pendingCaptureRef.current = null;
        if (!pending) return;
        const selection = typeof mr.text === "string" ? mr.text : "";
        const curPath = useStore.getState().currentFile;
        // Marquee output is owned by whichever popup it feeds. Don't
        // stash in lastCapture — Ctrl+N stays vault-context-only.
        const store = useStore.getState();
        if (store.noteCapturePending && curPath) {
          // HTML doesn't snapshot pixels — just pipe the selection text
          // into the composer's primary anchor and come back.
          const stashed = store.noteComposer;
          const prev = stashed.initialAnchors ?? [];
          const hasPrimary = prev.some((a) => a.primary);
          const updated = prev.length > 0
            ? prev.map((a) =>
                a.primary ? { ...a, source_selection: selection || a.source_selection } : a,
              )
            : [];
          const anchors = hasPrimary
            ? updated
            : [
                ...updated,
                {
                  source_path: curPath,
                  source_kind: "html" as const,
                  source_anchor: null,
                  source_selection: selection || null,
                  primary: true,
                },
              ];
          store.openNoteComposer({
            initialDraft: stashed.initialDraft,
            initialAnchors: anchors,
            initialTurns: stashed.initialTurns,
          });
          store.setNoteCapturePending(false);
          return;
        }
        setInlineAsk({
          anchor: pending.anchor,
          selection,
          before: typeof mr.before === "string" ? mr.before : "",
          after: typeof mr.after === "string" ? mr.after : "",
          language: "html",
        });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Where a voice is in it (src/voiceMark.ts), marked by the page's own bridge.
  useEffect(() => (path ? marksIn(path, async (t) => {
    const req = ++scrollReq;
    const r = await askFrame(() => iframeRef.current, { __vc_voice: { req, t } }, (d) => (d?.__vc_voice_done?.req === req ? { why: d.__vc_voice_done.why as string | null } : undefined), 3000);
    return r ? r.why : "the page did not answer";
  }) : undefined), [path]);

  // ScrollTo (voice): match the request against the page's sections, move, answer the tool.
  const pendingScrollAnchor = useStore((s) => s.pendingScrollAnchor);
  useEffect(() => {
    const req = pendingScrollAnchor;
    if (!req || !path || req.path !== path) return;
    useStore.getState().clearScrollAnchor();
    void scrollHtml(() => iframeRef.current, req.anchor, path).then((outcome) => reportScroll(path, outcome));
  }, [pendingScrollAnchor, path]);

  // Marquee drag over the iframe. The overlay div sits on top of the
  // iframe while marqueeOn is true and eats pointer events so the drag
  // stays in our code rather than reaching page content.
  useEffect(() => {
    if (!marqueeOn) return;
    const host = hostRef.current;
    if (!host) return;

    let lastMove: { x: number; y: number } | null = null;
    let capturedPointerId: number | null = null;

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      marqueeStartRef.current = { x: e.clientX, y: e.clientY };
      lastMove = { x: e.clientX, y: e.clientY };
      setMarquee({ x1: e.clientX, y1: e.clientY, x2: e.clientX, y2: e.clientY });
      try {
        host.setPointerCapture(e.pointerId);
        capturedPointerId = e.pointerId;
      } catch {
        /* older platforms — fall back to window-level listeners */
      }
    };

    const onMove = (e: PointerEvent) => {
      if (!marqueeStartRef.current) return;
      lastMove = { x: e.clientX, y: e.clientY };
      setMarquee({
        x1: marqueeStartRef.current.x,
        y1: marqueeStartRef.current.y,
        x2: e.clientX,
        y2: e.clientY,
      });
    };

    const onUp = (e: PointerEvent) => {
      const start = marqueeStartRef.current;
      marqueeStartRef.current = null;
      if (capturedPointerId !== null) {
        try {
          host.releasePointerCapture(capturedPointerId);
        } catch {
          /* already released */
        }
        capturedPointerId = null;
      }
      if (!start) return;
      const endX = lastMove?.x ?? e.clientX;
      const endY = lastMove?.y ?? e.clientY;
      lastMove = null;
      const clientRect = {
        left: Math.min(start.x, endX),
        top: Math.min(start.y, endY),
        right: Math.max(start.x, endX),
        bottom: Math.max(start.y, endY),
      };
      setMarquee(null);
      if (clientRect.right - clientRect.left < 3 || clientRect.bottom - clientRect.top < 3) return;

      const iframe = iframeRef.current;
      if (!iframe) return;
      const ifr = iframe.getBoundingClientRect();
      // Convert viewport-client rect to iframe-local client rect.
      const iframeRect = {
        left: clientRect.left - ifr.left,
        top: clientRect.top - ifr.top,
        right: clientRect.right - ifr.left,
        bottom: clientRect.bottom - ifr.top,
      };

      const dirX = endX === start.x ? 1 : Math.sign(endX - start.x);
      const dirY = endY === start.y ? 1 : Math.sign(endY - start.y);
      pendingCaptureRef.current = {
        anchor: {
          left: clientRect.left,
          top: clientRect.top,
          right: clientRect.right,
          bottom: clientRect.bottom,
          dirX,
          dirY,
        },
      };
      setMarqueeOn(false);
      try {
        iframe.contentWindow?.postMessage(
          { __vc_marquee_capture: iframeRect },
          "*",
        );
      } catch (err) {
        console.error("[marquee] postMessage failed:", err);
        pendingCaptureRef.current = null;
      }
    };

    const onKeyEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        marqueeStartRef.current = null;
        setMarquee(null);
        setMarqueeOn(false);
        const s = useStore.getState();
        s.setChatPaneCapturePending(false);
        s.setEditPromptCapturePending(false);
        s.setNoteCapturePending(false);
        s.setVoiceCapturePending(false);
      }
    };

    host.addEventListener("pointerdown", onDown);
    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerup", onUp);
    host.addEventListener("pointercancel", onUp);
    window.addEventListener("keydown", onKeyEsc);
    return () => {
      host.removeEventListener("pointerdown", onDown);
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerup", onUp);
      host.removeEventListener("pointercancel", onUp);
      window.removeEventListener("keydown", onKeyEsc);
    };
  }, [marqueeOn]);

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-background relative">
      <div className="flex-1 relative">
        {off && <PluginOff path={pluginId!} desired={desired!} className="absolute inset-x-0 top-0" />}
        {!off && !pending && inProcess && (
          <PluginMount html={content} path={path ? vaultRelative(path, vaultRoot) : "page.html"} className="absolute inset-0 overflow-auto bg-background" />
        )}
        {!off && !pending && !inProcess && srcDoc !== null && <iframe
          ref={iframeRef}
          data-look-frame
          {...(live && path ? { "data-vc-live": vaultRelative(path, vaultRoot) } : {})}
          sandbox="allow-scripts"
          allow={PAGE_FRAME_ALLOW}
          allowFullScreen
          srcDoc={srcDoc}
          {...{ [PAGE_FRAME_ATTR]: "" }}
          // The page follows the app's theme (src/pageTheme.ts): --vc-* variables, its own color-scheme, and a
          // default background; the frame's color-scheme matches so no white or dark backdrop shows around it.
          style={{ colorScheme: mode }}
          className="absolute inset-0 w-full h-full bg-background"
          title="HTML preview"
        />}
        {marqueeOn && (
          <div
            ref={hostRef}
            className="absolute inset-0 z-20 cursor-crosshair select-none"
          />
        )}
        {marqueeOn && (
          <div className="pointer-events-none absolute top-2 left-1/2 -translate-x-1/2 z-30 rounded-full bg-card border border-border shadow px-3 py-1 text-[10.5px] text-muted-foreground">
            drag a box over content · Esc to cancel
          </div>
        )}
      </div>
      {marquee && (
        <div
          className="pointer-events-none fixed z-40 border border-primary/80 bg-primary/15 rounded-sm"
          style={{
            left: Math.min(marquee.x1, marquee.x2),
            top: Math.min(marquee.y1, marquee.y2),
            width: Math.abs(marquee.x2 - marquee.x1),
            height: Math.abs(marquee.y2 - marquee.y1),
          }}
        />
      )}
      {inlineAsk && (
        <InlineEditPrompt
          request={inlineAsk}
          file={path ?? null}
          onCancel={() => setInlineAsk(null)}
        />
      )}
    </div>
  );
}
