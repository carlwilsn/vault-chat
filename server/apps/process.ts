// The programs the box runs for apps (src/apps/model.ts, Program): vault-chat's own mockup, any dev server. Carl opens
// the app; this starts its program, gives it an address, shows it, and ends it when nothing shows it any more. He never
// meets a port or a job.
//
// What a program may do, and why. It is any command, so the sandbox is the whole protection (bubblewrap):
//   - its own empty network: it cannot reach the internet, vault-chat's server, or anything else on the box or tailnet.
//     The one way in is a socket file; this module joins it to a loopback port, which is what a window opens;
//   - it reads the system's programs, its app's folder and the folders its page names in `reads` (and the version Carl
//     picked); it writes only the app's `data` folder, its cache (here on the box, never in the vault) and its own /tmp. No environment, no home folder, no keys: .env
//     files and private keys in those folders are blanked, a folder that holds everything or a vault's parent is refused;
//   - memory: at most what its page asks (3 GB is the most) per process and together, refused when the box has not that
//     much to spare; 512 processes, files of 1 GB, a /tmp of 256 MB, and a lower share of the processor than the server;
// Nothing is asked: opening the app runs it, inside these limits.
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { writeAtomic } from "../atomic";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Program } from "../../src/apps/model";
import { appsBwrap } from "../engine/sandbox-build";
import { treeMB } from "./host";

export type Version = { id: string; name: string; at: number; commit: string; subject: string };
export type RunState = {
  state: "starting" | "up" | "ended"; port?: number; path?: string; /** Its address on Carl's devices, when it has one (else: its port, on this machine). */ at?: string; log?: string; why?: string;
  version?: Version | null; versions?: Version[];
};
type Run = { child: ChildProcess; server: Server; port: number; up: boolean; at: string | null; log: string; asked: number; tree: string | null; key: string; dir: string; memoryMB: number; /** Live pages of it (their websockets). */ open: Set<Socket> };
export type ProgramsOptions = {
  stateDir: string;
  keepMs?: number;
  changed: () => void;
  /** How long git may take over a repository's versions. */
  gitMs?: number;
  /** As many as may run at once. */
  max?: number;
  /** Folders no program may be given, nor any folder around them (the box's state, the vaults). */
  protect?: () => string[];
  /** Give a port its address on Carl's devices (server/devProxy.ts), and take it back. */
  expose?: (port: number, id: string) => Promise<{ origin: string } | { error: string }>;
  unexpose?: (port: number) => void;
};

/** Inside the sandbox: starts the program and hands connections made to a socket file on to it. The program's own network
 *  has nothing else in it, so this file is the only way in, and there is none out. (Text: the server is one file.) */
const RELAY = String.raw`import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
const [sock, port, command] = process.argv.slice(2);
const p = spawn("/bin/sh", ["-c", command], { stdio: ["ignore", "inherit", "inherit"] });
p.on("exit", (c, s) => process.exit(c ?? (s ? 1 : 0)));
createServer({ allowHalfOpen: true }, (a) => {
  const b = connect({ port: Number(port), host: "127.0.0.1", allowHalfOpen: true });
  a.pipe(b); b.pipe(a);
  for (const [x, y] of [[a, b], [b, a]]) x.on("error", () => y.destroy()), x.on("close", () => y.destroy());
}).listen(sock);
`;

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
const holds = (dir: string, p: string) => p === dir || p.startsWith(dir === "/" ? "/" : dir + "/");
/** Folders no app's program may be given: they hold keys, or everything. `protect`: these may be given only from inside. */
export function refuse(p: string, protect: string[] = []): string | null {
  const r = real(p), home = real(homedir());
  if (!p.startsWith("/")) return `${p} is not a full path`;
  if (["/", "/etc", "/proc", "/run", "/var", "/root", "/sys", "/dev"].includes(r) || holds(r, home) || /^\/(etc|proc|root|sys|dev)\//.test(r) || protect.some((x) => holds(r, dirname(real(x))))) return `${p} is too much to give a program`;
  if (r.split("/").some((s) => /^\.(ssh|gnupg|aws|config|local|claude|netrc|password-store|mozilla|docker|kube|secrets)$|^secrets$/.test(s))) return `${p} may hold keys`;
  return existsSync(r) ? null : `${p} is not there`;
}
const KEY = /^\.env(\..*)?$|^\.npmrc$|^\.netrc$|^\.git-credentials$|^id_(rsa|ed25519|ecdsa|dsa)$|\.(pem|p12|pfx|key|keystore)$/i;
/** The files in a folder that look like keys, three folders deep (blanked in the sandbox). */
export function keyFiles(dir: string, depth = 3, out: string[] = []): string[] {
  let l: import("node:fs").Dirent[] = [];
  try { l = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of l.slice(0, 2000)) {
    const p = join(dir, e.name);
    if (KEY.test(e.name) && !e.isDirectory()) out.push(p);
    else if (e.isDirectory() && depth > 1 && !/^(node_modules|\.git|target|dist)$/.test(e.name)) keyFiles(p, depth - 1, out);
  }
  return out;
}
/** The programs installed for the user on NixOS (python, uv, …): links into /nix, no settings. None where the user has no record (a bare sandbox). */
const MINE = (() => { try { return [`/etc/profiles/per-user/${userInfo().username}/bin`]; } catch { return []; } })();
const SYSTEM = () => ["/nix", "/usr", "/bin", "/lib", "/lib64", "/run/current-system/sw", ...MINE].filter(existsSync);
/** For the tools that start a sandbox (prlimit, nice): a service's own PATH may name neither. Nothing else of the server's is passed on. */
export const TOOLS = { PATH: `${process.env.PATH ?? ""}:/run/current-system/sw/bin:/usr/bin:/bin` };
const PATH = [dirname(process.execPath), "/run/current-system/sw/bin", ...MINE, "/usr/bin", "/bin"].join(":");

export class Programs {
  private runs = new Map<string, Run>();
  private ended = new Map<string, { why: string; log: string; /** What ran: a changed page starts anew. */ key: string }>();
  private timer: NodeJS.Timeout;
  constructor(private o: ProgramsOptions) {
    // (what an earlier build kept as Carl's yes names the same apps)
    try { renameSync(join(o.stateDir, "programs.json"), join(o.stateDir, "caches.json")); } catch { /* none */ }
    this.timer = setInterval(() => {
      for (const [id, r] of [...this.runs]) {
        if (r.open.size) r.asked = Date.now();
        else if (Date.now() - r.asked > (o.keepMs ?? 15_000)) { this.stop(id); continue; }
        // (the kernel's cap is per process; this is all of them together)
        const mb = treeMB(r.child.pid ?? null);
        if (mb > r.memoryMB) this.stop(id, `it went over its memory limit (${r.memoryMB} MB)`);
      }
    }, 2000);
    this.timer.unref();
  }
  private kept(f: string): Record<string, string> { try { return JSON.parse(readFileSync(join(this.o.stateDir, f), "utf8")); } catch { return {}; } }
  private keep(f: string, id: string, v: string | null): void { const all = this.kept(f); if (v === null) delete all[id]; else all[id] = v; writeAtomic(join(this.o.stateDir, f), JSON.stringify(all)); }
  /** What a program keeps between runs and could make again: outside the vault, so no commit and no sync ever has it. */
  private cache(id: string): string { return join(this.o.stateDir, `cache-${createHash("sha1").update(id).digest("hex").slice(0, 8)}`); }
  /** The apps with something kept here: a cache, a version picked. */
  known(): string[] { return [...new Set(["caches.json", "versions.json"].flatMap((f) => Object.keys(this.kept(f))))]; }
  /** An app is gone, or no program any more: what was kept for it goes. */
  forget(id: string): void { this.stop(id); this.ended.delete(id); rmSync(this.cache(id), { recursive: true, force: true }); for (const f of ["caches.json", "versions.json"]) if (id in this.kept(f)) this.keep(f, id, null); }

  private lists = new Map<string, { at: number; busy: boolean; l: Version[] | null; why?: string }>();
  /** A repository's worktrees; null: not looked yet (it is looked at now); `why`: they could not be read (a list read
   *  before stays, and it is tried again). Git runs in a sandbox with that folder alone, read
   *  only: a repository's own settings can name commands. */
  versions(repo: string): { l: Version[] | null; why?: string } {
    const k = this.lists.get(repo) ?? { at: 0, busy: false, l: null };
    this.lists.set(repo, k);
    if (!k.busy && Date.now() - k.at > (k.why ? 5_000 : 20_000)) {
      k.busy = true;
      void this.look(repo).then((l) => ((k.l = l), (k.why = undefined)), (e) => (k.why = String((e as Error).message ?? e))).then(() => ((k.at = Date.now()), (k.busy = false), this.o.changed()));
    }
    return k;
  }
  private git(repo: string, args: string[]): Promise<string> {
    const bw = appsBwrap(), r = real(repo), ms = this.o.gitMs ?? 20_000;
    if (!bw) return Promise.reject(new Error("the box has no sandbox (bubblewrap) to run git in"));
    return new Promise((ok, no) => execFile(bw, ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--proc", "/proc", "--dev", "/dev", ...SYSTEM().flatMap((d) => ["--ro-bind", d, d]), "--ro-bind", r, r, "--setenv", "PATH", PATH, "--setenv", "HOME", "/", "--", "git", "-c", "safe.directory=*", "-c", "core.fsmonitor=false", "-C", r, ...args], { encoding: "utf8", timeout: ms, killSignal: "SIGKILL", maxBuffer: 16e6 }, (e, out, err) => (e ? no(new Error(e.killed && !e.code ? `git took longer than ${ms / 1000} s` : `git failed: ${(/^(?:fatal|error|bwrap): .+/m.exec(err)?.[0] ?? err.trim().split("\n").at(-1))?.slice(0, 200) || e.message.split("\n")[0]!.slice(0, 200)}`)) : ok(out))));
  }
  private async look(repo: string): Promise<Version[]> {
    const r = real(repo), out = await this.git(repo, ["worktree", "list", "--porcelain"]);
    // (a folder is one of its versions only when that folder says so too)
    const own = (d: string) => { try { return real(d) === r || real(/^gitdir: (.+)$/m.exec(readFileSync(join(d, ".git"), "utf8"))![1]!.trim()).startsWith(`${r}/.git/worktrees/`); } catch { return false; } };
    const l = out.split("\n\n").map((b) => ({ dir: /^worktree (.+)$/m.exec(b)?.[1] ?? "", commit: /^HEAD (\w+)$/m.exec(b)?.[1] ?? "", branch: /^branch refs\/heads\/(.+)$/m.exec(b)?.[1] })).filter((w) => w.dir && w.branch && existsSync(w.dir) && own(w.dir));
    const about = l.length ? await this.git(repo, ["log", "--no-walk=unsorted", "--format=%H%x09%ct%x09%s", ...new Set(l.map((w) => w.commit))]).catch((e) => (console.error(`[apps] ${repo}: when its versions were made is not known: ${(e as Error).message}`), "")) : ""; // (they run without it)
    const by = new Map(about.split("\n").map((x) => x.split("\t")).map(([h, t, s]) => [h, { at: Number(t) * 1000, subject: s ?? "" }]));
    return l.map((w) => ({ id: w.dir, name: w.branch!.replace(/^agent\//, ""), commit: w.commit.slice(0, 8), at: by.get(w.commit)?.at ?? 0, subject: by.get(w.commit)?.subject ?? "" })).sort((a, b) => b.at - a.at);
  }

  /** Asked again and again by the window that shows it: starts it when it is not running, and keeps it. */
  open(id: string, appDir: string, p: Program, o: { version?: string; again?: boolean } = {}): RunState {
    const reads = p.reads, key = createHash("sha1").update(JSON.stringify([p.command, reads, p.versions ?? "", p.memoryMB])).digest("hex"), protect = [this.o.stateDir, ...(this.o.protect?.() ?? [])];
    const bad = [...reads, ...(p.versions ? [p.versions] : [])].map((x) => refuse(x, protect)).find(Boolean);
    if (bad) return { state: "ended", why: bad };
    const seen = p.versions ? this.versions(p.versions) : undefined, versions = seen?.l ?? undefined;
    if (seen && !versions) return seen.why ? { state: "ended", why: `the versions in ${p.versions} could not be read: ${seen.why}` } : { state: "starting" };
    if (o.version) { if (!versions?.some((v) => v.id === o.version)) throw new Error("there is no such version"); this.keep("versions.json", id, o.version); }
    const pick = this.kept("versions.json")[id], first = p.version?.replace(/^agent\//, ""), version = versions ? versions.find((v) => v.id === pick) ?? versions.find((v) => v.name === first) ?? versions.find((v) => v.name === "main") ?? versions[0] ?? null : null;
    const more = { versions, version }, tree = version?.id ?? null, off = tree ? refuse(tree, protect) : p.versions ? `${p.versions} has no versions` : null;
    if (off) return { state: "ended", why: off, ...more };
    let r = this.runs.get(id);
    if (r && (r.key !== key || r.tree !== tree)) (this.stop(id), (r = undefined));
    const over = this.ended.get(id);
    if (!r && over?.key === key && !o.again && !o.version) return { state: "ended", why: over.why, log: over.log, ...more };
    if (!r) {
      this.ended.delete(id);
      try { r = this.start(id, appDir, p, tree, key); } catch (e) { const why = String((e as Error).message ?? e); this.ended.set(id, { why, log: "", key }); return { state: "ended", why, ...more }; }
    }
    r.asked = Date.now();
    const up = r.up && (!this.o.expose || r.at !== null);
    return { state: up ? "up" : "starting", port: r.port, path: p.path, ...(up && r.at ? { at: r.at + p.path } : {}), log: r.log.split("\n").filter(Boolean).at(-1)?.slice(0, 160), ...more };
  }
  private start(id: string, appDir: string, p: Program, tree: string | null, key: string): Run {
    const bw = appsBwrap();
    if (!bw) throw new Error("the box has no sandbox (bubblewrap), so programs are not run");
    if (this.runs.size >= (this.o.max ?? 2)) throw new Error("as many programs as the box allows are running; close one first");
    const free = Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) / 1024;
    if (free < p.memoryMB + 700) throw new Error(`the box has ${Math.round(free)} MB to spare and this may take ${p.memoryMB}; try again when less is running`);
    const dir = join(this.o.stateDir, `run-${createHash("sha1").update(id).digest("hex").slice(0, 8)}`), data = join(appDir, "data"), sock = join(dir, "s"), relay = join(dir, "relay.mjs");
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (lstatSync(data, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("its data folder is a link to somewhere else");
    mkdirSync(data, { recursive: true });
    const cache = this.cache(id); mkdirSync(cache, { recursive: true, mode: 0o700 }); if (!this.kept("caches.json")[id]) this.keep("caches.json", id, "1");
    writeFileSync(relay, RELAY);
    // A tree's node_modules may be a link into another checkout: the folder it points to is read too.
    const mods = tree ? real(join(tree, "node_modules")) : null, given = [...p.reads.map(real), ...(tree ? [real(tree)] : [])];
    const ro = [...SYSTEM(), ...given, ...(mods && existsSync(mods) && /\/node_modules$/.test(mods) ? [mods] : [])];
    const blank = [...new Set(given.flatMap((d) => keyFiles(d)))].filter((f) => !lstatSync(f).isSymbolicLink());
    const args = [`--data=${p.memoryMB * 1048576}`, "--core=0", `--fsize=${1024 ** 3}`, "nice", "-n", "10", bw, "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--proc", "/proc", "--dev", "/dev", "--size", String(256 * 1048576), "--tmpfs", "/tmp",
      ...ro.flatMap((d) => ["--ro-bind", d, d]), ...blank.flatMap((f) => ["--ro-bind", "/dev/null", f]), "--ro-bind", appDir, appDir, "--bind", data, data, "--bind", cache, "/run/cache", "--bind", dir, "/run/app", "--ro-bind", relay, "/run/relay.mjs",
      ...Object.entries({ PORT: "8000", BASE: "/", DATA: data, CACHE: "/run/cache", APP: appDir, HOME: "/tmp", TMPDIR: "/tmp", TREE: tree ?? "", PATH, NODE_OPTIONS: `--max-old-space-size=${Math.floor(p.memoryMB * 0.6)}` }).flatMap(([k, v]) => ["--setenv", k, v]),
      "--chdir", appDir, "--", "prlimit", "--nproc=512", process.execPath, "/run/relay.mjs", "/run/app/s", "8000", p.command];
    const child = spawn("prlimit", args, { env: TOOLS, stdio: ["ignore", "pipe", "pipe"] });
    const server = createServer({ allowHalfOpen: true }, (a) => {
      const b = connect({ path: sock, allowHalfOpen: true });
      a.pipe(b); b.pipe(a);
      // A live page of it stands open somewhere (its socket does): shown, also in a window of its own.
      a.once("data", (d) => { if (/^upgrade: *websocket/im.test(d.toString("latin1"))) (r.open.add(a), a.once("end", () => a.destroy()), a.once("close", () => r.open.delete(a))); });
      for (const [x, y] of [[a, b], [b, a]] as const) (x.on("error", () => y.destroy()), x.on("close", () => y.destroy()));
    });
    const r: Run = { child, server, port: 0, up: false, at: null, log: "", asked: Date.now(), tree, key, dir, memoryMB: p.memoryMB, open: new Set() };
    server.on("error", (e) => this.stop(id, e.message));
    server.listen(0, "127.0.0.1", () => { r.port = (server.address() as { port: number }).port; });
    for (const s of [child.stdout!, child.stderr!]) s.on("data", (d) => (r.log = (r.log + d).slice(-6000)));
    child.on("error", (e) => (r.log += e.message));
    child.on("close", (code) => { if (this.runs.get(id) !== r) return; this.stop(id); this.ended.set(id, { why: `it ended by itself (${code})`, log: r.log.slice(-1500), key }); });
    this.runs.set(id, r);
    // Up: it answers a request for its page; then it gets its address on his devices.
    const up = () => {
      r.up = true;
      if (!this.o.expose) return this.o.changed();
      void this.o.expose(r.port, id).catch((e) => ({ error: String((e as Error).message ?? e) })).then((x) => {
        if (this.runs.get(id) !== r) return this.o.unexpose?.(r.port);
        if ("error" in x) return this.stop(id, `it runs, but your devices cannot reach it: ${x.error}`);
        r.at = x.origin;
        this.o.changed();
      });
    };
    const t = setInterval(() => {
      if (this.runs.get(id) !== r || r.up) return clearInterval(t);
      const c = connect(sock); let got = "";
      c.on("error", () => {}); c.setTimeout(20_000, () => c.destroy());
      c.on("connect", () => c.write(`GET ${p.path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
      c.on("data", (d) => { got += d; if (!r.up && this.runs.get(id) === r && /^HTTP\/1\.[01] [23]/.test(got)) up(), c.destroy(); });
    }, 300);
    this.o.changed();
    return r;
  }
  /** `why`: ended by hand, so a window that still shows it says so and does not start it again by itself. */
  stop(id: string, why?: string): void {
    const r = this.runs.get(id);
    if (!r) return;
    if (why) this.ended.set(id, { why, log: r.log.slice(-1500), key: r.key });
    this.runs.delete(id);
    r.child.kill("SIGKILL"); // (--die-with-parent takes the rest)
    for (const c of r.open) c.destroy();
    r.server.close();
    if (r.up && r.port) this.o.unexpose?.(r.port);
    rmSync(r.dir, { recursive: true, force: true });
    this.o.changed();
  }
  running(id: string): { pid: number; mb: number } | null { const r = this.runs.get(id); return r?.child.pid ? { pid: r.child.pid, mb: treeMB(r.child.pid) } : null; }
  close(): void { clearInterval(this.timer); for (const id of [...this.runs.keys()]) this.stop(id); }
}
