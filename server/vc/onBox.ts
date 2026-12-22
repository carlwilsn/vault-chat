// The box's one runner of `.vc` notes, shared by its routes (server/http.ts) and the agent's noun (server/model/vc.ts).
// The Python side travels inside the server bundle and is written out where the sandbox can read it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import KERNEL from "./kernel.py?raw";
import BACKEND from "./vc_backend.py?raw";
import PROXY from "./proxy.py?raw";
import { VcRunner } from "./runner";

let wrote: (vault: string, paths: string[]) => void = () => {};
let one: VcRunner | null = null;
/** Who hears of the files a run wrote (main.ts: the box's file_changed). */
export const onVcWrote = (fn: typeof wrote): void => void (wrote = fn);
export function boxRunner(stateDir: string): VcRunner {
  if (one) return one;
  const here = join(stateDir, "vc-kernel");
  mkdirSync(here, { recursive: true });
  for (const [f, text] of [["kernel.py", KERNEL], ["vc_backend.py", BACKEND], ["proxy.py", PROXY]] as const) writeFileSync(join(here, f), text);
  return (one = new VcRunner({ here, stateDir, wrote: (v, p) => wrote(v, p) }));
}
export const stopVcRunner = (): void => (one?.closeAll(), void (one = null));
