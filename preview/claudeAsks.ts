// The mockup's answers to Ctrl+K, by a real Claude Code (disk-bridge.ts --asks <model>): the box in a note (Enter), and the
// box inside an app. An ask sent with Ctrl+Enter goes to server/livenote/ask.ts, the real thing. The real box answers these
// two through server/engine/claude/side.ts, which needs a whole server; this is the short way for a test instance.
// Without --asks (or a mailbox) nothing answers, and every one of them says OFF at once.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSdkMcpServer, query, tool, type Query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AppHost } from "../server/apps/host";
import { proposeEditSpec, resolveProposal, type EditDoc } from "../server/engine/proposeEdit";
import { appsNoun } from "../server/model/apps";
import type { EditProposal } from "../server/engine/backend";

export const OFF = "Answers aren't switched on in this mockup yet. Your question is kept.";
export type Claude = { model: string; cli?: string; env: () => NodeJS.ProcessEnv; cwd: string; /** How long one answer may take (2 minutes; a whole new app: 5). */ limitMs?: number; effort?: "low" | "medium" | "high" };
const said = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const failed = (t: string) => ({ ...said(t), isError: true });

const base = (c: Claude) => ({
  cwd: c.cwd, model: c.model, env: c.env(), settingSources: [], ...(c.effort ? { effort: c.effort } : {}), ...(c.cli ? { pathToClaudeCodeExecutable: c.cli } : {}),
  tools: ["WebSearch", "WebFetch"], includePartialMessages: true, maxTurns: 24,
});
/** Its words as they come; the last whole answer at the end. Throws what went wrong. */
async function follow(q: Query, on: (text: string) => void, session?: (id: string) => void): Promise<string> {
  let text = "";
  for await (const m of q) {
    if ("session_id" in m && m.session_id) session?.(m.session_id);
    if (m.type === "stream_event" && !m.parent_tool_use_id) {
      const e = m.event as { type: string; delta?: { type: string; text?: string }; content_block?: { type: string } };
      if (e.type === "content_block_start" && e.content_block?.type === "text" && text) text += "\n\n";
      if (e.type === "content_block_delta" && e.delta?.type === "text_delta") on((text += e.delta.text ?? ""));
    }
    if (m.type === "result") {
      if (m.is_error) throw new Error("result" in m ? String(m.result).slice(0, 300) : m.subtype);
      if ("result" in m && m.result.trim()) text = m.result;
    }
  }
  return text.trim();
}

const span = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minutes`);
/** An answer that does not come ends, whatever its run is doing: `stop` ends the run, and what he asked is still in his box. */
function within<T>(ms: number, p: Promise<T>, stop: () => void, slow?: () => void): Promise<T> {
  return new Promise((ok, no) => {
    const a = slow && setTimeout(slow, ms * 0.65), b = setTimeout(() => (stop(), no(new Error(`It stopped after ${span(ms)} without an answer. Your words are kept: send them again.`))), ms);
    p.then(ok, no).finally(() => (clearTimeout(a), clearTimeout(b)));
  });
}
const end = (q?: Query) => { void q?.interrupt().catch(() => {}); setTimeout(() => q?.close?.(), 2000); };

const NOTE = `You answer Ctrl+K in a note app: Carl typed a few words into a small box beside the text he has open. FILE below is that text; his cursor or selection is marked. Asked for a change, call ProposeEdit once (he sees it and accepts or rejects), then say in one short line what it does. Asked a question, answer in a few plain sentences. A living note's code is a \`\`\`python run block; its output is made by the app, never written by you. A page style is a <!-- style ... --> comment at the top of the note, holding CSS for page, h1, h2, p, pre and so on. An app stands in a note as ![Name](app:Name "height=400").`;

type Side = { v: number; text: string; done: boolean; error: string | null; proposals: EditProposal[]; session?: string; q?: Query; wake: Set<() => void> };
/** /api/v1/side, as the page asks it (src/boxChat.ts boxSide). */
export function claudeSide(c: Claude) {
  const runs = new Map<string, Side>();
  let n = 0;
  const state = (r: Side) => ({ v: r.v, text: r.text, done: r.done, error: r.error, proposals: r.proposals });
  return {
    start(b: { text?: string; system?: string; side?: string | null; doc?: EditDoc; editable?: boolean; images?: string[] }) {
      const old = b.side ? runs.get(b.side) : undefined, id = old ? b.side! : `side-${Date.now()}-${++n}`;
      const r: Side = { v: (old?.v ?? 0) + 1, text: "", done: false, error: null, proposals: [], session: old?.session, wake: new Set() };
      runs.set(id, r);
      const bump = () => { r.v++; for (const w of [...r.wake]) w(); };
      const doc = b.doc, edits = createSdkMcpServer({ name: "note", alwaysLoad: true, tools: [
        tool("ProposeEdit", proposeEditSpec.description, { action: z.enum(["replace", "insert", "delete"]), newText: z.string().optional(), startLine: z.number().int().optional(), endLine: z.number().int().optional(), oldText: z.string().optional(), afterLine: z.number().int().optional(), beforeLine: z.number().int().optional(), note: z.string().optional() }, async (a) => {
          const p = resolveProposal(doc ?? null, a);
          if (!p.ok) return failed(p.error);
          r.proposals = [p.proposal];
          bump();
          return said("He sees it now.");
        }),
      ] });
      const lines = doc ? doc.text.split("\n").map((l, i) => `${i + 1}| ${l.slice(0, 2000)}`).join("\n") : "", at = (o: number) => doc!.text.slice(0, o).split("\n").length;
      const words = [b.text ?? "", doc && `FILE (the "N| " are line numbers, not part of it):\n${lines}\n\n${doc.from < doc.to ? `He selected lines ${at(doc.from)} to ${at(doc.to)}` : `His cursor is on line ${at(doc.to)}`}.`].filter(Boolean).join("\n\n");
      const pictures = (b.images ?? []).flatMap((u) => { const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(u); return m ? [{ type: "image" as const, source: { type: "base64" as const, media_type: m[1] as "image/png", data: m[2]! } }] : []; });
      const prompt = pictures.length ? (async function* () { yield { type: "user" as const, parent_tool_use_id: null, session_id: "", message: { role: "user" as const, content: [...pictures, { type: "text" as const, text: words }] } }; })() : words;
      const q = (r.q = query({ prompt, options: { ...base(c), systemPrompt: b.system ?? NOTE, ...(b.editable && doc ? { mcpServers: { note: edits } } : {}), allowedTools: ["WebSearch", "WebFetch", "mcp__note"], ...(r.session ? { resume: r.session } : {}) } }));
      const ms = c.limitMs ?? 120_000;
      void within(ms, follow(q, (t) => { if (!r.done) (r.text = t), bump(); }, (s) => (r.session = s)), () => end(q), () => { if (!r.text) (r.text = `Still working. It stops at ${span(ms)}.`), bump(); }).then((t) => (r.text = t || r.text), (e) => { if (!r.error) r.error = String((e as Error).message ?? e).slice(0, 300); }).finally(() => ((r.done = true), bump()));
      return { id, ...state(r) };
    },
    async poll(id: string, after: number, ms: number) {
      const r = runs.get(id);
      if (!r) return null;
      if (r.v <= after && !r.done) await new Promise<void>((ok) => { const w = () => (r.wake.delete(w), clearTimeout(t), ok()), t = setTimeout(w, ms); r.wake.add(w); });
      return state(r);
    },
    stop(id: string) { const r = runs.get(id); if (r && !r.done) ((r.error = "stopped"), void r.q?.interrupt().catch(() => {})); },
  };
}

const APP = `You answer Ctrl+K inside a small app that stands in Carl's notes. He typed a few words into it. Do it with the app's own actions (Do; About says which there are): he can take each back. When he asks for a change to the app itself, call Guide once, read its page with Page, and change it with EditPage. Then answer in one short plain sentence: what you did, or the answer. No headings, no lists of what you tried.`;
const NEW = (guide: string, apps: string) => `Carl asks for a new app in his notes. Answer in exactly this shape, and it shows on his screen while you write:
NAME: a short plain name no other app has
ABOUT: one line
\`\`\`html
the whole page
\`\`\`
then one short plain sentence: what it does. Do what he asked and what it plainly needs, no more. Read another app's data through its actions ("uses"), not by asking him to type it again; until he has said yes to that it is refused, so the view still shows its own part. When you are told something is wrong, mend it with EditApp and answer with the one sentence.

${guide}

THE APPS THERE ARE:
${apps}`;
/** A new app, asked for in the menu: written in one answer, drawn as it comes, then checked; sent back at most twice. */
async function claudeNew(c: Claude, host: AppHost, vault: string, text: string, run: (q: Query) => Query): Promise<string> {
  const guide = (await appsNoun(host).actions!.guide!.run({}, "agent")).text ?? "";
  const there = (await Promise.all(host.list().map(async (a) => { const d = await host.describe(a.id).catch(() => null); return `${a.name}: ${a.about}${d ? `. ${d.actions.map((x) => `${x.name}(${Object.entries(x.args).map(([k, v]) => `${k}: ${v}`).join("; ")}) ${x.about}`).join(" | ")}` : ""}`; }))).join("\n");
  let made = "", shown = 0, session: string | undefined;
  const path = () => join(vault, host.find(made).id);
  const tools = createSdkMcpServer({ name: "apps", alwaysLoad: true, tools: [
    tool("EditApp", "Change the page just written: oldText (must occur once) becomes newText.", { oldText: z.string(), newText: z.string() }, async (x) => {
      const was = readFileSync(path(), "utf8");
      if (was.split(x.oldText).length !== 2) return failed("oldText must occur exactly once in the page.");
      writeFileSync(path(), was.replace(x.oldText, () => x.newText));
      const r = await host.check(made);
      return r.ok ? said("It is sound.") : failed(r.problems.join("\n"));
    }),
  ] });
  const ask = (prompt: string, on: (t: string) => void) => follow(run(query({ prompt, options: { ...base(c), systemPrompt: NEW(guide, there), tools: [], mcpServers: { apps: tools }, allowedTools: ["mcp__apps"], ...(session ? { resume: session } : {}) } })), on, (id) => (session = id));
  const parts = (t: string) => /^\s*NAME: *(.+)\nABOUT: *(.+)\n+```html\n([\s\S]*?)(?:\n```([\s\S]*))?$/.exec(t);
  const whole = await ask(`NOW: ${new Date().toString()}\nHE SAYS: ${text}`, (t) => {
    const p = parts(t);
    if (!p || Date.now() - shown < 150) return;
    shown = Date.now();
    if (!made) (host.make(p[1]!.trim(), p[2]!.trim()), (made = p[1]!.trim()), void host.show({ app: made }).catch(() => {}));
    host.draft(made, p[3]!);
  });
  const p = parts(whole);
  if (!p) return whole || "Nothing came back.";
  if (!made) (host.make(p[1]!.trim(), p[2]!.trim()), (made = p[1]!.trim()), void host.show({ app: made }).catch(() => {}));
  writeFileSync(path(), `${p[3]!}\n`);
  let last = p[4]?.trim() || "It is there.";
  for (let i = 0; i < 2; i++) {
    await new Promise((r) => setTimeout(r, 400)); // (a window that shows it says what is wrong on screen)
    const r = await host.check(made), wrong = r.problems.filter((x) => !/^Carl has not let/.test(x));
    if (!wrong.length) return last;
    last = await ask(`Something is wrong with it:\n${wrong.join("\n")}`, () => {});
  }
  return last;
}
/** Ctrl+K inside an app: its actions and its page, nothing else. */
export async function claudeApp(c: Claude, host: AppHost, vault: string, a: { app: string; file: string | null; text: string; ui: string; state: string }): Promise<string> {
  const ms = (c.limitMs ?? 120_000) * (a.app ? 1 : 2.5);
  let q: Query | undefined, over = false;
  const run1 = (x: Query) => { if (over) end(x); return (q = x); };
  if (!a.app) return within(ms, claudeNew(c, host, vault, a.text, run1), () => ((over = true), end(q)));
  const acts = appsNoun(host).actions!, run = async (k: string, x: Record<string, unknown>) => { const r = await acts[k]!.run(x, "agent"); return r.ok ? said(r.text ?? "Done.") : failed(r.text ?? "It did not work."); };
  const page = () => join(vault, host.find(a.app).id), name = z.string().describe("the app's name");
  const tools = createSdkMcpServer({ name: "apps", alwaysLoad: true, tools: [
    tool("About", "An app's actions with their arguments.", { app: name }, (x) => run("about", x)),
    tool("Do", "Do one of an app's actions.", { app: name, action: z.string(), args: z.record(z.string(), z.unknown()).optional() }, (x) => run("do", { ...x, ...(a.file && x.app === a.app ? { file: a.file } : {}) })),
    tool("Guide", "How an app's page is written.", {}, () => run("guide", {})),
    tool("Page", `The page of ${a.app}.`, {}, async () => said(readFileSync(page(), "utf8"))),
    tool("EditPage", `Change the page of ${a.app}: oldText (must occur once) becomes newText. It is checked, and put back when it is not sound.`, { oldText: z.string(), newText: z.string() }, async (x) => {
      const was = readFileSync(page(), "utf8");
      if (was.split(x.oldText).length !== 2) return failed("oldText must occur exactly once in the page.");
      writeFileSync(page(), was.replace(x.oldText, () => x.newText));
      const r = await host.check(a.app);
      if (r.ok) return said("Changed, and it is sound.");
      writeFileSync(page(), was);
      return failed(`Not changed: ${r.problems.join("; ")}`);
    }),
  ] });
  return within(ms, follow(run1(query({ prompt: `THE APP: ${a.app}${a.file ? ` (showing ${a.file})` : ""}\nNOW: ${new Date().toString()}\nWHAT IT SHOWS (its view's own memory): ${a.ui}\nITS STATE:\n${a.state}\n\nHE SAYS: ${a.text}`, options: { ...base(c), systemPrompt: APP, persistSession: false, mcpServers: { apps: tools }, allowedTools: ["WebSearch", "WebFetch", "mcp__apps"] } })), () => {}), () => ((over = true), end(q)));
}
