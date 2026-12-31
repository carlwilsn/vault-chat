// The top row of a tile whose page takes all of it (a web page, one of the vault's apps): out of the way until the
// pointer rests on the tile's top edge.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PanelTopClose, PanelTopOpen } from "lucide-react";
import { ContextMenu, menuItemClass } from "./ui";
import { applyLayoutOps } from "./layoutOps";
import { appName } from "./apps/model";
import { isWindowTile } from "./windows/address";
import { cn } from "./lib/utils";
import { useStore } from "./store";
import { useTiles, webBarHidden } from "./tiles";

const PEEK_MS = 200;
const LEAVE_MS = 300;

/**
 * A web tile's own top row (as a file's, src/TileTitle.tsx): Back, Forward, Reload and the address at the left, full
 * screen and close on hover; the empty room drags. An app's tile has the same one, with its name (Pane.tsx). No page name, Select or Browser button (Carl 11-25: he asks the agent
 * for those: workspace webPage select / browser). Hidden by default (Carl 12-23); its right-click menu shows or hides it
 * for good: box:workspace webBar, kept with the tile (src/tiles.ts setWebBar).
 *
 * Hidden: the page takes the tile and a small handle sits in the top-right corner (none on an app's tile, an address
 * app's neither: Carl 12-25); the pointer resting on the tile's
 * top edge (about 200 ms) brings the row back until it leaves; a click on the handle, or Show bar in the row's menu,
 * shows it for good. A public page is the shell's native view (WebView2 on Windows), a window of its own that nothing
 * of the app's draws over (src/webView.ts measure hides it when something does): so over it the handle keeps a
 * 6 px strip of its own and the row comes back in the layout (the view shrinks under it while it shows). A dev server's
 * frame and an app's are the app's own page: there the handle and the row float over it, taking nothing. Every tile's row is drawn
 * see-through (App.css [data-tile-head], on the tile's own background), so what floats, the zone, is what is solid.
 */
export function TileBar({ tile, native, children }: { tile: string; native: boolean; children: ReactNode }) {
  const slot = useTiles((t) => t.slots.find((s) => s.id === tile));
  const file = useStore((s) => (slot?.content?.type !== "file" ? null : slot.content.paneId ? s.panes.find((p) => p.id === (slot.content as { paneId: string }).paneId)?.file : s.currentFile));
  const hidden = webBarHidden(slot);
  const handle = !slot?.app && !appName(file) && !isWindowTile(file);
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
              {handle && (
                <button
                  data-offer="box:workspace.webBar"
                  type="button"
                  className="absolute right-2 top-[1px] h-1 w-7 rounded-full bg-muted-foreground/50 hover:bg-muted-foreground/90"
                  title="Show the bar"
                  aria-label="Show the bar"
                  data-el="web-pane-barhandle"
                  onClick={(e) => (e.stopPropagation(), setBar(false))}
                />
              )}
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
