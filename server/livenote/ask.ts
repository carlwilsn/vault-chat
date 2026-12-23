// Ctrl+K, then "send it and keep going" (Ctrl+Enter): an ask made at the speed of a conversation. Each is a Claude Code run of
// its own, so several work at once in different places of one note. It reads the note as it was when asked, can look
// things up and try code, and ends by putting ONE edit into the note, which the editor lands where it belongs now
// (src/livenote/asks.ts). It never touches the file itself, so it cannot overwrite what is being typed.
import { randomUUID } from "node:crypto";
import { createSdkMcpServer, query, tool, type Query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { pythonBlocks } from "../../src/livenote/blocks";
import { resolveProposal, type EditDoc } from "../engine/proposeEdit";
import type { EditProposal } from "../engine/backend";
import type { NoteRunner } from "./runner";

export type AskBody = { note: string; prompt: string; doc: EditDoc; /** Asked and still running. */ open?: string[]; /** What the last asks changed, newest last. */ done?: { prompt: string; removed: string; inserted: string }[]; again?: string };
type State = { id: string; v: number; say: string; done: boolean; error: string | null; edit: EditProposal | null; ms: number };

export const RULES = `You are in a note that two people are filling in while they talk. One of them pressed Ctrl+K, typed a few rough words and went on talking; other asks may be running beside yours. They look at the page, not at you: only what you put in the note exists.

Put exactly one edit into the note with Put, then stop. Be quick: they are waiting while talking.
- The note is where they work something out. It must read as one page about their question, not as a list of replies. Write what is now known, in as few words as carry it: usually one to three short sentences, a small table, or a short list. Never restate the ask, never say what you did, no "Great question", no headings for a small answer.
- Put it where it belongs: normally right after the line they asked from (CARET). If it settles, corrects or replaces something already on the page, change that text instead of adding a second version beside it. When they change their mind ("no, go back", "what if instead"), the page must end up saying what they now think: use WHAT THE LAST ASKS CHANGED to put text back.
- What they typed themselves (short lines in their own voice, like "I hate overnight trains") stays word for word, also when your answer settles it: put yours under it. Only an ask to pull it together may fold it in.
- If your answer makes a number, a sentence or a chart elsewhere on the page wrong, let your edit reach over it and put it right, or say in your line what it changes.
- A fact you did not know for sure is looked up (WebSearch, WebFetch) and carries its link. If you could not confirm it, say so in the same line ("about $30, not checked").
- A number that follows from other numbers is computed with TryPython, not in your head. If they may want to change the numbers, or see a chart, put the code in the note as a \`\`\`python run block: the app runs it as soon as it lands and shows its output under it, so do not write the output yourself. Keep such a block short, its assumptions as named values at the top. Blocks above it share their variables with it: use them instead of repeating them. Otherwise leave the code out and write the answer.
- An assumption you had to make is said in a few words.
- Asked to pull it together: rewrite the page as the answer: the question, what we decided and why, the numbers it stands on, what is still open. Keep every python run block that the answer stands on exactly as it is, character for character. Drop what was abandoned, or keep it in one line if it explains the choice.`;

const numbered = (t: string) => {
  const l = t.split("\n");
  if (l.length > 1 && l.at(-1) === "") l.pop();
  return l.map((x, i) => `${i + 1}| ${x}`).join("\n");
};
export function askPrompt(b: AskBody, results: string): string {
  const { text, from, to } = b.doc, line = (o: number) => text.slice(0, o).split("\n").length;
  return [
    `NOTE ${b.note} (the "N| " are line numbers, not part of it):\n${numbered(text) || "(empty)"}`,
    results && `WHAT ITS CODE GAVE LAST:\n${results}`,
    `CARET: line ${line(to)}${from < to ? `; they selected lines ${line(from)} to ${line(to)}: ${JSON.stringify(text.slice(from, to).slice(0, 2000))}` : ""}`,
    b.done?.length && `WHAT THE LAST ASKS CHANGED (oldest first):\n${b.done.map((d) => `- "${d.prompt}"${d.removed ? `\n  took out: ${JSON.stringify(d.removed)}` : ""}\n  put in: ${JSON.stringify(d.inserted)}`).join("\n")}`,
    b.open?.length && `ASKED BEFORE THIS AND STILL BEING WORKED ON (do not do these; their text will land by itself):\n${b.open.map((p) => `- ${p}`).join("\n")}`,
    b.again,
    `THE ASK: ${b.prompt}`,
  ].filter(Boolean).join("\n\n");
}

/** One ask as whoever answers it gets it. put: null when it is in, else why not. */
export type AskJob = { id: string; ask: string; prompt: string; put: (a: { action: "insert" | "replace" | "delete"; newText?: string; afterLine?: number; startLine?: number; endLine?: number }) => string | null; python: (code: string) => Promise<string>; say: (s: string) => void; stopped: () => boolean };

export class NoteAsks {
  private runs = new Map<string, State & { q: Query | null; wake: Set<() => void>; at: number }>();
  constructor(private o: { runner: NoteRunner; vault: string; model: () => string; effort?: () => "low" | "medium" | "high" | undefined; env: () => NodeJS.ProcessEnv; cli?: string; /** Answered by somebody else instead of a run of our own (preview/askMail.ts). */ by?: (j: AskJob) => Promise<void>; log?: (l: object) => void }) {}

  start(root: string, b: AskBody): State {
    const at = Date.now(), id = `ask-${at}-${randomUUID().slice(0, 4)}`;
    const run = { id, v: 1, say: "", done: false, error: null as string | null, edit: null as EditProposal | null, ms: 0, q: null as Query | null, wake: new Set<() => void>(), at };
    for (const [k, r] of this.runs) if (r.done && at - r.at > 600_000) this.runs.delete(k);
    this.runs.set(id, run);
    void this.go(run, root, b).catch((e) => (run.error = String((e as Error).message ?? e))).finally(() => {
      run.done = true;
      run.ms = Date.now() - at;
      run.say = "";
      this.bump(run);
      this.o.log?.({ id, prompt: b.prompt, ms: run.ms, error: run.error, edit: run.edit });
    });
    return this.state(run);
  }
  private bump(r: { v: number; wake: Set<() => void> }): void {
    r.v++;
    for (const w of [...r.wake]) w();
  }
  private state(r: State): State {
    return { id: r.id, v: r.v, say: r.say, done: r.done, error: r.error, edit: r.edit, ms: r.ms };
  }
  async poll(id: string, after: number, ms: number): Promise<State | null> {
    const r = this.runs.get(id);
    if (!r) return null;
    if (r.v <= after && !r.done) await new Promise<void>((ok) => {
      const w = () => (r.wake.delete(w), clearTimeout(t), ok());
      const t = setTimeout(w, ms);
      r.wake.add(w);
    });
    return this.state(r);
  }
  stop(id: string): void {
    const r = this.runs.get(id);
    if (r && !r.done) (r.error = "stopped"), void r.q?.interrupt().catch(() => {});
  }

  private async go(run: State & { q: Query | null; wake: Set<() => void> }, root: string, b: AskBody): Promise<void> {
    const codes = pythonBlocks(b.doc.text).map((x) => x.code);
    const say = (s: string) => ((run.say = s), this.bump(run));
    const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
    const n = z.number().int().optional();
    const put: AskJob["put"] = (a) => {
      const r = resolveProposal(b.doc, a.action === "insert" && a.afterLine === undefined ? { ...a, afterLine: b.doc.text ? b.doc.text.slice(0, b.doc.to).split("\n").length : 0 } : a);
      if (!r.ok) return r.error;
      run.edit = r.proposal;
      return null;
    };
    const python = async (code: string) => JSON.stringify(await this.o.runner.try(this.o.vault, root, codes, code)).slice(0, 12_000);
    const report = codes.length ? JSON.stringify(((await this.o.runner.report(this.o.vault, root).catch(() => null)) as { blocks?: unknown } | null)?.blocks ?? "").slice(0, 6000) : "";
    if (this.o.by) return this.o.by({ id: run.id, ask: b.prompt, prompt: askPrompt(b, report), put, python, say, stopped: () => run.error === "stopped" });
    const tools = createSdkMcpServer({
      name: "note", alwaysLoad: true, tools: [
        tool("Put", "Your one edit to the note. insert: newText is new lines, after afterLine (0: the top). replace: lines startLine to endLine become newText. delete: those lines go. Lines as numbered in NOTE. No line numbers in newText.", { action: z.enum(["insert", "replace", "delete"]), newText: z.string().optional(), afterLine: n, startLine: n, endLine: n }, async (a) => {
          const bad = put(a);
          if (bad) return { ...text(`Not put: ${bad}`), isError: true };
          return text("It is in the note. Stop now.");
        }),
        tool("TryPython", "Run Python beside the note and see what it prints: the note's own blocks ran first, their variables are there. Nothing is saved. No internet.", { code: z.string() }, async (a) => {
          say("trying it in Python");
          return text(await python(a.code));
        }),
      ],
    });
    const effort = this.o.effort?.();
    const q = (run.q = query({
      prompt: askPrompt(b, report),
      options: {
        cwd: this.o.vault, model: this.o.model(), systemPrompt: RULES, settingSources: [], persistSession: false, env: this.o.env(), ...(effort ? { effort } : {}),
        ...(this.o.cli ? { pathToClaudeCodeExecutable: this.o.cli } : {}),
        tools: ["WebSearch", "WebFetch"], allowedTools: ["WebSearch", "WebFetch", "mcp__note"], mcpServers: { note: tools }, maxTurns: 16,
      },
    }));
    say("thinking");
    let words = "";
    for await (const m of q) {
      if (m.type === "assistant") for (const p of m.message.content) {
        if (p.type === "text") words = p.text;
        if (p.type === "tool_use" && p.name === "WebSearch") say(`looking up ${String((p.input as { query?: string }).query ?? "").slice(0, 60)}`);
        if (p.type === "tool_use" && p.name === "WebFetch") say(`reading ${String((p.input as { url?: string }).url ?? "").replace(/^https?:\/\/(www\.)?/, "").split("/")[0]}`);
      }
      if (m.type === "result" && m.is_error && !run.edit) run.error = "result" in m ? String(m.result).slice(0, 300) : m.subtype;
      if (run.edit && m.type === "user") break; // it is put: nobody waits for a closing sentence
    }
    q.close?.();
    // It answered in words only: the words are the answer.
    if (!run.edit && !run.error && words.trim()) {
      const line = b.doc.text.slice(0, b.doc.to).split("\n").length, r = resolveProposal(b.doc, { action: "insert", newText: words.trim(), afterLine: b.doc.text ? line : 0 });
      if (r.ok) run.edit = r.proposal;
    }
    if (!run.edit && !run.error) run.error = "it put nothing in the note";
  }
}
