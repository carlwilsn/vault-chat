// What a tile says of the app in it, one way for every kind (a page of the vault, a program, an address): its row with
// icon and name, and the words when it does not open. An app is an app to Carl: no address, port, server or log (12-25).
import type { ReactNode } from "react";
import { TileBar } from "../TileBar";
import { TileHeadActions } from "../TileTitle";
import { useTiles } from "../tiles";
import { AppIcon } from "./AppIcon";
import { useApps } from "./AppFrame";
import { appName } from "./model";

/** The address app a web tile is (Browser and its like, made to show addresses: none). */
export function useTileApp(tile: string | null): { name: string; icon?: string } | null {
  const id = useTiles((t) => t.slots.find((s) => s.id === tile)?.app), a = useApps().find((x) => x.id === id);
  const name = a?.name ?? appName(id);
  return name && !a?.bar ? { name, ...(a?.icon ? { icon: a.icon } : {}) } : null;
}

export function AppRow({ tile, native, name, icon }: { tile: string; native: boolean; name: string; icon?: string }) {
  return (
    <TileBar tile={tile} native={native}>
      <span className="order-1 min-w-0 flex-1 flex items-center justify-center gap-1.5 select-none" data-el="tile-head-name">
        <AppIcon icon={icon} className="h-3.5 w-3.5 shrink-0 opacity-80" />
        <span className="truncate">{name}</span>
      </span>
      <TileHeadActions right={8} />
    </TileBar>
  );
}

export const appButton = "rounded-md border border-border px-3 py-1 text-[13px] text-foreground hover:bg-accent/50";

/** `stopped`: it was on screen and ended. The button (children) tries again. */
export function AppDown({ name, stopped, children }: { name: string; stopped?: boolean; children?: ReactNode }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background px-6 text-center text-[13px] text-muted-foreground" data-el="app-down">
      <p>{stopped ? `${name} stopped.` : `${name} didn’t open.`}</p>
      {children}
    </div>
  );
}
