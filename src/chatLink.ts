// A file link in a chat's reply. Its path is relative to the vault that owns the conversation, as the reply's pictures
// are (rows.tsx ChatImage): the box says where it is (GET /api/v1/vault/file with the conversation), whichever file, web
// page or vault is open here. The open vault's file opens as itself; another vault's opens read-only through the
// conversation (src/boxFiles.ts chatFilePath), so the open vault never changes. It takes a free spot or a new tile
// beside, never a tile's place (src/tiles.ts openFree); a file that is not there only says so.
import { useStore } from "./store";
import { boxLinkFor, statChatFile } from "./boxChat";
import { boxPathOf, chatFilePath, readForPane } from "./boxFiles";
import { fileKind } from "./fileKind";
import { localPathFromUrl } from "./mdPipeline";

/** A short line on screen (the app's toast). */
export async function sayLink(text: string): Promise<void> {
  const { appHostBackend } = await import("./hostBackend");
  appHostBackend.notify(text, "error");
}

/** Chats known to be the open vault's (vault + chat): their files on this disk still open while the box is away. */
const ownHere = new Set<string>();

/** The file `href` names in chat `convId`, as the path a tile holds; or why there is none. */
export async function chatLinkFile(href: string, convId: string): Promise<{ path: string } | { error: string }> {
  const { vaultPath: vault } = useStore.getState();
  const { resolveVaultFile } = await import("./fileChip");
  const cleaned = localPathFromUrl(href);
  const name = cleaned.split(/[\\/]/).pop() || cleaned;
  const missing = { error: `${name} was not found in this chat's vault` };
  // A file of the open vault, as the file tree names it (a bare name or a path's tail finds it too).
  const inOpenVault = (ref: string) => {
    const f = resolveVaultFile(ref);
    return f && !f.isDir ? { path: f.path } : null;
  };
  if (/^[a-zA-Z]:[\\/]/.test(cleaned)) return inOpenVault(cleaned) ?? { path: cleaned };
  const rel = cleaned.replace(/\\/g, "/").replace(/^(\.\/+)+/, "");
  const link = await boxLinkFor(vault);
  if (!link) return inOpenVault(rel) ?? (vault ? { path: rel.startsWith("/") ? rel : `${vault}/${rel}` } : missing);
  const key = `${vault}\n${convId}`;
  let at: { path: string | null; here: boolean };
  try {
    at = await statChatFile(link, rel, convId);
  } catch {
    return (ownHere.has(key) && inOpenVault(rel)) || { error: `${name} could not be opened: the box did not answer` };
  }
  if (at.here) ownHere.add(key);
  if (!at.path) return (at.here && inOpenVault(rel)) || missing;
  if (at.path.startsWith("/")) return { path: boxPathOf(at.path) }; // in a project's folder on the box
  if (at.here) {
    const own = `${vault}/${at.path}`;
    const listed = inOpenVault(own);
    return listed && listed.path.replace(/\\/g, "/").toLowerCase() === own.replace(/\\/g, "/").toLowerCase() ? listed : { path: own };
  }
  if (fileKind(at.path).kind === "unsupported") return { error: `${name} is in another vault and has no viewer here` };
  return { path: chatFilePath(convId, at.path) };
}

export async function openChatLink(href: string, convId: string): Promise<void> {
  const f = await chatLinkFile(href, convId);
  if ("error" in f) return sayLink(f.error);
  const name = f.path.split(/[\\/]/).pop();
  let text: string;
  try {
    text = await readForPane(f.path);
  } catch (e) {
    console.warn("[link]", e);
    return sayLink(`${name} could not be opened`);
  }
  const { ensureTilesStarted, openFree } = await import("./tiles");
  ensureTilesStarted();
  if (!openFree({ file: f.path, text })) return sayLink(`No free spot for ${name}: close a tile first`);
  // The full-screen chat has no viewer.
  const s = useStore.getState();
  if (s.chatFullscreen) s.toggleChatFullscreen();
}
