// The windows open on this laptop, to put one in a tile: the apps' grid (src/apps/AppMenu.tsx) turns into it.
import { useEffect, useState } from "react";
import { AppIcon } from "../apps/AppIcon";
import { watchWindows, windowIcon, windowsNow } from "./list";
import type { OpenWindow } from "./lister";
import { canShowWindows, openWindow } from "./open";

export function useCanShowWindows(): boolean {
  const [can, setCan] = useState(false);
  useEffect(() => void canShowWindows().then(setCan), []);
  return can;
}

export function WindowPick({ opened }: { opened?: () => void }) {
  const [open, setOpen] = useState<readonly OpenWindow[] | null>(windowsNow);
  const [full, setFull] = useState(false);
  useEffect(() => watchWindows(() => setOpen(windowsNow())), []);
  return (
    <div data-el="window-pick" className="w-72 text-[12.5px] text-foreground">
      <div className="max-h-[60vh] min-h-8 overflow-y-auto">
        {open?.map((w) => (
          <button type="button" key={w.id} data-offer="box:workspace.openInPane" data-window={w.title} title={w.title}
            onClick={() => (openWindow(w) ? opened?.() : setFull(true))}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/60">
            <AppIcon icon={windowIcon(w.program)} className="h-4 w-4 shrink-0" />
            <span className="truncate">{w.title}</span>
          </button>
        ))}
      </div>
      {full && <p role="status" className="px-2 pt-1.5 text-[11.5px] text-muted-foreground">No room: four tiles are open. Close one first.</p>}
    </div>
  );
}
