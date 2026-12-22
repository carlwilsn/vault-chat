// A file in a project's folder on the box, opened and edited from the laptop (server/projectFolders.ts): a project's
// memory (<folder>/.vault-chat/project-memory.md, which no sync brings here) opens in the viewer through the same route Show
// uses for the box's copy of a file (GET /api/v1/vault/file); Carl's edits go back the same way (POST). In the app such
// a file's path is `box:` + its path on the box, so nothing that writes the laptop's disk can mistake it for one.
import { invoke } from "@tauri-apps/api/core";
import { useStore } from "./store";
import { boxLinkFor, boxPost, fetchBoxFile } from "./boxChat";
import { boxSyncNow } from "./vaultSync";
import { holdBoxCopy } from "./liveReload";
import { vcText } from "./livenote/blocks";
import { isUnreadableAsText } from "./fileKind";

export const BOX_PREFIX = "box:";

/** A file in a project's folder on the box (not on this disk). */
export function isBoxPath(p: string | null | undefined): boolean {
  return !!p && p.startsWith(BOX_PREFIX);
}

/** "box:/home/c/x.md" → "/home/c/x.md". */
export function boxAbs(p: string): string {
  return p.startsWith(BOX_PREFIX) ? p.slice(BOX_PREFIX.length) : p;
}

export function boxPathOf(abs: string): string {
  return `${BOX_PREFIX}${abs}`;
}

async function link() {
  const l = await boxLinkFor(useStore.getState().vaultPath);
  if (!l) throw new Error("the box is not connected");
  return l;
}

/** A text file: from the box for a box path, else from this disk. */
export async function readTextAt(path: string): Promise<string> {
  if (!isBoxPath(path)) return invoke<string>("read_text_file", { path });
  const bytes = await fetchBoxFile(await link(), boxAbs(path));
  if (!bytes) throw new Error(`${boxAbs(path)} could not be read from the box`);
  return new TextDecoder().decode(bytes);
}

/** Write a text file: to the box for a box path, else to this disk. */
export async function writeTextAt(path: string, contents: string): Promise<void> {
  if (!isBoxPath(path)) {
    await invoke("write_text_file", { path, contents });
    return;
  }
  const r = await boxPost(await link(), "/api/v1/vault/file", { path: boxAbs(path), text: contents });
  if (!r.ok) throw new Error(r.error ?? "the box refused the write");
}

/** Machine-local: the box keeps it, no sync ever brings it (pages the agent shows). */
const LOCAL_ONLY = /^\.vault-chat\/local\//;

const onDisk = async (path: string): Promise<boolean> => {
  try {
    return await invoke<boolean>("path_exists", { path });
  } catch {
    // An older shell without the command: reading it says.
    return invoke<string>("read_text_file", { path }).then(() => true, () => false);
  }
};

/**
 * A vault file for a tile, whoever opens it (a drop, the agent's openInPane, a restart or core swap putting tiles
 * back): this disk's copy, else the box's, as a page in a chat gets it (src/InlineHtmlFrame.tsx). The box's copy is
 * what a file the sync has not brought yet shows (the sync is kicked to catch the disk up behind it), and what a
 * machine-local file (.vault-chat/local/, never synced) always shows; it is held as the file's live copy
 * (liveReload.holdBoxCopy), so a PDF or image draws from it too. Text comes back; "" for what the viewer draws from bytes.
 */
export async function readForPane(path: string): Promise<string> {
  path = vcText(path);
  if (isBoxPath(path)) return readTextAt(path);
  const vault = useStore.getState().vaultPath;
  const root = (vault ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const p = path.replace(/\\/g, "/");
  const rel = root && p.toLowerCase().startsWith(root.toLowerCase() + "/") ? p.slice(root.length + 1) : null;
  if (rel === null || (await onDisk(path))) return isUnreadableAsText(path) ? "" : invoke<string>("read_text_file", { path });
  const l = await boxLinkFor(vault);
  const bytes = l ? await fetchBoxFile(l, rel).catch(() => null) : null;
  if (!bytes) throw new Error(`${rel} is not on this laptop and the box has no copy of it`);
  if (!LOCAL_ONLY.test(rel) && vault) void boxSyncNow(vault, { pull: true }).catch(() => {});
  return holdBoxCopy(path, bytes) ?? "";
}
