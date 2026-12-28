// The files on the laptop's screen, watched on the box: when one changes on the box's disk it is announced at once
// (server/liveEdits.ts `file_changed`: the pane showing it fetches the box's bytes and shows them in place), whoever
// wrote it: the agent's shell command, a worker, a background job, a chat of another vault, Carl over ssh. Before
// (2026-12-12), only the chat's own tool calls were looked at, and only for files of that chat's own vault: a page
// open in the viewer and rewritten by a worker's shell kept showing the old version, so the agent wrote it again under
// a new name (and lost the page's saved state, which is kept by path).
//
// The watch is a stat of each open file (a handful) every second: no watcher handles, nothing when nothing is open.
import { statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export type OpenFile = { vault: string; rel: string; abs: string };

/** The vault files a kept layout shows (its tiles' `file` / `currentFile`), in the vault at `root`. */
export function layoutFiles(layouts: unknown[], vault: string, root: string): OpenFile[] {
  const seen = new Map<string, OpenFile>();
  const walk = (v: unknown, depth = 0): void => {
    if (!v || typeof v !== "object" || depth > 8) return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if ((k === "file" || k === "currentFile") && typeof x === "string" && x && !/^[a-z][a-z0-9+.-]*:\/\//i.test(x)) {
        const abs = isAbsolute(x) ? x : resolve(root, x);
        const rel = relative(resolve(root), abs).replace(/\\/g, "/");
        if (rel && !rel.startsWith("..") && !isAbsolute(rel)) seen.set(abs, { vault, rel, abs });
      } else if (typeof x === "object") walk(x, depth + 1);
    }
  };
  for (const l of layouts) walk(l);
  return [...seen.values()];
}

export type OpenFileWatchDeps = {
  /** The files on screen now. */
  files: () => OpenFile[];
  /** A file on screen changed on disk: `vault` (its name), `rel` (vault-relative). */
  changed: (vault: string, rel: string) => void;
  everyMs?: number;
};

export class OpenFileWatch {
  private seen = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private d: OpenFileWatchDeps) {}

  /** One look: every open file whose time or size moved since the last look is announced. A file first seen (just
   *  opened: the laptop read it then) is only remembered. */
  tick(): void {
    let files: OpenFile[];
    try {
      files = this.d.files();
    } catch {
      return;
    }
    const next = new Map<string, string>();
    for (const f of files) {
      let sig: string;
      try {
        const s = statSync(f.abs);
        sig = `${s.mtimeMs}:${s.size}`;
      } catch {
        sig = ""; // not on the box's disk (yet): announced once it is
      }
      next.set(f.abs, sig);
      const was = this.seen.get(f.abs);
      if (sig && was !== undefined && was !== sig) this.d.changed(f.vault, f.rel);
    }
    this.seen = next;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.d.everyMs ?? 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
