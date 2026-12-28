// The voice noun (Speak out loud, server/speakAloud.ts): the asking chat's voice says a file's own words, and does what the
// agent attached to words when it gets to them.
import { isAbsolute, resolve, sep } from "node:path";
import { isShown, pageSentences, placeIn, sourceText } from "../sourceText";
import { pageParts } from "../show";
import { aloudNow, attachAt, sayFile, type Attached } from "../speakAloud";
import type { Noun } from "./index";

export type VoiceCtx = {
  vault: string;
  vaults?: () => string[];
  conv?: string;
  emit?: (ev: Record<string, unknown>) => void;
  /** The agent's own tools, for what it attaches to words: why it may not (null: it may), and the call. */
  act?: { refused: (tool: string, input: Record<string, unknown>) => string | null; run: (tool: string, input: Record<string, unknown>) => Promise<{ ok: boolean; text: string }> };
};

const DO = {
  type: "array",
  description: "what to do when the voice gets to words: each {at: those words as they are said (a few in a row, enough to be found once), tool: one of your vault_chat tools (Show, PluginAct), input: that tool's input}. A Show here also marks its place while you speak of it, until the next one: point at the very part you speak of as you come to it (its words with text, lines of code, or, for what is drawn on a PDF's page, page with area), not only at the page",
  items: { type: "object", properties: { at: { type: "string" }, tool: { type: "string" }, input: { type: "object" } }, required: ["at", "tool", "input"], additionalProperties: false },
};

function attached(ctx: VoiceCtx, list: unknown): Attached[] {
  return (Array.isArray(list) ? list : []).map((x: any) => {
    const tool = String(x?.tool ?? "").replace(/^mcp__vault_chat__/, "");
    const input = (x?.input ?? {}) as Record<string, unknown>;
    if (!String(x?.at ?? "").trim() || !tool) throw new Error("each of do needs at, tool and input");
    const no = ctx.act ? ctx.act.refused(tool, input) : "not from here";
    if (no) throw new Error(`${tool} at "${x.at}": ${no}`);
    return { at: String(x.at), run: () => ctx.act!.run(tool, input) };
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
        description: "Say a file aloud in its own words, in this chat (Speak out loud is on): any page, PDF, note or text, open or not, or a web page open in a tile (path: its address), every sentence in order; a table, a figure or code in it is only named ('There is a table here.'): to tell him what it shows, say up to it, tell it, and say the rest. from, to: words of it, or a PDF's page number (left out: its start, its end). It begins once what you wrote before it is said; several are said one after the other. Open in the viewer, the file follows along, underlined. What you write after it is heard after its last sentence: nothing to add then, write nothing.",
        args: { type: "object", properties: { path: { type: "string" }, from: { type: ["string", "number"] }, to: { type: ["string", "number"] }, do: DO }, required: ["path"], additionalProperties: false },
        run: async (a) => {
          const web = /^https?:\/\//i.test(String(a.path));
          const path = web ? String(a.path) : resolve(ctx.vault, String(a.path));
          const root = [ctx.vault, ...(ctx.vaults?.() ?? [])].find((v) => path.startsWith(resolve(v) + sep));
          if (!root && !web) throw new Error("that file is in none of his vaults");
          const all = web ? pageSentences(ctx.emit ? await pageParts({ vault: ctx.vault, emit: ctx.emit }, path) : []) : await sourceText(path);
          const from = a.from === undefined ? 0 : placeIn(all, a.from);
          const to = a.to === undefined ? all.length - 1 : placeIn(all, a.to, true);
          if (to < from) throw new Error(`"${a.to}" comes before "${a.from}" in it`);
          const lines = all.slice(from, to + 1);
          sayFile(ctx.conv ?? "", isAbsolute(String(a.path)) ? path : String(a.path), lines, attached(ctx, a.do));
          const seen = lines.flatMap((l, i) => (isShown(l.text) ? [`"${l.text}" after "${lines[i - 1]?.text.slice(-80) ?? "its start"}"`] : []));
          const turns = lines.slice(1).flatMap((l) => (l.turn ? [`"${l.text.slice(0, 80)}"`] : []));
          return { ok: true, text: `it is said by itself: ${lines.length} sentences, from "${lines[0]!.text.slice(0, 160)}" to "${lines.at(-1)!.text.slice(-160)}"${turns.length ? `. The view follows by itself only on the page that is shown; the others are hidden until they are turned to. Turn them for him, now, in one call: box:voice at, do: one for each of ${turns.join(", ")}: {at: those words, tool: "PluginAct", input: {plugin: "box:workspace", action: "webPage", args: {do: "click", text: what its button says}}}` : ""}${seen.length ? `. Only named, not told: ${seen.join("; ")}` : ""}` };
        },
      },
      at: {
        readOnly: true,
        description: "Do something when the voice gets to words you are about to write, or that are still to be said. Call it before you write them. Words that never come: it is not done, and you are told.",
        args: { type: "object", properties: { do: DO }, required: ["do"], additionalProperties: false },
        run: (a) => {
          const n = attachAt(ctx.conv ?? "", attached(ctx, a.do));
          return { ok: true, text: `attached: ${n}` };
        },
      },
    },
    watch: () => () => {},
  };
}
