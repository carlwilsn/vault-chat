// An app's code runs in a sandbox, but a link that points out of its folder can be left there (by its program, by a sync).
// The server is not in that sandbox: what it reads or writes for an app must not follow such a link.
import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

const there = (p: string) => { try { return lstatSync(p); } catch { return null; } };
/** p, or the nearest folder above it that exists, really is inside `dir`. */
export function within(dir: string, p: string): boolean {
  let at = resolve(p);
  while (!there(at) && dirname(at) !== at) at = dirname(at);
  try {
    const v = realpathSync(dir), r = realpathSync(at);
    return r === v || r.startsWith(v + sep);
  } catch { return false; } // a link to nothing
}
