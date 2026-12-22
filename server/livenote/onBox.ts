// The box's one runner of the Python in notes, shared by its routes (server/http.ts) and the agent's noun (server/model/vc.ts).
// The Python side travels inside the server bundle and is written out where the sandbox can read it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import KERNEL from "./kernel.py?raw";
import BACKEND from "./note_backend.py?raw";
import PROXY from "./proxy.py?raw";
import { NoteRunner } from "./runner";

let wrote: (vault: string, paths: string[]) => void = () => {};
let vaults: () => string[] = () => [];
let one: NoteRunner | null = null;
/** The vaults on this box (main.ts): where a note may have come from. */
export const vaultsHere = (fn: typeof vaults): void => void (vaults = fn);
/** Who hears of the files a run wrote (main.ts: the box's file_changed). */
export const onRunWrote = (fn: typeof wrote): void => void (wrote = fn);
export function boxRunner(stateDir: string): NoteRunner {
  if (one) return one;
  const here = join(stateDir, "note-kernel");
  mkdirSync(here, { recursive: true });
  for (const [f, text] of [["kernel.py", KERNEL], ["note_backend.py", BACKEND], ["proxy.py", PROXY]] as const) writeFileSync(join(here, f), text);
  return (one = new NoteRunner({ here, stateDir, wrote: (v, p) => wrote(v, p), vaults: () => vaults() }));
}
export const stopNoteRunner = (): void => (one?.closeAll(), void (one = null));
