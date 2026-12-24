// A program the box runs, in its tile (server/apps/process.ts): asked for while this is on screen, ended a few seconds
// after it is not. The page it serves has an origin of its own, so it reaches nothing of vault-chat's.
import { useEffect, useRef, useState } from "react";
import type { AppInfo } from "./client";
import { appLiveHost } from "../liveBridgeApp";
import { usePageDrive } from "../pageDrive";

type Run = { state: "ask" | "starting" | "up" | "ended"; port?: number; path?: string; at?: string; log?: string; why?: string; command?: string; reads?: string[]; version?: { id: string } | null };

const button = "rounded-md border border-border px-3 py-1 text-[13px] text-foreground hover:bg-accent/50";
const MIN_WIDTH = 500;

export function ProcessFrame({ app, file }: { app: AppInfo; file: string }) {
  const [r, setR] = useState<Run | null>(null), [error, setError] = useState("");
  const say = useRef<(o: Record<string, unknown>) => void>(() => {});
  useEffect(() => {
    let on = true, t = 0;
    const ask = async (o: Record<string, unknown> = {}) => {
      clearTimeout(t);
      let next = 4000;
      try {
        const a = await appLiveHost.post("/api/v2/apps/run", { app: app.id, who: "carl", ...o });
        if (!on) return;
        if (a.status !== 200) throw new Error(String(a.json?.error ?? a.status));
        const v = a.json as Run;
        setError("");
        // (the same answer keeps the same object, so the page in the frame is not touched)
        setR((had) => (JSON.stringify({ ...had, log: 0 }) === JSON.stringify({ ...v, log: 0 }) && had?.log === v.log ? had : v));
        if (v.state === "starting") next = 400;
      } catch (e) { if (on) setError(String((e as Error).message)); }
      if (on) t = window.setTimeout(() => void ask(), next);
    };
    say.current = (o) => void ask(o);
    void ask();
    return () => { on = false; clearTimeout(t); };
  }, [app.id]);
  // An origin of its own either way: its address on the tailnet, or (a preview on the box itself) its port.
  const src = r?.at ?? `${location.protocol}//${location.hostname}:${r?.port}${r?.path ?? "/"}`;
  // (data-vc-page: it is told the theme, src/pageTheme.ts; it is no page of the vault and has a policy of its own)
  const [shown, setShown] = useState("");
  // A program's page is made for a window: a tile narrower than one shows it whole, drawn smaller.
  const box = useRef<HTMLDivElement>(null), [scale, setScale] = useState(1);
  useEffect(() => { const o = new ResizeObserver(([e]) => e.contentRect.width > 0 && setScale(Math.min(1, e.contentRect.width / MIN_WIDTH))); o.observe(box.current!); return () => o.disconnect(); }, []);
  const page = r?.state === "up" ? `${src}|${r.version?.id}` : "";
  // The agent acts in it as in any page (its server puts the bridge in the document).
  const frame = useRef<HTMLIFrameElement>(null);
  usePageDrive(frame, page && file, page);
  return (
    <div className="absolute inset-0 flex flex-col text-[13px]" data-el="program" data-state={r?.state ?? "asking"}>
      <div ref={box} className="relative flex-1 overflow-hidden">
        {page && <iframe ref={frame} key={page} src={src} title={app.name} data-el="program-frame" data-vc-page="" onLoad={() => setShown(page)} sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-pointer-lock" referrerPolicy="no-referrer" allow="clipboard-write; fullscreen" style={{ width: `${100 / scale}%`, height: `${100 / scale}%`, transform: scale < 1 ? `scale(${scale})` : undefined }} className="absolute left-0 top-0 origin-top-left border-0" />}
        {page && shown === page ? null : !error && (!r || r.state === "starting" || r.state === "up") ? (
          <div data-el="program-starting" className="absolute inset-0 flex items-center justify-center bg-background text-muted-foreground">{`Starting ${app.name}…`}</div>
        ) : (
          <div className="mx-auto max-w-[460px] px-6 pt-[14vh] text-muted-foreground">
            {error ? <p>{error}</p> : r?.state === "ask" ? (
              <>
                <p className="mb-2 text-[15px] font-medium text-foreground">{app.name} is a program. Let the box run it?</p>
                <p className="mb-2">It gets no network and none of your notes. It can write only in its own folder, and it ends when you close it.</p>
                {r.reads?.length ? <p className="mb-2">It reads {r.reads.join(", ")}.</p> : null}
                <pre className="mb-3 overflow-x-auto rounded border border-border/60 px-2.5 py-1.5 text-[12px]">{r.command}</pre>
                <button type="button" data-carl-only data-offer="box:apps.run" className={button} onClick={() => say.current({ yes: true })}>Run it</button>
              </>
            ) : r?.state === "ended" ? (
              <>
                <p className="mb-2 text-[15px] font-medium text-foreground">{app.name} is not running</p>
                <p className="mb-2">{r.why}</p>
                {r.log ? <pre className="mb-3 max-h-48 overflow-auto rounded border border-border/60 px-2.5 py-1.5 text-[11.5px] whitespace-pre-wrap">{r.log}</pre> : null}
                <button type="button" data-offer="box:apps.run" className={button} onClick={() => say.current({ again: true })}>Start it again</button>
              </>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
