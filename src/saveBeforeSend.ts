import { EditorWrites } from "./editorWrites";
import { isBoxPath, readTextAt, writeTextAt } from "./boxFiles";
import { boxLinkFor, boxPost, localServerLink, type Link } from "./boxChat";
import { pushEditorWrites } from "./vaultSync";
import { isOwnWrite, noteOwnWrite } from "./liveReload";

// Each save is noted as the editor's own before it starts, so the sync bringing it back is an echo (src/liveReload.ts).
export const editorWrites = new EditorWrites({
  read: readTextAt,
  write: (path, text) => (noteOwnWrite(path, text), writeTextAt(path, text)),
  isOwn: isOwnWrite,
});

/** The most a send waits for file sync, both tries together. */
export const sendSync = { waitMs: 20_000 };

/** Drain only this viewer's editor work. The conversation's owner is unrelated
 * to its file workspace. Git remains the transport/merge authority for vaults;
 * the existing server flush brings the pushed branch into its working tree.
 *
 * Null: the box reads what Carl sees. A line: it may not (named files, a conflict), said to him and the agent with the
 * message, which goes anyway; those edits stay unacknowledged, so the next send checks them again. Throws only when
 * the message must not go: an edit not saved on this laptop, or a box that can't be reached. */
export async function saveBeforeSend(vault: string): Promise<string | null> {
  const link = await boxLinkFor(vault);
  const deadline = Date.now() + sendSync.waitMs;
  // Twice at most: when the box doesn't show the edit, once more with a push that doesn't trust the laptop's record of
  // what the box has (12-22: that record was wrong, and four messages in a row were refused).
  for (const force of [false, true]) {
    // Read again on the second try: a merge may have replaced an edit, or he typed on.
    const writes = await editorWrites.flush(vault);
    if (!writes.length) return null;
    const local = writes.filter((w) => !isBoxPath(w.path));
    if (local.length && !link) throw new Error("Edited files are saved locally, but no box is connected");
    // No box: the app's own server (src-tauri/src/local_server.rs) reads this same disk, so the saved files are
    // already where the agent reads them; there is no git push or flush to wait for (it would report "no box").
    if (!local.length || link === localServerLink(vault)) {
      editorWrites.acknowledge(writes);
      return null;
    }
    const root = vault.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
    const paths = local.map((w) => w.path.replace(/\\/g, "/"));
    if (paths.some((p) => !p.startsWith(root))) throw new Error("Edited file is outside this viewer vault");
    const files = await Promise.all(local.map(async (w, i) => ({ path: paths[i]!.slice(root.length), sha256: await sha256(w.text) })));
    const r = await within(deadline - Date.now(), reachBox(vault, link!, files, force));
    if (r === "ready") {
      editorWrites.acknowledge(writes);
      return null;
    }
    const late = r === "late";
    if (!late && r.conflict) return `File sync has a conflict in ${names(r.conflict)}, so the box may have a different version of your latest edits. Both versions are kept.`;
    if (late || force) return `The box may have an older copy of ${names(late ? files.map((f) => f.path) : r.behind)}. Your edit is saved on this laptop and sync keeps trying.`;
  }
  return null;
}

/** Push, have the box take it in, and compare. */
async function reachBox(vault: string, link: Link, files: { path: string; sha256: string }[], force: boolean): Promise<"ready" | { conflict?: string[]; behind: string[] }> {
  const all = files.map((f) => f.path);
  const report = await pushEditorWrites(vault, force);
  if (report.conflict) return { conflict: report.conflict.files, behind: all };
  // Any other sync failure: the box itself says whether it is there and what it has.
  const result = await boxPost(link, "/api/v1/sync/flush", { files });
  if (result.ok) return "ready";
  // 409: the box answered, and its copy is not this one. Anything else is no answer about the files.
  if (result.status !== 409) throw new Error(result.error || "Edited files have not reached the box reader");
  const behind = result.data?.behind;
  return { behind: Array.isArray(behind) && behind.length ? behind.map(String) : all };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** `p`, or "late" after `ms` (it goes on by itself; its failure then is the sync loop's to report). */
function within<T>(ms: number, p: Promise<T>): Promise<T | "late"> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<"late">((ok) => { timer = setTimeout(() => ok("late"), Math.max(0, ms)); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const names = (paths: string[]) => (paths.length > 3 ? `${paths.slice(0, 3).join(", ")} and ${paths.length - 3} more` : paths.join(", "));
