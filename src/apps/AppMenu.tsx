// The vault's apps, to open, drag and look after. What an app's entry is and does is one component (Entry, Menu); where
// the list stands is a choice (src/apps/menuPlace.ts): a button at the window's bottom left (the grid opens up from it),
// a shelf under the files, a Files / Apps tab, a strip of icons, or a button in the title bar.
//
// An entry clicked opens in a tile of its own; dragged, it goes where it is dropped (src/tileDrag.ts, as chats and files
// do): a spot in the viewer, a line in a note, another place in the list.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { FolderClosed, LayoutGrid } from "lucide-react";
import { cn } from "../lib/utils";
import { useStore } from "../store";
import { pressToDrag, tileDrag } from "../tileDrag";
import { appsNow, type AppInfo } from "./client";
import { AppIcon } from "./AppIcon";
import { useApps } from "./AppFrame";
import { useMenuPlace } from "./menuPlace";
import { boxApps, openAppTile } from "./open";

/** Running: something of it goes on whether or not Carl looks (a switched-on background part, a program). */
export const running = (a: AppInfo) => (a.on && a.background.clock.length + a.background.follow.length > 0) || (a.kind === "process" && !!a.process);
const Dot = ({ className }: { className?: string }) => <span data-el="app-running" title="Running in the background" className={cn("h-1.5 w-1.5 rounded-full bg-emerald-600 shrink-0", className)} />;

type Look = "grid" | "row" | "icon";

/** The apps, in Carl's order, as tiles of a grid, rows or bare icons. `opened`: one was opened (a popover closes). */
function Entries({ look, opened, left }: { look: Look; opened?: () => void; left?: () => void }) {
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
      const i = items.findIndex((b) => (look === "grid" ? d.y < b.bottom && (d.y < b.top || d.x < b.left + b.width / 2) : d.y < b.top + b.height / 2));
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
  }, [look, left]);
  const open = (a: AppInfo) => void openAppTile({ app: a.id }).then((ok) => (ok ? opened?.() : setNote(`No room for ${a.name}: four tiles are open. Close one first.`)));
  const mark = (i: number, n: number) => gap === i ? (look === "grid" ? "before:absolute before:-left-px before:inset-y-1.5 before:w-0.5 before:bg-foreground" : "before:absolute before:-top-px before:inset-x-1 before:h-0.5 before:bg-foreground") : gap === n && i === n - 1 ? (look === "grid" ? "after:absolute after:-right-px after:inset-y-1.5 after:w-0.5 after:bg-foreground" : "after:absolute after:-bottom-px after:inset-x-1 after:h-0.5 after:bg-foreground") : "";
  return (
    <div data-app-menu className="text-[12.5px] text-foreground">
      <div ref={box} className={look === "grid" ? "grid grid-cols-3 gap-0.5" : look === "icon" ? "flex flex-col items-center gap-0.5" : ""}>
        {apps.map((a, i) => (
          <button type="button" key={a.id} data-app-row={a.name} data-offer="app/viewer.open" title={look === "icon" ? a.name : a.error ?? a.about}
            onClick={() => open(a)}
            onPointerDown={(e) => pressToDrag(e, { kind: "app", app: a.id, title: a.name, ...(a.icon ? { icon: a.icon } : {}) }, e.currentTarget)}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setMenu({ a, x: e.clientX, y: e.clientY }); }}
            className={cn("relative select-none hover:bg-accent/60", mark(i, apps.length),
              look === "grid" ? "flex flex-col items-center gap-1.5 rounded-md px-1 pt-2.5 pb-2 min-w-0" : look === "icon" ? "flex h-9 w-9 items-center justify-center rounded-md" : "flex items-center gap-2 rounded-sm w-full h-[27px] px-2 text-left")}>
            <AppIcon icon={a.icon} className={cn("shrink-0", look === "grid" ? "h-6 w-6 opacity-80" : look === "icon" ? "h-[18px] w-[18px] opacity-75" : "h-4 w-4 opacity-75")} />
            {look !== "icon" && <span className={cn("truncate", look === "grid" ? "max-w-full text-[12px]" : "flex-1")}>{a.name}</span>}
            {running(a) && <Dot className={look === "grid" ? "absolute top-2 right-[calc(50%-18px)]" : look === "icon" ? "absolute right-1 bottom-1" : ""} />}
          </button>
        ))}
      </div>
      {note && <p role="status" className={cn("pt-1.5 px-1 text-[11.5px] text-muted-foreground", look === "icon" && "fixed left-12 bottom-3 rounded border border-border bg-card p-2")}>{note}</p>}
      {menu && <Menu a={appsNow().find((x) => x.id === menu.a.id) ?? menu.a} x={menu.x} y={menu.y} close={() => setMenu(null)} say={setNote} />}
    </div>
  );
}

/** A new app: Carl says what it should do, and the agent writes it; its tile opens at once and fills as it is written. What he
 *  asked stays here until it is answered, whether or not the menu is open. */
let asked: { text: string; said: string; busy: boolean } = { text: "", said: "", busy: false };
const heard = new Set<() => void>();
const tellNew = (a: Partial<typeof asked>) => { asked = { ...asked, ...a }; for (const f of [...heard]) f(); };
function NewApp({ opened }: { opened: () => void }) {
  const [, again] = useState(0), n = useApps().length, was = useRef(n);
  useEffect(() => { if (n > was.current && asked.busy) opened(); was.current = n; }, [n]); // (it is there: out of its way)
  useEffect(() => { const f = () => again((n) => n + 1); heard.add(f); return () => void heard.delete(f); }, []);
  const send = () => {
    const text = asked.text.trim();
    if (!text || asked.busy) return;
    tellNew({ busy: true, said: "" });
    void boxApps<{ text: string }>("ask", { app: "", text }).then((r) => tellNew({ busy: false, text: "", said: r.text }), (e) => tellNew({ busy: false, said: String((e as Error).message ?? e) }));
  };
  return (
    <form data-el="new-app" data-offer="box:apps.make" className="mt-1.5 border-t border-border px-1 pt-2 pb-0.5" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <textarea aria-label="A new app" data-offer="box:apps.make" rows={asked.text.length > 34 ? 3 : 1} readOnly={asked.busy} value={asked.text} placeholder="A new app: what should it do?" onChange={(e) => tellNew({ text: e.target.value })}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
        className="block w-full resize-none bg-transparent text-[12.5px] leading-[1.4] outline-none placeholder:text-muted-foreground" />
      {(asked.busy || asked.said) && <p role="status" className="pt-1 text-[11.5px] text-muted-foreground">{asked.busy ? "The agent is on it. It opens as it is written." : asked.said}</p>}
    </form>
  );
}

/** The four squares, and the grid that opens from them. */
function GridButton({ from }: { from: "corner" | "titlebar" }) {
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
  const corner = from === "corner";
  return (
    <div ref={wrap} className="relative">
      <button type="button" data-el="app-menu-button" data-offer="app/viewer.open" aria-expanded={open} title="Apps" onClick={() => setOpen((v) => !v)}
        className={cn("relative flex items-center justify-center", corner ? "h-7 w-7 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent/60" : "h-7 w-7 rounded hover:bg-titlebar-hover text-titlebar-muted", open && (corner ? "text-foreground bg-accent" : "text-titlebar-foreground bg-titlebar-hover"))}>
        <LayoutGrid className={corner ? "h-4 w-4" : "h-3.5 w-3.5"} />
        {some && <Dot className="absolute right-1 top-1" />}
      </button>
      {open && (
        <div data-el="app-grid" className={cn("absolute z-[70] w-[252px] rounded-lg border border-border bg-card p-2 shadow-lg", corner ? "bottom-10 left-0" : "top-8 right-0", away && "invisible")}>
          <Entries look="grid" opened={() => setOpen(false)} left={() => setAway(true)} />
          <NewApp opened={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}

/** At the bottom left of the window: in the left panel's own foot while the files show, else in a thin bar of its own under
 *  everything, so it never stands on a tile. */
export function AppCorner() {
  const place = useMenuPlace(), shut = useStore((s) => s.leftCollapsed), any = useApps().length > 0;
  if (place !== "corner" || !any) return null;
  return shut ? <div data-el="app-bar" className="relative z-[60] flex h-9 shrink-0 items-center border-t border-border bg-card px-1.5"><GridButton from="corner" /></div> : <div className="absolute bottom-2 left-2 z-[60]"><GridButton from="corner" /></div>;
}
export function AppTitlebarButton() {
  const place = useMenuPlace(), any = useApps().length > 0;
  return place === "titlebar" && any ? <GridButton from="titlebar" /> : null;
}
/** A thin strip down the window's left side: the files' switch, then every app. */
export function AppStrip() {
  const place = useMenuPlace(), files = useStore((s) => !s.leftCollapsed), toggle = useStore((s) => s.toggleLeft);
  if (place !== "strip") return null;
  return (
    <div data-el="app-strip" className="flex w-11 shrink-0 flex-col items-center gap-0.5 border-r border-border bg-card pt-1.5">
      <button type="button" data-offer="box:workspace.openLeftPanel" onClick={toggle} title="Files" className={cn("mb-1 flex h-9 w-9 items-center justify-center rounded-md hover:bg-accent/60", files && "bg-accent/60")}>
        <FolderClosed className="h-[18px] w-[18px] opacity-75" strokeWidth={1.75} />
      </button>
      <Entries look="icon" />
    </div>
  );
}
/** The left panel: the files, and the apps' part of it where the choice puts one there. */
export function LeftPanel({ children }: { children: ReactNode }) {
  const place = useMenuPlace(), n = useApps().length;
  const [shut, setShut] = useState(() => localStorage.getItem("vc-shelf-shut") === "1");
  const [tab, setTab] = useState<"Files" | "Apps">("Files");
  const tabs = place === "tabs" && n > 0;
  useLayoutEffect(() => { if (!tabs) setTab("Files"); }, [tabs]);
  return (
    <div className="h-full flex flex-col bg-card">
      {tabs && (
        <div role="tablist" className="flex shrink-0 border-b border-r border-border text-[12px]">
          {(["Files", "Apps"] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} data-offer="box:workspace.openLeftPanel" onClick={() => setTab(t)}
              className={cn("flex-1 py-1.5 -mb-px border-b-2", tab === t ? "border-foreground text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>{t}</button>
          ))}
        </div>
      )}
      <div className={cn("flex-1 min-h-0", tab === "Apps" && "hidden")}>{children}</div>
      {tab === "Apps" && <div data-el="app-tab" className="flex-1 min-h-0 overflow-y-auto border-r border-border p-1"><Entries look="row" /></div>}
      {place === "corner" && n > 0 && <div className="h-11 shrink-0 border-t border-r border-border" />}
      {place === "shelf" && n > 0 && (
        <div data-el="app-shelf" className="shrink-0 border-t border-r border-border pb-1">
          <button type="button" data-offer="app/viewer.open" aria-expanded={!shut} onClick={() => setShut((v) => (localStorage.setItem("vc-shelf-shut", v ? "0" : "1"), !v))}
            className="flex w-full justify-between px-3 pt-2 pb-1 text-[11.5px] text-muted-foreground hover:text-foreground"><span>Apps</span><span>{shut ? "show" : "hide"}</span></button>
          {!shut && <div className="max-h-[38vh] overflow-y-auto px-1"><Entries look="row" /></div>}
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
