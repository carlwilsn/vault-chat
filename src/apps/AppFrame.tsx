// An app on screen: its frame (the base's one document, src/apps/base.ts), filling a tile. What the app is and shows
// comes by message (src/apps/bridge.ts); this only says which app.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePageDrive } from "../pageDrive";
import { appPageTheme, PAGE_FRAME_ALLOW, PAGE_FRAME_ATTR } from "../pageTheme";
import { useStore } from "../store";
import { useAppMode } from "../useAppMode";
import { appShell } from "./base";
import { APP_ATTR } from "./bridge";
import { appsNow, subscribeApps } from "./client";
import { KNOWN } from "./model";
import { boxApps, relOf } from "./open";
import { ProcessFrame } from "./ProcessFrame";
import { sealFrames } from "./seal";

export const useApps = () => useSyncExternalStore(subscribeApps, appsNow, appsNow);

function Frame({ page, file }: { page: string; file: string }) {
  const doc = useMemo(() => appShell(appPageTheme()), []);
  const mode = useAppMode();
  const ref = useRef<HTMLIFrameElement | null>(null);
  usePageDrive(ref, file, doc);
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
      {...{ [APP_ATTR]: page, [PAGE_FRAME_ATTR]: "", "data-vc-live": page }}
      style={{ colorScheme: mode }}
      className="absolute inset-0 w-full h-full border-0 bg-background"
    />
  );
}

/** An app that wants more than its own folder waits for Carl's yes, asked here and not in its own page (which could dress it up). */
function MayUse({ page }: { page: string }) {
  const a = useApps().find((x) => x.id === page), ask = a?.uses?.filter((u) => u.asks) ?? [];
  const [why, setWhy] = useState("");
  if (!a || !ask.length) return null;
  const names = ask.map((u) => KNOWN[u.name] ?? u.name).join("; and "), say = (yes: boolean) => void boxApps("set", { app: page, uses: Object.fromEntries(ask.map((u) => [u.name, yes])) }).then(() => setWhy(""), (e) => setWhy(String((e as Error).message ?? e)));
  return (
    <span data-carl-only className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 py-1.5 text-[12.5px] text-foreground" data-el="app-may">
      <span className="flex-1">{why || `${a.name} wants to use ${names}.`}</span>
      <button type="button" data-offer="box:apps.allow" onClick={() => say(true)} className="rounded bg-foreground px-2.5 py-0.5 text-background">Allow</button>
      <button type="button" data-offer="box:apps.allow" onClick={() => say(false)} className="px-1 py-0.5 text-muted-foreground hover:text-foreground">No</button>
    </span>
  );
}

/** An app filling its tile. */
export function AppView({ page }: { page: string }) {
  const rel = relOf(page), a = useApps().find((x) => x.id === rel), vault = useStore((s) => s.vaultPath);
  const [ready, setReady] = useState<string | true | null>(null);
  useEffect(() => {
    let on = true, t = 0;
    const go = () => void sealFrames(vault).then(() => on && setReady(true), (e) => { if (on) (setReady(String((e as Error).message ?? e)), (t = window.setTimeout(go, 3000))); });
    go();
    return () => { on = false; clearTimeout(t); };
  }, [vault]);
  return (
    <div className="flex-1 min-h-0 flex flex-col bg-background">
      <MayUse page={rel} />
      <div className="flex-1 relative overflow-hidden">
        {ready !== true ? (ready && <p className="px-5 pt-[14vh] text-center text-[13px] text-muted-foreground">Apps run with the box, and {ready}.</p>) : a?.kind === "process" ? <ProcessFrame app={a} file={page} /> : <Frame key={rel} page={rel} file={page} />}
      </div>
    </div>
  );
}
