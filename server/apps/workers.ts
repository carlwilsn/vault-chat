// "box:workers": the agents at work on this box, as a state an app can show (the Village). Every word of it is read from
// what box:jobs reads (server/engine/claude/workers.ts: transcriptFacts, deriveState, stallOf) and from the ship
// queue's own files; nothing is guessed. What cannot be told is said so (`sure: false`), never drawn as a fact.
//
// It reads the files from outside the server, in a process of its own (agentsSource: this same bundle, "apps-agents"): the
// transcripts are read whole, tens of MB, which would hold up every request. So what the server knows about a task from its
// own events comes from the task's notices, as its chat's transcript has them, and from whether the chat's process is alive
// (its command line names the session). Read only; that process lives only while something shows it, or just asked.
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { TOOLS } from "./process";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { deriveState, stallOf, transcriptFacts, type TaskView, type TranscriptFacts } from "../engine/claude/workers";
import { noticeKind } from "../engine/claude/translate";
import type { Source } from "./host";

export type VillageState = "working" | "waiting" | "stuck" | "checks" | "shipped" | "done" | "failed" | "stopped" | "cutoff";
export type VillageWorker = {
  id: string; title: string; place: string; chat: string; state: VillageState;
  /** Its state in a sentence, and what it is doing now, in its own words for the step. */
  says: string; doing: string; said: string;
  startedAt: number; lastAt: number; steps: number; files: number; sure: boolean;
};
export type WorkersOptions = { /** One of each per vault the box has. */ configDir: string | string[]; threads: string | string[]; events: string[]; ships: string; only?: string[]; /** Tests and the made-up set: the sessions that run. */ alive?: string[]; now?: () => number };

const HOURS = 3 * 3_600_000, CUT = 4 * HOURS; // how long an ended one is told of; one that was cut off, longer: someone has to say what becomes of it
const span = (ms: number) => { const m = Math.round(ms / 60_000); return m < 1 ? "under a minute" : m < 90 ? `${m} min` : `${Math.round(m / 60)} hours`; };
const name = (p: unknown) => String(p ?? "").split("/").slice(-2).join("/");
/** A command nobody described, by what it plainly runs. */
const SHELL: [RegExp, string][] = [[/\bgit (commit|push|merge|rebase|cherry-pick)\b/, "Saving its work in git"], [/\b(vitest|pytest|jest|node --test|npm (run )?test)\b/, "Running tests"], [/\b(chromium|playwright|bench\/run\.sh|film|look\.ts)\b/, "Trying it in a browser"], [/\btsc\b/, "Checking the types"],
  [/\b(npm|pnpm|pip|uv) (i|ci|install|add)\b/, "Installing packages"], [/\bffmpeg\b/, "Cutting video"], [/\b(npm run build|vite build|build\.mjs)\b/, "Building"], [/\buntil\b|\bsleep \d|\bwait\b/, "Waiting for something of its own"],
  [/<<\s*['"]?\w+|\bsed -i|\btee\b/, "Changing files"], [/^\s*(cd [^;&]+[;&]+\s*)?(cat|sed -n|grep|rg|ls|head|tail|find|git (log|diff|show|status))\b/, "Reading files"]];
const shell = (c: string) => SHELL.find(([re]) => re.test(c))?.[1] ?? "Running a command";
/** A step in plain words: what the agent wrote about its command, else what the tool does. */
function step(tool: string, input: any): string {
  const said = typeof input?.description === "string" ? input.description.trim() : "";
  if (tool === "Agent" || tool === "Task") return `Handing out work: ${said}`;
  if (said) return said;
  if (tool === "Read") return `Reading ${name(input?.file_path)}`;
  if (/^(Edit|Write|NotebookEdit)$/.test(tool)) return `Editing ${name(input?.file_path ?? input?.notebook_path)}`;
  if (/^(Grep|Glob)$/.test(tool)) return "Searching the files";
  if (/Web(Fetch|Search)$/.test(tool)) return "Reading on the web";
  if (/RecordUI$/.test(tool)) return "Trying the page in a browser";
  if (/Screen$/.test(tool)) return "Looking at the laptop's screen";
  if (/ScheduleWake$/.test(tool)) return "Setting itself a reminder";
  if (tool === "Bash") return shell(String(input?.command ?? ""));
  return `Using ${tool.replace(/^mcp__\w+?__/, "")}`;
}

type Kept = { stamp: string; facts: TranscriptFacts; doing: string; asked: { name: string; at: number }[] };
type Notices = { size: number; rest: string; by: Map<string, TaskView> };

export class Workers {
  private kept = new Map<string, Kept>();
  private notices = new Map<string, Notices>();
  private chats: { at: number; by: Map<string, { title: string; place: string }> } = { at: 0, by: new Map() };
  constructor(private o: WorkersOptions) {}
  private now = () => (this.o.now ?? Date.now)();

  private transcript(file: string): Kept {
    const st = statSync(file), stamp = `${st.size}:${st.mtimeMs}`, had = this.kept.get(file);
    if (had?.stamp === stamp) return had;
    const raw = readFileSync(file, "utf8"), facts = transcriptFacts(raw, st.mtimeMs);
    let doing = "";
    const asked: Kept["asked"] = [];
    for (const line of raw.split("\n")) {
      const tool = line.includes('"tool_use"'), sent = line.includes("submitted ") && line.includes("/ship-requests/");
      if (!tool && !sent) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      const parts = Array.isArray(e?.message?.content) ? e.message.content : [];
      for (const b of parts) {
        if (b?.type === "tool_use") doing = step(String(b.name), b.input);
        // The queue's own answer to a request, on a line of its own, in a result of this worker's command.
        if (b?.type === "tool_result") for (const m of (typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "")).matchAll(/(?:^|\n|\\n|")submitted \S*\/ship-requests\/([\w.-]+)\.req /g)) asked.push({ name: m[1]!, at: Date.parse(e.timestamp ?? "") || 0 });
      }
    }
    const k: Kept = { stamp, facts, doing, asked };
    this.kept.set(file, k);
    return k;
  }
  /** What a chat's transcript says about its tasks: read on from where the last look ended. */
  private notice(file: string): Map<string, TaskView> {
    const n = this.notices.get(file) ?? { size: 0, rest: "", by: new Map() };
    this.notices.set(file, n);
    let size = 0;
    try { size = statSync(file).size; } catch { return n.by; }
    if (size < n.size) (n.size = 0), (n.rest = "");
    if (size > n.size) {
      const fd = openSync(file, "r"), b = Buffer.alloc(size - n.size);
      try { readSync(fd, b, 0, b.length, n.size); } finally { closeSync(fd); }
      n.size = size;
      const lines = (n.rest + b.toString("utf8")).split("\n");
      n.rest = lines.pop() ?? "";
      for (const l of lines) {
        if (!l.includes("<task-notification>") || !l.includes('"timestamp"')) continue;
        const at = Date.parse(/"timestamp":"([^"]+)"/.exec(l)?.[1] ?? "") || 0;
        for (const m of l.matchAll(/<task-id>(a[0-9a-f]+)<\/task-id>([\s\S]*?)<status>(\w+)<\/status>([\s\S]*?)<\/task-notification>/g)) {
          const status = m[3] === "killed" ? "stopped" : m[3]!, kind = noticeKind(status, /<summary>([\s\S]*?)<\/summary>/.exec(m[4]!)?.[1] ?? "");
          if (!kind || (n.by.get(m[1]!)?.at ?? 0) > at) continue;
          n.by.set(m[1]!, { status: kind === "finished" ? "completed" : kind === "interrupted" ? "stopped" : kind, at, ...(kind === "interrupted" ? { reason: "worker_restart" } : {}) });
        }
      }
    }
    return n.by;
  }
  /** session → its chat's name and project (the chats' own records). */
  private chat(session: string): { title: string; place: string } | null {
    if (this.now() - this.chats.at > 60_000) {
      const by = new Map<string, { title: string; place: string }>(), thread = new Map<string, { title: string; place: string }>();
      for (const dir of this.o.events) {
        let files: string[] = [];
        try { files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { /* none */ }
        for (const f of files) {
          const p = join(dir, f);
          if (this.now() - statSync(p).mtimeMs > 86_400_000) continue;
          const m: Record<string, any> = {};
          for (const l of readFileSync(p, "utf8").split("\n")) if (l.includes('"type":"meta"')) try { Object.assign(m, JSON.parse(l).patch); } catch { /* torn */ }
          if (m.threadId) thread.set(m.threadId, { title: String(m.title ?? "A chat"), place: String(m.project || "main") });
        }
      }
      for (const file of [this.o.threads].flat()) try { for (const [t, v] of Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, { sessionId?: string }>)) if (v.sessionId && thread.has(t)) by.set(v.sessionId, thread.get(t)!); } catch { /* none */ }
      this.chats = { at: this.now(), by };
    }
    return this.chats.by.get(session) ?? null;
  }
  /** The sessions whose claude process runs now, and since when. */
  private alive(): Map<string, number> {
    const out = new Map<string, number>(), boot = 1000 * Number(/^btime (\d+)/m.exec(readFileSync("/proc/stat", "utf8"))?.[1] ?? 0);
    for (const p of readdirSync("/proc")) {
      if (!/^\d+$/.test(p)) continue;
      try {
        const m = /--(?:resume|session-id)[=\0]([0-9a-f-]{36})/.exec(readFileSync(`/proc/${p}/cmdline`, "utf8"));
        if (!m) continue;
        const stat = readFileSync(`/proc/${p}/stat`, "utf8"), began = boot + 10 * Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]); // (field 22, in hundredths of a second)
        out.set(m[1]!, Math.min(out.get(m[1]!) ?? Infinity, began));
      } catch { /* gone */ }
    }
    return out;
  }
  private ship(asked: Kept["asked"]): { state: "checks" | "shipped" | "refused"; says: string; at: number } | null {
    const a = [...asked].sort((x, y) => y.at - x.at)[0];
    if (!a) return null;
    const f = (e: string) => { try { const p = join(this.o.ships, `${a.name}.${e}`); return { at: statSync(p).mtimeMs, text: readFileSync(p, "utf8").slice(0, 600) }; } catch { return null; } };
    const r = f("result");
    if (!r || r.at < a.at) return this.now() - a.at < 3 * 3_600_000 ? { state: "checks", says: "Its work is in the final checks", at: a.at } : null;
    if (!/^exit=0/m.test(r.text) || !/^pushed=yes/m.test(r.text)) return { state: "refused", says: "The final checks sent its work back", at: r.at };
    const landed = f("landed");
    return landed && landed.at >= r.at - 1000 ? { state: "shipped", says: `Shipped, and running for you since ${span(this.now() - landed.at)} ago`, at: landed.at } : { state: "shipped", says: "Accepted; not running on every one of your machines yet", at: r.at };
  }

  read(): { at: number; workers: VillageWorker[] } {
    const now = this.now(), alive = this.o.alive ? new Map(this.o.alive.map((x) => [x, 0])) : this.alive(), rows: (VillageWorker & { asked: Kept["asked"]; quietAt: number })[] = [];
    for (const [root, proj] of [this.o.configDir].flat().map((c) => join(c, "projects")).flatMap((root) => (existsSync(root) ? readdirSync(root) : []).map((proj) => [root, proj] as const))) {
      for (const session of readdirSync(join(root, proj))) {
        const dir = join(root, proj, session, "subagents");
        if (!/^[0-9a-f-]{36}$/.test(session) || !existsSync(dir) || (this.o.only && !this.o.only.includes(session))) continue;
        for (const f of readdirSync(dir)) {
          const id = /^agent-(.+)\.jsonl$/.exec(f)?.[1];
          if (!id) continue;
          const file = join(dir, f);
          try {
            const old = now - statSync(file).mtimeMs;
            if (old > CUT) continue;
            const { facts, doing, asked } = this.transcript(file), chat = this.chat(session), seen = this.notice(join(root, proj, `${session}.jsonl`)).get(id) ?? null, began = alive.get(session);
            const up = began !== undefined && facts.lastAt > began - 5_000; // (a chat started again since does not carry it on)
            let title = id, over = false;
            try { const m = JSON.parse(readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8")); title = String(m.description ?? id); over = m.finished === true; } catch { /* no meta */ }
            // A notice counts until the transcript goes on after it (it was woken again).
            const later = !!seen && facts.lastAt > seen.at + 5_000 && !facts.endedClean;
            const view: TaskView = over && !later ? { status: "completed", at: facts.lastAt } : seen && !later ? seen : up ? { status: "running", at: facts.startedAt } : null;
            const st = deriveState(facts, view, now), quiet = now - facts.lastAt;
            const why = up && view ? stallOf({ view, children: 1, refused: null }, facts, now) : null;
            let state: VillageState = "working", says = "", sure = true;
            if (st === "failed") (state = "failed"), (says = `It failed ${span(quiet)} ago`);
            else if (st === "stopped") (state = "stopped"), (says = `It was stopped ${span(quiet)} ago`);
            else if (st === "finished") (state = "done"), (says = `Finished ${span(quiet)} ago`);
            else if (!up || st === "interrupted") (state = "cutoff"), (says = `Cut off ${span(quiet)} ago: the chat it worked for stopped running`);
            else if (st === "waiting-background") (state = "waiting"), (says = `Waiting ${span(quiet)} for work of its own to end`), (sure = quiet < 30 * 60_000);
            else if (why || st === "idle") {
              state = "stuck";
              says = facts.pending ? `Nothing has moved for ${span(quiet)}: one step has not come back` : facts.inferring ? `Nothing has moved for ${span(quiet)}: the model has not answered` : `Nothing has moved for ${span(quiet)}, and it has not reported`;
            } else if (facts.pending && now - facts.pending.at > 60_000) (state = "waiting"), (says = `Waiting ${span(now - facts.pending.at)} for a step to come back`);
            else says = facts.pending || !facts.inferring ? "At work" : "Thinking";
            if (old > HOURS && state !== "cutoff") continue;
            rows.push({ id, title, place: chat?.place ?? "main", chat: chat?.title ?? "", state, says, doing: state === "working" && facts.inferring && !facts.pending ? `Thinking, after: ${doing.charAt(0).toLowerCase()}${doing.slice(1)}` : doing, said: facts.lastSaid, startedAt: facts.startedAt, lastAt: facts.lastAt, steps: facts.toolCalls, files: facts.files.length, sure, asked, quietAt: facts.lastAt });
          } catch { /* a file that vanished: not there */ }
        }
      }
    }
    // A request belongs to whoever was answered first (another worker may have printed the same line later).
    const first = new Map<string, string>();
    for (const x of rows.flatMap((r) => r.asked.map((a) => ({ ...a, id: r.id }))).sort((a, b) => a.at - b.at)) if (!first.has(x.name)) first.set(x.name, x.id);
    const workers = rows.map(({ asked, quietAt: _q, ...w }) => {
      const s = this.ship(asked.filter((a) => first.get(a.name) === w.id));
      if (s?.state === "checks" && (w.state === "waiting" || w.state === "done" || w.state === "working")) return { ...w, state: "checks" as const, says: s.says };
      if (s?.state === "shipped" && w.state === "done") return { ...w, state: "shipped" as const, says: s.says };
      if (s?.state === "refused" && (w.state === "working" || w.state === "done")) return { ...w, says: w.state === "done" ? `${s.says}; ${w.says.charAt(0).toLowerCase()}${w.says.slice(1)}` : `${s.says}; it is at it again` };
      return w;
    });
    return { at: now, workers: workers.sort((a, b) => a.startedAt - b.startedAt) };
  }
  /** Fires when a transcript or a ship file changed (looked at every 2 s), and every 20 s for the times to stay true. */
  watch(fn: () => void): () => void {
    let was = "", n = 0;
    const t = setInterval(() => {
      let sum = "";
      for (const f of this.kept.keys()) try { sum += statSync(f).size; } catch { sum += "-"; }
      for (const c of [this.o.configDir].flat()) try { for (const p of readdirSync(join(c, "projects"))) sum += statSync(join(c, "projects", p)).mtimeMs; } catch { /* none */ }
      try { sum += statSync(this.o.ships).mtimeMs; } catch { /* none */ }
      if (sum !== was || ++n % 10 === 0) (was = sum), fn();
    }, 2000);
    t.unref();
    return () => clearInterval(t);
  }
}

/** `vault-chat-server.mjs apps-agents <options as JSON>`: a line of JSON now and at each change; it ends with its stdin. */
export function agentsCli(json: string): void {
  const w = new Workers(JSON.parse(json) as WorkersOptions), say = () => void process.stdout.write(JSON.stringify(w.read()) + "\n");
  process.stdin.on("end", () => process.exit(0)).on("error", () => process.exit(0)).resume();
  process.stdout.on("error", () => process.exit(0));
  say();
  w.watch(say);
}
/** `entry`: how that process is started (the server's own bundle). */
export function agentsSource(entry: string[], o: () => WorkersOptions): Source {
  let last: { at: number; workers: VillageWorker[] } = { at: 0, workers: [] }, p: ChildProcess | null = null, idle: NodeJS.Timeout | null = null;
  const fns = new Set<() => void>(), firsts = new Set<() => void>();
  const end = () => { p?.kill(); p = null; for (const f of [...firsts]) f(); };
  const run = () => {
    if (p) return;
    const c = (p = spawn("nice", ["-n", "10", ...entry, JSON.stringify(o())], { env: { ...process.env, ...TOOLS }, stdio: ["pipe", "pipe", "inherit"] }));
    let got = false;
    c.on("error", (e) => console.error(`[apps] agents: ${e.message}`));
    c.stdin!.on("error", () => {});
    c.on("close", () => { if (p === c) end(); });
    createInterface({ input: c.stdout! }).on("line", (l) => { try { last = JSON.parse(l); got = true; } catch { return; } if (got) for (const f of [...firsts, ...fns]) f(); });
  };
  return {
    about: "the agents at work on this box: what each does now, where, and how it stands; read from their own transcripts and the ship queue",
    read: () => last,
    // (asked with nobody watching: the process stays a minute, for the next question)
    fresh: () => {
      if (idle) clearTimeout(idle);
      (idle = setTimeout(() => { if (!fns.size) end(); }, 60_000)).unref();
      if (p && Date.now() - last.at < 60_000) return Promise.resolve();
      return new Promise<void>((ok) => { const f = () => (clearTimeout(t), firsts.delete(f), ok()), t = setTimeout(f, 10_000); firsts.add(f); run(); });
    },
    watch: (fn) => { fns.add(fn); run(); return () => { fns.delete(fn); if (!fns.size) end(); }; },
  };
}
