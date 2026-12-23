// Note code runs in a sandbox that sees only the vault, but it can leave a link there that points out of it. The app is not
// in that sandbox: what it reads or writes for a note must not follow such a link.
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

const there = (p: string) => { try { return lstatSync(p); } catch { return null; } };
/** p, or the nearest folder above it that exists, really is inside the vault. */
export function within(vault: string, p: string): boolean {
  let at = resolve(p);
  while (!there(at) && dirname(at) !== at) at = dirname(at);
  try {
    const v = realpathSync(vault), r = realpathSync(at);
    return r === v || r.startsWith(v + sep);
  } catch { return false; } // a link to nothing
}
export const isLink = (p: string): boolean => !!there(p)?.isSymbolicLink();
/** A folder the app keeps for a note: a link in its place is taken away (the link, not what it points to). */
export function ownDir(p: string): void {
  if (isLink(p)) rmSync(p);
  mkdirSync(p, { recursive: true });
}
/** Write a file anew: never through a link that stands there ("wx" does not follow one). */
export function putFile(p: string, data: string | Buffer): void {
  rmSync(p, { force: true });
  writeFileSync(p, data, { flag: "wx" });
}
