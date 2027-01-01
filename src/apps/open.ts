// The app window's side of apps: the bridge to the box, opening one in a tile.
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { useStore } from "../store";
import { appLiveHost } from "../liveBridgeApp";
import { insideVault, vaultRelative } from "../liveBridge";
import { addressAppTile, closeTile, focusTile, openAt, openFilling, openFree, ownTile, useAddressAsk, useTiles, webBarHidden, type Rect } from "../tiles";
import { isWebAddress, paneKey, webPaneHandle } from "../webPane";
import { bookmarkKey, type Bookmark } from "../bookmarks";
import { followBox, installAppBridge } from "./bridge";
import { appByName, setApps, setBookmarks, type AppInfo } from "./client";

const vault = () => (useStore.getState().vaultPath ?? "").replace(/[\\/]+$/, "");
const abs = (rel: string) => (insideVault(rel, vault()) && /^([a-zA-Z]:[\\/]|\/)/.test(rel) ? rel : `${vault()}/${rel}`);
export const relOf = (p: string) => vaultRelative(p, vault());

export async function boxApps<T = any>(route: string, body: Record<string, unknown> = {}): Promise<T> {
  const r = await appLiveHost.post(`/api/v2/apps/${route}`, { who: "carl", ...body });
  if (r.status !== 200) throw new Error(String(r.json?.error ?? `the box did not answer (${r.status})`));
  return r.json as T;
}

/** An address app in its one web tile: on screen already, that tile is focused; else it opens where `at` says (a drop),
 *  or beside what is there. Its bar shown: the cursor goes into the address. Null: no room. */
export function openAddressApp(a: { id: string; url: string; bar?: boolean }, at?: Rect | "fill"): string | null {
  const have = addressAppTile(a), what = { file: a.url, text: "" };
  let id = have;
  if (!have) id = at === "fill" ? openFilling(what) : at ? openAt(what, at) : openFree(what);
  else focusTile(have, true);
  if (id === null) return null;
  ownTile(id, a);
  if (a.bar && !webBarHidden(useTiles.getState().slots.find((s) => s.id === id))) useAddressAsk.setState({ tile: id });
  return id;
}

/** Open an app (by its page or name), or a file, in a tile of its own: never in place of what
 *  is on screen. `text`: the file itself, in the editor. False: four tiles are open, there is no room. */
export async function openAppTile(o: { app?: string; file?: string; text?: boolean }): Promise<boolean> {
  const a = o.app ? appByName(o.app) : null;
  if (a?.url) return openAddressApp({ ...a, url: a.url }) !== null;
  const path = abs(o.file ?? a?.id ?? o.app ?? "");
  const text = await invoke<string>("read_text_file", { path }).catch(() => "");
  const id = openFree({ file: path, text });
  if (id === null) return false;
  const s = useStore.getState(), want = o.text ? "edit" : "view";
  const pane = s.panes.find((p) => p.id === s.activePaneId);
  if (pane ? pane.mode !== want : s.mode !== want) pane ? s.togglePaneMode(pane.id) : s.setMode(want);
  return true;
}

/** The tile that shows a bookmarked page already. */
export const bookmarkTab = (url: string) => { const key = bookmarkKey(url); return webTabs().find((t) => bookmarkKey(t.url) === key); };
/** A bookmarked page: the tile that shows it already, else one beside what is there. False: four tiles are open. */
export function openBookmark(url: string): boolean {
  const have = bookmarkTab(url);
  if (have) return focusTile(have.id, true), true;
  return openFree({ file: url, text: "" }) !== null;
}
/** Save a page, or take it away. */
export async function setBookmark(url: string, on: boolean, title?: string): Promise<void> {
  setBookmarks((await boxApps<{ bookmarks: Bookmark[] }>(on ? "bookmark" : "unbookmark", { url, ...(title ? { title } : {}) })).bookmarks);
}

/** The web pages in tiles now. */
function webTabs() {
  const s = useStore.getState();
  return useTiles.getState().slots.flatMap((t) => {
    const c = t.content, file = c?.type === "file" ? (c.paneId ? s.panes.find((p) => p.id === c.paneId)?.file : s.currentFile) : null;
    return isWebAddress(file) ? [{ id: t.id, url: file!, title: s.webTitles[file!] ?? "" }] : [];
  });
}

let done = false;
export function installApps(): void {
  if (done) return;
  done = true;
  installAppBridge({
    vault,
    openBookmark,
    post: (path, body) => appLiveHost.post(path, body),
    // The file's own bytes over the window's file address (a game's data is tens of MB: as a command's answer it would
    // come as a list of numbers).
    readFile: async (path) => { const r = await fetch(convertFileSrc(`${vault()}/${path}`)); return r.ok ? new Uint8Array(await r.arrayBuffer()) : null; },
    web: {
      tabs: webTabs,
      on: (fn) => { let was = ""; const look = () => { const t = JSON.stringify(webTabs()); if (t !== was) (was = t), fn(); }; const a = useStore.subscribe(look), b = useTiles.subscribe(look); return () => (a(), b()); },
      async open(url) { if (openFree({ file: url, text: "" }) === null) throw new Error("four tiles are open, so there is no room; close one first"); },
      close: (id) => void closeTile(id),
      async act(id, what) {
        const c = useTiles.getState().slots.find((t) => t.id === id)?.content, h = c?.type === "file" ? webPaneHandle(paneKey(c.paneId)) : null;
        if (!h?.live) throw new Error(h?.why ? `that page is only a link here: ${h.why}` : "that page is not open");
        if (what !== "read") return void (await h.act(what));
        const a = await h.drive?.({ op: "read" });
        return { text: String(a?.text ?? "").slice(0, 20_000) };
      },
    },
    async open(path, opts) {
      const app = /^app:/i.test(path) || appByName(path) ? path.replace(/^app:/i, "") : undefined;
      if (!(await openAppTile(app ? { app } : { file: path, text: opts?.as === "text" }))) throw new Error("four tiles are open, so there is no room; close one first");
      return true;
    },
  });
  // The last lists, until the box says them again.
  const kept = <T>(what: string) => { try { return JSON.parse(localStorage.getItem(`vc-${what}:${vault()}`) ?? "[]") as T[]; } catch { return []; } };
  const keep = (what: string, list: unknown) => { try { localStorage.setItem(`vc-${what}:${vault()}`, JSON.stringify(list)); } catch { /* full */ } };
  const last = () => (setApps(kept<AppInfo>("apps")), setBookmarks(kept<Bookmark>("bookmarks")));
  last();
  let was = vault();
  useStore.subscribe(() => { if (vault() !== was) (was = vault()), last(); });
  followBox("box:apps", (s) => (setApps(s.apps), keep("apps", s.apps)));
  followBox("box:bookmarks", (s) => (setBookmarks(s.bookmarks), keep("bookmarks", s.bookmarks)));
}
