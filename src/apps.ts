// The vault's apps. An app is a folder in the vault, .apps/<Name>/, with one file, app.json:
//
//   {"url": "https://…", "about": "one line", "icon": "the path of a 24 by 24 line drawing"}
//
// Opening it opens its address in a web tile (src/plugins/viewer/WebPane.tsx), beside what is open. An address
// http://localhost:<port> is a dev server a StartJob job runs on the box, reached as Show reaches it (server/devProxy.ts).
// The folder is all there is: written there an app is in the vault, deleted it is gone. The two vault-chat comes with
// are in its repo's apps/ folder, to copy. The button and its menu are src/AppsFoot.tsx; the agent's side is the file
// tree's (app/filetree: state apps, action openApp).
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { useStore } from "./store";

export type VaultApp = { name: string; about: string; url: string; icon?: string; /** Why it can't open: its app.json is wrong. */ error?: string };

export const useApps = create<{ apps: VaultApp[] }>(() => ({ apps: [] }));

/** An app from its folder's name and its app.json. */
export function appFrom(name: string, text: string): VaultApp {
  const none = { name, about: "", url: "" };
  let j: Record<string, unknown> | null;
  try {
    j = JSON.parse(text);
  } catch {
    return { ...none, error: "its app.json is not valid JSON" };
  }
  const url = typeof j?.url === "string" ? j.url.trim() : "";
  if (!/^https?:\/\/[^\s/]/i.test(url) || !URL.canParse(url)) return { ...none, error: "its app.json has no http(s) address (url)" };
  return {
    name,
    url,
    about: typeof j!.about === "string" ? j!.about.trim().slice(0, 200) : "",
    ...(typeof j!.icon === "string" && /^[MmLlHhVvCcSsQqTtAaZz0-9 ,.-]{1,1200}$/.test(j!.icon) ? { icon: j!.icon } : {}),
  };
}

/** Read the open vault's apps again. A folder with no app.json is no app; a vault with no .apps has none. */
export async function loadApps(): Promise<void> {
  const vault = useStore.getState().vaultPath;
  const dirs = vault ? await invoke<{ name: string; path: string; is_dir: boolean }[]>("list_dir", { path: `${vault}/.apps` }).catch(() => null) : null;
  const read = (dirs ?? []).filter((d) => d.is_dir).map(async (d) => {
    const text = await invoke<string>("read_text_file", { path: `${d.path}/app.json` }).catch(() => null);
    return text === null ? [] : [appFrom(d.name, text)];
  });
  const apps = (await Promise.all(read)).flat();
  if (useStore.getState().vaultPath !== vault) return; // another vault was opened meanwhile
  if (JSON.stringify(apps) !== JSON.stringify(useApps.getState().apps)) useApps.setState({ apps });
}

/** Follow the open vault (src/main.tsx); the vault's sync reads them again too, when the box changed files. */
export function followApps(): () => void {
  void loadApps();
  return useStore.subscribe((s, was) => {
    if (s.vaultPath !== was.vaultPath) useApps.setState({ apps: [] });
    if (s.vaultPath !== was.vaultPath || s.files !== was.files) void loadApps();
  });
}

/** Open an app in a tile of its own; open already, that tile is focused. Throws, in words for Carl, why it could not. */
export async function openApp(name: string): Promise<{ opened: string; url: string }> {
  const { apps } = useApps.getState();
  const app = apps.find((a) => a.name.toLowerCase() === name.trim().toLowerCase());
  if (!app) throw new Error(`There is no app "${name}" in this vault${apps.length ? ` (it has ${apps.map((a) => a.name).join(", ")})` : ""}.`);
  if (app.error) throw new Error(`${app.name} can't open: ${app.error}.`);
  const url = /^(localhost|127\.0\.0\.1)$/.test(new URL(app.url).hostname) ? await throughBox(app) : app.url;
  const { openFree } = await import("./tiles");
  if (openFree({ file: url, text: "" }) === null) throw new Error(`No room for ${app.name}: close a tile first.`);
  return { opened: app.name, url };
}

/** A dev server's address on the box as this device reaches it. */
async function throughBox(app: VaultApp): Promise<string> {
  const { boxLinkFor, boxPost } = await import("./boxChat");
  const link = await boxLinkFor(useStore.getState().vaultPath);
  if (!link) throw new Error(`${app.name} runs on the box, and the box is not connected.`);
  const r = await boxPost(link, "/api/v2/dev-url", { url: app.url });
  if (typeof r.data?.url === "string") return r.data.url;
  throw new Error(r.data?.down ? `${app.name} is not running: nothing answers on port ${new URL(app.url).port} of the box. Ask in a chat to start it.` : `${app.name} can't open: ${r.error ?? "the box did not answer"}`);
}
