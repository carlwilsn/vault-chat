// A program the box runs, in its tile (server/apps/process.ts): asked for while this is on screen, ended a few seconds
// after it is not. The page it serves has an origin of its own, so it reaches nothing of vault-chat's.
import { useEffect, useRef, useState } from "react";
import type { AppInfo } from "./client";
import { cn } from "../lib/utils";
import { appLiveHost } from "../liveBridgeApp";

type Version = { id: string; name: string; at: number; commit: string; subject: string };
type Run = { state: "ask" | "starting" | "up" | "ended"; port?: number; path?: string; log?: string; why?: string; command?: string; reads?: string[]; version?: Version | null; versions?: Version[] };

const ago = (ms: number) => { const m = Math.round((Date.now() - ms) / 60_000); return m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
const button = "rounded-md border border-border px-3 py-1 text-[13px] text-foreground hover:bg-accent/50";

export function ProcessFrame({ app }: { app: AppInfo }) {
  const [r, setR] = useState<Run | null>(null), [error, setError] = useState("");
  const say = useRef<(o: Record<string, unknown>) => void>(() => {});
  useEffect(() => {
    let on = true, t = 0;
    const ask = async (o: Record<string, unknown> = {}) => {
      clearTimeout(t);
      let next = 4000;
      try {
        const a = await appLiveHost.post("/api/v2/apps/run", { app: app.id, ...o });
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
  const v = r?.version, at = `${location.protocol}//${location.hostname}:${r?.port}${r?.path ?? "/"}`;
  // The box's https addresses (server/devProxy.ts) let no page of another port stand in a page: it would stay blank.
  const apart = location.hostname.endsWith(".ts.net");
  return (
    <div className="absolute inset-0 flex flex-col text-[13px]" data-el="program" data-state={r?.state ?? "asking"}>
      {r?.versions && v && (
        <div className="flex items-center gap-3 border-b border-border/60 px-3 py-1.5">
          <select data-offer="box:apps.run" aria-label="Version" value={v.id} onChange={(e) => say.current({ version: e.target.value })} className="max-w-[45%] rounded border border-border bg-background px-1.5 py-0.5 text-foreground">
            {r.versions.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={`${v.commit} ${v.subject}`}>{v.commit.slice(0, 8)}, {ago(v.at)}: {v.subject}</span>
        </div>
      )}
      <div className="relative flex-1">
        {r?.state === "up" && apart ? (
          <div className="mx-auto max-w-[460px] px-6 pt-[14vh] text-muted-foreground">
            <p className="mb-2 text-[15px] font-medium text-foreground">{app.name} is running</p>
            <p className="mb-3">From this address it opens in a window of its own. It runs while this tile or that window is open.</p>
            <a data-offer="box:apps.run" className={cn(button, "inline-block")} href={at} target="_blank" rel="noopener noreferrer">Open {app.name}</a>
            <p className="mt-3 select-text break-all text-[12px]">{at}</p>
          </div>
        ) : r?.state === "up" ? (
          <iframe key={`${r.port}|${v?.id}`} src={at} title={app.name} data-el="program-frame" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads" referrerPolicy="no-referrer" allow="clipboard-write" className="absolute inset-0 h-full w-full border-0" />
        ) : (
          <div className="mx-auto max-w-[460px] px-6 pt-[14vh] text-muted-foreground">
            {error ? <p>{error}</p> : r?.state === "ask" ? (
              <>
                <p className="mb-2 text-[15px] font-medium text-foreground">{app.name} is a program. Let the box run it?</p>
                <p className="mb-2">It gets no network and none of your notes. It can write only in its own folder, and it ends when you close it.</p>
                {r.reads?.length ? <p className="mb-2">It reads {r.reads.join(", ")}.</p> : null}
                <pre className="mb-3 overflow-x-auto rounded border border-border/60 px-2.5 py-1.5 text-[12px]">{r.command}</pre>
                <button type="button" data-offer="box:apps.run" className={button} onClick={() => say.current({ yes: true })}>Run it</button>
              </>
            ) : r?.state === "ended" ? (
              <>
                <p className="mb-2 text-[15px] font-medium text-foreground">{app.name} is not running</p>
                <p className="mb-2">{r.why}</p>
                {r.log ? <pre className="mb-3 max-h-48 overflow-auto rounded border border-border/60 px-2.5 py-1.5 text-[11.5px] whitespace-pre-wrap">{r.log}</pre> : null}
                <button type="button" data-offer="box:apps.run" className={button} onClick={() => say.current({ again: true })}>Start it again</button>
              </>
            ) : (
              <>
                <p className="mb-1 text-[15px] font-medium text-foreground">Starting {app.name}</p>
                <p className="truncate text-[12px]">{r?.log ?? ""}</p>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
