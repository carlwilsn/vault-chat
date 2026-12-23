// An app on screen: its frame (the base's one document, src/apps/base.ts), filling a tile or in a note. What the app is
// and shows comes by message (src/apps/bridge.ts); this only says which app, and on which file.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Maximize2 } from "lucide-react";
import { inlineHtmlReport } from "../inlineHtml";
import { appPageTheme, PAGE_FRAME_ALLOW, PAGE_FRAME_ATTR } from "../pageTheme";
import { useAppMode } from "../useAppMode";
import { appShell } from "./base";
import { APP_ATTR, APP_FILE_ATTR, APP_WHERE_ATTR } from "./bridge";
import { appByName, appsNow, openerOf, subscribeApps } from "./client";
import { AppIcon } from "./AppIcon";
import { boxApps, openAppTile, relOf } from "./open";
import { ProcessFrame } from "./ProcessFrame";

export const useApps = () => useSyncExternalStore(subscribeApps, appsNow, appsNow);

function Frame({ page, file, where, height }: { page: string; file?: string | null; where: "tile" | "note"; height?: number }) {
  const doc = useMemo(() => appShell(appPageTheme()), []);
  const mode = useAppMode();
  const ref = useRef<HTMLIFrameElement | null>(null);
  const [h, setH] = useState(height ?? 0);
  useEffect(() => {
    if (where !== "note" || height) return;
    const on = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow) return;
      const r = inlineHtmlReport(e.data) as { h: number; fill?: boolean | null; frame?: string } | null;
      if (!r) return;
      const asked = Number(/height=(\d+)/.exec(String((e.data as { frame?: string }).frame ?? ""))?.[1]);
      setH(Math.min(1600, asked || ((e.data as { fill?: boolean }).fill ? 440 : Math.max(48, r.h))));
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [where, height]);
  return (
    <iframe
      ref={ref}
      sandbox="allow-scripts"
      allow={PAGE_FRAME_ALLOW}
      allowFullScreen
      srcDoc={doc}
      referrerPolicy="no-referrer"
      title={appsNow().find((a) => a.id === page)?.name ?? "App"}
      data-el="app-frame"
      {...{ [APP_ATTR]: page, [APP_WHERE_ATTR]: where, [PAGE_FRAME_ATTR]: "", "data-vc-live": page }}
      {...(file ? { [APP_FILE_ATTR]: file } : {})}
      style={{ colorScheme: mode, ...(where === "note" ? { height: h || 200 } : {}) }}
      className={where === "tile" ? "absolute inset-0 w-full h-full border-0 bg-background" : "block w-full border-0 bg-background"}
    />
  );
}

/** An app that wants to use another one waits for Carl's yes, asked here and not in its own page (which could dress it up). */
function MayUse({ page }: { page: string }) {
  const a = useApps().find((x) => x.id === page), ask = a?.uses?.filter((u) => u.asks) ?? [];
  const [why, setWhy] = useState("");
  if (!a || !ask.length) return null;
  const names = ask.map((u) => u.name).join(" and "), say = (yes: boolean) => void boxApps("set", { app: page, uses: Object.fromEntries(ask.map((u) => [u.name, yes])) }).catch((e) => setWhy(String((e as Error).message ?? e)));
  return (
    <span className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 py-1.5 text-[12.5px] text-foreground" data-el="app-may">
      <span className="flex-1">{why || `${a.name} wants to use ${names}.`}</span>
      <button type="button" data-offer="box:apps.allow" onClick={() => say(true)} className="rounded bg-foreground px-2.5 py-0.5 text-background">Allow</button>
      <button type="button" data-offer="box:apps.allow" onClick={() => say(false)} className="px-1 py-0.5 text-muted-foreground hover:text-foreground">No</button>
    </span>
  );
}

/** An app filling its tile. */
export function AppView({ page, file }: { page: string; file?: string }) {
  const rel = relOf(page), a = useApps().find((x) => x.id === rel);
  return (
    <div className="flex-1 min-h-0 flex flex-col bg-background">
      <MayUse page={rel} />
      <div className="flex-1 relative overflow-hidden">
        {a?.kind === "process" ? <ProcessFrame app={a} /> : <Frame key={rel} page={rel} file={file} where="tile" />}
      </div>
    </div>
  );
}

/** A file of Carl's, in the app that opens it. */
function AppFor({ file }: { file: string }) {
  useApps();
  const a = openerOf(file);
  return a ? <AppView page={a.id} file={file} /> : <p className="p-6 text-[13px] text-muted-foreground">No app opens this file any more.</p>;
}
export function mountAppFor(el: HTMLElement, file: string): () => void {
  const box = el.appendChild(document.createElement("div"));
  box.className = "h-full flex flex-col";
  const root = createRoot(box);
  root.render(<AppFor file={file} />);
  return () => queueMicrotask(() => (root.unmount(), box.remove()));
}

function Embed({ app, file, title }: { app?: string; file?: string; title?: string }) {
  useApps();
  const wrap = useRef<HTMLSpanElement | null>(null);
  const a = app ? appByName(app) : openerOf(file!);
  if (!a) return <span className="block my-2 text-[12.5px] text-muted-foreground">There is no app “{app ?? file}” in this vault.</span>;
  const rel = file ? relOf(file) : undefined, asked = Number(/(?:^|height=)(\d{2,4})\b(?!%)/.exec(title ?? "")?.[1]) || undefined;
  return (
    <span ref={wrap} className="block my-2 rounded-md border border-border/60 overflow-hidden" data-el="app-embed">
      <span className="flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 text-[11.5px] text-muted-foreground select-none">
        <AppIcon icon={a.icon} className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate flex-1">{a.name}{rel ? ` · ${rel.split("/").pop()}` : ""}</span>
        <button type="button" data-offer="app/viewer.open" onClick={() => void openAppTile(rel ? { file: rel } : { app: a.id }, wrap.current)} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:text-foreground hover:bg-accent/50">
          <Maximize2 className="h-3 w-3" /> Open
        </button>
      </span>
      {a.kind === "process"
        ? <span className="block px-2.5 pb-2.5 text-[12.5px] text-muted-foreground">This app is a running program; it opens in a tile.</span>
        : <><MayUse page={a.id} /><Frame page={a.id} file={rel} where="note" height={asked} /></>}
    </span>
  );
}
/** `![Calendar](app:Calendar)` or `![](Plans.ics)` in a note. */
export const appEmbed = (o: { app?: string; file?: string }, title?: string): ReactNode => <Embed {...o} title={title} />;
