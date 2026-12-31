// The vault's apps, to open, drag and look after. What an app's entry is and does is one component (Entries, Menu); where
// they stand: a button at the foot of the left panel, and the grid that opens up from it.
//
// An entry clicked opens in a tile of its own; dragged, it goes where it is dropped (src/tileDrag.ts, as chats and files
// do): a spot in the viewer, another place in the list.
import { useEffect, useRef, useState } from "react";
import { LayoutGrid } from "lucide-react";
import { cn } from "../lib/utils";
import { useStore } from "../store";
import { pressToDrag, tileDrag } from "../tileDrag";
import { appsNow, type AppInfo } from "./client";
import { AppIcon } from "./AppIcon";
import { useApps } from "./AppFrame";
import { boxApps, openAppTile } from "./open";
import { useCanShowWindows, WindowPick } from "../windows/WindowPick";

/** The apps, in Carl's order. `opened`: one was opened (a popover closes). */
function Entries({ opened, left }: { opened?: () => void; left?: () => void }) {
  const apps = useApps(), windows = useCanShowWindows();
  const [picking, setPicking] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<{ a: AppInfo; x: number; y: number } | null>(null);
  const [note, setNote] = useState("");
  const [gap, setGap] = useState<number | null>(null);
  useEffect(() => { if (note) { const t = setTimeout(() => setNote(""), 6000); return () => clearTimeout(t); } }, [note]);
  // Dragged over the list itself: another place in it. Off it, the drag is the viewer's (src/TileArea.tsx).
  useEffect(() => {
    const over = (d: { x: number; y: number } | null) => {
      const r = box.current?.getBoundingClientRect();
      if (!d || !r || d.x < r.left - 6 || d.x > r.right + 6 || d.y < r.top - 6 || d.y > r.bottom + 6) return null;
      const items = [...box.current!.querySelectorAll<HTMLElement>("[data-app-row]")].map((e) => e.getBoundingClientRect());
      const i = items.findIndex((b) => d.y < b.bottom && (d.y < b.top || d.x < b.left + b.width / 2));
      return i < 0 ? items.length : i;
    };
    const isApp = (d: ReturnType<typeof tileDrag.current>) => (d?.what.kind === "app" ? d.what.app : null);
    let was = false;
    const offMove = tileDrag.subscribe(() => {
      const d = tileDrag.current(), at = isApp(d) ? over(d) : null;
      setGap(at);
      if (isApp(d) && at === null && was) left?.();
      was = at !== null;
    });
    const offDrop = tileDrag.onDrop((d) => {
      const id = isApp(d), to = id ? over(d) : null;
      if (!id || to === null) return false;
      const ids = appsNow().map((a) => a.id), from = ids.indexOf(id);
      ids.splice(from, 1);
      ids.splice(to > from ? to - 1 : to, 0, id);
      void boxApps("order", { apps: ids }).catch((e) => setNote(String((e as Error).message)));
      return true;
    });
    return () => (offMove(), offDrop());
  }, [left]);
  const open = (a: AppInfo) => void openAppTile({ app: a.id }).then((ok) => (ok ? opened?.() : setNote(`No room for ${a.name}: four tiles are open. Close one first.`)));
  const mark = (i: number, n: number) => gap === i ? "before:absolute before:-left-px before:inset-y-1.5 before:w-0.5 before:bg-foreground" : gap === n && i === n - 1 ? "after:absolute after:-right-px after:inset-y-1.5 after:w-0.5 after:bg-foreground" : "";
  if (picking) return <WindowPick opened={opened} />;
  return (
    <div data-app-menu className="text-[12.5px] text-foreground">
      <div ref={box} className="grid gap-[2px]" style={{ gridTemplateColumns: `repeat(${Math.min(3, Math.max(1, apps.length + (windows ? 1 : 0)))}, 74px)` }}>
        {apps.map((a, i) => (
          <button type="button" key={a.id} data-app-row={a.name} data-offer="box:apps.open" title={a.error ?? a.about}
            onClick={() => open(a)}
            onPointerDown={(e) => pressToDrag(e, { kind: "app", app: a.id, title: a.name, ...(a.icon ? { icon: a.icon } : {}) }, e.currentTarget)}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setMenu({ a, x: e.clientX, y: e.clientY }); }}
            className={cn("relative select-none hover:bg-accent/60 flex flex-col items-center gap-1.5 rounded-md px-1 pt-2.5 pb-2 min-w-0", mark(i, apps.length))}>
            <AppIcon icon={a.icon} className="shrink-0 h-6 w-6 opacity-80" />
            <span className="truncate max-w-full text-[12px]">{a.name}</span>
          </button>
        ))}
        {windows && (
          <button type="button" data-offer="box:workspace.openInPane" data-el="app-window" onClick={() => setPicking(true)}
            className="select-none hover:bg-accent/60 flex flex-col items-center gap-1.5 rounded-md px-1 pt-2.5 pb-2 min-w-0">
            <AppIcon className="shrink-0 h-6 w-6 opacity-80" />
            <span className="text-[12px]">Window</span>
          </button>
        )}
      </div>
      {note && <p role="status" className="w-0 min-w-full pt-1.5 px-1 text-[11.5px] text-muted-foreground">{note}</p>}
      {menu && <Menu a={appsNow().find((x) => x.id === menu.a.id) ?? menu.a} x={menu.x} y={menu.y} close={() => setMenu(null)} say={setNote} />}
    </div>
  );
}

/** The four squares at the foot of the left panel, and the grid that opens from them. Only there: with the panel shut
 *  (Ctrl+B), or no apps in the vault, there is nothing. */
export function AppsFoot() {
  const shutPanel = useStore((s) => s.leftCollapsed), any = useApps().length > 0;
  const [at, setAt] = useState<{ left: number; bottom: number } | null>(null);
  const [away, setAway] = useState(false); // an app was dragged out of it: out of the way, gone when the drag ends
  const wrap = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!at) return setAway(false);
    const shut = () => { if (!tileDrag.current()) setAt(null); };
    const down = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) shut(); };
    const key = (e: KeyboardEvent) => e.key === "Escape" && !document.querySelector("[data-app-menu] [role=menu]") && shut();
    const off = tileDrag.subscribe(() => { if (!tileDrag.current()) setAway((a) => (a && setAt(null), false)); });
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", shut); // (a click in a page: its frame takes the focus)
    window.addEventListener("resize", shut);
    return () => (off(), window.removeEventListener("pointerdown", down, true), window.removeEventListener("keydown", key), window.removeEventListener("blur", shut), window.removeEventListener("resize", shut));
  }, [at]);
  useEffect(() => { if (shutPanel) setAt(null); }, [shutPanel]);
  if (shutPanel || !any) return null;
  const toggle = (e: React.MouseEvent) => {
    // As wide as its apps, three across at most: two are 166 px, which leaves 7 px on each side of a 180 px panel.
    const r = e.currentTarget.getBoundingClientRect();
    setAt(at ? null : { left: wrap.current!.getBoundingClientRect().left + 7, bottom: window.innerHeight - r.top + 6 });
  };
  return (
    <div ref={wrap} data-el="apps-foot" className="shrink-0 border-r border-border bg-card px-2 py-1">
      <button type="button" data-el="app-menu-button" data-offer="box:apps.open" aria-expanded={!!at} aria-label="Apps" title="Apps" onClick={toggle}
        className={cn("flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent/60", at && "text-foreground bg-accent")}>
        <LayoutGrid className="h-4 w-4" />
      </button>
      {at && (
        <div data-el="app-grid" role="menu" style={at} className={cn("fixed z-[70] w-max rounded-lg border border-border bg-card p-[7px] shadow-lg", away && "invisible")}>
          <Entries opened={() => setAt(null)} left={() => setAway(true)} />
        </div>
      )}
    </div>
  );
}

function Menu({ a, x, y, close, say }: { a: AppInfo; x: number; y: number; close: () => void; say: (t: string) => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [vaults, setVaults] = useState<string[]>([]);
  const [to, setTo] = useState<string | null | undefined>(undefined); // undefined: the menu; null: this vault; else a vault's name
  const [at, setAt] = useState({ left: x, top: y });
  useEffect(() => { void boxApps<{ vaults: string[] }>("vaults").then((r) => setVaults(r.vaults), () => {}); }, []);
  useEffect(() => {
    const r = ref.current!.getBoundingClientRect();
    setAt({ left: Math.min(x, innerWidth - r.width - 8), top: Math.min(y, innerHeight - r.height - 8) });
  }, [x, y, to, vaults]);
  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && close();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", close);
    return () => (window.removeEventListener("pointerdown", down, true), window.removeEventListener("keydown", key), window.removeEventListener("blur", close));
  }, [close]);
  const tell = (e: unknown) => say(String((e as Error).message ?? e).replace(/^./, (c) => c.toUpperCase()) + ".");
  const copy = (data: boolean) => {
    close();
    void boxApps<{ name: string }>("copy", { app: a.id, data, ...(to ? { vault: to } : {}) }).then((r) => say(to ? `${r.name} is in ${to} now.` : `${r.name} is in this vault now.`), tell);
  };
  const item = "block w-full text-left px-3 py-1 hover:bg-accent/60 whitespace-nowrap";
  const Line = () => <div className="my-1 h-px bg-border/60" />;
  const owns = a.file?.startsWith(".apps/");
  return (
    <div ref={ref} role="menu" className="fixed z-50 min-w-44 rounded-md border border-border bg-card py-1 text-[12.5px] text-foreground shadow-lg" style={at}>
      {to === undefined ? (
        <>
          <button type="button" data-offer="box:apps.open" className={item} onClick={() => (close(), void openAppTile({ app: a.id }))}>Open</button>
          {owns && <button type="button" data-offer="app/viewer.open" className={item} onClick={() => (close(), void openAppTile({ file: a.file!, text: true }))}>Open its data as text</button>}
          {a.background.clock.length + a.background.follow.length > 0 && (
            <button type="button" data-offer="box:apps.background" className={item} onClick={() => (close(), void boxApps("set", { app: a.id, on: !a.on }).catch(tell))}>{a.on ? "Stop running in the background" : "Run in the background"}</button>
          )}
          <Line />
          <button type="button" data-offer="box:apps.copy" className={item} onClick={() => setTo(null)}>Make a copy…</button>
          {vaults.map((v) => <button type="button" data-offer="box:apps.copy" key={v} className={item} onClick={() => setTo(v)}>{`Copy to ${v}…`}</button>)}
        </>
      ) : (
        <>
          <p className="px-3 pt-0.5 pb-1 text-[11.5px] text-muted-foreground">{to ? `Copy ${a.name} to ${to}` : `Copy ${a.name}`}</p>
          <button type="button" data-offer="box:apps.copy" className={item} onClick={() => copy(true)}>With its data</button>
          <button type="button" data-offer="box:apps.copy" className={item} onClick={() => copy(false)}>Empty</button>
        </>
      )}
    </div>
  );
}
