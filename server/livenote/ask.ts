// Ctrl+K, then "send it and keep going" (Ctrl+Enter): an ask made at the speed of a conversation. Each is a Claude Code run of
// its own, so several work at once in different places of one note. It reads the note as it was when asked, can look
// things up and try code, and ends by putting ONE edit into the note, which the editor lands where it belongs now
// (src/livenote/asks.ts). It never touches the file itself, so it cannot overwrite what is being typed.
import { randomUUID } from "node:crypto";
import { existsSync as isFile, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createSdkMcpServer, query, tool, type Query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { dataRoot, pythonBlocks } from "../../src/livenote/blocks";
import { answered, handsAfter, lostWords, newHands, type Hands, linksIn, setNumbers, lostClashes, lostGuesses, twice, unsearched, urlKey } from "../../src/livenote/trust";
import { resolveProposal, type EditDoc } from "../engine/proposeEdit";
import type { EditProposal } from "../engine/backend";
import type { NoteRunner } from "./runner";
import { isLink, ownDir, putFile } from "./within";

export type AskBody = { note: string; prompt: string; doc: EditDoc; /** Asked and still running. */ open?: string[]; /** What the last asks changed, newest last. */ done?: { prompt: string; removed: string; inserted: string }[]; again?: string };
type State = { id: string; v: number; say: string; done: boolean; error: string | null; edit: EditProposal | null; /** Looked, and there is nothing to put in. */ none?: boolean; ms: number };

export const RULES = `You are in a note that two people are filling in while they talk. One of them pressed Ctrl+K, typed a few rough words and went on talking; other asks may be running beside yours. They look at the page, not at you: only what you put in the note exists.

Put exactly one edit into the note with Put, then stop. Be quick: they are waiting while talking.
- The note is where they work something out. It must read as one page about their question, not as a list of replies. Write what is now known, in as few words as carry it: usually one to three short sentences, a small table, or a short list. Never restate the ask, never say what you did, no "Great question", no headings for a small answer.
- Put it where it belongs: normally right after the line they asked from (CARET). If it settles, corrects or replaces something already on the page, change that text instead of adding a second version beside it. When they change their mind ("no, go back", "what if instead"), the page must end up saying what they now think: use WHAT THE LAST ASKS CHANGED to put text back.
- What they typed themselves (short lines in their own voice, like "I hate overnight trains") stays word for word, also when your answer settles it and when the page is pulled together: put yours under it, or move theirs. An edit that loses one of their sentences is refused, unless they asked for it to go.
- If your answer makes a number, a sentence or a chart elsewhere on the page wrong, let your edit reach over it and put it right, or say in your line what it changes.
- A fact you did not know for sure is looked up (WebSearch, WebFetch) and carries its link. Use only links you opened or saw in a search result: the app knows which, and marks the ones nobody opened. For a fact the answer turns on, open the page.
- A number nobody looked up is a guess and is written as one: [$127](guess "one motel room, halfway") in the words, motel = 127  # guess in code. The mark stays on it, through every rewrite, until somebody looks it up; an edit that drops it is refused. When you find what a guess on the page stands for, put it in its place, in the code too.
- One number, one place: a number the code sets by name is written {{room}} or {{room:,.0f}} in the words, never typed again.
- A page you opened and do not use may be the one that disagrees: say in Put (unused) why it is left out. If it differs on a number or a rule the answer stands on, it is not left out.
- "Not looked up" and "nothing found" are different. "Nothing found" is only for what you searched for, and is refused without a search. Do not call one choice better on a point you looked up for that one only: look it up for the others too, or say that you did not.
- If a page is about other dates, another place or an average over other things than theirs, say so in a few words beside its number.
- Two sources that disagree about something the answer turns on are both said, and the link of the one that says otherwise is marked: [21](https://… "disagrees"). It stays until it is settled at its source.
- WHAT WAS ALREADY LOOKED UP is there to use: do not look the same thing up again.
- A number that follows from other numbers is computed with TryPython, not in your head. If they may want to change the numbers, or see a chart, put the code in the note as a \`\`\`python run block: the app runs it as soon as it lands and shows its output under it, so do not write the output yourself. Keep such a block short, its assumptions as named values at the top. Blocks above it share their variables with it: use them instead of repeating them. Otherwise leave the code out and write the answer. In a sentence that says a number the code makes, share it (share(rate=…)) and write {{rate:.2f}} there. A judgement that holds only for certain values starts with {{when level=0.95}} (a shared name): it then says by itself when they have changed.
- An assumption you had to make is said in a few words.
- Asked to pull it together: rewrite the page as one they would act on. First what to do, in a sentence or two, and what would overturn it. Then the choices side by side in one small table, counting the same nights, days and people in each, and checked against the question. Then why, in a few lines. Then what is still open: at most four things, only those that could change the decision, each something one of them can find out. The words before the numbers fit on one screen or so.
- The numbers come last, in one python run block where every number stands once, at its newest value, and the choices are worked out the same way. A guess that was answered is gone, not told about. Nothing on the page says what it used to say. What was abandoned gets one line, and only if it explains the choice.`;

const numbered = (t: string) => {
  const l = t.split("\n");
  if (l.length > 1 && l.at(-1) === "") l.pop();
  return l.map((x, i) => `${i + 1}| ${x}`).join("\n");
};
export function askPrompt(b: AskBody, results: string, looked: string[] = []): string {
  const { text, from, to } = b.doc, last = numbered(text).split("\n").length, line = (o: number) => Math.min(last, text.slice(0, o).split("\n").length);
  const open = [...setNumbers(pythonBlocks(text).map((x) => x.code))].filter(([, v]) => v.guess);
  return [
    `NOTE ${b.note} (the "N| " are line numbers, not part of it):\n${numbered(text) || "(empty)"}`,
    results && `WHAT ITS CODE GAVE LAST:\n${results}`,
    `CARET: line ${line(to)}${from < to ? `; they selected lines ${line(from)} to ${line(to)}: ${JSON.stringify(text.slice(from, to).slice(0, 2000))}` : ""}`,
    open.length && `STILL GUESSED IN THE CODE (change the line itself if you find what one stands for):\n${open.map(([n, v]) => `- ${n} = ${v.value}${v.why ? `: ${v.why}` : ""}`).join("\n")}`,
    b.done?.length && `WHAT THE LAST ASKS CHANGED (oldest first):\n${b.done.map((d) => `- "${d.prompt}"${d.removed ? `\n  took out: ${JSON.stringify(d.removed)}` : ""}\n  put in: ${JSON.stringify(d.inserted)}`).join("\n")}`,
    b.open?.length && `ASKED BEFORE THIS AND STILL BEING WORKED ON (do not do these; their text will land by itself):\n${b.open.map((p) => `- ${p}`).join("\n")}`,
    looked.length && `WHAT WAS ALREADY LOOKED UP FOR THIS NOTE:\n${looked.map((l) => `- ${l}`).join("\n")}`,
    b.again,
    `THE ASK: ${b.prompt}`,
  ].filter(Boolean).join("\n\n");
}

type How = "opened" | "search";
type Look = { how: How | "now"; what: string; said: string; by: string; at: number; unused?: string };
/** One ask as whoever answers it gets it. put: null when it is in, else why not. */
export type AskJob = { id: string; ask: string; prompt: string; put: (a: { action: "insert" | "replace" | "delete"; newText?: string; afterLine?: number; startLine?: number; endLine?: number; unused?: { url: string; why: string }[] }) => Promise<string | null>; python: (code: string) => Promise<string>; /** A page it opened, or saw in a search result, and what it said. */ saw: (how: How, url: string, said?: string) => void; /** Something it is about to look up; a string back: another ask is on it, or was. */ looking: (what: string) => string | null; /** Why a page it opened is left out. */ unused: (url: string, why: string) => void; /** Its code ran before it landed. */ ran: () => boolean; /** What is known by now. */ known: () => string; /** It looked, and the note needs nothing. */ nothing: () => void; say: (s: string) => void; stopped: () => boolean };

const span = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minute${ms < 90_000 ? "" : "s"}`);
export class NoteAsks {
  private runs = new Map<string, State & { q: Query | null; wake: Set<() => void>; at: number }>();
  /** What the asks of a note looked up, newest last: the next ones do not look again. */
  private looks = new Map<string, Look[]>();
  /** Every page an ask opened or saw, kept beside the note: the marks on its links come from here, whatever is rewritten. */
  private sources(root: string): Record<string, string> {
    const f = join(dataRoot(root), "sources.json");
    try { return isLink(f) ? {} : JSON.parse(readFileSync(f, "utf8")); } catch { return {}; }
  }
  /** Who wrote which line, kept beside the note, so that no answer takes away what the person typed (trust.ts). */
  private hands(root: string, page: string): Hands {
    const dir = dataRoot(root), f = join(dir, "answers.json");
    try { const h = JSON.parse(isLink(f) ? "" : readFileSync(f, "utf8")) as Hands; if (Array.isArray(h.lines) && Array.isArray(h.kept) && Array.isArray(h.unsure)) return h; } catch { /* none yet */ }
    return newHands(page, Object.keys(this.sources(root)).length > 0);
  }
  private keepHands(root: string, h: Hands): void {
    const dir = dataRoot(root), f = join(dir, "answers.json");
    ownDir(dir);
    putFile(`${f}.tmp`, JSON.stringify(h));
    renameSync(`${f}.tmp`, f);
  }
  private saw(root: string, by: string, how: How, url: string, said = ""): void {
    const u = urlKey(url), all = this.sources(root), dir = dataRoot(root);
    if (!/^https?:\/\/\S+$/.test(u) || u.length > 2000) return;
    const looks = this.looks.get(root) ?? [];
    looks.push({ how, what: u, said: said.replace(/\s+/g, " ").trim().slice(0, 700), by, at: Date.now() });
    this.looks.set(root, looks.slice(-60));
    const v = JSON.stringify({ value: how }); // (as shared.json keeps a value: the page reads both alike)
    if (all[u] === v || (how === "search" && all[u])) return;
    ownDir(dir);
    const f = join(dir, "sources.json");
    putFile(`${f}.tmp`, JSON.stringify({ ...all, [u]: v }, null, 1));
    renameSync(`${f}.tmp`, f);
    this.o.wrote?.([`${dir.slice(this.o.vault.length + 1)}/sources.json`]);
  }
  private unused(root: string, url: string, why: string): void {
    for (const l of this.looks.get(root) ?? []) if (l.what === urlKey(url)) l.unused = why.slice(0, 200);
  }
  /** Another ask is looking this up, or did: the words they share decide. */
  private looking(root: string, by: string, what: string): string | null {
    const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []), w = words(what), looks = this.looks.get(root) ?? [];
    const same = [...looks].reverse().find((l) => { if (l.by === by) return false; const x = words(l.what); let n = 0; for (const k of w) if (x.has(k)) n++; return n >= 3 && n / Math.min(w.size, x.size) >= 0.75; });
    looks.push({ how: "now", what: what.slice(0, 200), said: "", by, at: Date.now() });
    this.looks.set(root, looks.slice(-60));
    return same ? same.what : null;
  }
  private lookedUp(root: string, running: Set<string>): string[] {
    const by = new Map<string, Look>();
    for (const l of this.looks.get(root) ?? []) if (Date.now() - l.at < 3 * 3600_000 && (l.how !== "now" || running.has(l.by))) { const was = by.get(l.what); if (!was || was.how !== "opened" || l.how === "opened") by.set(l.what, l); }
    return [...by.values()].map((l) => (l.how === "now" ? `being looked up right now by another ask: ${l.what}` : `${l.how === "opened" ? "opened" : "in a search result, not opened"}: ${l.what}${l.said ? `. It said: ${l.said}` : ""}${l.unused ? `. Not used: ${l.unused}` : ""}`)).slice(-25);
  }
  constructor(private o: { wrote?: (paths: string[]) => void; runner: NoteRunner; vault: string; model: () => string; effort?: () => "low" | "medium" | "high" | undefined; /** How long a run of our own may take (2 minutes). */ limitMs?: number; env: () => NodeJS.ProcessEnv; cli?: string; /** Answered by somebody else instead of a run of our own (preview/askMail.ts). */ by?: (j: AskJob) => Promise<void>; log?: (l: object) => void }) {}

  start(root: string, b: AskBody): State {
    const at = Date.now(), id = `ask-${at}-${randomUUID().slice(0, 4)}`;
    const run = { id, v: 1, say: "", done: false, error: null as string | null, edit: null as EditProposal | null, ms: 0, q: null as Query | null, wake: new Set<() => void>(), at, slow: false, none: undefined as boolean | undefined };
    for (const [k, r] of this.runs) if (r.done && at - r.at > 600_000) this.runs.delete(k);
    this.runs.set(id, run);
    if (!isFile(join(dataRoot(root), "answers.json"))) this.keepHands(root, this.hands(root, b.doc.text)); // before anything is looked up or put in
    // Done once: when it ends, or when its time is up, whatever its run is still doing then.
    const over = () => {
      if (run.done) return;
      run.done = true;
      clearTimeout(soon), clearTimeout(end);
      run.ms = Date.now() - at;
      run.say = "";
      this.bump(run);
      this.o.log?.({ id, prompt: b.prompt, ms: run.ms, error: run.error, edit: run.edit });
    };
    const ms = this.o.by ? 0 : (this.o.limitMs ?? 120_000), soon = ms ? setTimeout(() => ((run.slow = true), this.bump(run)), ms * 0.65) : undefined, end = ms ? setTimeout(() => {
      if (!run.edit && !run.none) run.error = `it stopped after ${span(ms)} without an answer`;
      void run.q?.interrupt().catch(() => {});
      over();
      setTimeout(() => run.q?.close?.(), 2000);
    }, ms) : undefined;
    void this.go(run, root, b).catch((e) => void (run.done || (run.error = String((e as Error).message ?? e)))).finally(over);
    return this.state(run);
  }
  private bump(r: { v: number; wake: Set<() => void> }): void {
    r.v++;
    for (const w of [...r.wake]) w();
  }
  private state(r: State & { slow?: boolean }): State {
    return { id: r.id, v: r.v, say: r.slow && r.say && !r.done ? `${r.say}. Slow: it stops at ${span(this.o.limitMs ?? 120_000)}` : r.say, done: r.done, error: r.error, edit: r.edit, none: r.none, ms: r.ms };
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
    let nudged = false, nagged = false, warned = false, ran = false;
    const put: AskJob["put"] = async (a) => {
      if (run.done) return "this ask has ended";
      const lines = numbered(b.doc.text).split("\n").length;
      if (a.afterLine !== undefined && a.afterLine > lines) a = { ...a, afterLine: lines };
      const r = resolveProposal(b.doc, a.action === "insert" && a.afterLine === undefined ? { ...a, afterLine: b.doc.text ? b.doc.text.slice(0, b.doc.to).split("\n").length : 0 } : a);
      if (!r.ok) return r.error;
      const now = r.proposal.newText ?? "", was = r.proposal.removed ?? "", src = this.sources(root), old = new Set(linksIn(b.doc.text));
      const unseen = linksIn(now).filter((u) => !src[u] && !old.has(u)), lost = lostGuesses(was, now);
      if (unseen.length) return `these links were neither opened nor in a search result here: ${unseen.join(" , ")}. Open them, or leave them out.`;
      // What it opened and says nothing of may be the source that disagrees.
      for (const u of a.unused ?? []) if (u.why?.trim()) this.unused(root, u.url, u.why);
      const page0 = new Set([...linksIn(now), ...old]), silent = nagged ? [] : (this.looks.get(root) ?? []).filter((l) => l.by === run.id && l.how === "opened" && !page0.has(l.what) && !l.unused);
      if (silent.length) return (nagged = true), `you opened ${silent.map((l) => `${l.what}${l.said ? ` (it said: ${l.said.slice(0, 120)})` : ""}`).join(" ; ")} and the edit does not use it. If it differs from what you wrote, put it in, marked "disagrees". Else give the reason (unused), and send the edit again.`;
      if (lost.length) return `the edit states guesses as if they were known. Mark them again, or look them up and link them. ${lost.join(" | ")}`;
      const blank = unsearched(was, now, (this.looks.get(root) ?? []).filter((l) => l.how === "now").map((l) => l.what));
      if (blank.length) return `it says nothing was found, and nobody searched for it here: ${blank.join(" | ")}. Look it up, or write "not looked up".`;
      const clash = lostClashes(was, now);
      if (clash.length) return `the page said its sources disagree, and the edit leaves that out: ${clash.join(" , ")}. Keep it, or say in the text how it was settled, with that link.`;
      const page = b.doc.text.slice(0, r.proposal.from) + now + b.doc.text.slice(r.proposal.to ?? r.proposal.from), after = pythonBlocks(page).map((x) => x.code), two = twice(now, after);
      if (two.length) return `a number is in two places, and they will drift apart. ${two.join(" | ")}`;
      const h = this.hands(root, b.doc.text), chosen = b.doc.from < b.doc.to ? b.doc.text.slice(b.doc.text.lastIndexOf("\n", b.doc.from - 1) + 1, b.doc.to) : "";
      if (!/\b(?:remove|delete|rewrite|reword|rephrase|erase|shorten|translate|take out|get rid|clean up|fix (?:the |my )?(?:spelling|typos?|grammar|wording))\b/i.test(b.prompt)) {
        const lost = lostWords(b.doc.text, page, h), q = (l: string[]) => l.filter((x) => !chosen.includes(x)).map((x) => JSON.stringify(x)).join(" ; "), theirs = q(lost.theirs), maybe = q(lost.unsure);
        if (theirs) return `they typed this themselves, and the edit takes it away or changes it: ${theirs}. Keep every sentence of it, in their words. You may move it, or add to it.`;
        if (maybe && !warned) return (warned = true), `nobody knows who wrote this, and the edit takes it away or changes it: ${maybe}. What is in their own voice, or says something about them, stays word for word. What an answer wrote may go: then send the edit again.`;
      }
      const open = nudged ? [] : answered(now, codes.filter((c) => after.includes(c)));
      if (open.length) return (nudged = true), `your text gives sourced numbers, and the code still guesses: ${open.join(" | ")}. If you found what one of these stands for, let your edit reach the code and change that very line, with its source as the comment; no second set of numbers beside the first. If not, send the same edit again.`;
      // Code nobody has seen run does not land broken.
      const fresh = after.reduce((n, c, i) => (codes.includes(c) ? n : i), -1);
      if (fresh >= 0) {
        say("trying its code");
        const t = (await this.o.runner.try(this.o.vault, root, after.slice(0, fresh), after[fresh]!).catch(() => null)) as { ok?: boolean; error?: string; out?: unknown } | null;
        this.o.log?.({ id: run.id, tried: t?.ok !== false });
        ran = t?.ok !== false && !!t;
        if (t?.ok === false) return `its code fails: ${JSON.stringify({ error: t.error, out: t.out }).slice(0, 1500)}`;
      }
      this.keepHands(root, handsAfter(b.doc.text, now, this.hands(root, b.doc.text))); // (read again: another answer may have landed while its code ran)
      run.edit = r.proposal;
      return null;
    };
    const python = async (code: string) => JSON.stringify(await this.o.runner.try(this.o.vault, root, codes, code)).slice(0, 12_000);
    const saw: AskJob["saw"] = (how, url, said) => this.saw(root, run.id, how, url, said), looking: AskJob["looking"] = (what) => (say(`looking up ${what.slice(0, 60)}`), this.looking(root, run.id, what)), nothing = () => void (run.none = true);
    const looked = this.lookedUp(root, new Set([...this.runs.values()].filter((r) => !r.done).map((r) => r.id)));
    const report = codes.length ? JSON.stringify(((await this.o.runner.report(this.o.vault, root).catch(() => null)) as { blocks?: unknown } | null)?.blocks ?? "").slice(0, 6000) : "";
    if (this.o.by) return this.o.by({ id: run.id, ask: b.prompt, prompt: askPrompt(b, report, looked), put, python, saw, looking, nothing, unused: (url, why) => this.unused(root, url, why), ran: () => ran, known: () => this.lookedUp(root, new Set([...this.runs.values()].filter((r) => !r.done && r !== run).map((r) => r.id))).join("\n"), say, stopped: () => run.error === "stopped" });
    const tools = createSdkMcpServer({
      name: "note", alwaysLoad: true, tools: [
        tool("Put", "Your one edit to the note. insert: newText is new lines, after afterLine (0: the top). replace: lines startLine to endLine become newText. delete: those lines go. Lines as numbered in NOTE. No line numbers in newText.", { action: z.enum(["insert", "replace", "delete"]), newText: z.string().optional(), afterLine: n, startLine: n, endLine: n, unused: z.array(z.object({ url: z.string(), why: z.string() })).optional() }, async (a) => {
          const bad = await put(a);
          if (bad) return { ...text(`Not put: ${bad}`), isError: true };
          return text("It is in the note. Stop now.");
        }),
        tool("Nothing", "You looked, and the note needs nothing from you. Ends this ask without an edit.", {}, async () => (nothing(), text("Fine. Stop now."))),
        tool("TryPython", "Run Python beside the note and see what it prints: the note's own blocks ran first, their variables are there. Nothing is saved. No internet.", { code: z.string() }, async (a) => {
          say("trying it in Python");
          return text(await python(a.code));
        }),
      ],
    });
    const effort = this.o.effort?.();
    const q = (run.q = query({
      prompt: askPrompt(b, report, looked),
      options: {
        cwd: this.o.vault, model: this.o.model(), systemPrompt: RULES, settingSources: [], persistSession: false, env: this.o.env(), ...(effort ? { effort } : {}),
        ...(this.o.cli ? { pathToClaudeCodeExecutable: this.o.cli } : {}),
        tools: ["WebSearch", "WebFetch"], allowedTools: ["WebSearch", "WebFetch", "mcp__note"], mcpServers: { note: tools }, maxTurns: 16,
      },
    }));
    say("thinking");
    let words = "";
    const calls = new Map<string, { name: string; url?: string }>();
    for await (const m of q) {
      if (m.type === "assistant") for (const p of m.message.content) {
        if (p.type === "text") words = p.text;
        if (p.type === "tool_use") calls.set(p.id, { name: p.name, url: String((p.input as { url?: string }).url ?? "") });
        if (p.type === "tool_use" && p.name === "WebSearch") looking(String((p.input as { query?: string }).query ?? ""));
        if (p.type === "tool_use" && p.name === "WebFetch") say(`reading ${String((p.input as { url?: string }).url ?? "").replace(/^https?:\/\/(www\.)?/, "").split("/")[0]}`);
      }
      if (m.type === "user" && Array.isArray(m.message.content)) for (const p of m.message.content) if (p.type === "tool_result" && !p.is_error) {
        const c = calls.get(p.tool_use_id), said = typeof p.content === "string" ? p.content : (p.content ?? []).map((x) => (x.type === "text" ? x.text : "")).join(" ");
        if (c?.name === "WebFetch" && c.url) saw("opened", c.url, said);
        if (c?.name === "WebSearch") for (const u of linksIn(said.replace(/["\\]/g, " ")).slice(0, 20)) saw("search", u);
      }
      if (m.type === "result" && m.is_error && !run.edit && !run.none) run.error = "result" in m ? String(m.result).slice(0, 300) : m.subtype;
      if ((run.edit || run.none) && m.type === "user") break; // it is put: nobody waits for a closing sentence
    }
    q.close?.();
    // It answered in words only: the words are the answer.
    if (!run.edit && !run.none && !run.error && words.trim()) {
      const line = b.doc.text.slice(0, b.doc.to).split("\n").length, r = resolveProposal(b.doc, { action: "insert", newText: words.trim(), afterLine: b.doc.text ? line : 0 });
      if (r.ok) run.edit = r.proposal;
    }
    if (!run.edit && !run.none && !run.error) run.error = "it put nothing in the note";
  }
}
