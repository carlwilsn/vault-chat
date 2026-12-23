// A viewer pane holding a web page (src/webPane.ts): the title row (Back, Forward, Reload, the page's title and host,
// Open in browser, Close) and, under it, the page.
//
// The box's dev server (FrameWebPane): an iframe in the app's own page, so it moves, resizes and clips with the app
// like any element, and its own frames work. The box's proxy lets the app's origins frame it and puts in a script that
// posts the page's address and title here (server/devProxy.ts FRAME_SCRIPT); the pane keeps its own history from those
// (frameArrived), and Back / Forward / Reload replace the frame's page, so two panes never share the window's history.
//
// A public page (NativeWebPane): most sites refuse to be framed, so it is the desktop shell's native browser view
// (src-tauri/src/web_embed.rs) laid over the pane's body and kept on it as the pane moves, resizes or splits, hidden while the pane is hidden or something of
// the app's lies over it (a menu, a dialog): src/webView.ts.
// Carl's own navigation in the page becomes the pane's address (the store), so the workspace noun's state and watch
// follow it. Where no view can be made (not the desktop app, Linux, an address it refuses, an older shell for a dev
// server), the pane says why and links to the page.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ArrowLeft, ArrowRight, ExternalLink, Globe, PanelTopClose, PanelTopOpen, RotateCw, SquareMousePointer, X } from "lucide-react";
import { useStore } from "../../store";
import { openUrl } from "../../opener";
import { adoptSwapView, followPlaceholder, inOrder, measure, native, nativeView, newId, useZoom, type NativeView } from "../../webView";
import { downloadNote } from "../../webProfile";
import { takeAdoption } from "../../webBackground";
import { displayHost, WEB_EMBED_EVENT, type WebEmbedEvent } from "../../inlineWeb";
import type { WebPageSeen } from "../../layoutTypes";
import { pageInputOf } from "../../pageInput";
import { lookAt } from "../../pageSnap";
import { boxDevUrl, embedKind, frameArrived, frameHistory, frameStep, navigateWebPane, openTyped, paneKey, paneSideOf, registerWebPane, setPickingPane, webPageAct, type WebPageDo } from "../../webPane";
import { answerOf, answerText, driveScript, inputInstallScript, inputPollScript, pickOf, seenOf, type DriveOp } from "../../webDrive";
import { TileHeadActions, useFileTile } from "../../TileTitle";
import { useTiles, webBarHidden } from "../../tiles";
import { applyLayoutOps } from "../../layoutOps";
import { ContextMenu, menuItemClass } from "../../ui";
import { cn } from "../../lib/utils";

const iconBtn = "inline-flex items-center gap-1 hover:text-foreground disabled:opacity-40";

/** Why a native view can't be made here, before trying (null: try). */
function noViewWhy(url: string): string | null {
  const k = embedKind(url);
  if ("link" in k) return k.link;
  if (!native()) return "a web page shows in the viewer only in the Windows or macOS app";
  return null;
}

/** The box's dev server in an iframe; any other page in the native view (or a link). */
export function WebPane({ paneId, url }: { paneId?: string; url: string }) {
  return boxDevUrl(url) ? <FrameWebPane paneId={paneId} url={url} /> : <NativeWebPane paneId={paneId} url={url} />;
}

/** The pane's address becomes `to` (the page's own navigation, or Back / Forward): its own tile goes there, as the
 *  address bar and the agent's openInPane {tile, url} (src/webPane.ts navigateWebPane), so the noun follows. */
function useSetAddress(paneId: string | undefined, viewUrl: { current: string }) {
  return useCallback(
    (to: string) => {
      viewUrl.current = to;
      const s = useStore.getState();
      if ((paneId ? s.panes.find((p) => p.id === paneId)?.file : s.currentFile) !== to) navigateWebPane(paneId, to);
    },
    [paneId, viewUrl],
  );
}

/** The frame both kinds share: the pane, its title row, a note, and the body under them. */
function PaneShell(p: { paneId?: string; url: string; failed: string | null; loading: boolean; note: { text: string; url?: string } | null; embedId?: string; act: (what: WebPageDo, other?: string) => Promise<void>; picking?: boolean; children: ReactNode }) {
  const { paneId, url, failed, loading, note, act } = p;
  const tile = useFileTile(paneId);
  const activePaneId = useStore((s) => s.activePaneId);
  const inSplit = useStore((s) => s.panes.length > 0);
  const title = useStore((s) => s.webTitles[url] ?? null);
  const isActive = paneId ? paneId === activePaneId : true;
  const close = () => {
    const s = useStore.getState();
    if (paneId) s.closePane(paneId);
    else s.setCurrentFile(null, "");
  };
  const activate = () => {
    if (paneId && !isActive) useStore.getState().setActivePane(paneId);
  };
  return (
    <div
      data-offer="box:workspace.focus"
      className={`relative h-full flex flex-col bg-background ${inSplit && isActive ? "ring-1 ring-primary/40 ring-inset" : ""}`}
      onClick={activate}
      onFocusCapture={activate}
      data-look-pane={paneId ?? "main"}
      data-file={url}
      data-web-page=""
      data-active={isActive ? "true" : "false"}
      data-embed-id={p.embedId}
    >
      {tile ? (
        <TileBar tile={tile} native={!!p.embedId}>
          <div className="order-1 flex-1 min-w-0 flex items-center gap-2.5">
            <button data-offer="box:workspace.webPage" type="button" className={iconBtn} onClick={() => void act("back")} title="Back" data-el="web-pane-back"><ArrowLeft className="h-3.5 w-3.5" /></button>
            <button data-offer="box:workspace.webPage" type="button" className={iconBtn} onClick={() => void act("forward")} title="Forward" data-el="web-pane-forward"><ArrowRight className="h-3.5 w-3.5" /></button>
            <button data-offer="box:workspace.webPage" type="button" className={iconBtn} onClick={() => void act("reload")} title="Reload" data-el="web-pane-reload" disabled={!!failed}><RotateCw className={`h-3.5 w-3.5 ${loading && !failed ? "animate-spin" : ""}`} /></button>
            <AddressBar paneId={paneId} url={url} />
          </div>
          <TileHeadActions right={8} />
        </TileBar>
      ) : (
      <div data-look-skip className="flex items-center gap-2.5 px-4 py-2 border-b border-border/60 text-[11px] text-muted-foreground shrink-0" data-el="web-pane-bar">
        <button data-offer="box:workspace.webPage" type="button" className={iconBtn} onClick={() => void act("back")} title="Back" data-el="web-pane-back" disabled={!!failed}><ArrowLeft className="h-3.5 w-3.5" /></button>
        <button data-offer="box:workspace.webPage" type="button" className={iconBtn} onClick={() => void act("forward")} title="Forward" data-el="web-pane-forward" disabled={!!failed}><ArrowRight className="h-3.5 w-3.5" /></button>
        <button data-offer="box:workspace.webPage" type="button" className={iconBtn} onClick={() => void act("reload")} title="Reload" data-el="web-pane-reload" disabled={!!failed}><RotateCw className={`h-3.5 w-3.5 ${loading && !failed ? "animate-spin" : ""}`} /></button>
        <AddressBar paneId={paneId} url={url} />
        {p.picking !== undefined && !failed ? (
          // Select: Carl clicks an element on the page and it goes to the composer as a chip (Esc stops).
          <button
            data-offer="box:workspace.webPage"
            type="button"
            className={`${iconBtn} ${p.picking ? "text-primary" : ""}`}
            onClick={() => void (p.picking ? undefined : webPageAct("select", paneSideOf(paneId)))}
            title={p.picking ? "Click an element on the page · Esc to stop" : "Select an element on the page for the chat"}
            data-el="web-pane-select"
            aria-pressed={p.picking}
          >
            <SquareMousePointer className="h-3.5 w-3.5" />
          </button>
        ) : null}
        <span className="truncate flex-1 min-w-0" title={title ?? url} data-el="web-pane-title">
          {title ? <span className="text-foreground/90">{title}</span> : null}
        </span>
        <button data-offer="box:workspace.webPage" type="button" onClick={() => void act("browser")} className={iconBtn} data-el="web-pane-browser" title="Open in the browser"><ExternalLink className="h-3.5 w-3.5" /> Browser</button>
        <button data-offer="box:workspace.closePane" type="button" onClick={(e) => { e.stopPropagation(); close(); }} className={iconBtn} data-el="web-pane-close" title="Close the page"><X className="h-3.5 w-3.5" /></button>
      </div>
      )}
      {note && !failed && (
        <div className="flex items-center gap-2 px-4 py-0.5 border-b border-border/60 text-[11px] text-muted-foreground shrink-0" data-el="web-pane-note">
          <span className="truncate flex-1">{note.url ? `${note.text}: ${note.url}` : note.text}</span>
          {note.url ? <button data-offer="box:workspace.webPage" type="button" className={iconBtn} onClick={() => void act("browser", note.url)}>Open in browser</button> : null}
        </div>
      )}
      {p.children}
    </div>
  );
}

const PEEK_MS = 200;
const LEAVE_MS = 300;

/**
 * A web tile's own top row (as a file's, src/TileTitle.tsx): Back, Forward, Reload and the address at the left, full
 * screen and close on hover; the empty room drags. No page name, Select or Browser button (Carl 11-25: he asks the agent
 * for those: workspace webPage select / browser). Hidden by default (Carl 12-23); its right-click menu shows or hides it
 * for good: box:workspace webBar, kept with the tile (src/tiles.ts setWebBar).
 *
 * Hidden: the page takes the tile and a small handle sits in the top-right corner; the pointer resting on the tile's
 * top edge (about 200 ms) brings the row back until it leaves; a click on the handle, or Show bar in the row's menu,
 * shows it for good. A public page is the shell's native view (WebView2 on Windows), a window of its own that nothing
 * of the app's draws over (src/webView.ts measure hides it when something does): so over it the handle keeps a
 * 6 px strip of its own and the row comes back in the layout (the view shrinks under it while it shows). A dev server's
 * frame is the app's own page: there the handle and the row float over it, taking nothing. Every tile's row is drawn
 * see-through (App.css [data-tile-head], on the tile's own background), so what floats, the zone, is what is solid.
 */
function TileBar({ tile, native, children }: { tile: string; native: boolean; children: ReactNode }) {
  const hidden = useTiles((t) => webBarHidden(t.slots.find((s) => s.id === tile)));
  const [peek, setPeek] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const hold = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leave = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zone = useRef<HTMLDivElement | null>(null);
  const clear = (r: typeof hold) => r.current && (clearTimeout(r.current), (r.current = null));
  useEffect(() => () => (clear(hold), clear(leave), undefined), []);
  useEffect(() => {
    if (!hidden) setPeek(false);
  }, [hidden]);
  // The row stays while the pointer is on it, its address is being typed in, or its menu is open.
  const scheduleHide = () => {
    clear(leave);
    leave.current = setTimeout(function tick() {
      leave.current = null;
      const z = zone.current;
      if (z && (z.matches(":hover") || z.contains(document.activeElement))) return;
      setPeek(false);
    }, LEAVE_MS);
  };
  const setBar = (hide: boolean) => void applyLayoutOps([{ op: "webBar", tile, hidden: hide }], { openInPane: async () => ({ ok: false, error: "not here" }) });
  const row = (
    <div
      data-look-skip
      data-tile-head=""
      className="relative flex items-center justify-between gap-3 px-3 py-2 border-b border-border/60 text-[11px] text-muted-foreground shrink-0"
      data-el="web-pane-bar"
      onContextMenu={(e) => {
        // The address keeps its own menu (copy, paste).
        if ((e.target as HTMLElement).closest("input")) return;
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      {children}
    </div>
  );
  return (
    <>
      {!hidden ? (
        row
      ) : (
        <div
          ref={zone}
          data-el="web-pane-barzone"
          data-peek={peek ? "true" : "false"}
          className={native ? "relative shrink-0" : cn("absolute inset-x-0 top-0 z-20", peek && "bg-background shadow-[0_8px_20px_-6px_rgb(0_0_0/0.35)]")}
          onPointerEnter={() => {
            clear(leave);
            if (!peek && !hold.current) hold.current = setTimeout(() => ((hold.current = null), setPeek(true)), PEEK_MS);
          }}
          onPointerLeave={() => {
            clear(hold);
            if (peek && !menu) scheduleHide();
          }}
          onBlur={() => peek && !menu && scheduleHide()}
        >
          {peek ? (
            row
          ) : (
            <div className="h-1.5 w-full" data-el="web-pane-barstrip">
              <button
                data-offer="box:workspace.webBar"
                type="button"
                className="absolute right-2 top-[1px] h-1 w-7 rounded-full bg-muted-foreground/50 hover:bg-muted-foreground/90"
                title="Show the bar"
                aria-label="Show the bar"
                data-el="web-pane-barhandle"
                onClick={(e) => (e.stopPropagation(), setBar(false))}
              />
            </div>
          )}
        </div>
      )}
      {menu && (
        <ContextMenu at={menu} onClose={() => (setMenu(null), hidden && peek && scheduleHide())} data-el="web-pane-barmenu">
          <button
            type="button"
            role="menuitem"
            data-offer="box:workspace.webBar"
            data-el="web-pane-barmenu-toggle"
            className={cn(menuItemClass(), "flex items-center gap-2 pr-3")}
            onClick={() => (setMenu(null), setBar(!hidden))}
          >
            {hidden ? <PanelTopOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <PanelTopClose className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
            <span>{hidden ? "Show bar" : "Hide bar"}</span>
          </button>
        </ContextMenu>
      )}
    </>
  );
}

/** What the box's proxy script posts from a framed dev page (server/devProxy.ts frameScript). */
type FrameReport =
  | { vcFrame: "at"; url: string; title?: string }
  | { vcFrame: "page"; url: string; title?: string; text?: unknown; textLength?: unknown; errors?: unknown; failed?: unknown }
  | { vcFrame: "input"; url: string; input?: unknown }
  | { vcFrame: "drive"; url: string; id?: unknown; answer?: unknown };

/** A page report as the workspace noun shows it, bounded again here (the page is not trusted to keep the limits). */
function pageSeen(d: Extract<FrameReport, { vcFrame: "page" }>): WebPageSeen {
  const str = (x: unknown, n: number) => String(x ?? "").slice(0, n);
  const text = str(d.text, 8000);
  const errors = Array.isArray(d.errors) ? d.errors.slice(-20).map((e) => str(e, 400)) : [];
  const failed = Array.isArray(d.failed)
    ? d.failed.slice(-30).filter((f) => f && typeof f === "object").map((f: { status?: unknown; url?: unknown; how?: unknown }) => ({ status: Number(f.status) || 0, url: str(f.url, 300), ...(f.how ? { how: str(f.how, 140) } : {}) }))
    : [];
  const textLength = typeof d.textLength === "number" && d.textLength >= text.length ? d.textLength : text.length;
  return { text, textLength, errors, failed, at: new Date().toISOString() };
}

/** The box's dev server in the app's own page. */
function FrameWebPane({ paneId, url }: { paneId?: string; url: string }) {
  const key = paneKey(paneId);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const viewUrl = useRef(url);
  const hist = useRef(frameHistory(url));
  /** The pane just sent the frame somewhere: its next report is where that landed (a redirect replaces the entry). */
  const sent = useRef(true);
  const [src] = useState(url);
  const [loading, setLoading] = useState(true);
  const setAddress = useSetAddress(paneId, viewUrl);
  /** Steps asked of the page's script and not answered yet, by id. */
  const asked = useRef(new Map<string, (answer: unknown) => void>());

  const go = useCallback((to: string) => {
    viewUrl.current = to;
    sent.current = true;
    setLoading(true);
    const f = frame.current;
    if (!f) return;
    try {
      // A parent may replace a child frame's page, cross-origin too; replace keeps the window's history out of it.
      f.contentWindow!.location.replace(to);
    } catch {
      f.src = to;
    }
  }, []);

  // Where the page is, from the proxy's script: the pane's address, history and title follow.
  useEffect(() => {
    const on = (e: MessageEvent) => {
      const f = frame.current;
      const d = e.data as FrameReport | null;
      if (!f || e.source !== f.contentWindow || !d || (d.vcFrame !== "at" && d.vcFrame !== "page" && d.vcFrame !== "input" && d.vcFrame !== "drive") || typeof d.url !== "string" || !boxDevUrl(d.url)) return;
      try {
        if (new URL(d.url).origin !== e.origin) return;
      } catch {
        return;
      }
      // What the page shows: kept by its address (the pane's), so the workspace noun's read carries it.
      // (Its elements, as last read, stay: their refs hold while the page lives.)
      if (d.vcFrame === "page") {
        const was = useStore.getState().webPages[d.url];
        const { elements, elementCount, view, scroll } = was ?? {};
        return void useStore.getState().setWebPage(d.url, { ...pageSeen(d), ...(elements ? { elements } : {}), ...(elementCount ? { elementCount } : {}), ...(view ? { view } : {}), ...(scroll ? { scroll } : {}) });
      }
      if (d.vcFrame === "drive") return void asked.current.get(String(d.id))?.(d.answer);
      // What Carl did in it (src/pageInput.ts): box:workspace state `input`.
      if (d.vcFrame === "input") {
        const input = pageInputOf(d.input);
        if (input) useStore.getState().setWebInput(d.url, input);
        return;
      }
      hist.current = frameArrived(hist.current, d.url, sent.current);
      sent.current = false;
      setAddress(d.url);
      useStore.getState().setWebTitle(d.url, typeof d.title === "string" && d.title.trim() ? d.title : null);
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [setAddress]);

  // A new address for this pane (the agent's openInPane / Show, not the page's own navigation): the frame goes there.
  useEffect(() => {
    if (url === viewUrl.current) return;
    hist.current = frameArrived(hist.current, url);
    go(url);
  }, [url, go]);

  const act = useCallback(
    async (what: WebPageDo, other?: string) => {
      if (what === "browser") {
        const to = other ?? viewUrl.current;
        await openUrl(to).catch(() => window.open(to, "_blank", "noopener"));
        return;
      }
      if (what === "reload") return go(viewUrl.current);
      const step = frameStep(hist.current, what === "back" ? -1 : 1);
      if (!step) return;
      hist.current = step.h;
      go(step.url);
      setAddress(step.url);
    },
    [go, setAddress],
  );

  // Driving the page (src/webDrive.ts): the step goes to the script the box's proxy put in it, by its own origin, and
  // its answer comes back as a message.
  const drive = useCallback((op: DriveOp & { hold?: string }) => {
    const to = frame.current?.contentWindow;
    if (!to) return Promise.reject(new Error("the page's view is not open"));
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = newId();
      const end = () => (clearTimeout(t), asked.current.delete(id));
      const t = setTimeout(() => (end(), reject(new Error("the page did not answer (it is loading, it is not an HTML page, or it was opened before the app could act in it: webPage reload, then read)"))), 4000);
      asked.current.set(id, (raw) => {
        end();
        const a = answerOf(raw);
        if (a) resolve(a);
        else reject(new Error("the page did not answer the step"));
      });
      to.postMessage({ vcDrive: { id, op } }, new URL(viewUrl.current).origin);
    });
  }, []);
  const read = useCallback(async (settled?: boolean) => {
    if (settled) await new Promise((r) => setTimeout(r, 350));
    // Between two pages nothing answers: asked again while one loads.
    const a = await drive({ op: "read" }).catch((e) => (settled ? drive({ op: "read" }) : Promise.reject(e)));
    if (a.error) throw new Error(String(a.error));
    const at = typeof a.url === "string" && boxDevUrl(a.url) ? a.url : viewUrl.current;
    const { errors, failed } = useStore.getState().webPages[at] ?? {};
    useStore.getState().setWebPage(at, { ...seenOf(a), ...(errors ? { errors } : {}), ...(failed ? { failed } : {}) });
  }, [drive]);
  const { pick } = usePick(key, drive, viewUrl);
  useEffect(() => registerWebPane(key, { live: true, act, drive, read, pick, look: () => lookAt(frame.current) }), [key, act, drive, read, pick]);

  return (
    <PaneShell paneId={paneId} url={url} failed={null} loading={loading} note={null} act={act}>
      <div className="relative flex-1 min-h-0 bg-background" data-el="web-pane-body">
        <iframe
          ref={frame}
          src={src}
          title={displayHost(url)}
          data-el="web-pane-frame"
          className="absolute inset-0 w-full h-full border-0"
          // Its own origin's scripts, storage and forms; it can't navigate the app or open windows.
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-pointer-lock"
          allow="clipboard-read; clipboard-write; fullscreen"
          onLoad={() => {
            setLoading(false);
            // A page with no script (not HTML) never reports: the next load is Carl's own.
            setTimeout(() => { sent.current = false; }, 500);
          }}
        />
      </div>
    </PaneShell>
  );
}

/** Select in a page: its picker on; Carl's click lands as a chip in the composer, Esc (in the page or the app) stops it.
 *  onStart: the picker is on (the native view takes the keyboard, for its Esc). */
function usePick(key: string, drive: (op: DriveOp) => Promise<Record<string, unknown>>, viewUrl: { current: string }, onStart?: () => Promise<unknown>) {
  const [picking, setPicking] = useState(false);
  const pick = useCallback(async (on: boolean) => {
    if (!on) {
      setPicking(false);
      await drive({ op: "pickStop" }).catch(() => undefined);
      return;
    }
    const a = await drive({ op: "pickStart" });
    if (a.error) throw new Error(String(a.error));
    setPicking(true);
    await onStart?.();
  }, [drive, onStart]);
  useEffect(() => {
    setPickingPane(key, picking);
    if (!picking) return;
    let stopped = false;
    const t = setInterval(() => {
      void drive({ op: "pickPoll" }).then((a) => {
        if (stopped) return;
        if (a.picked) {
          const p = pickOf(a.picked, viewUrl.current);
          if (p) void import("../composer/draft").then((d) => d.addPick(p));
          setPicking(false);
        } else if (a.cancelled || a.picking === false) setPicking(false);
      }, () => undefined);
    }, 300);
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") void pick(false);
    };
    window.addEventListener("keydown", esc, true);
    return () => {
      stopped = true;
      clearInterval(t);
      window.removeEventListener("keydown", esc, true);
      setPickingPane(key, false);
    };
  }, [picking, drive, pick, key, viewUrl]);
  return { picking, setPicking, pick };
}

/** A public page: the desktop shell's native browser view over the pane's body. */
function NativeWebPane({ paneId, url }: { paneId?: string; url: string }) {
  const key = paneKey(paneId);
  // Why there is no live view: decided by the address up front, or the shell's refusal of this address.
  const [runErr, setRunErr] = useState<{ url: string; why: string } | null>(null);
  const failed = noViewWhy(url) ?? (runErr && runErr.url === url ? runErr.why : null);
  // A page shown again from the background (src/webBackground.ts): this pane takes its live view, loaded already.
  const idRef = useRef<string | null>(null);
  const adopted = useRef(false);
  if (idRef.current === null) {
    // From the background, or a view with no pane (a core swap kept it, or its pane was just redrawn: src/webView.ts adoptSwapView): nothing reloads.
    const took = noViewWhy(url) ? null : (takeAdoption(url) ?? adoptSwapView(url));
    adopted.current = !!took;
    idRef.current = took ?? newId();
  }
  const id = idRef.current;
  const [loading, setLoading] = useState(!adopted.current);
  const [note, setNote] = useState<{ text: string; url?: string } | null>(null);
  const body = useRef<HTMLDivElement | null>(null);
  /** Where the view is (its own navigation, or the address it was told to load). */
  const viewUrl = useRef(url);
  /** The native view, kept on this pane's own body (src/inlineWeb.ts viewPlacer). */
  const view = useRef<NativeView | null>(null);
  /** Hidden while the pane is being resized (a sash, the split divider, the window's edge): it shows again at rest. */
  const [moving, setMoving] = useState(false);
  if (!view.current) view.current = nativeView(id, () => viewUrl.current, "web_embed_open", setMoving);

  const setAddress = useSetAddress(paneId, viewUrl);

  // The tile's zoom (Ctrl+= / Ctrl+- / Ctrl+0, src/tiles.ts zoomTile): the page's own, set again after every load.
  const tileId = useFileTile(paneId);
  const tileZoom = useTiles((t) => t.slots.find((s) => s.id === tileId)?.zoom ?? 1);
  useEffect(() => {
    if (failed || loading || !view.current?.open) return;
    const js = `(document.documentElement.style.zoom = ${JSON.stringify(tileZoom === 1 ? "" : String(tileZoom))}, "1")`;
    void inOrder(id, () => invoke<string>("web_embed_eval", { id, js })).catch(() => undefined);
  }, [tileZoom, loading, failed, id]);

  const loadingRef = useRef(!adopted.current);
  // Where the page is now, from the view itself (WebView2's Source): a site that changes pages without loading one
  // (history.pushState: YouTube's next video, any single-page app) fires no load, so the view is asked on every title
  // change and once a second. The page gets no channel to the app for it.
  // Not while a load runs, nor just after the pane sent the view somewhere (its Source is the old page until the new
  // one commits: reading it then would send the pane back).
  const sentAt = useRef(0);
  const syncUrl = useCallback(async () => {
    if (!view.current?.open || loadingRef.current || Date.now() - sentAt.current < 2500) return;
    const now = await inOrder(id, () => invoke<string>("web_embed_url", { id })).catch(() => null);
    if (typeof now === "string" && /^https?:\/\//i.test(now) && now !== viewUrl.current) setAddress(now);
  }, [id, setAddress]);
  // What Carl does in the page (src/pageInput.ts): its recorder is put in after each load, and its newest record
  // collected with the address, about once a second (a short script; the record only when it is new).
  const inputSeq = useRef(0);
  const pollInput = useCallback(async () => {
    if (!view.current?.open || loadingRef.current) return;
    const raw = await inOrder(id, () => invoke<string>("web_embed_eval", { id, js: inputPollScript(inputSeq.current) })).catch(() => null);
    const a = typeof raw === "string" ? answerText(raw) : null;
    if (a === "none") {
      inputSeq.current = 0;
      await inOrder(id, () => invoke<string>("web_embed_eval", { id, js: inputInstallScript() })).catch(() => undefined);
      return;
    }
    if (!a || a === "same") return;
    try {
      const j = JSON.parse(a) as { seq?: unknown; rec?: unknown };
      const input = pageInputOf(j.rec);
      if (typeof j.seq === "number") inputSeq.current = j.seq;
      if (input) useStore.getState().setWebInput(viewUrl.current, input);
      // His own click or key there ends a run in the app's window (src/appDrive.ts), which can't see into the view.
      if (input?.recent[input.recent.length - 1]?.by === "Carl") window.dispatchEvent(new Event("vc-carl-hand"));
    } catch {
      /* not the recorder's answer */
    }
  }, [id]);
  useEffect(() => {
    if (failed) return;
    const t = setInterval(() => void syncUrl().then(pollInput), 1000);
    return () => clearInterval(t);
  }, [failed, syncUrl, pollInput]);

  // Driving the page (src/webDrive.ts): one step of the page script through the native view, its answer bounded.
  const drive = useCallback(async (op: DriveOp & { hold?: string }) => {
    if (!view.current?.open) throw new Error("the page's view is not open");
    const raw = await inOrder(id, () => invoke<string>("web_embed_eval", { id, js: driveScript(op) }));
    const a = answerOf(raw);
    if (!a) throw new Error("the page did not answer (it may be between pages: read it again)");
    return a;
  }, [id]);
  // What the page shows, into the store (the workspace noun's panes[].page). settled: after a step, once the page had
  // a moment to answer it and any load it started has ended.
  const read = useCallback(async (settled?: boolean) => {
    if (settled) {
      await new Promise((r) => setTimeout(r, 350));
      for (let i = 0; i < 40 && loadingRef.current; i++) await new Promise((r) => setTimeout(r, 200));
    }
    const a = await drive({ op: "read" });
    if (a.error) throw new Error(String(a.error));
    const at = typeof a.url === "string" && /^https?:\/\//i.test(a.url) ? a.url : viewUrl.current;
    if (at !== viewUrl.current) setAddress(at);
    useStore.getState().setWebPage(at, seenOf(a));
  }, [drive, setAddress]);
  // A view taken back from the background had its load long ago: read what it shows once it is placed.
  useEffect(() => {
    if (!adopted.current) return;
    const t = setTimeout(() => void read().catch(() => undefined), 600);
    return () => clearTimeout(t);
  }, [read]);
  const focusView = useCallback(() => inOrder(id, () => invoke("web_embed_go", { id, action: "focus" })).catch(() => undefined), [id]);
  const { picking, setPicking, pick } = usePick(key, drive, viewUrl, focusView);

  // The page's own reports: where it went (that becomes the pane's address), its title, a refused link or download.
  useEffect(() => {
    if (failed) return;
    let off: (() => void) | null = null;
    let gone = false;
    void listen<WebEmbedEvent>(WEB_EMBED_EVENT, (e) => {
      const p = e.payload;
      if (!p || p.id !== id) return;
      if (p.kind === "load") {
        setLoading(!!p.loading);
        loadingRef.current = !!p.loading;
        if (p.loading) setNote(null);
        if (p.url && p.url !== "about:blank" && p.url !== viewUrl.current) setAddress(p.url);
        // Loaded: read what it shows (a script-heavy page may still be drawing; reading again is the agent's).
        if (!p.loading) setTimeout(() => void read().catch(() => undefined), 400);
      } else if (p.kind === "title") {
        // The title of the page it is on now: a same-document change moves the address first (syncUrl).
        const title = p.title ?? null;
        void syncUrl().then(() => useStore.getState().setWebTitle(viewUrl.current, title));
      }
      else if (p.kind === "blocked" && p.url) setNote({ text: "That link can't open here", url: p.url });
      else {
        // A download saved ("Saved <name>"), failed, or refused (no vault open): src/webProfile.ts.
        const n = downloadNote(p);
        if (n) setNote(n);
      }
    }).then((u) => { if (gone) u(); else off = u; }).catch(() => undefined);
    return () => { gone = true; off?.(); };
  }, [id, failed, setAddress, read, syncUrl]);

  // Where the view goes: this pane's own body, measured when the call runs (never another pane's, never a layout
  // from before the split settled).
  const placeRef = useRef<() => void>(() => undefined);
  const zoom = useZoom(() => placeRef.current());
  /** The view went to the background (detach): this pane no longer places or closes it. */
  const detached = useRef(false);
  const place = useCallback(() => {
    const el = body.current;
    const v = view.current;
    if (!el || !v || failed || detached.current) return;
    const wasOpen = v.open;
    const sent = v.to(measure(el, zoom()));
    if (!wasOpen && v.open) sent?.catch((e: unknown) => setRunErr({ url: viewUrl.current, why: String(e instanceof Error ? e.message : e) }));
  }, [failed, zoom]);
  placeRef.current = place;

  // Follow the pane: opening, splitting and unsplitting, the split's divider and the sashes (hidden while they move),
  // the window, the other pane changing kind, a menu or dialog over it, and a 200 ms tick for what fires no event.
  useEffect(() => (failed ? undefined : followPlaceholder(body.current, place)), [place, failed]);

  // A new address for this pane (the agent's openInPane / Show, not the page's own navigation): the view goes there,
  // keeping its history; a view of the other kind (public / dev server) is made again.
  useEffect(() => {
    if (url === viewUrl.current) return;
    viewUrl.current = url;
    const v = view.current;
    if (!v?.open) return;
    const reopen = () => {
      v.reset();
      void inOrder(id, () => invoke("web_embed_close", { id })).catch(() => undefined).then(() => place());
    };
    sentAt.current = Date.now();
    void inOrder(id, () => invoke("web_embed_go", { id, action: "load", url })).catch(reopen);
  }, [url, id, place]);

  // The view is this pane's while it is on screen. Leaving (the pane closed, another file in it, the viewer unmounted):
  // it goes, whether or not this pane ever placed it, unless a pane drawn in this one's place takes it (src/webView.ts
  // leave). A layout effect: this pane has left before that one is drawn.
  useLayoutEffect(() => {
    const v = view.current;
    if (!detached.current) v?.claim();
    return () => v?.leave();
  }, [id]);
  useEffect(() => {
    if (failed) void view.current?.close();
  }, [failed]);

  const act = useCallback(
    async (what: WebPageDo, other?: string) => {
      if (what === "browser") {
        const now = other ?? (view.current?.open ? await inOrder(id, () => invoke<string>("web_embed_url", { id })).catch(() => viewUrl.current) : viewUrl.current);
        await openUrl(now || viewUrl.current).catch(() => window.open(viewUrl.current, "_blank", "noopener"));
        return;
      }
      if (!view.current?.open) return;
      sentAt.current = Date.now();
      await inOrder(id, () => invoke("web_embed_go", { id, action: what })).catch(() => undefined);
    },
    [id],
  );
  // To the background (src/webBackground.ts): the view is hidden and handed over as it is, still playing; this pane
  // forgets it (reset: no move, show or close is sent for it from here on).
  const detach = useCallback(() => {
    const v = view.current;
    if (failed || !v?.open || detached.current) return null;
    detached.current = true;
    v.handOver();
    setPicking(false);
    void inOrder(id, () => invoke("web_embed_place", { id, x: 0, y: 0, width: 1, height: 1, visible: false })).catch(() => undefined);
    return { id, url: viewUrl.current };
  }, [failed, id, setPicking]);
  useEffect(() => registerWebPane(key, { live: !failed, ...(failed ? { why: failed } : {}), act, drive, read, pick, detach }), [key, failed, act, drive, read, pick, detach]);

  return (
    <PaneShell paneId={paneId} url={url} failed={failed} loading={loading} note={note} act={act} picking={picking} embedId={failed ? undefined : id}>
      {/* The native view sits exactly over this element; what shows here is only seen while it loads, or as the link. */}
      <div ref={body} className="relative flex-1 min-h-0 bg-background" data-el="web-pane-body">
        {failed ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-8 text-center text-[12px] text-muted-foreground" data-el="web-pane-link">
            <Globe className="h-7 w-7 opacity-30" />
            <a data-offer="box:workspace.webPage" href={url} onClick={(e) => { e.preventDefault(); void act("browser"); }} className="underline underline-offset-2 hover:text-foreground break-all">{url}</a>
            <span data-el="web-pane-why">Opens in the browser: {failed}.</span>
          </div>
        ) : (
          <div className="absolute inset-0 flex items-center justify-center text-[12px] text-muted-foreground italic" data-el="web-pane-under">{moving ? displayHost(url) : `Loading ${displayHost(url)}…`}</div>
        )}
      </div>
    </PaneShell>
  );
}

/** The pane's address, editable: Enter goes there in this tile (src/webPane.ts openTyped: the agent's openInPane {tile, url}; a
 *  host gets https://, other words a web search), Esc puts it back. The pane's address is the store's, so the page,
 *  the workspace noun and Files follow. */
function AddressBar({ paneId, url }: { paneId?: string; url: string }) {
  const [text, setText] = useState(url);
  const [editing, setEditing] = useState(false);
  const fresh = useRef(false);
  useEffect(() => {
    if (!editing) setText(url);
  }, [url, editing]);
  const go = () => {
    openTyped(text, paneId);
  };
  return (
    <input
      data-offer="box:workspace.openInPane"
      data-el="web-pane-address"
      value={editing ? text : url}
      title={url}
      spellCheck={false}
      onFocus={(e) => (setEditing(true), setText(url), e.target.select(), (fresh.current = true))}
      // The click that focused it keeps the whole address selected (its mouseup would put the caret there).
      onMouseUp={(e) => {
        if (fresh.current) e.preventDefault();
        fresh.current = false;
      }}
      onBlur={() => setEditing(false)}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") (go(), e.currentTarget.blur());
        else if (e.key === "Escape") (e.stopPropagation(), setText(url), e.currentTarget.blur());
      }}
      className="w-[clamp(72px,40%,320px)] min-w-0 rounded-md bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-foreground/80 outline-none focus:bg-muted focus:ring-1 focus:ring-primary/40"
    />
  );
}
