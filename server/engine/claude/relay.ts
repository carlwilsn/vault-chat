// A Claude Code process that outlives the server driving it.
//
// A box update hands the box from one server to the next (server/owner.ts, server/deploy/vault-chat-update.sh). When
// Claude Code ran as the server's own child, the old server's exit ended every session with it: the background
// workers (Agent-tool subagents) and background shells in them were cut, and the next server could only start them
// again (2026-12-09: a worker cut mid-command, then a "the box's server restarted ... resume" turn). So each session's
// CLI runs under a relay: a tiny process of its own (its own systemd unit on the box, out of the server's cgroup) that
// holds the CLI's stdin and stdout. The server talks to the relay over a unix socket; the Agent SDK is handed the
// socket as the CLI's process (Options.spawnClaudeCodeProcess). On a hand-over the old server pauses each idle session's
// relay, lets what it already read settle, tells it how far it read and lets go; the CLI keeps running and the relay
// keeps what it says meanwhile. The next server attaches a new SDK query to the same relay: Claude Code takes the
// repeated `initialize` as a reconnect (it re-registers the hooks and sends the live background tasks), the relay
// replays what was said since, and the session goes on. A relay nobody attaches to (a crash: the next server falls
// back to resuming) ends its CLI after a while.
//
// Frames, one JSON object per line. Server -> relay: {spawn: {command, args, cwd, env}} (once), {hello: {from}} (send
// stdout lines after seq `from`), {in: text} (CLI stdin), {end: 1} (close stdin), {kill: signal}, {ack: seq} (lines up
// to seq are read: forget them), {pause: 1} (stop sending; answered {paused: seq}), {resume: 1}. Relay -> server:
// {s: seq, l: line} (one stdout line), {paused: seq}, {x: [code, signal]} (the CLI exited). The environment (the
// sign-in) travels only in the spawn frame: never argv, a file or the relay's own environment.
//
// The relay's unit is also the chat's memory limit (2026-12-22: one worker's leaked browsers took 6 GB of RAM and 13 GB
// of swap, and every chat crawled for 40 minutes; the slice they share only slowed them). In the unit, `cli` holds the
// relay and Claude Code, and `tools` every shell command the chat runs, each in a group of its own (CLAUDE_CODE_SHELL_
// PREFIX puts it there). When `tools` reaches its limit the kernel ends the whole command that uses the most, never
// Claude Code, and the relay says which: {ended: {cmd, mb, limitMb, own}} (own: this chat's limit, not all chats').
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

/** The relay itself: plain Node, built-ins only (it must not load the 16 MB server bundle per session). */
export const RELAY_SOURCE = String.raw`// vault-chat session relay (server/engine/claude/relay.ts): holds one Claude Code process's stdio.
import net from "node:net";
import { spawn } from "node:child_process";
import fs from "node:fs";
const sock = process.argv[2];
const ORPHAN_MS = Number(process.argv[3]) || 600000;
const CAP = 256 * 1024 * 1024;
let child = null, exit = null, client = null, paused = false, sentTo = 0, seq = 0, bytes = 0, partial = "", timer = null;
const lines = [];
// The chat's commands: {max, swap, prefix, shell} (argv), where they run, and the ones the kernel ended.
const LIMIT = process.argv[4] ? JSON.parse(process.argv[4]) : null;
const LABEL = sock.replace(/\.sock$/, "");
let tools = null, ended = [], kills = 0, own = 0, beat = 0;
const told = new Map();
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const num = (f, k) => Number((new RegExp("^" + k + " (\\d+)", "m").exec(read(f)) || [])[1]) || 0;
const mb = (f) => (Number(read(f)) || 0) / 1048576;
const setUp = () => {
  if (!LIMIT) return;
  try {
    const at = "/sys/fs/cgroup" + /^0::(.*)$/m.exec(fs.readFileSync("/proc/self/cgroup", "utf8"))[1];
    if (!at.endsWith("/cli")) return;
    const unit = at.slice(0, -4);
    fs.writeFileSync(unit + "/cgroup.subtree_control", "+memory");
    fs.mkdirSync(unit + "/tools", { recursive: true });
    fs.writeFileSync(unit + "/tools/memory.max", LIMIT.max);
    fs.writeFileSync(unit + "/tools/memory.swap.max", LIMIT.swap);
    fs.writeFileSync(unit + "/tools/cgroup.subtree_control", "+memory");
    tools = unit + "/tools";
    setInterval(watch, 500);
  } catch {}
};
// What Claude Code was asked to run, out of the line it gives the shell.
const command = (text) => {
  const i = text.lastIndexOf("&& eval "), j = text.lastIndexOf("&& pwd -P");
  if (i < 0 || j < i) return text.trim().slice(0, 300);
  const c = text.slice(i + 8, j).replace(/<\s*\/dev\/null\s*$/, "").trim();
  return (c.startsWith("'") ? c.replace(/^'|'$/g, "").replaceAll("'\"'\"'", "'") : c).slice(0, 300);
};
const watch = () => {
  const n = num(tools + "/memory.events", "oom_kill"), sweep = ++beat % 20 === 0;
  if (n === kills && !sweep) return;
  kills = n;
  const o = num(tools + "/memory.events.local", "oom"), mine = o > own;
  own = o;
  let names = [];
  try { names = fs.readdirSync(tools).filter((c) => /^c\d+$/.test(c)); } catch {}
  for (const c of names) {
    const d = tools + "/" + c, k = num(d + "/memory.events", "oom_kill");
    if (k > (told.get(c) || 0)) {
      told.set(c, k);
      ended.push({ cmd: command(read(LABEL + "." + c)), mb: Math.round(mb(d + "/memory.peak") + mb(d + "/memory.swap.peak")), limitMb: Math.round(mb(tools + "/memory.max")), own: mine });
    }
    // Empty for a while (a command joins its group just after it makes it): gone.
    try {
      if (num(d + "/cgroup.events", "populated") || Date.now() - fs.statSync(d).ctimeMs < 10000) continue;
      fs.rmdirSync(d);
      told.delete(c);
      fs.unlinkSync(LABEL + "." + c);
    } catch {}
  }
  flush();
};
const send = (o) => { if (client && !client.destroyed) client.write(JSON.stringify(o) + "\n"); };
const flush = () => {
  if (!client || paused) return;
  for (const [s, l] of lines) if (s > sentTo) { send({ s, l }); sentTo = s; }
  for (const e of ended.splice(0)) send({ ended: e });
  if (exit) send({ x: exit });
};
const done = () => {
  try { fs.unlinkSync(sock); } catch {}
  try { for (const f of fs.readdirSync(LABEL.replace(/[^/]*$/, ""))) if (f.startsWith(LABEL.split("/").pop() + ".c")) fs.unlinkSync(LABEL.replace(/[^/]*$/, "") + f); } catch {}
  process.exit(0);
};
const arm = () => {
  clearTimeout(timer);
  if (client) return;
  timer = setTimeout(() => {
    if (exit || !child) return done();
    child.kill("SIGTERM");
    setTimeout(() => { if (!exit) child.kill("SIGKILL"); }, 5000);
  }, exit ? 5000 : ORPHAN_MS);
};
const out = (d) => {
  // Claude Code reports a killed command at once: the reason goes ahead of its report.
  if (tools) watch();
  partial += d;
  let i;
  while ((i = partial.indexOf("\n")) >= 0) {
    const l = partial.slice(0, i);
    partial = partial.slice(i + 1);
    if (!l) continue;
    lines.push([++seq, l]);
    bytes += l.length;
  }
  while (bytes > CAP && lines.length) bytes -= lines.shift()[1].length;
  flush();
};
const start = (o) => {
  try {
    child = spawn(o.command, o.args || [], { cwd: o.cwd, env: tools ? { ...o.env, CLAUDE_CODE_SHELL_PREFIX: LIMIT.prefix, CLAUDE_CODE_SHELL: (o.env || {}).CLAUDE_CODE_SHELL || LIMIT.shell, VC_TOOLS_GROUP: tools, VC_TOOLS_LABEL: LABEL } : o.env, stdio: ["pipe", "pipe", "pipe"] });
  } catch (e) {
    exit = [127, null];
    return flush();
  }
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", out);
  child.stderr.on("data", () => {});
  child.stdin.on("error", () => {});
  child.on("error", () => { if (!exit) { exit = [127, null]; flush(); arm(); } });
  child.on("close", (code, signal) => {
    if (partial) out("\n");
    exit = [code, signal];
    flush();
    arm();
  });
};
const handle = (c, m) => {
  if (c !== client) return;
  if (m.spawn && !child && !exit) start(m.spawn);
  if (m.hello) { sentTo = Math.max(Number(m.hello.from) || 0, 0); paused = false; flush(); }
  if (typeof m.in === "string" && child && !exit) child.stdin.write(m.in);
  if (m.end && child && !exit) child.stdin.end();
  if (m.kill && child && !exit) { try { child.kill(m.kill); } catch {} }
  if (m.ack) { const a = Number(m.ack) || 0; while (lines.length && lines[0][0] <= a) bytes -= lines.shift()[1].length; }
  if (m.pause) { paused = true; send({ paused: sentTo }); }
  if (m.resume) { paused = false; flush(); }
};
setUp();
try { fs.unlinkSync(sock); } catch {}
const server = net.createServer((c) => {
  if (client) client.destroy();
  client = c;
  paused = false;
  clearTimeout(timer);
  let buf = "";
  c.setEncoding("utf8");
  c.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const f = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!f) continue;
      let m;
      try { m = JSON.parse(f); } catch { continue; }
      handle(c, m);
    }
  });
  c.on("error", () => {});
  c.on("close", () => { if (client === c) { client = null; paused = false; arm(); } });
});
server.listen(sock, () => arm());
process.on("SIGTERM", () => { if (child && !exit) child.kill("SIGTERM"); setTimeout(done, 5000).unref(); });
`;

/** What Claude Code runs each shell command through ($1: the command line): a group of its own under the chat's `tools`,
 *  ended whole when the memory runs out, and first in line for it. A command it cannot place runs as before. */
export const PREFIX_SOURCE = `#!/bin/sh
# vault-chat (server/engine/claude/relay.ts): one shell command of a chat, in a memory group of its own.
d=$VC_TOOLS_GROUP/c$$
{
  mkdir -p "$d" && echo 1 >"$d/memory.oom.group"
  printf %s "$*" >"$VC_TOOLS_LABEL.c$$"
  echo $$ >"$d/cgroup.procs"
  echo 800 >/proc/self/oom_score_adj
} 2>/dev/null
exec "$CLAUDE_CODE_SHELL" -c "$*"
`;

/**
 * A chat's memory and disk limits. Measured over 144 finished sessions, 12-09 to 12-22 (their units' peaks in the journal): real
 * work, several workers testing and building at once, peaked at 5.8 GB of RAM and 1.7 GB of swap; the two runaways took
 * 12 and 13 GB of swap. So its commands get 6 GB and 2 GB of swap (without a swap limit a runaway only moves to swap and
 * is never ended), and the unit 1 GB of each on top for Claude Code itself (0.1-0.3 GB). All chats together:
 * vault-chat-sessions.slice.
 */
const LIMITS = {
  tools: { max: process.env.VC_CHAT_MEMORY_MAX || "6G", swap: process.env.VC_CHAT_SWAP_MAX || "2G" },
  unit: ["MemoryMax=7G", "MemorySwapMax=3G"],
  // The disk, for the whole unit: on 2026-12-23 one chat's workers kept the box's SSD busy and the other chats stood still.
  // Under these caps five workers ran at once with the disk waiting about 5% of the time (before: about 73%); at 400 and
  // 200 operations a second commands seemed to hang. systemd finds the disk that holds the path, and ignores a cap where there is none.
  disk: ["IOReadIOPSMax", "IOWriteIOPSMax", "IOReadBandwidthMax", "IOWriteBandwidthMax"].map((p, i) => `${p}=${homedir()} ${["1500", "600", "150M", "100M"][i]}`),
};

/** A command the kernel ended because the chat's (`own`) or all chats' memory was used up. */
export type EndedCommand = { cmd: string; mb: number; limitMb: number; own: boolean };

/** The unit a relay runs in: `cli` for the relay and Claude Code, room beside it for `tools`. OOMPolicy=continue: systemd's
 *  default ends the whole unit, the chat with it, when the kernel ends any process in it. */
export const unitArgs = (id: string): string[] => [
  "--user", "--quiet", "--collect", `--unit=vc-session-${id}`, "--slice=vault-chat-sessions.slice",
  ...["KillMode=control-group", "TimeoutStopSec=15", "OOMPolicy=continue", "Delegate=memory pids", "DelegateSubgroup=cli", ...LIMITS.unit, ...(/\s/.test(homedir()) ? [] : LIMITS.disk)].flatMap((p) => ["-p", p]),
];

/** The shell Claude Code would pick (zsh, else bash, on the PATH), named so the prefix runs the same one. */
const shellOf = (path = process.env.PATH ?? ""): string => ["zsh", "bash"].flatMap((n) => path.split(":").map((d) => join(d, n))).find((f) => existsSync(f)) ?? "/bin/sh";

/** How relays are started: their own systemd unit (the box: out of the server's cgroup, so the server's exit and its
 *  unit's stop never reach them) or a detached process (a server not run by systemd: tests, a dev box). */
export type RelayRunner = "systemd" | "detached";

let runner: RelayRunner | null = null;

/** Turn relays on for this process (server/main.ts: a server behind the front, which hands over on updates). */
export function enableRelays(r: RelayRunner): void {
  runner = r;
}

export function relaysEnabled(): boolean {
  return runner !== null;
}

/** One backend's relays: their sockets live in `dir` (<claude root>/r). */
export class RelayHost {
  readonly dir: string;
  private script = "";

  constructor(dir: string, private readonly log: (s: string) => void = () => {}) {
    // A unix socket path has ~107 bytes: a deep state dir gets a short stand-in under the temp dir.
    this.dir = join(dir, "x.sock").length + 12 > 100 ? join(tmpdir(), `vc-r-${createHash("sha256").update(dir).digest("hex").slice(0, 12)}`) : dir;
  }

  sockOf(id: string): string {
    return join(this.dir, `${id}.sock`);
  }

  /** The relays whose sockets are here (live or left behind). */
  list(): string[] {
    try {
      return readdirSync(this.dir).filter((f) => f.endsWith(".sock")).map((f) => f.slice(0, -5));
    } catch {
      return [];
    }
  }

  /** Start a relay and the CLI under it; the SDK gets the returned process at once (it connects in the background). */
  spawn(o: SpawnOptions): RelayProcess {
    const id = randomBytes(6).toString("hex");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.launch(id);
    return new RelayProcess(id, this.sockOf(id), { command: o.command, args: o.args, cwd: o.cwd, env: o.env as Record<string, string> }, 0);
  }

  /** Attach to a relay another server left running (`from`: the last stdout line that server read). */
  attach(id: string, from: number): RelayProcess {
    return new RelayProcess(id, this.sockOf(id), null, from);
  }

  /** End a relay nobody will attach to (its CLI with it). */
  async kill(id: string): Promise<void> {
    const p = this.attach(id, Number.MAX_SAFE_INTEGER);
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 3000);
      p.on("exit", () => (clearTimeout(t), resolve()));
      p.kill("SIGTERM");
    });
    p.release();
    if (existsSync(this.sockOf(id))) {
      // No relay answered: a socket left by one that died.
      if (!p.connected) rmSync(this.sockOf(id), { force: true });
    }
  }

  /** A file of this folder named by its content, written once. */
  private place(name: string, ext: string, source: string, mode: number): string {
    const file = join(this.dir, `${name}-${createHash("sha256").update(source).digest("hex").slice(0, 12)}${ext}`);
    if (!existsSync(file)) {
      writeFileSync(`${file}.${process.pid}`, source, { mode });
      renameSync(`${file}.${process.pid}`, file);
    }
    return file;
  }

  private launch(id: string): void {
    this.script ||= this.place("relay", ".mjs", RELAY_SOURCE, 0o600);
    const orphanMs = String(Number(process.env.VC_RELAY_ORPHAN_MS) || 600_000);
    const argv = [this.script, this.sockOf(id), orphanMs];
    let p: ChildProcess;
    if (runner === "systemd") {
      p = spawn(
        "systemd-run",
        [...unitArgs(id), "--", process.execPath, ...argv, JSON.stringify({ ...LIMITS.tools, prefix: this.place("command", ".sh", PREFIX_SOURCE, 0o700), shell: shellOf() })],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      let err = "";
      p.stderr?.on("data", (d) => (err += d));
      p.on("exit", (code) => {
        if (code) this.log(`relay ${id}: systemd-run failed (${code}): ${err.trim().slice(0, 300)}`);
      });
    } else {
      p = spawn(process.execPath, argv, { detached: true, stdio: "ignore" });
      p.unref();
    }
    p.on("error", (e) => this.log(`relay ${id}: could not start: ${e.message}`));
  }
}

type Frame = { s?: number; l?: string; ended?: EndedCommand; paused?: number; x?: [number | null, NodeJS.Signals | null] };

/** The CLI under a relay, as the Agent SDK sees a process. */
export class RelayProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  connected = false;
  /** The last stdout line handed to the SDK. */
  seq: number;
  private sock: Socket | null = null;
  private outbox: string[] = [];
  private released = false;
  private ended = false;
  private acked = 0;
  private ackTimer: NodeJS.Timeout | null = null;
  private pauseWait: ((seq: number) => void) | null = null;

  constructor(
    readonly id: string,
    private readonly path: string,
    spawnSpec: { command: string; args: string[]; cwd?: string; env: Record<string, string> } | null,
    from: number,
  ) {
    super();
    this.seq = from;
    this.acked = from;
    const self = this;
    this.stdin = new Writable({
      write(chunk, _enc, cb) {
        self.frame({ in: Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk) });
        cb();
      },
      final(cb) {
        self.frame({ end: 1 });
        cb();
      },
    });
    if (spawnSpec) this.outbox.push(JSON.stringify({ spawn: spawnSpec }));
    this.outbox.push(JSON.stringify({ hello: { from } }));
    void this.open();
  }

  private async open(): Promise<void> {
    // A relay just launched needs a moment to listen; one left by the last server is there already.
    const deadline = Date.now() + 15_000;
    while (!this.released) {
      const s = await new Promise<Socket | null>((resolve) => {
        const c = connect(this.path);
        c.once("connect", () => resolve(c));
        c.once("error", () => resolve(null));
      });
      if (s) {
        if (this.released) return void s.destroy();
        this.sock = s;
        break;
      }
      if (Date.now() > deadline) return this.finish(1, null);
      await new Promise((r) => setTimeout(r, 50));
    }
    // Let go of before any relay answered (kill() of a socket a dead relay left behind): nothing to read.
    const s = this.sock;
    if (!s) return;
    this.connected = true;
    s.setEncoding("utf8");
    let buf = "";
    s.on("data", (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const f = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!f) continue;
        try {
          this.onFrame(JSON.parse(f) as Frame);
        } catch {
          /* a torn frame: never from a live relay */
        }
      }
    });
    s.on("error", () => {});
    // The relay went away under us (it was killed, the box rebooted): the CLI is gone with it.
    s.on("close", () => {
      if (!this.released) this.finish(1, null);
    });
    for (const f of this.outbox.splice(0)) s.write(f + "\n");
    this.ackTimer = setInterval(() => {
      if (this.seq > this.acked) this.frame({ ack: (this.acked = this.seq) });
    }, 1000);
    this.ackTimer.unref?.();
  }

  private onFrame(f: Frame): void {
    if (typeof f.s === "number" && typeof f.l === "string") {
      if (f.s <= this.seq) return;
      this.seq = f.s;
      this.stdout.write(f.l + "\n");
      return;
    }
    if (typeof f.paused === "number") {
      const w = this.pauseWait;
      this.pauseWait = null;
      w?.(f.paused);
      return;
    }
    if (f.ended) return void this.emit("commandEnded", f.ended);
    if (Array.isArray(f.x)) this.finish(f.x[0], f.x[1]);
  }

  private frame(o: Record<string, unknown>): void {
    if (this.released) return;
    const line = JSON.stringify(o);
    if (this.sock && !this.sock.destroyed) this.sock.write(line + "\n");
    else this.outbox.push(line);
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.ended) return;
    this.ended = true;
    this.exitCode = code ?? (signal ? null : 0);
    this.signalCode = signal;
    if (this.ackTimer) clearInterval(this.ackTimer);
    this.stdout.end();
    this.sock?.end();
    this.emit("exit", code, signal);
  }

  kill(signal: NodeJS.Signals): boolean {
    // Let go of for the next server: the SDK's own cleanup (a query closed, this process exiting) must not end it.
    if (this.released || this.ended) return false;
    this.killed = true;
    this.frame({ kill: signal });
    return true;
  }

  /** Stop the relay sending; resolves with the last line it sent once everything before it has been read here. */
  pause(ms = 3000): Promise<number> {
    if (!this.sock || this.ended) return Promise.reject(new Error("the relay is not connected"));
    return new Promise<number>((resolve, reject) => {
      const t = setTimeout(() => {
        this.pauseWait = null;
        reject(new Error("the relay did not answer the pause"));
      }, ms);
      this.pauseWait = (n) => {
        clearTimeout(t);
        resolve(n);
      };
      this.frame({ pause: 1 });
    });
  }

  /** Send again (a hand-over that was called off). */
  resume(): void {
    this.frame({ resume: 1 });
  }

  /** Whether the SDK has taken everything handed to it so far. */
  drained(): boolean {
    return this.stdout.readableLength === 0;
  }

  /** Let go of the relay for good, leaving the CLI running: the last line read is acknowledged first. */
  async release(): Promise<number> {
    if (this.released) return this.seq;
    if (this.sock && !this.sock.destroyed && !this.ended) this.sock.write(JSON.stringify({ ack: this.seq }) + "\n");
    this.released = true;
    if (this.ackTimer) clearInterval(this.ackTimer);
    const s = this.sock;
    if (s && !s.destroyed) await new Promise<void>((r) => s.end(() => r()));
    return this.seq;
  }

  get detached(): boolean {
    return this.released;
  }
}
