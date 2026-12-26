// Checks beside the model (Practice.md, "Landing is inference"): the typecheck of the tree an agent is editing runs
// while it works, and its result comes back with the edit (the session's PostToolUse hook, engine/claude/session.ts),
// so a change is already checked when the model finishes and no turn is spent running `tsc`.
//
// After a .ts / .tsx file was written, by Edit / Write or by a shell command (wroteFiles: how the model makes nearly
// all its edits): the nearest tsconfig.json above it is its project; a `tsc --noEmit
// --watch` of that project is started once (the TypeScript installed in the tree, found upward: node_modules there or
// in a parent) and kept while the tree is being edited. A re-check after an edit takes under a second (10 s cold), so
// the hook waits for it briefly; a result that comes later rides on the next tool call. Only a change of state is
// said (errors, other errors, clean again): a clean edit of a clean tree costs the model no tokens.
//
// Bounded: MAX watchers at once (the least recently used is stopped), each stopped after IDLE_MS without an edit in
// its project, and all of them when this server exits (they read our stdin pipe: a server that dies takes them along).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const MAX = Number(process.env.VC_CHECKS_BESIDE_MAX ?? 3);
/** A watcher holds ~0.8 GB: 5 min, which 86% of the gaps between edits are under (12-25). */
const IDLE_MS = 5 * 60_000;
/** How long an edit's hook waits for the re-check it caused (a warm one takes 0.6-0.9 s). */
const WAIT_MS = 3_000;
/** tsc starts its re-check within this of a file change (it debounces 250 ms). */
const NOTICE_MS = 900;
/** How long a commit's hook waits for a check still running, so its errors are known before the change is submitted. */
const COMMIT_MS = 45_000;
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
  /** When a file of its project was last written. */
  edited: number;
  waiters: (() => void)[];
  idle: ReturnType<typeof setTimeout> | null;
};
const watches = new Map<string, Watch>();
/** What a stopped watcher still owed each session: errors it had not heard, or that the last check never finished. */
const owed = new Map<string, string[]>();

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

/** The source files a shell command names and wrote (`ms`: how long it ran): a path counts, from any folder the command
 *  was in, when that file changed while it ran. What it only read, or changed without naming, is not here. */
export async function wroteFiles(command: string, cwd: string, ms: number, now = Date.now()): Promise<string[]> {
  const vars = new Map([["HOME", homedir()], ["PWD", cwd]]);
  for (const m of command.matchAll(/(?:^|[\s;&(])([A-Za-z_]\w*)=["']?([^\s"';&|)]+)/g)) if (!vars.has(m[1]!)) vars.set(m[1]!, m[2]!);
  const plain = (p: string) => {
    let s = p.replace(/^~(?=\/|$)/, homedir());
    for (let i = 0; i < 3 && s.includes("$"); i++) s = s.replace(/\$\{?(\w+)\}?/g, (all, k: string) => vars.get(k) ?? all);
    return s;
  };
  const dirs = new Set([cwd]);
  let at = cwd;
  for (const m of command.matchAll(/(?:^|[\s;&(])cd\s+["']?([^\s"';&|)]+)/g)) dirs.add((at = resolve(at, plain(m[1]!))));
  const named = new Set(command.match(/[\w@~$.{}/-]*\w\.(?:tsx?|mts|cts|css|html)\b/g) ?? []);
  const files = [...new Set([...named].flatMap((n) => [...dirs].map((dir) => resolve(dir, plain(n)))))];
  const changed = await Promise.all(files.map((f) => stat(f).then((x) => x.mtimeMs, () => 0)));
  return files.filter((_, i) => changed[i]! >= now - ms - 1_000);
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

/** Its last check does not cover the last edit yet. */
const busy = (w: Watch) => !w.verdict || w.started > w.verdict.at || Date.now() - w.edited < NOTICE_MS;

function stop(w: Watch): void {
  if (!watches.delete(w.dir)) return;
  const cut = busy(w);
  for (const who of w.told.keys()) {
    const s = cut ? `Typecheck (${w.dir}) stopped before it finished: run it yourself.` : say(w, who, join(w.dir, "x"));
    if (s) owed.set(who, [...(owed.get(who) ?? []), s]);
  }
  if (w.idle) clearTimeout(w.idle);
  // The shim ends tsc and itself: killed, it would leave tsc running, 0.8 GB and all.
  w.child.stdin?.destroy();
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
  const w: Watch = { dir: p.dir, child, lines: [], verdict: null, started: 0, told: new Map(), used: Date.now(), edited: 0, waiters: [], idle: null };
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

/** Whether a project is in a vault-chat tree, whose ship runs the tests a change reaches. Its AGENTS.md says so, but an
 *  agent started elsewhere has not read that (44 of 72, 12-10 to 12-25; they ran most of the full suites run by hand). */
function ships(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, "preview", "serve.mjs"))) return true;
    if (existsSync(join(d, ".git")) || dirname(d) === d) return false;
  }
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
 *  next step ("" when there is nothing new). `files`: what it wrote (absolute, or relative to cwd);
 *  `commit`: it committed, so an unfinished check is waited for. */
export async function checkedBeside(o: { who: string; cwd: string; files?: string[]; commit?: boolean }): Promise<string> {
  if (process.env.VC_CHECKS_BESIDE === "0") return "";
  // Each project written in, and when it last was.
  const projects = new Map<string, { p: { dir: string; tsc: string }; edited: number }>();
  for (const f of o.files ?? []) {
    const file = resolve(o.cwd, f);
    const p = projectOf(file);
    if (!p) continue;
    const edited = await stat(file).then((x) => x.mtimeMs, () => Date.now());
    projects.set(p.dir, { p, edited: Math.max(edited, projects.get(p.dir)?.edited ?? 0) });
  }
  const intros = await Promise.all([...projects.values()].map(async ({ p, edited }) => {
    const w = watches.get(p.dir) ?? start(p);
    touch(w);
    w.edited = edited;
    // The re-check this edit caused (the first check of a new watcher takes ~10 s: it is not waited for).
    if (w.verdict) {
      await new Promise<void>((done) => {
        const t = setTimeout(done, WAIT_MS);
        // An edit tsc does not react to (nothing it compiles changed) is not waited for.
        const none = setTimeout(() => w.started < edited && (clearTimeout(t), done()), Math.max(0, edited + NOTICE_MS - Date.now()));
        const again = () => (w.verdict && w.verdict.at >= edited && w.started >= edited ? (clearTimeout(t), clearTimeout(none), done()) : w.waiters.push(again));
        again();
      });
    }
    if (!w.told.has(o.who)) {
      w.told.set(o.who, "");
      return `The typecheck of ${name(p.dir, o.cwd)}${ships(p.dir) ? " runs beside you, errors arrive here: run no tsc. When the change is done, run once the test files you changed and those that name what you changed or removed (grep server/test and test/harness for it); a pass stands until you edit code it reaches, and the ship runs all the rest. Repeat only a new test that has timing or concurrency in it, or a flake you are chasing." : " runs beside you: it re-checks after every edit and its errors arrive here, so do not run tsc for it yourself."}`;
    }
    return "";
  }));
  if (o.commit) for (const end = Date.now() + COMMIT_MS; Date.now() < end && [...watches.values()].some((w) => w.told.has(o.who) && busy(w)); ) await new Promise((r) => setTimeout(r, 100));
  const out = [...(owed.get(o.who) ?? []), ...intros.filter(Boolean)];
  owed.delete(o.who);
  for (const w of watches.values()) {
    if (!w.told.has(o.who)) continue;
    const s = o.commit && busy(w) ? `Typecheck (${name(w.dir, o.cwd)}) is still running.` : say(w, o.who, o.cwd);
    if (s) out.push(s);
  }
  return out.join("\n");
}
