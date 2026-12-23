// The app window's side of apps: the bridge to the box, opening one in a tile, the viewer of the files they open.
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { useStore } from "../store";
import { appLiveHost } from "../liveBridgeApp";
import { insideVault, vaultRelative } from "../liveBridge";
import { closeTile, openApart, useTiles } from "../tiles";
import { isWebAddress, paneKey, webPaneHandle } from "../webPane";
import { registerViewer } from "../viewerRegistry";
import { followApps, installAppBridge } from "./bridge";
import { appByName, appsNow, openerOf, setApps, subscribeApps, type AppInfo } from "./client";

const vault = () => (useStore.getState().vaultPath ?? "").replace(/[\\/]+$/, "");
const abs = (rel: string) => (insideVault(rel, vault()) && /^([a-zA-Z]:[\\/]|\/)/.test(rel) ? rel : `${vault()}/${rel}`);
export const relOf = (p: string) => vaultRelative(p, vault());

export async function boxApps<T = any>(route: string, body: Record<string, unknown> = {}): Promise<T> {
  const r = await appLiveHost.post(`/api/v2/apps/${route}`, { who: "carl", ...body });
  if (r.status !== 200) throw new Error(String(r.json?.error ?? `the box did not answer (${r.status})`));
  return r.json as T;
}

/** Open an app (by its page or name), or a file in the app that opens it, in a tile of its own: never in place of what
 *  is on screen. `text`: the file itself, in the editor. False: four tiles are open, there is no room. */
export async function openAppTile(o: { app?: string; file?: string; text?: boolean }, from: Element | null = null): Promise<boolean> {
  const a = o.app ? appByName(o.app) : null;
  const path = abs(o.file ?? a?.id ?? o.app ?? "");
  const text = await invoke<string>("read_text_file", { path }).catch(() => "");
  const id = openApart({ file: path, text }, from?.closest<HTMLElement>("[data-tile]")?.dataset.tile);
  if (id === null) return false;
  const s = useStore.getState(), want = o.text ? "edit" : "view";
  const pane = s.panes.find((p) => p.id === s.activePaneId);
  if (pane ? pane.mode !== want : s.mode !== want) pane ? s.togglePaneMode(pane.id) : s.setMode(want);
  return true;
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
    post: (path, body) => appLiveHost.post(path, body),
    // The file's own bytes over the window's file address (a game's data is tens of MB: as a command's answer it would
    // come as a list of numbers).
    readFile: async (path) => { const r = await fetch(convertFileSrc(`${vault()}/${path}`)); return r.ok ? new Uint8Array(await r.arrayBuffer()) : null; },
    web: {
      tabs: webTabs,
      on: (fn) => { let was = ""; const look = () => { const t = JSON.stringify(webTabs()); if (t !== was) (was = t), fn(); }; const a = useStore.subscribe(look), b = useTiles.subscribe(look); return () => (a(), b()); },
      async open(url, from) { if (openApart({ file: url, text: "" }, from.closest<HTMLElement>("[data-tile]")?.dataset.tile) === null) throw new Error("four tiles are open, so there is no room; close one first"); },
      close: (id) => void closeTile(id),
      async act(id, what) {
        const c = useTiles.getState().slots.find((t) => t.id === id)?.content, h = c?.type === "file" ? webPaneHandle(paneKey(c.paneId)) : null;
        if (!h?.live) throw new Error(h?.why ? `that page is only a link here: ${h.why}` : "that page is not open");
        if (what !== "read") return void (await h.act(what));
        const a = await h.drive?.({ op: "read" });
        return { text: String(a?.text ?? "").slice(0, 20_000) };
      },
    },
    async open(path, opts, from) {
      const app = /^app:/i.test(path) || appByName(path) ? path.replace(/^app:/i, "") : undefined;
      if (!(await openAppTile(app ? { app } : { file: path, text: opts?.as === "text" }, from))) throw new Error("four tiles are open, so there is no room; close one first");
      return true;
    },
  });
  // The last list, until the box says it again.
  const key = () => `vc-apps:${vault()}`;
  const kept = () => { try { return JSON.parse(localStorage.getItem(key()) ?? "[]") as AppInfo[]; } catch { return []; } };
  setApps(kept(), false);
  let was = vault();
  useStore.subscribe(() => { if (vault() !== was) (was = vault()), setApps(kept(), false); });
  followApps((s) => { setApps(s.apps); try { localStorage.setItem(key(), JSON.stringify(s.apps)); } catch { /* full */ } });
  // Each ending an app opens gets that app as its viewer; Ctrl+E still shows the file's own text.
  const mine = new Map<string, () => void>();
  const viewers = () => {
    const want = new Set(appsNow().flatMap((a) => a.opens));
    for (const [e, off] of mine) if (!want.has(e)) (off(), mine.delete(e));
    for (const e of want) if (!mine.has(e)) mine.set(e, registerViewer(e, (el, file) => {
      let end = () => {};
      void import("./AppFrame").then((m) => (end = m.mountAppFor(el, file.rel)));
      return () => end();
    }, "apps", { name: openerOf(`x${e}`)?.name ?? "App" }));
  };
  subscribeApps(viewers);
  viewers();
}
