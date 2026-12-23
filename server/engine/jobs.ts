// Detached jobs for the pi engine (StartJob; read and stopped through box:jobs, server/model/jobs.ts).
// Inside pi's sandbox a background `&`, setsid or tmux dies with the turn's pid
// namespace, and the user's systemd bus is hidden from the agent (it would
// escape the sandbox). So the SERVER starts the job: `systemd-run --user`
// (survives turns and server restarts) wrapping bubblewrap, when the agent runs sandboxed, with the same hiding
// as the agent's shell (no key store, no tokens, scrubbed env); unsandboxed, the unit runs the shell directly. Either way with a time
// limit (RuntimeMaxSec), a memory ceiling and a low CPU/IO share. The server
// keeps a registry (<logDir>/jobs.json): which conversation started which job,
// so a finished job wakes its conversation, and at most `max` run at once.
// A Mac has no systemd: there (and with VC_JOB_RUNNER=portable) the server
// starts the job as a detached process group of its own (setsid: it outlives
// turns and server restarts), its pid in the registry; the time limit is
// enforced by the server's job poll (a kill of the group), the CPU share is a
// `renice`, the memory ceiling a best-effort `ulimit -v` (macOS refuses it: no
// memory ceiling there). The environment goes in spawn's env, never its argv.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { writeAtomic } from "../atomic";
import { asksAllInterfaces, DEV_HOST_ENV } from "../devProxy";

export type JobEnv = {
  logDir: string;
  /** bubblewrap argv ending in "--" (the agent's shell sandbox, minus the pid namespace), or null when the
   *  agent runs unsandboxed (the default now): the job then runs as the user's own systemd unit, with the same
   *  time limit, memory ceiling and low CPU/IO share (those are systemd's, they need no bubblewrap). */
  wrap: string[] | null;
  /** Env names to keep (everything else is dropped). */
  env: Record<string, string>;
  /** Jobs running at once in this vault (default VC_JOB_MAX, else 4). */
  max?: number;
  /** systemd's MemoryMax for a job (default VC_JOB_MEMORY_MAX, else "75%" of RAM). */
  memoryMax?: string;
  /**
   * Where a starting job's environment file lives (0700 dir, 0600 file, removed
   * once the unit has started): default jobEnvDir(). The values never go on
   * systemd-run's command line, where any process lister would see the keys.
   */
  envDir?: string;
  /** Run a command (tests replace systemd-run / systemctl). */
  exec?: (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
  /** How jobs start: systemd (Linux), portable (a detached process group: macOS, other Unix), or
   *  none (Windows). Default: VC_JOB_RUNNER, else by platform; an injected `exec` means systemd. */
  runner?: JobRunner;
  /** box:jobs claude: the box's own Claude Code CLI and Carl's sign-in for it (read at each start). Only a run the box
   *  builds itself gets the sign-in (claudeRunCommand: no tools, so nothing in the run can read it), never a StartJob shell. */
  claude?: { cli: string; node: string; env: () => Record<string, string> };
};

export type JobRunner = "systemd" | "portable" | "none";

/** The runner for this env: explicit, else VC_JOB_RUNNER, else systemd on Linux (or with a test exec), portable on any other Unix, none on Windows. */
export function jobRunner(env: Pick<JobEnv, "runner" | "exec">, platform: NodeJS.Platform = process.platform): JobRunner {
  if (env.runner) return env.runner;
  const forced = process.env.VC_JOB_RUNNER;
  if (forced === "portable" || forced === "systemd") return forced;
  if (env.exec || platform === "linux") return "systemd";
  return platform === "win32" ? "none" : "portable";
}

export type JobRec = {
  id: string;
  conv?: string;
  name: string;
  command: string;
  startedAt: number;
  timeoutS: number;
  state: "running" | "finished" | "stopped" | "timeout" | "gone";
  exit?: number;
  endedAt?: number;
  /** Started by a turn Carl started (its finish may buzz his phone, server/pushGate.ts). */
  byCarl?: boolean;
  /** Trusted host task in this service process; same registry/poll/reap/wake as shell jobs. A restart loses
   * its in-memory permits, so it becomes gone, never an implicitly resumed successful acceptance. */
  kind?: "service";
  /** Portable runner only: the job's process group (its leader's pid). */
  pid?: number;
};

const serviceJobs = new Map<string, { controller: AbortController; state: "running" | "finished" | "stopped" | "timeout"; exit?: number }>();
const serviceKey = (env: JobEnv, id: string) => `${env.logDir}/${id}`;

/** A trusted installed-host task, not agent shell/prose. It can outlive the turn but NOT this process.
 * Reuse StartJob's durable registry, cap, status, stop, reaper, conversation wake and background rows.
 * Restart requires rerunning proof: no receipt JSON is an acceptance permit. */
export function startServiceJob(env: JobEnv, a: { name: string; command: string; timeout?: unknown; conv: string; byCarl: boolean }, run: (signal: AbortSignal, log: (text: string) => void) => Promise<string>): { text: string; job?: JobRec } {
  const max = env.max ?? (Number(process.env.VC_JOB_MAX) || 4);
  if (runningJobs(env).filter(j => j.kind !== "service" || probeJob(env, j).state === "running").length >= max) return { text: `Not started: this vault already has ${max} running jobs.` };
  const name = a.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24) || "service";
  const id = `${name}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const timeoutS = jobTimeoutS(a.timeout);
  const job: JobRec = { id, name, command: a.command, conv: a.conv, byCarl: a.byCarl, startedAt: Date.now(), timeoutS, state: "running", kind: "service" };
  const rec: NonNullable<ReturnType<typeof serviceJobs.get>> = { controller: new AbortController(), state: "running" };
  const key = serviceKey(env, id);
  const log = (text: string) => appendFileSync(join(env.logDir, `${id}.log`), text + "\n");
  writeJobs(env, [...readJobs(env), job]);
  serviceJobs.set(key, rec);
  const timer = setTimeout(() => { if (rec.state === "running") { rec.state = "timeout"; rec.controller.abort(); } }, timeoutS * 1000);
  timer.unref();
  // The microtask starts only after the registry is durable and the caller has a job id. Never tie this
  // controller to pi's turn signal: the proof legitimately outlives the turn that submitted it.
  void Promise.resolve().then(async () => {
    try {
      rec.controller.signal.throwIfAborted();
      const result = await run(rec.controller.signal, log);
      log(result);
      if (rec.state === "running") { rec.state = "finished"; rec.exit = 0; }
    } catch (e) {
      try { log(`Host task failed: ${e instanceof Error ? e.message : String(e)}`); } catch { /* disk failure: still fail the registry state, never unhandled rejection */ }
      if (rec.state === "running") { rec.state = "finished"; rec.exit = 1; }
    } finally { clearTimeout(timer); }
  });
  return { job, text: `Started ${id}. Service-owned proof runs in background; box:jobs status/stop use this same job. Acceptance is not Shipped; laptop push, CI and both devices must still verify. Restart invalidates proof and requires rerun.` };
}

const unitOf = (id: string) => `vc-job-${id}`;
export const JOB_DEFAULT_TIMEOUT_S = 24 * 3600;
export const JOB_MAX_TIMEOUT_S = 7 * 24 * 3600;

const exec = (env: JobEnv) =>
  env.exec ??
  ((cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000 });
    return { status: r.status, stdout: r.stdout ?? "", stderr: (r.stderr || r.error?.message) ?? "" };
  });

export function readJobs(env: JobEnv): JobRec[] {
  try {
    const v = JSON.parse(readFileSync(join(env.logDir, "jobs.json"), "utf8"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function writeJobs(env: JobEnv, list: JobRec[]): void {
  mkdirSync(env.logDir, { recursive: true });
  // Ended jobs older than a week drop out of the registry (their logs stay).
  const week = Date.now() - 7 * 86_400_000;
  const keep = list.filter((j) => j.state === "running" || (j.endedAt ?? j.startedAt) > week);
  writeAtomic(join(env.logDir, "jobs.json"), JSON.stringify(keep, null, 1), join(env.logDir, `jobs.json.${process.pid}.tmp`));
}

function patchJob(env: JobEnv, id: string, patch: Partial<JobRec>): JobRec | null {
  const list = readJobs(env);
  const i = list.findIndex((j) => j.id === id);
  if (i < 0) return null;
  list[i] = { ...list[i]!, ...patch };
  writeJobs(env, list);
  return list[i]!;
}

/** "36h", "90m", "2d" or seconds → seconds, at least a minute, at most 7 days; default 24 h. */
export function jobTimeoutS(v: unknown): number {
  let s = JOB_DEFAULT_TIMEOUT_S;
  if (typeof v === "number" && v > 0) s = v;
  else if (typeof v === "string" && v.trim()) {
    const t = v.trim().toLowerCase();
    if (/^\d+$/.test(t)) s = Number(t);
    else {
      let n = 0;
      for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(d|h|m|s)/g)) n += Number(m[1]) * { d: 86_400, h: 3600, m: 60, s: 1 }[m[2] as "d" | "h" | "m" | "s"];
      if (n > 0) s = n;
    }
  }
  return Math.max(60, Math.min(Math.round(s), JOB_MAX_TIMEOUT_S));
}

/** The private dir for job environment files: $XDG_RUNTIME_DIR/vault-chat/jobs (tmpfs, the user's own), else a per-user dir in tmp. */
export function jobEnvDir(): string {
  const run = process.env.XDG_RUNTIME_DIR;
  if (run) return join(run, "vault-chat", "jobs");
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(tmpdir(), `vault-chat-${uid}`, "jobs");
}

const envDirOf = (env: JobEnv) => env.envDir ?? jobEnvDir();

/** One value in systemd's EnvironmentFile syntax: single quotes are literal; else double quotes with \ escapes. */
function envFileValue(v: string): string {
  if (!v.includes("'")) return `'${v}'`;
  return `"${v.replace(/[\\"$`]/g, (c) => "\\" + c)}"`;
}

/** Write a job's environment to <dir>/<id>.env (dir 0700, file 0600); returns its path. */
export function writeJobEnvFile(dir: string, id: string, vars: Record<string, string>): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, `${id}.env`);
  const body = Object.entries(vars)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `${k}=${envFileValue(String(v))}\n`)
    .join("");
  rmSync(path, { force: true });
  writeFileSync(path, body, { mode: 0o600, flag: "wx" });
  return path;
}

/** Remove job environment files left behind (a crash between write and start): those older than `olderMs`. Returns how many. */
export function sweepJobEnvFiles(dir: string = jobEnvDir(), olderMs = 60_000): number {
  let n = 0;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - olderMs;
  for (const f of names) {
    if (!f.endsWith(".env")) continue;
    const p = join(dir, f);
    try {
      if (statSync(p).mtimeMs <= cutoff) {
        rmSync(p, { force: true });
        n++;
      }
    } catch {
      /* gone already */
    }
  }
  return n;
}

/**
 * The systemd-run argv for a job (pure; tests read it). The environment comes
 * from `envFile` (EnvironmentFile=: `systemctl show` prints the path, never the
 * values). Type=exec: systemd-run returns only once the job's process has been
 * exec'd, i.e. after systemd read the file, so the caller can delete it then.
 * The command line is ExecStart, where systemd expands ${VAR} and $VAR itself
 * before the shell sees it (so ${!v}, ${#k}, ${x:-y} and $$ arrived mangled or
 * empty): every $ is doubled, which systemd turns back into one.
 */
export function jobArgv(env: JobEnv, cwd: string, id: string, shell: string, timeoutS: number, envFile: string): string[] {
  // The log dir must be writable inside the sandbox even though the state dir is read-only there.
  // Unsandboxed (wrap null): the shell runs directly in the unit.
  const wrap = env.wrap ? [...env.wrap.slice(0, -1), "--bind", env.logDir, env.logDir, "--"] : [];
  const memory = env.memoryMax ?? process.env.VC_JOB_MEMORY_MAX ?? "75%";
  return [
    "--user",
    "--quiet",
    "--collect",
    `--unit=${unitOf(id)}`,
    `--working-directory=${cwd}`,
    `--property=RuntimeMaxSec=${timeoutS}`,
    `--property=MemoryMax=${memory}`,
    // Without it a job past its ceiling goes on in swap, and the box crawls.
    "--property=MemorySwapMax=2G",
    "--property=CPUWeight=20",
    "--property=IOWeight=20",
    "--property=Type=exec",
    `--property=EnvironmentFile=${envFile}`,
    ...[...wrap, "sh", "-c", shell].map(literalForSystemd),
  ];
}

/** An ExecStart argument systemd passes on as written: "$$" is its escape for one "$". */
const literalForSystemd = (arg: string) => arg.replace(/\$/g, "$$$$");

export function runningJobs(env: JobEnv): JobRec[] {
  return readJobs(env).filter((j) => j.state === "running");
}

export function startJob(env: JobEnv, cwd: string, a: { command?: string; name?: string; timeout?: unknown }, conv?: string, byCarl = false): string {
  return startJobWith(env, cwd, a, conv, byCarl).text;
}

/** StartJob, with the record of the job it started (none when it did not start). */
export function startJobWith(env: JobEnv, cwd: string, a: { command?: string; name?: string; timeout?: unknown }, conv?: string, byCarl = false, extraEnv: Record<string, string> = {}): { text: string; job?: JobRec } {
  const no = (text: string) => ({ text });
  const cmd = String(a?.command ?? "").trim();
  if (!cmd) return no("StartJob needs a command.");
  const runner = jobRunner(env);
  if (runner === "none") return no("StartJob needs a Unix shell (macOS or Linux); it is not available on Windows.");
  const max = env.max ?? (Number(process.env.VC_JOB_MAX) || 4);
  const running = runningJobs(env);
  if (running.length >= max) {
    return no(`Not started: ${running.length} jobs are already running in this vault (the cap is ${max}). Wait for one to finish, or stop one (box:jobs list, stop): ${running.map((j) => j.id).join(", ")}.`);
  }
  const name = String(a?.name ?? "job").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24) || "job";
  const id = `${name}-${Date.now().toString(36)}`;
  const timeoutS = jobTimeoutS(a?.timeout);
  mkdirSync(env.logDir, { recursive: true });
  const log = join(env.logDir, `${id}.log`);
  const shell = `(${cmd}) > ${JSON.stringify(log)} 2>&1; echo "[exit $?]" >> ${JSON.stringify(log)}`;
  let pid: number | undefined;
  if (runner === "portable") {
    const started = startPortable({ ...env, env: { ...env.env, ...extraEnv } }, cwd, shell);
    if (typeof started === "string") return no(`StartJob failed: ${started}`);
    pid = started;
  } else {
    const dir = envDirOf(env);
    sweepJobEnvFiles(dir);
    let envFile: string;
    try {
      // A dev server that reads HOST binds to loopback (the box serves it to Carl behind his login: server/devProxy.ts).
      envFile = writeJobEnvFile(dir, id, { ...DEV_HOST_ENV, ...env.env, ...extraEnv });
    } catch (e) {
      return no(`StartJob failed: could not write its environment file (${(e as Error).message.slice(0, 200)}).`);
    }
    let r: ReturnType<ReturnType<typeof exec>>;
    try {
      r = exec(env)("systemd-run", jobArgv(env, cwd, id, shell, timeoutS, envFile));
    } finally {
      // Started (Type=exec: the file was read) or failed: either way it is no longer needed.
      rmSync(envFile, { force: true });
    }
    if (r.status !== 0) return no(`StartJob failed: ${(r.stderr || r.stdout || "").trim().slice(0, 400)}`);
  }
  const job: JobRec = { id, ...(conv ? { conv } : {}), ...(byCarl ? { byCarl } : {}), name, command: cmd.slice(0, 2000), startedAt: Date.now(), timeoutS, state: "running", ...(pid ? { pid } : {}) };
  writeJobs(env, [...readJobs(env), job]);
  const h = Math.round((timeoutS / 3600) * 10) / 10;
  return { job, text: `Started job ${id} (survives this turn and restarts; stopped after ${h} h). Output: ${log}. When it ends you get a wake turn with its exit code and last lines; box:jobs status {id: "${id}"} checks it before that. A dev server it starts shows on Carl's devices with Show {url: "http://localhost:<port>"}; box:jobs stop stops it.${asksAllInterfaces(cmd) ? " Warning: this command binds every interface (0.0.0.0 / a bare --host), so on the tailnet its port answers without Carl's login. Stop it (box:jobs stop) and start it again on localhost (--host 127.0.0.1, or no --host): Show reaches it through the box either way." : ""}` };
}

/** A job's state now: from its log's "[exit N]" line, else systemd's view of its unit. */
export function probeJob(env: JobEnv, j: JobRec): { state: JobRec["state"]; exit?: number; tail: string } {
  let lines: string[] = [];
  try {
    lines = readFileSync(join(env.logDir, `${j.id}.log`), "utf8").replace(/\s+$/, "").split("\n");
  } catch {
    /* no output yet */
  }
  if (j.kind === "service") {
    if (j.state !== "running") return { state: j.state, exit: j.exit, tail: lines.slice(-40).join("\n") };
    const rec = serviceJobs.get(serviceKey(env, j.id));
    return { state: rec?.state ?? "gone", ...(rec?.exit !== undefined ? { exit: rec.exit } : {}), tail: lines.slice(-40).join("\n") };
  }
  const exit = /^\[exit (\d+)\]$/.exec(lines.at(-1)?.trim() ?? "");
  const tail = lines.slice(-40).join("\n");
  if (exit) return { state: "finished", exit: Number(exit[1]), tail };
  if (j.state !== "running") return { state: j.state, ...(j.exit !== undefined ? { exit: j.exit } : {}), tail };
  if (j.pid) {
    const over = Date.now() - j.startedAt >= j.timeoutS * 1000;
    if (groupAlive(j.pid)) {
      if (!over) return { state: "running", tail };
      // Its time limit: the whole group goes (TERM now, KILL on a later poll if it is still there).
      killGroup(j.pid, Date.now() - j.startedAt >= j.timeoutS * 1000 + 30_000 ? "SIGKILL" : "SIGTERM");
      if (groupAlive(j.pid)) return { state: "running", tail };
      return { state: "timeout", tail };
    }
    return { state: over ? "timeout" : "gone", tail };
  }
  const active = (exec(env)("systemctl", ["--user", "is-active", unitOf(j.id)]).stdout || "").trim();
  if (active === "active" || active === "activating" || active === "reloading") return { state: "running", tail };
  // The unit is gone without an exit line: its time limit, a stop, or a kill (out of memory).
  const timedOut = Date.now() - j.startedAt >= j.timeoutS * 1000 - 5_000;
  return { state: timedOut ? "timeout" : "gone", tail };
}

function describe(state: JobRec["state"], exit: number | undefined, timeoutS: number): string {
  if (state === "finished") return `finished (exit ${exit})`;
  if (state === "timeout") return `stopped by its time limit (${Math.round(timeoutS / 360) / 10} h)`;
  if (state === "stopped") return "stopped";
  if (state === "gone") return "ended without an exit code (stopped, or killed: out of memory?)";
  return "running";
}

export function jobStatus(env: JobEnv, a: { id?: string; tail?: number }): string {
  const id = String(a?.id ?? "").trim();
  if (!/^[a-z0-9-]+$/.test(id)) return "status needs the job id StartJob returned.";
  const rec: JobRec = readJobs(env).find((j) => j.id === id) ?? { id, name: id, command: "", startedAt: 0, timeoutS: JOB_MAX_TIMEOUT_S, state: "running" };
  const p = probeJob(env, rec);
  let tail = "";
  try {
    const lines = readFileSync(join(env.logDir, `${id}.log`), "utf8").split("\n");
    tail = lines.slice(-Math.max(5, Math.min(Number(a?.tail) || 40, 400))).join("\n");
  } catch {
    tail = "(no output yet)";
  }
  return `Job ${id}: ${describe(p.state, p.exit, rec.timeoutS)}\n--- last output ---\n${tail}`;
}

/** JobList: this conversation's jobs (or every job in the vault), newest first. */
export function jobList(env: JobEnv, conv: string | undefined, all = false): string {
  const list = readJobs(env)
    .filter((j) => all || !conv || j.conv === conv)
    .sort((a, b) => b.startedAt - a.startedAt);
  if (!list.length) return all ? "No jobs in this vault." : "No jobs from this conversation (all: true lists the vault's).";
  return list
    .slice(0, 40)
    .map((j) => {
      const p = j.state === "running" ? probeJob(env, j) : { state: j.state, exit: j.exit };
      const ago = Math.round((Date.now() - j.startedAt) / 60_000);
      return `- ${j.id}: ${describe(p.state, p.exit, j.timeoutS)}, started ${ago} min ago — ${j.command.slice(0, 120)}`;
    })
    .join("\n");
}

/** JobStop: stop the unit (its whole process tree); the registry says stopped. */
export function jobStop(env: JobEnv, id: string, conv?: string): string {
  const j = readJobs(env).find((x) => x.id === id);
  if (!j) return `No job ${id}.`;
  if (conv && j.conv && j.conv !== conv) return `Job ${id} belongs to another conversation; only it (or Carl) stops it.`;
  if (j.state !== "running") return `Job ${id} is not running (${j.state}).`;
  if (j.kind === "service") {
    const rec = serviceJobs.get(serviceKey(env, id));
    if (!rec || rec.state !== "running") return `Job ${id} already ended (${rec?.state ?? "gone"}); its next status/reap records that outcome.`;
    rec.state = "stopped"; rec.controller.abort();
    // Leave it running in the durable registry until reapJobs emits its one terminal wake/row update.
    return `Stopped job ${id}. A completed acceptance cannot be cancelled; submit a proven branch to change source instead.`;
  }
  if (j.pid) {
    const pid = j.pid;
    killGroup(pid, "SIGTERM");
    // A group that ignores TERM gets KILL a moment later.
    setTimeout(() => groupAlive(pid) && killGroup(pid, "SIGKILL"), 3000).unref();
    patchJob(env, id, { state: "stopped", endedAt: Date.now() });
    return `Stopped job ${id}.`;
  }
  const r = exec(env)("systemctl", ["--user", "stop", unitOf(id)]);
  if (r.status !== 0) return `JobStop failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`;
  patchJob(env, id, { state: "stopped", endedAt: Date.now() });
  return `Stopped job ${id}.`;
}

/** Jobs that ended since the last look: marked in the registry and returned (each once). */
export function reapJobs(env: JobEnv): (JobRec & { tail: string })[] {
  const out: (JobRec & { tail: string })[] = [];
  for (const j of runningJobs(env)) {
    const p = probeJob(env, j);
    if (p.state === "running") continue;
    const rec = patchJob(env, j.id, { state: p.state, ...(p.exit !== undefined ? { exit: p.exit } : {}), endedAt: Date.now() });
    if (rec) out.push({ ...rec, tail: p.tail });
    if (j.kind === "service") serviceJobs.delete(serviceKey(env, j.id));
  }
  return out;
}

/** memoryMax ("75%", "6G", "512M", bytes) as KiB for `ulimit -v`, or null when it cannot be read. */
export function memoryKiB(v: string, total = totalmem()): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(%|[kmgt])?\s*$/i.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? "").toLowerCase();
  const bytes = unit === "%" ? (total * n) / 100 : n * ({ "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 } as Record<string, number>)[unit]!;
  const kib = Math.floor(bytes / 1024);
  return kib > 0 ? kib : null;
}

/** The portable runner's shell (pure; tests read it): a lower CPU share, a best-effort memory ceiling, then the job. */
export function portableShell(shell: string, memKiB: number | null): string {
  const mem = memKiB ? `ulimit -v ${memKiB} 2>/dev/null; ` : "";
  return `renice -n 10 -p $$ >/dev/null 2>&1; ${mem}${shell}`;
}

/** Start a job as a detached process group (setsid), its env in spawn's env (never argv). Returns its pid, or why not. */
function startPortable(env: JobEnv, cwd: string, shell: string): number | string {
  const memory = env.memoryMax ?? process.env.VC_JOB_MEMORY_MAX ?? "75%";
  try {
    statSync(cwd);
  } catch {
    return `its working folder ${cwd} does not exist.`;
  }
  try {
    const child = spawn("/bin/sh", ["-c", portableShell(shell, memoryKiB(memory))], {
      cwd,
      env: { ...DEV_HOST_ENV, ...env.env },
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => { /* reported through pid below / the job's log */ });
    child.unref();
    if (!child.pid) return "the shell did not start.";
    return child.pid;
  } catch (e) {
    return (e as Error).message.slice(0, 300);
  }
}

/** Is any process of this group still there? */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function killGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    /* gone already */
  }
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// The driver a box:jobs claude job runs (node -e): each prompt file → one `claude -p` in a fresh temp dir (its own
// config: no memory, settings or skills of Carl's), `parallel` at a time; its stream-json goes to <prompt>.jsonl beside
// the prompt, each line prefixed with the ms its chunk arrived (first line: `<ms> {"type":"vc_start"}`). A saved API key
// stays out when the sign-in is there (it would bill the key instead of the subscription).
const CLAUDE_RUN_DRIVER = `const {spawn}=require('child_process'),fs=require('fs'),os=require('os'),path=require('path');
const s=JSON.parse(process.argv[1]);let files;
try{files=fs.statSync(s.prompt).isDirectory()?fs.readdirSync(s.prompt).filter(f=>f.endsWith('.txt')).sort().map(f=>path.join(s.prompt,f)):[s.prompt];}catch(e){console.log('no prompt: '+e.message);process.exit(2);}
const env={...process.env,CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1'};if(env.CLAUDE_CODE_OAUTH_TOKEN)delete env.ANTHROPIC_API_KEY;
let next=0,failed=0;
const one=()=>{if(next>=files.length)return Promise.resolve();const f=files[next++];return new Promise(res=>{
const d=fs.mkdtempSync(path.join(os.tmpdir(),'vc-cc-'));fs.mkdirSync(path.join(d,'config'));
const out=fs.openSync(f.replace(/\\.txt$/,'')+'.jsonl','w');const t0=Date.now();fs.writeSync(out,t0+' {"type":"vc_start"}\\n');
const c=spawn(s.cli,s.args,{cwd:d,env:{...env,CLAUDE_CONFIG_DIR:path.join(d,'config'),HOME:path.join(d,'config')},stdio:['pipe','pipe','pipe']});
c.stdin.end(fs.readFileSync(f));let buf='',err='';
c.stdout.on('data',b=>{const now=Date.now();buf+=b;let i;while((i=buf.indexOf('\\n'))>=0){fs.writeSync(out,now+' '+buf.slice(0,i)+'\\n');buf=buf.slice(i+1);}});
c.stderr.on('data',b=>{err=(err+b).slice(-2000);});
c.on('error',e=>{err=String(e.message);});
c.on('close',code=>{if(buf)fs.writeSync(out,Date.now()+' '+buf+'\\n');fs.closeSync(out);fs.rmSync(d,{recursive:true,force:true});if(code)failed++;
console.log('[run '+code+'] '+f+' '+((Date.now()-t0)/1000).toFixed(1)+'s'+(code&&err?' '+err.trim().slice(-300):''));res();});
}).then(one);};
Promise.all(Array.from({length:Math.max(1,Math.min(Number(s.parallel)||1,8))},one)).then(()=>{console.log('[done] '+files.length+' runs, '+failed+' failed');process.exit(failed?1:0);});`;

/**
 * box:jobs claude: Claude Code runs (`claude -p`) built by the box (pure; tests read it). The prompt comes from a file
 * (or every *.txt in a folder, `parallel` at a time), the model, effort and fast mode are chosen, and nothing else: no
 * tools (`--tools ""`, so nothing in the run can read the sign-in it gets), no MCP, no session kept, a clean config.
 * Output per prompt: <prompt>.jsonl, Claude Code's stream-json with arrival times (CLAUDE_RUN_DRIVER), so first-token
 * and total times can be read. Made 2026-12-02 for the HTML-page benchmark (model / prompt / fast mode); general for
 * any such comparison.
 */
export function claudeRunCommand(c: { cli: string; node: string }, a: { prompt: string; model: string; fast?: boolean; effort?: string; parallel?: number }): string | { error: string } {
  const prompt = String(a.prompt ?? "");
  if (!prompt.startsWith("/")) return { error: "prompt must be an absolute path to a prompt file (or a folder of *.txt prompts)." };
  const model = String(a.model ?? "");
  if (!/^[A-Za-z0-9.\-\[\]_]{1,60}$/.test(model)) return { error: "model must be a model name or alias (opus, sonnet, claude-opus-5-5, ...)." };
  const effort = a.effort == null || a.effort === "" ? "" : String(a.effort);
  if (effort && !/^(low|medium|high|xhigh|max)$/.test(effort)) return { error: "effort must be low, medium, high, xhigh or max." };
  const args = [
    "-p",
    "--model", model,
    "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--tools", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    ...(a.fast ? ["--settings", JSON.stringify({ fastMode: true })] : []),
    ...(effort ? ["--effort", effort] : []),
  ];
  const spec = { cli: c.cli, args, prompt, parallel: Math.max(1, Math.min(Number(a.parallel) || 1, 8)) };
  return `${shq(c.node)} -e ${shq(CLAUDE_RUN_DRIVER)} ${shq(JSON.stringify(spec))}`;
}
