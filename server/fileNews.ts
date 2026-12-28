// Is the box's copy of a file news to the laptop? The laptop shows a file the box announces (`file_changed`) before the
// sync brings it. His own typing comes round the same way: the laptop's push lands on the box's disk seconds later, and
// shown then it would take back what he typed since (2026-12-28). So the laptop says which text its disk has (`have`: its
// git blob id), and the box's copy is news only when it was written here, over that text or a later one. Otherwise the
// laptop has typing the box does not, and the sync's merge brings the two together.
import { createHash } from "node:crypto";
import { runGit } from "./git";
import { VAULT_BRANCHES } from "./sync";

export const blobId = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/** Undefined: not a synced folder, nothing to say. */
export async function isNews(vault: string, rel: string, bytes: Buffer, have: string): Promise<boolean | undefined> {
  const now = blobId(bytes);
  if (now === have) return true;
  const id = async (rev: string) => (await runGit(vault, ["rev-parse", "--verify", "-q", rev])).stdout.trim();
  const hub = `refs/remotes/hub/${VAULT_BRANCHES.hub}`;
  if (!(await id(hub))) return undefined;
  if ((await id(`${hub}:${rel}`)) === now) return false; // as the laptop sent it
  if ((await id(`HEAD:${rel}`)) === have) return true;
  const log = await runGit(vault, ["log", "--since=1.hour", "--full-history", "-m", "--raw", "--no-abbrev", "--format=", "HEAD", "--", `:(literal)${rel}`]);
  return log.stdout.includes(` ${have} `);
}
