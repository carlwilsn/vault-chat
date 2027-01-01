// The voice noun (Speak out loud, server/speakAloud.ts): the asking chat's voice says a file's own words, and does what the
// agent attached to words when it gets to them.
import { existsSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { readAloud } from "../reading";
import { pageParts } from "../show";
import { aloudNow, attachAt, type Attached } from "../speakAloud";
import type { Noun } from "./index";

export type VoiceCtx = {
  vault: string;
  vaults?: () => string[];
  conv?: string;
  emit?: (ev: Record<string, unknown>) => void;
  /** The agent's own tools, for what it attaches to words: why it may not (null: it may), and the call. */
  act?: { refused: (tool: string, input: Record<string, unknown>) => string | null; run: (tool: string, input: Record<string, unknown>) => Promise<{ ok: boolean; text: string }> };
};

const PLACE = { page: { type: "number" }, text: { type: "string" }, area: { type: "array", items: { type: "number" } }, line: { type: "number" }, endLine: { type: "number" }, cell: { type: "number" }, heading: { type: "string" } };
const DO = {
  type: "array",
  description: "what to do when the voice gets to words: each {at: those words as they are said (a few in a row, enough to be found once), and the place to show, as Show takes it: page, text, area, line…; path or url only when it is not the one beside do}, or {at, tool: another of your vault_chat tools (PluginAct), input}. The place is marked while you speak of it, until the next one: point at the very part you speak of as you come to it (its words with text, lines of code, or, for what is drawn on a PDF's page, page with area), not only at the page",
  items: { type: "object", properties: { at: { type: "string" }, ...PLACE, path: { type: "string" }, url: { type: "string" }, tool: { type: "string" }, input: { type: "object" } }, required: ["at"], additionalProperties: false },
};

function attached(ctx: VoiceCtx, list: unknown, where: { path?: unknown; url?: unknown }): Attached[] {
  let file: Record<string, unknown> = where.url ? { url: where.url } : where.path ? { path: where.path } : {};
  return (Array.isArray(list) ? list : []).map((x: any) => {
    const { at, tool: named, input: given, ...place } = x ?? {};
    const tool = String(named ?? "Show").replace(/^mcp__vault_chat__/, "");
    let input = { ...place, ...given } as Record<string, unknown>;
    if (!String(at ?? "").trim()) throw new Error("each of do needs at");
    if (tool === "Show") {
      if (!input.path && !input.url) input = { ...file, ...input };
      file = Object.fromEntries(["path", "url", "vault", "pane"].filter((k) => input[k]).map((k) => [k, input[k]]));
    }
    const no = ctx.act ? ctx.act.refused(tool, input) : "not from here";
    if (no) throw new Error(`${tool} at "${at}": ${no}`);
    return { at: String(at), run: () => ctx.act!.run(tool, input) };
  });
}

export function voiceNoun(ctx: VoiceCtx): Noun {
  return {
    id: "voice",
    name: "Voice",
    state: { speaking: { description: "the chat that is spoken aloud now (convId), and whether something is being said", read: () => aloudNow() } },
    actions: {
      say: {
        readOnly: true,
        description: "Read a file aloud, in this chat (Speak out loud is on): any page, note, PDF, notebook or code, open or not, or a web page open in a tile (path: its address), every part of it in order, nothing passed over in silence. What is plain text is said by itself, in its own words. A PDF's page with more on it than text (pictures, formulas, handwriting), a notebook's code, code: the answer hands you those, and you give what he hears of them in told, while the voice is still saying what comes before; the answer to that has the next ones, to the end. from, to: words of it, or a PDF's page, a notebook's cell, a line of code (left out: its start, its end). To go on after he cut in: from the words he has not heard. It begins once what you wrote before it is said; several are said one after the other. Open in the viewer, the file follows along, marked. What you write after it is heard after its last words: one short line that fits there.",
        args: {
          type: "object",
          properties: {
            path: { type: "string" },
            from: { type: ["string", "number"] },
            to: { type: ["string", "number"] },
            told: {
              type: "array",
              description: "what he hears of the parts you were handed (the answer says how), in their order",
              items: {
                type: "object",
                properties: {
                  part: { type: "number" },
                  lines: { type: "array", items: { type: "object", properties: { text: { type: "string" }, area: { type: "array", items: { type: "number" } }, line: { type: "number" }, endLine: { type: "number" } }, required: ["text"], additionalProperties: false } },
                  left_out: { type: "string" },
                },
                required: ["part", "lines"],
                additionalProperties: false,
              },
            },
            do: DO,
          },
          required: ["path"],
          additionalProperties: false,
        },
        run: async (a) => {
          const web = /^https?:\/\//i.test(String(a.path));
          const file = web ? String(a.path) : resolve(ctx.vault, String(a.path));
          const root = [ctx.vault, ...(ctx.vaults?.() ?? [])].find((v) => file.startsWith(resolve(v) + sep));
          if (!root && !web) throw new Error("that file is in none of his vaults");
          if (!web && !existsSync(file)) throw new Error("there is no such file");
          return readAloud({ vault: ctx.vault, conv: ctx.conv ?? "", name: root === ctx.vault ? relative(resolve(ctx.vault), file) : file, file, ...(web ? { web: ctx.emit ? await pageParts({ vault: ctx.vault, emit: ctx.emit }, file) : [] } : {}), from: a.from as string | undefined, to: a.to as string | undefined, told: a.told as never, attached: attached(ctx, a.do, web ? { url: a.path } : { path: a.path }) });
        },
      },
      at: {
        readOnly: true,
        description: "Do something when the voice gets to words you are about to write, or that are still to be said. Call it before you write them. Words that never come: it is not done, and you are told.",
        args: { type: "object", properties: { path: { type: "string" }, url: { type: "string" }, do: DO }, required: ["do"], additionalProperties: false },
        run: (a) => {
          const n = attachAt(ctx.conv ?? "", attached(ctx, a.do, a));
          return { ok: true, text: `attached: ${n}. Now write all you have to say as one piece, with no call in it.` };
        },
      },
    },
    watch: () => () => {},
  };
}
