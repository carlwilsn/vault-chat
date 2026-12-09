// Proof on a kept-warm preview (report 37, lever 6): the box keeps one preview server up (vc-preview-warm.service,
// `node preview/serve.mjs --standing` on :1499). The first time an agent edits the frontend of a vault-chat worktree,
// the hook asks it to open that tree (its Vite starts and warms while the agent keeps working) and tells the agent
// the address once, so a proof is a RecordUI on a warm page: no server of its own to start, no ports to pick, no
// cold compile on the first load.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const PORT = Number(process.env.VC_PREVIEW_STANDING_PORT ?? 1499);
/** Who was told about which tree. */
const told = new Set<string>();

/** The vault-chat tree a frontend file is in (src/, preview/ or test/harness/ of a checkout with preview/serve.mjs). */
export function previewTreeOf(file: string): string | null {
  if (!/\.(tsx?|css|html)$/.test(file) || /(^|\/)node_modules\//.test(file)) return null;
  for (let d = dirname(file); dirname(d) !== d; d = dirname(d)) {
    if (existsSync(join(d, "preview", "serve.mjs")) && existsSync(join(d, "src", "main.tsx"))) {
      const rel = file.slice(d.length + 1);
      return /^(src|preview)\//.test(rel) ? d : null;
    }
    if (existsSync(join(d, ".git"))) return null;
  }
  return null;
}

/** After an edit: "" or, once per agent and tree, the standing preview's address for the tree it is editing. */
export async function previewBeside(o: { who: string; cwd: string; file?: string }, port = PORT): Promise<string> {
  if (process.env.VC_PREVIEW_BESIDE === "0" || !o.file) return "";
  const tree = previewTreeOf(resolve(o.cwd, o.file));
  if (!tree || told.has(`${o.who}\n${tree}`)) return "";
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/open?tree=${encodeURIComponent(tree)}`, { signal: AbortSignal.timeout(1500) });
    const j = (await r.json()) as { url?: string };
    if (!j.url) return "";
    told.add(`${o.who}\n${tree}`);
    return (
      `The box's standing preview serves this tree warm (hot reload): ${j.url}?scenario=<name> (scenarios: preview/scenarios/index.ts). ` +
      `Prove a UI change with RecordUI there: one action, a few seconds. Do not start preview/serve.mjs yourself.`
    );
  } catch {
    // No standing preview on this box: nothing to say.
    return "";
  }
}

export const _test = { told };
