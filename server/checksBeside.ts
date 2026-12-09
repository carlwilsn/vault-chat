// Checks beside the model (Practice.md, "Landing is inference"): the typecheck of the tree an agent is editing runs
// while it works, and its result comes back with the edit (the session's PostToolUse hook, engine/claude/session.ts),
// so a change is already checked when the model finishes and no turn is spent running `tsc`.
//
// After an Edit / Write of a .ts / .tsx file: the nearest tsconfig.json above it is its project; a `tsc --noEmit
// --watch` of that project is started once (the TypeScript installed in the tree, found upward: node_modules there or
// in a parent) and kept while the tree is being edited. A re-check after an edit takes under a second (10 s cold), so
// the hook waits for it briefly; a result that comes later rides on the next tool call. Only a change of state is
// said (errors, other errors, clean again): a clean edit of a clean tree costs the model no tokens.
//
// Bounded: MAX watchers at once (the least recently used is stopped), each stopped after IDLE_MS without an edit in
// its project, and all of them when this server exits (they read our stdin pipe: a server that dies takes them along).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const MAX = Number(process.env.VC_CHECKS_BESIDE_MAX ?? 3);
const IDLE_MS = 10 * 60_000;
/** How long an edit's hook waits for the re-check it caused (a warm one takes 0.6-0.9 s). */
const WAIT_MS = 3_000;
/** tsc starts its re-check within this of a file change (it debounces 250 ms). */
const NOTICE_MS = 900;
const SHOWN = 8;

type Verdict = { n: number; errors: string[]; at: number };
type Watch = {
  dir: string;
  child: ChildProcess;
  /** The cycle being read: its error lines so far. */
  lines: string[];
  /** The last finished cycle. */
  verdict: Verdict | null;
  /** When the cycle being read started. */
  started: number;
  /** What each session editing here was last told (the error lines, joined; "" = clean). */
  told: Map<string, string>;
  used: number;
  waiters: (() => void)[];
  idle: ReturnType<typeof setTimeout> | null;
};
const watches = new Map<string, Watch>();

/** The project of a file: the nearest folder above it with a tsconfig.json, and the tsc that tree has installed. */
export function projectOf(file: string): { dir: string; tsc: string } | null {
  if (!isAbsolute(file) || !/\.(ts|tsx|mts|cts)$/.test(file) || /(^|\/)node_modules\//.test(file)) return null;
  let dir = "";
  for (let d = dirname(file); ; d = dirname(d)) {
    if (!dir && existsSync(join(d, "tsconfig.json"))) dir = d;
    const tsc = join(d, "node_modules", "typescript", "bin", "tsc");
    if (dir && existsSync(tsc)) return { dir, tsc };
    if (existsSync(join(d, ".git")) || dirname(d) === d) return null;
  }
}

/** One cycle of `tsc --watch --pretty false` output, fed line by line: null while it runs, its verdict when it ends. */
export function readWatchLine(w: { lines: string[]; started?: number }, line: string, now = Date.now()): Verdict | null {
  if (/Starting (incremental )?compilation/.test(line)) {
    w.lines = [];
    w.started = now;
    return null;
  }
  if (/^\S.*\(\d+,\d+\): error TS\d+:/.test(line) || /^error TS\d+:/.test(line)) w.lines.push(line.trim());
  const m = /Found (\d+) errors?\. Watching for file changes/.exec(line);
  if (!m) return null;
  const v = { n: Number(m[1]), errors: w.lines, at: now };
  w.lines = [];
  return v;
}

function stop(w: Watch): void {
  watches.delete(w.dir);
  if (w.idle) clearTimeout(w.idle);
  try {
    w.child.kill("SIGKILL");
  } catch {
    /* gone */
  }
  for (const f of w.waiters.splice(0)) f();
}
export function stopChecksBeside(): void {
  for (const w of [...watches.values()]) stop(w);
}
process.once("exit", stopChecksBeside);

function start(p: { dir: string; tsc: string }): Watch {
  // A shim holds tsc: when our end of its stdin closes (this server is gone), it ends the watcher.
  const shim = `const c=require("node:child_process").spawn(process.execPath,["--max-old-space-size=3072",...process.argv.slice(1)],{stdio:["ignore","inherit","inherit"]});c.on("exit",(n)=>process.exit(n??1));process.stdin.on("end",()=>{c.kill("SIGKILL");process.exit(0)}).resume();`;
  const child = spawn(process.execPath, ["-e", shim, "--", p.tsc, "--noEmit", "-p", p.dir, "--watch", "--preserveWatchOutput", "--pretty", "false"], { cwd: p.dir, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, NODE_OPTIONS: "" } });
  const w: Watch = { dir: p.dir, child, lines: [], verdict: null, started: 0, told: new Map(), used: Date.now(), waiters: [], idle: null };
  let buf = "";
  const on = (d: Buffer) => {
    buf += d.toString("utf8");
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const v = readWatchLine(w, buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (v) {
        w.verdict = v;
        for (const f of w.waiters.splice(0)) f();
      }
    }
  };
  child.stdout?.on("data", on);
  child.stderr?.on("data", on);
  child.once("exit", () => watches.get(p.dir) === w && stop(w));
  child.once("error", () => watches.get(p.dir) === w && stop(w));
  watches.set(p.dir, w);
  if (watches.size > MAX) stop([...watches.values()].filter((x) => x !== w).sort((a, b) => a.used - b.used)[0]!);
  return w;
}

function touch(w: Watch): void {
  w.used = Date.now();
  if (w.idle) clearTimeout(w.idle);
  w.idle = setTimeout(() => stop(w), IDLE_MS);
  w.idle.unref?.();
}

const name = (dir: string, under: string) => {
  const r = relative(under, dir);
  return !r ? "this project" : r.startsWith("..") ? dir : r;
};

/** What to tell a session about a project's last finished check, or "" when it already knows (a project it was
 *  never told about counts as clean: a clean first check says nothing). */
export function say(w: { dir: string; verdict: Verdict | null; told: Map<string, string> }, who: string, under: string): string {
  const v = w.verdict;
  if (!v) return "";
  const key = v.errors.join("\n") || (v.n ? `${v.n}` : "");
  if (key === (w.told.get(who) ?? "")) return "";
  w.told.set(who, key);
  if (!v.n) return `Typecheck (${name(w.dir, under)}): clean again.`;
  const more = v.n > SHOWN ? `\n(+${v.n - SHOWN} more)` : "";
  return `Typecheck (${name(w.dir, under)}): ${v.n} error${v.n === 1 ? "" : "s"}\n${v.errors.slice(0, SHOWN).join("\n")}${more}`;
}

/** After a tool that can write ran in a session: the typecheck results the model has not seen, as context for its
 *  next step ("" when there is nothing new). `file`: what an Edit / Write wrote (absolute, or relative to cwd). */
export async function checkedBeside(o: { who: string; cwd: string; file?: string }): Promise<string> {
  if (process.env.VC_CHECKS_BESIDE === "0") return "";
  const edited = Date.now();
  const p = o.file ? projectOf(resolve(o.cwd, o.file)) : null;
  let intro = "";
  if (p) {
    const w = watches.get(p.dir) ?? start(p);
    touch(w);
    // The re-check this edit caused (the first check of a new watcher takes ~10 s: it is not waited for).
    if (w.verdict) {
      await new Promise<void>((done) => {
        const t = setTimeout(done, WAIT_MS);
        // An edit tsc does not react to (nothing it compiles changed) is not waited for.
        const none = setTimeout(() => w.started < edited && (clearTimeout(t), done()), NOTICE_MS);
        const again = () => (w.verdict && w.verdict.at >= edited && w.started >= edited ? (clearTimeout(t), clearTimeout(none), done()) : w.waiters.push(again));
        w.waiters.push(again);
      });
    }
    if (!w.told.has(o.who)) {
      w.told.set(o.who, "");
      intro = `The typecheck of ${name(p.dir, o.cwd)} runs beside you: it re-checks after every edit and its errors arrive here, so do not run tsc for it yourself.`;
    }
  }
  const out: string[] = intro ? [intro] : [];
  for (const w of watches.values()) {
    if (!w.told.has(o.who)) continue;
    const s = say(w, o.who, o.cwd);
    if (s) out.push(s);
  }
  return out.join("\n");
}
