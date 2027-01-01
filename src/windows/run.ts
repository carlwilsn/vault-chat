// A hidden program on this laptop that the app itself needs (./list.ts, ./feed.ts), through the shell's own runner
// (src-tauri/src/laptop_run.rs), which ends it with the app and when nothing here has asked after it for 90 s. The
// page going (a reload, a new version) stops them all at once.
import { invoke } from "@tauri-apps/api/core";

type Piece = { out: string; err: string; running: boolean; code: number | null };
export type RunEnd = { /** It never started: it is not installed. */ absent?: boolean; said: string };

const live = new Set<string>();
const stop = (id: string) => void invoke("laptop_stop", { id }).catch(() => {});
if (typeof window !== "undefined") window.addEventListener?.("pagehide", () => live.forEach(stop));

const bytes = (b64: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** Start it; `out` hears what it writes, `end` that it ended by itself. Returns its stop: nothing is heard after it. */
export function runHere(spec: { program: string; args: string[] }, on: { out: (b: Uint8Array<ArrayBuffer>) => void; end: (e: RunEnd) => void }): () => void {
  const id = `here-${crypto.randomUUID()}`;
  let stopped = false;
  void (async () => {
    try {
      await invoke("laptop_start", { id, ...spec, cwd: null, stdin: false, limitMs: null });
    } catch (e) {
      if (!stopped) on.end({ absent: /could not start/i.test(String(e)), said: String(e) });
      return;
    }
    live.add(id);
    if (stopped) stop(id);
    let said = "";
    for (let running = true; running; ) {
      let p: Piece;
      try {
        // (Asked to its end after a stop too: only then does the runner forget it.)
        p = await invoke<Piece>("laptop_poll", { id, waitMs: 10_000 });
      } catch (e) {
        p = { out: "", err: "", running: false, code: null };
        said += String(e);
      }
      running = p.running;
      if (p.err) said = (said + new TextDecoder().decode(bytes(p.err))).slice(-2000);
      if (p.out && !stopped) on.out(bytes(p.out));
    }
    live.delete(id);
    if (!stopped) on.end({ said });
  })();
  return () => {
    if (stopped) return;
    stopped = true;
    if (live.has(id)) stop(id);
  };
}
