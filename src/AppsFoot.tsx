// The apps button (four squares) at the foot of the left panel, and the menu of the vault's apps that opens from it
// (src/apps.ts). Only there: with the panel shut, or no apps in the vault, there is nothing.
import { useEffect, useRef, useState } from "react";
import { LayoutGrid } from "lucide-react";
import { loadApps, openApp, useApps, type VaultApp } from "./apps";
import { cn } from "./lib/utils";
import { useStore } from "./store";

export function AppsFoot() {
  const apps = useApps((s) => s.apps);
  const panelShut = useStore((s) => s.leftCollapsed);
  const [at, setAt] = useState<{ left: number; bottom: number } | null>(null);
  const [note, setNote] = useState("");
  const wrap = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!at) return;
    const shut = () => setAt(null);
    const down = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && shut();
    const key = (e: KeyboardEvent) => e.key === "Escape" && shut();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", shut); // a click in a web page: its frame takes the focus
    window.addEventListener("resize", shut);
    return () => (window.removeEventListener("pointerdown", down, true), window.removeEventListener("keydown", key), window.removeEventListener("blur", shut), window.removeEventListener("resize", shut));
  }, [at]);
  useEffect(() => { if (panelShut) setAt(null); }, [panelShut]);
  if (panelShut || !apps.length) return null;
  const toggle = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    setNote("");
    setAt(at ? null : { left: r.left, bottom: window.innerHeight - r.top + 6 });
    if (!at) void loadApps();
  };
  const open = (a: VaultApp) => {
    setNote("");
    void openApp(a.name).then(() => setAt(null), (e) => setNote(String((e as Error).message ?? e)));
  };
  return (
    <div ref={wrap} data-el="apps-foot" className="shrink-0 border-r border-border bg-card px-2 py-1">
      <button type="button" data-el="apps-button" data-offer="app/filetree.openApp" title="Apps" aria-label="Apps" aria-expanded={!!at} onClick={toggle}
        className={cn("flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent/60", at && "text-foreground bg-accent")}>
        <LayoutGrid className="h-4 w-4" />
      </button>
      {at && (
        <div data-el="apps-menu" className="fixed z-[70] rounded-lg border border-border bg-card p-2 text-foreground shadow-lg" style={at}>
          <div className="grid gap-0.5" style={{ gridTemplateColumns: `repeat(${Math.min(3, apps.length)}, 80px)` }}>
            {apps.map((a) => (
              <button type="button" key={a.name} data-app={a.name} data-offer="app/filetree.openApp" title={a.error ?? a.about} onClick={() => open(a)}
                className="flex min-w-0 flex-col items-center gap-1.5 rounded-md px-1 pt-2.5 pb-2 hover:bg-accent/60">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-6 w-6 shrink-0 opacity-80" aria-hidden>
                  <path d={a.icon ?? "M4 5h16v14H4zM4 9.5h16"} />
                </svg>
                <span className="max-w-full truncate text-[12px]">{a.name}</span>
              </button>
            ))}
          </div>
          {/* (w-0 min-w-full: the words wrap in the menu's width, never widen it) */}
          {note && <p role="status" data-el="apps-note" className="w-0 min-w-full px-1 pt-1.5 text-[11.5px] text-muted-foreground">{note}</p>}
        </div>
      )}
    </div>
  );
}
