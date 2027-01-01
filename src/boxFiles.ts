// A file in a project's folder on the box, opened and edited from the laptop (server/projectFolders.ts): a project's
// memory (<folder>/.vault-chat/project-memory.md, which no sync brings here) opens in the viewer through the same route Show
// uses for the box's copy of a file (GET /api/v1/vault/file); Carl's edits go back the same way (POST). In the app such
// a file's path is `box:` + its path on the box, so nothing that writes the laptop's disk can mistake it for one.
import { isWindowTile } from "./windows/address";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { useStore } from "./store";
import { boxLinkFor, boxMediaUrl, boxPost, fetchBoxFile } from "./boxChat";
import { boxSyncNow } from "./vaultSync";
import { holdBoxCopy } from "./liveReload";
import { fileKind, isUnreadableAsText } from "./fileKind";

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

const CHAT_PREFIX = `${BOX_PREFIX}chat/`;

/** A file of another vault that a chat's link names: `box:chat/<conversation>/<path in the vault that owns it>`. It is
 *  read through the conversation (as the chat's pictures are), so it shows without opening that vault; read-only. */
export function chatFilePath(convId: string, rel: string): string {
  return `${CHAT_PREFIX}${encodeURIComponent(convId)}/${rel}`;
}
export function chatFileOf(p: string | null | undefined): { convId: string; rel: string } | null {
  if (!p?.startsWith(CHAT_PREFIX)) return null;
  const at = p.indexOf("/", CHAT_PREFIX.length);
  return at < 0 ? null : { convId: decodeURIComponent(p.slice(CHAT_PREFIX.length, at)), rel: p.slice(at + 1) };
}

async function boxBytesOf(path: string): Promise<Uint8Array> {
  const c = chatFileOf(path);
  const bytes = await (c ? fetchBoxFile(await link(), c.rel, c.convId) : fetchBoxFile(await link(), boxAbs(path)));
  if (!bytes) throw new Error(`${c?.rel ?? boxAbs(path)} could not be read from the box`);
  return bytes;
}

/** The address a video or a sound plays from: this disk's file, else the box's, streamed (never read whole). */
export async function mediaUrlAt(path: string): Promise<string> {
  if (!isBoxPath(path)) {
    const rel = relInVault(path, useStore.getState().vaultPath);
    if (rel === null || (await onDisk(path))) return convertFileSrc(path);
    const box = await boxLinkFor(useStore.getState().vaultPath);
    if (!box) throw Object.assign(new Error(`${path} is not here`), { status: 404 });
    return boxMediaUrl(box, rel);
  }
  const c = chatFileOf(path);
  return c ? boxMediaUrl(await link(), c.rel, c.convId) : boxMediaUrl(await link(), boxAbs(path));
}

async function link() {
  const l = await boxLinkFor(useStore.getState().vaultPath);
  if (!l) throw new Error("the box is not connected");
  return l;
}

/** A text file: from the box for a box path, else from this disk. */
export async function readTextAt(path: string): Promise<string> {
  if (!isBoxPath(path)) return invoke<string>("read_text_file", { path });
  return new TextDecoder().decode(await boxBytesOf(path));
}

/** Write a text file: to the box for a box path, else to this disk. */
export async function writeTextAt(path: string, contents: string): Promise<void> {
  if (!isBoxPath(path)) {
    await invoke("write_text_file", { path, contents });
    return;
  }
  if (chatFileOf(path)) throw new Error("a file of another vault is read-only here");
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

/** The vault-relative path of a file in the open vault, or null. */
function relInVault(path: string, vault: string | null): string | null {
  const root = (vault ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const p = path.replace(/\\/g, "/");
  return root && p.toLowerCase().startsWith(root.toLowerCase() + "/") ? p.slice(root.length + 1) : null;
}

/**
 * A vault file that has to be on this disk (a program outside the app opens it) and is not: when the box has it, the
 * sync is kicked until it lands, at most `ms` (an action has 10 s to answer, src/pluginOffers.ts). "late": the box has
 * it and it is still not here; "none": nothing is known to be on its way (no such file there, no answer, or never synced).
 */
export async function awaitFromBox(path: string, ms = 8_000): Promise<"here" | "late" | "none"> {
  const vault = useStore.getState().vaultPath;
  const rel = relInVault(path, vault);
  const l = rel && !LOCAL_ONLY.test(rel) ? await boxLinkFor(vault) : null;
  if (!rel || !vault || !l) return "none";
  const box = { has: null as boolean | null };
  // 413: too big for this route, so it is there.
  void fetchBoxFile(l, rel).then((b) => (box.has = !!b), (e) => (box.has = e?.status === 413));
  const end = Date.now() + ms;
  for (let i = 0; Date.now() < end; i++) {
    // Again every 2 s: the box may commit the file only after the first pull.
    if (i % 4 === 0) void boxSyncNow(vault, { pull: true }).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    if (await onDisk(path)) return "here";
    if (box.has === false) return "none";
  }
  return box.has ? "late" : "none";
}

/**
 * A vault file for a tile, whoever opens it (a drop, the agent's openInPane, a restart or core swap putting tiles
 * back): this disk's copy, else the box's, as a page in a chat gets it (src/InlineHtmlFrame.tsx). The box's copy is
 * what a file the sync has not brought yet shows (the sync is kicked to catch the disk up behind it), and what a
 * machine-local file (.vault-chat/local/, never synced) always shows; it is held as the file's live copy
 * (liveReload.holdBoxCopy), so a PDF or image draws from it too. Text comes back; "" for what the viewer draws from bytes.
 */
export async function readForPane(path: string): Promise<string> {
  if (isWindowTile(path)) return "";
  // A video or a sound streams (src/VideoView.tsx): only that it is there is asked.
  if (fileKind(path).kind === "video") return await mediaUrlAt(path), "";
  // What the viewer draws from bytes (a PDF, an image) is held for it (liveReload.readShownBytes).
  if (isBoxPath(path)) return isUnreadableAsText(path) ? (holdBoxCopy(path, await boxBytesOf(path)) ?? "") : readTextAt(path);
  const vault = useStore.getState().vaultPath;
  const rel = relInVault(path, vault);
  const here = await onDisk(path);
  if (rel === null && !here) throw new Error(`${path} is not on this laptop`);
  if (rel === null || here) return isUnreadableAsText(path) ? "" : invoke<string>("read_text_file", { path });
  const l = await boxLinkFor(vault);
  const bytes = l ? await fetchBoxFile(l, rel).catch(() => null) : null;
  if (!bytes) throw new Error(`${rel} is not on this laptop and the box has no copy of it`);
  if (!LOCAL_ONLY.test(rel) && vault) void boxSyncNow(vault, { pull: true }).catch(() => {});
  return holdBoxCopy(path, bytes) ?? "";
}
