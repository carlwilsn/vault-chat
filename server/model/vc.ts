// The `.vc` noun (src/vc/blocks.ts says what a .vc note is): the agent runs a note's code and reads what came out, as
// Carl's Run and Run all do. It writes the words, the style and the images with its file tools; only running needs this.
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { loadConfig } from "../config";
import { boxRunner } from "../vc/onBox";
import type { Noun } from "./index";

const note = { type: "string", description: "the note, vault-relative (work/Report.vc)" };
export function vcNoun(vault: string): Noun {
  const root = resolve(vault);
  const at = (p: unknown): string | null => {
    const r = resolve(root, String(p ?? "").replace(/\/note\.md$/, ""));
    return r.startsWith(root + sep) && /\.vc$/i.test(r) && existsSync(join(r, "note.md")) ? r : null;
  };
  const runner = () => boxRunner(loadConfig().stateDir);
  return {
    id: "vc",
    name: ".vc notes (code that runs on the page)",
    state: { notes: { description: "the vault's .vc notes with a Python session now: whether it is up and how many blocks run or wait", read: () => runner().list(root) } },
    actions: {
      run: {
        description:
          "run a .vc note's python blocks (blocks: 1-based numbers; left out: all, top to bottom) and answer with each block's state and output once done. A .vc is a folder Name.vc/ with note.md (the words, plain markdown with ```python blocks), style.css (its look), assets/ (images); never edit results.jsonl or results/. Missing packages install by themselves",
        args: { type: "object", properties: { note, blocks: { type: "array", items: { type: "number" } } }, required: ["note"], additionalProperties: false },
        run: async (a) => {
          const r = at(a.note);
          if (!r) return { ok: false, text: `No .vc note at ${String(a.note)}; nothing ran.` };
          await runner().run(root, r, null, Array.isArray(a.blocks) ? a.blocks.map((n) => Number(n) - 1).filter((n) => n >= 0) : "all");
          return { ok: true, text: JSON.stringify(await runner().report(root, r)) };
        },
      },
      stop: {
        description: "stop what a .vc note runs; restart: true also forgets its variables (the saved results stay)",
        args: { type: "object", properties: { note, restart: { type: "boolean" } }, required: ["note"], additionalProperties: false },
        run: (a) => {
          const r = at(a.note);
          if (!r) return { ok: false, text: `No .vc note at ${String(a.note)}.` };
          const s = runner().session(root, r);
          a.restart ? s.stop() : s.interrupt();
          return { ok: true, text: a.restart ? "Python was restarted; the results stay." : "Stopped." };
        },
      },
    },
    watch: (fn) => runner().onChange(fn),
  };
}
