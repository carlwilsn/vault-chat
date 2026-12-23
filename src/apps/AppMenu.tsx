// The vault's apps, to open, drag and look after. What an app's entry is and does is one component (Entries, Menu); where
// they stand: a button at the window's bottom left, and the grid that opens up from it.
//
// An entry clicked opens in a tile of its own; dragged, it goes where it is dropped (src/tileDrag.ts, as chats and files
// do): a spot in the viewer, a line in a note, another place in the list.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { LayoutGrid } from "lucide-react";
import { cn } from "../lib/utils";
import { useStore } from "../store";
import { pressToDrag, tileDrag } from "../tileDrag";
import { appsNow, type AppInfo } from "./client";
import { AppIcon } from "./AppIcon";
import { useApps } from "./AppFrame";
import { boxApps, openAppTile } from "./open";

/** Running: something of it goes on whether or not Carl looks (a switched-on background part, a program). */
export const running = (a: AppInfo) => (a.on && a.background.clock.length + a.background.follow.length > 0) || (a.kind === "process" && !!a.process);
const Dot = ({ className }: { className?: string }) => <span data-el="app-running" title="Running in the background" className={cn("h-1.5 w-1.5 rounded-full bg-emerald-600 shrink-0", className)} />;

/** The apps, in Carl's order. `opened`: one was opened (a popover closes). */
function Entries({ opened, left }: { opened?: () => void; left?: () => void }) {
  const apps = useApps();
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
  return (
    <div data-app-menu className="text-[12.5px] text-foreground">
      <div ref={box} className="grid grid-cols-3 gap-0.5">
        {apps.map((a, i) => (
          <button type="button" key={a.id} data-app-row={a.name} data-offer="app/viewer.open" title={a.error ?? a.about}
            onClick={() => open(a)}
            onPointerDown={(e) => pressToDrag(e, { kind: "app", app: a.id, title: a.name, ...(a.icon ? { icon: a.icon } : {}) }, e.currentTarget)}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setMenu({ a, x: e.clientX, y: e.clientY }); }}
            className={cn("relative select-none hover:bg-accent/60 flex flex-col items-center gap-1.5 rounded-md px-1 pt-2.5 pb-2 min-w-0", mark(i, apps.length))}>
            <AppIcon icon={a.icon} className="shrink-0 h-6 w-6 opacity-80" />
            <span className="truncate max-w-full text-[12px]">{a.name}</span>
            {running(a) && <Dot className="absolute top-2 right-[calc(50%-18px)]" />}
          </button>
        ))}
      </div>
      {note && <p role="status" className="pt-1.5 px-1 text-[11.5px] text-muted-foreground">{note}</p>}
      {menu && <Menu a={appsNow().find((x) => x.id === menu.a.id) ?? menu.a} x={menu.x} y={menu.y} close={() => setMenu(null)} say={setNote} />}
    </div>
  );
}

/** The four squares, and the grid that opens from them. */
function GridButton() {
  const [open, setOpen] = useState(false);
  const [away, setAway] = useState(false); // an app was dragged out of it: out of the way, gone when the drag ends
  const wrap = useRef<HTMLDivElement | null>(null);
  const some = useApps().some(running);
  useEffect(() => {
    if (!open) return setAway(false);
    const shut = () => { if (!tileDrag.current()) setOpen(false); };
    const down = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) shut(); };
    const key = (e: KeyboardEvent) => e.key === "Escape" && !document.querySelector("[data-app-menu] [role=menu]") && shut();
    const off = tileDrag.subscribe(() => { if (!tileDrag.current()) setAway((a) => (a && setOpen(false), false)); });
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", shut); // (a click in a page: its frame takes the focus)
    return () => (off(), window.removeEventListener("pointerdown", down, true), window.removeEventListener("keydown", key), window.removeEventListener("blur", shut));
  }, [open]);
  return (
    <div ref={wrap} className="relative">
      <button type="button" data-el="app-menu-button" data-offer="app/viewer.open" aria-expanded={open} title="Apps" onClick={() => setOpen((v) => !v)}
        className={cn("relative flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent/60", open && "text-foreground bg-accent")}>
        <LayoutGrid className="h-4 w-4" />
        {some && <Dot className="absolute right-1 top-1" />}
      </button>
      {open && (
        <div data-el="app-grid" className={cn("absolute z-[70] w-[252px] rounded-lg border border-border bg-card p-2 shadow-lg bottom-9 left-0", away && "invisible")}>
          <Entries opened={() => setOpen(false)} left={() => setAway(true)} />
        </div>
      )}
    </div>
  );
}

/** At the bottom left of the window: in the left panel's own foot while the files show, else in a row of its own under
 *  everything, so it never stands on a word. No line and no colour of its own: only the button is seen. */
export function AppCorner() {
  const shut = useStore((s) => s.leftCollapsed), any = useApps().length > 0;
  if (!any) return null;
  return shut ? <div data-el="app-foot" className="relative z-[60] flex h-9 shrink-0 items-center px-2"><GridButton /></div> : <div className="absolute bottom-1 left-2 z-[60]"><GridButton /></div>;
}
/** The left panel: the files, and room under them for the button. */
export function LeftPanel({ children }: { children: ReactNode }) {
  const any = useApps().length > 0;
  return (
    <div className="h-full flex flex-col bg-card">
      <div className="flex-1 min-h-0">{children}</div>
      {any && <div className="h-9 shrink-0 border-r border-border" />}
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
  const Item = ({ children, run }: { children: string; run: () => void }) => (
    <button type="button" data-offer="app/viewer.open" onClick={run} className="block w-full text-left px-3 py-1 hover:bg-accent/60 whitespace-nowrap">{children}</button>
  );
  const Line = () => <div className="my-1 h-px bg-border/60" />;
  const owns = a.file?.startsWith(".apps/");
  return (
    <div ref={ref} role="menu" className="fixed z-50 min-w-44 rounded-md border border-border bg-card py-1 text-[12.5px] text-foreground shadow-lg" style={at}>
      {to === undefined ? (
        <>
          <Item run={() => (close(), void openAppTile({ app: a.id }))}>Open</Item>
          {owns && <Item run={() => (close(), void openAppTile({ file: a.file!, text: true }))}>Open its data as text</Item>}
          {a.background.clock.length + a.background.follow.length > 0 && (
            <Item run={() => (close(), void boxApps("set", { app: a.id, on: !a.on }).catch(tell))}>{a.on ? "Stop running in the background" : "Run in the background"}</Item>
          )}
          <Line />
          <Item run={() => setTo(null)}>Make a copy…</Item>
          {vaults.map((v) => <Item key={v} run={() => setTo(v)}>{`Copy to ${v}…`}</Item>)}
        </>
      ) : (
        <>
          <p className="px-3 pt-0.5 pb-1 text-[11.5px] text-muted-foreground">{to ? `Copy ${a.name} to ${to}` : `Copy ${a.name}`}</p>
          <Item run={() => copy(true)}>With its data</Item>
          <Item run={() => copy(false)}>Empty</Item>
        </>
      )}
    </div>
  );
}
