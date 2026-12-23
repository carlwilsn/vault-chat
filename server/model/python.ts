// The noun of the Python in notes (src/livenote/blocks.ts says what a note can hold): the agent runs a note's code and
// reads what came out, as Carl's Run and Run all do. It writes the words, the look and the images with its file tools;
// only running needs this.
import { resolve } from "node:path";
import { loadConfig } from "../config";
import { boxRunner } from "../livenote/onBox";
import { noteAt } from "../livenote/routes";
import type { Noun } from "./index";

const note = { type: "string", description: "the note, vault-relative (work/Report.md)" };
export function pythonNoun(vault: string): Noun {
  const root = resolve(vault);
  const at = (p: unknown) => noteAt(root, p);
  const runner = () => boxRunner(loadConfig().stateDir);
  return {
    id: "python",
    name: "Python in notes",
    state: { notes: { description: "the vault's notes with a Python session now: whether it is up and how many blocks run or wait", read: () => runner().list(root) } },
    actions: {
      run: {
        description:
          "run a note's ```python run blocks (blocks: 1-based numbers; left out: all, top to bottom) and answer with each block's state and output once done. In any .md: a block runs only if its fence says `python run` (then optionally left | right | center and a width, `python run right 45%`: its output stands there, the words after it beside it); `![label](file \"right 45%\")` places an image, video, PDF, .csv, .html or YouTube address the same way; the page's look is CSS in one `<!-- style … -->` comment at the note's end (`page`, h1, p, pre, img …, and `#heading-slug` for a section), never a change to the words. Results are kept in Name.files beside the note: never edit those. Missing packages install by themselves",
        args: { type: "object", properties: { note, blocks: { type: "array", items: { type: "number" } } }, required: ["note"], additionalProperties: false },
        run: async (a) => {
          const r = at(a.note);
          if (!r) return { ok: false, text: `No note at ${String(a.note)}; nothing ran.` };
          await runner().run(root, r, null, Array.isArray(a.blocks) ? a.blocks.map((n) => Number(n) - 1).filter((n) => n >= 0) : "all");
          return { ok: true, text: JSON.stringify(await runner().report(root, r)) };
        },
      },
      update: {
        description: "run again, in order, every out-of-date note that uses what this one shares (its Update button)",
        args: { type: "object", properties: { note }, required: ["note"], additionalProperties: false },
        run: async (a) => {
          const r = at(a.note);
          return r ? { ok: true, text: JSON.stringify(await runner().update(root, r)) } : { ok: false, text: `No note at ${String(a.note)}.` };
        },
      },
      stop: {
        description: "stop what a note runs; restart: true also forgets its variables (the saved results stay)",
        args: { type: "object", properties: { note, restart: { type: "boolean" } }, required: ["note"], additionalProperties: false },
        run: (a) => {
          const r = at(a.note);
          if (!r) return { ok: false, text: `No note at ${String(a.note)}.` };
          const s = runner().session(root, r);
          a.restart ? s.stop() : s.interrupt();
          return { ok: true, text: a.restart ? "Python was restarted; the results stay." : "Stopped." };
        },
      },
    },
    watch: (fn) => runner().onChange(fn),
  };
}
