// Opening a window's tile: Carl's pick (./WindowPick.tsx) and the agent's openInPane {laptopWindow} (src/layoutOps.ts).
import { invoke } from "@tauri-apps/api/core";
import type { PaneSide, TileSpot } from "../layoutTypes";
import { useStore } from "../store";
import { focusTile, openAt, openBeside, openFilling, openFree, placeAtSide, SPOTS, useTiles } from "../tiles";
import { navigateWebPane } from "../webPane";
import { namedWindow, windowOf, windowTile } from "./address";
import type { OpenWindow } from "./lister";
import { windowsOnce } from "./list";

type At = { whole?: boolean; pane?: PaneSide; tile?: string; spot?: TileSpot; beside?: string };

/** False: there is no room (four tiles are open). A window is in one tile: it has one already, that one is focused. */
export function openWindow(w: OpenWindow, at: At = {}): boolean {
  const s = useStore.getState();
  if (s.chatFullscreen) s.toggleChatFullscreen();
  for (const t of useTiles.getState().slots) {
    if (t.content?.type !== "file") continue;
    const id = t.content.paneId;
    const has = windowOf(id ? s.panes.find((p) => p.id === id)?.file : s.currentFile);
    if (has?.program !== w.program || has.id !== w.id) continue;
    if (at.whole !== undefined && at.whole !== has.whole) navigateWebPane(id, windowTile(w, at.whole));
    focusTile(t.id, true);
    return true;
  }
  const what = { file: windowTile(w, at.whole), text: "" };
  if (at.pane) return placeAtSide(at.pane, what), true;
  if (at.beside) return openBeside(what, at.beside) !== null;
  if (at.spot === "full") return openFilling(what), true;
  if (at.spot || at.tile) return openAt(what, at.spot ? SPOTS[at.spot as keyof typeof SPOTS] : at.tile!) !== null;
  return openFree(what) !== null;
}

/** By what the agent calls it. Answers with its title; a name that is no one window's: which there are. */
export async function openNamedWindow(said: string, at: At): Promise<string> {
  const open = await windowsOnce();
  const w = namedWindow(open, said);
  if (!w) throw new Error(`"${said}" is not the name of one open window. Open now: ${open.map((x) => `"${x.title}" (${x.name}, #${x.id.split(".")[0]})`).join(", ") || "none"}`);
  if (!openWindow(w, at)) throw new Error(at.tile || at.beside ? "no such tile, or it can't go there" : "it can't go there: four tiles are open, or the spot does not fit");
  return w.title;
}

let can: Promise<boolean> | undefined;
/** The installed app can run what this needs. */
export const canShowWindows = (): Promise<boolean> =>
  (can ??= invoke<{ commands?: unknown }>("core_status").then((s) => Array.isArray(s?.commands) && s.commands.includes("laptop_start"), () => false));
