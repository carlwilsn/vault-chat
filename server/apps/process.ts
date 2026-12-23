// The programs the box runs for apps (src/apps/model.ts, Program): vault-chat's own mockup, any dev server. Carl opens
// the app; this starts its program, gives it an address, shows it, and ends it when nothing shows it any more. He never
// meets a port or a job.
//
// What a program may do, and why. It is any command, so the sandbox is the whole protection (bubblewrap):
//   - its own empty network: it cannot reach the internet, vault-chat's server, or anything else on the box or tailnet.
//     The one way in is a socket file; this module joins it to a loopback port, which is what a window opens;
//   - it reads the system's programs, its app's folder and the folders its page names in `reads` (and the version Carl
//     picked); it writes only the app's `data` folder and its own /tmp. No environment, no home folder, no keys;
//   - memory: at most what its page asks (3 GB is the most), refused when the box has not that much to spare;
//   - Carl says yes once per command and set of folders, seen in full. Another command or folder: asked again.
import { spawn, type ChildProcess, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Program } from "../../src/apps/model";
import { findBwrap } from "../engine/sandbox-build";
import { treeMB } from "./host";

export type Version = { id: string; name: string; at: number; commit: string; subject: string };
export type RunState = {
  state: "ask" | "starting" | "up" | "ended"; port?: number; path?: string; /** Its address when that is a path of the page's own origin (else: its port). */ at?: string; log?: string; why?: string;
  /** What Carl is asked about. */
  command?: string; reads?: string[];
  version?: Version | null; versions?: Version[];
};
type Run = { child: ChildProcess; server: Server; port: number; up: boolean; log: string; asked: number; tree: string | null; key: string; dir: string; /** Live pages of it (their websockets). */ open: Set<Socket> };

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
/** Folders no app's program may be given: they hold keys, or everything. */
function refuse(p: string): string | null {
  const r = real(p), home = real(homedir());
  if (r === "/" || r === "/home" || r === home || r === dirname(home) || r === "/etc" || r === "/proc" || r === "/run") return `${p} is too much to give a program`;
  if (r.split("/").some((s) => /^\.(ssh|gnupg|aws|config|local|claude|netrc|password-store|mozilla|docker|kube)$/.test(s))) return `${p} may hold keys`;
  return existsSync(r) ? null : `${p} is not there`;
}

export class Programs {
  private runs = new Map<string, Run>();
  private ended = new Map<string, { why: string; log: string }>();
  private timer: NodeJS.Timeout;
  /** `shown`: whether a window shows this app now. `ports`: the loopback ports to hand out (0: any free one). */
  constructor(private o: { stateDir: string; ports?: number[]; /** Where whoever serves the window passes a port on: a path of its own origin ("/program/18944/"). */ under?: (port: number) => string; keepMs?: number; changed: () => void }) {
    this.timer = setInterval(() => { for (const [id, r] of this.runs) if (r.open.size) r.asked = Date.now(); else if (Date.now() - r.asked > (o.keepMs ?? 15_000)) this.stop(id); }, 2000);
    this.timer.unref();
    for (const x of o.ports ?? []) if (x) this.park(x);
  }
  /** A port of its own that no program has now still answers: what gives a port its address on Carl's other devices
   *  (server/devProxy.ts) looks at who listens, every 15 s, and a program is there sooner than that. */
  private parked = new Map<number, Server>();
  private park(port: number): void {
    if (this.shut || this.parked.has(port)) return;
    const s = createServer((c) => { c.on("error", () => {}); c.end("HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nNo program is running here now."); });
    s.on("error", () => this.parked.delete(port));
    s.listen(port, "127.0.0.1");
    s.unref();
    this.parked.set(port, s);
  }
  private shut = false;
  private oks(): Record<string, string> { try { return JSON.parse(readFileSync(join(this.o.stateDir, "programs.json"), "utf8")); } catch { return {}; } }
  private picks(): Record<string, string> { try { return JSON.parse(readFileSync(join(this.o.stateDir, "versions.json"), "utf8")); } catch { return {}; } }
  versions(repo: string): Version[] {
    let out = "";
    try { out = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8", timeout: 5000 }); } catch { return []; }
    const l = out.split("\n\n").map((b) => ({ dir: /^worktree (.+)$/m.exec(b)?.[1] ?? "", commit: /^HEAD (\w+)$/m.exec(b)?.[1] ?? "", branch: /^branch refs\/heads\/(.+)$/m.exec(b)?.[1] })).filter((w) => w.dir && w.branch && existsSync(w.dir));
    let about = "";
    try { about = l.length ? execFileSync("git", ["-C", repo, "log", "--no-walk=unsorted", "--format=%H%x09%ct%x09%s", ...new Set(l.map((w) => w.commit))], { encoding: "utf8", timeout: 5000 }) : ""; } catch { /* no dates */ }
    const by = new Map(about.split("\n").map((x) => x.split("\t")).map(([h, t, s]) => [h, { at: Number(t) * 1000, subject: s ?? "" }]));
    return l.map((w) => ({ id: w.dir, name: w.branch!.replace(/^agent\//, ""), commit: w.commit.slice(0, 8), at: by.get(w.commit)?.at ?? 0, subject: by.get(w.commit)?.subject ?? "" })).sort((a, b) => b.at - a.at);
  }
  /** Asked again and again by the window that shows it: starts it when it is not running, and keeps it. */
  open(id: string, appDir: string, p: Program, o: { yes?: boolean; version?: string; again?: boolean } = {}): RunState {
    const versions = p.versions ? this.versions(p.versions) : undefined;
    if (o.version && versions?.some((v) => v.id === o.version)) writeFileSync(join(this.o.stateDir, "versions.json"), JSON.stringify({ ...this.picks(), [id]: o.version }));
    const version = versions ? versions.find((v) => v.id === this.picks()[id]) ?? versions.find((v) => v.name === "main") ?? versions[0] ?? null : null;
    const tree = version?.id ?? null, reads = p.reads, key = createHash("sha1").update(JSON.stringify([p.command, reads, p.versions ?? "", p.memoryMB])).digest("hex");
    const more = { versions, version };
    const bad = [...reads, ...(tree ? [tree] : [])].map(refuse).find(Boolean);
    if (bad) return { state: "ended", why: bad, ...more };
    if (this.oks()[id] !== key) {
      if (!o.yes) return { state: "ask", command: p.command, reads: [...reads, ...(p.versions ? [`the versions of ${p.versions}`] : [])], ...more };
      writeFileSync(join(this.o.stateDir, "programs.json"), JSON.stringify({ ...this.oks(), [id]: key }));
    }
    let r = this.runs.get(id);
    if (r && (r.key !== key || r.tree !== tree)) (this.stop(id), (r = undefined));
    const over = this.ended.get(id);
    if (!r && over && !o.again && !o.version && !o.yes) return { state: "ended", ...over, ...more };
    if (!r) {
      this.ended.delete(id);
      try { r = this.start(id, appDir, p, tree, key); } catch (e) { const why = String((e as Error).message ?? e); this.ended.set(id, { why, log: "" }); return { state: "ended", why, ...more }; }
    }
    r.asked = Date.now();
    return { state: r.up ? "up" : "starting", port: r.port, path: p.path, ...(this.o.under ? { at: this.o.under(r.port) + p.path.replace(/^\//, "") } : {}), log: r.log.split("\n").filter(Boolean).at(-1)?.slice(0, 160), ...more };
  }
  private start(id: string, appDir: string, p: Program, tree: string | null, key: string): Run {
    const bw = findBwrap();
    if (!bw) throw new Error("the box has no sandbox (bubblewrap), so programs are not run");
    const free = Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) / 1024;
    if (free < p.memoryMB + 700) throw new Error(`the box has ${Math.round(free)} MB to spare and this may take ${p.memoryMB}; try again when less is running`);
    const dir = join(this.o.stateDir, `run-${createHash("sha1").update(id).digest("hex").slice(0, 8)}`), data = join(appDir, "data"), relay = resolve(import.meta.dirname, "relay.mjs"), sock = join(dir, "s");
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }); mkdirSync(data, { recursive: true });
    const ports = this.o.ports ?? [0, 0], port = ports.find((x) => !x || ![...this.runs.values()].some((r) => r.port === x));
    if (port === undefined || this.runs.size >= ports.length) throw new Error("as many programs as the box allows are running; close one first");
    // A tree's node_modules may be a link into another checkout: the folder it points to is read too.
    const mods = tree ? real(join(tree, "node_modules")) : null;
    const ro = [...["/nix", "/usr", "/bin", "/lib", "/lib64", "/run/current-system/sw"].filter(existsSync), ...p.reads.map(real), ...(tree ? [real(tree)] : []), ...(mods && existsSync(mods) ? [mods] : [])];
    const args = [`--data=${p.memoryMB * 1048576}`, "--core=0", bw, "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
      ...ro.flatMap((d) => ["--ro-bind", d, d]), "--ro-bind", appDir, appDir, "--bind", data, data, "--bind", dir, "/run/app", "--ro-bind", relay, "/run/relay.mjs",
      ...Object.entries({ PORT: "8000", BASE: this.o.under?.(port) ?? "/", DATA: data, APP: appDir, HOME: "/tmp", TMPDIR: "/tmp", TREE: tree ?? "", PATH: `${dirname(process.execPath)}:/run/current-system/sw/bin:/usr/bin:/bin`, NODE_OPTIONS: `--max-old-space-size=${Math.floor(p.memoryMB * 0.6)}` }).flatMap(([k, v]) => ["--setenv", k, v]),
      "--chdir", appDir, "--", process.execPath, "/run/relay.mjs", "/run/app/s", "8000", p.command];
    const child = spawn("prlimit", args, { stdio: ["ignore", "pipe", "pipe"] });
    const server = createServer({ allowHalfOpen: true }, (a) => {
      const b = connect({ path: sock, allowHalfOpen: true });
      a.pipe(b); b.pipe(a);
      // A live page of it stands open somewhere (its socket does): shown, also in a window of its own.
      a.once("data", (d) => { if (/^upgrade: *websocket/im.test(d.toString("latin1"))) (r.open.add(a), a.once("end", () => a.destroy()), a.once("close", () => r.open.delete(a))); });
      for (const [x, y] of [[a, b], [b, a]] as const) (x.on("error", () => y.destroy()), x.on("close", () => y.destroy()));
    });
    const r: Run = { child, server, port, up: false, log: "", asked: Date.now(), tree, key, dir, open: new Set() };
    server.on("error", (e) => (this.ended.set(id, { why: e.message, log: r.log }), this.stop(id)));
    this.parked.get(port)?.close();
    this.parked.delete(port);
    server.listen(port, "127.0.0.1", () => { r.port = (server.address() as { port: number }).port; });
    for (const s of [child.stdout!, child.stderr!]) s.on("data", (d) => (r.log = (r.log + d).slice(-6000)));
    child.on("error", (e) => (r.log += e.message));
    child.on("close", (code) => { if (this.runs.get(id) !== r) return; this.ended.set(id, { why: `it ended by itself (${code})`, log: r.log.slice(-1500) }); this.stop(id); });
    this.runs.set(id, r);
    // Up: it answers a request for its page.
    const t = setInterval(() => {
      if (this.runs.get(id) !== r || r.up) return clearInterval(t);
      const c = connect(sock); let got = "";
      c.on("error", () => {}); c.setTimeout(20_000, () => c.destroy());
      c.on("connect", () => c.write(`GET ${(this.o.under?.(port) ?? "/") + p.path.replace(/^\//, "")} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
      c.on("data", (d) => { got += d; if (!r.up && /^HTTP\/1\.[01] [23]/.test(got)) (r.up = true), c.destroy(), this.o.changed(); });
    }, 300);
    this.o.changed();
    return r;
  }
  /** `why`: ended by hand, so a window that still shows it says so and does not start it again by itself. */
  stop(id: string, why?: string): void {
    const r = this.runs.get(id);
    if (!r) return;
    if (why) this.ended.set(id, { why, log: "" });
    this.runs.delete(id);
    r.child.kill("SIGKILL"); // (--die-with-parent takes the rest)
    for (const c of r.open) c.destroy();
    r.server.close(() => r.port && this.o.ports?.includes(r.port) && this.park(r.port));
    rmSync(r.dir, { recursive: true, force: true });
    this.o.changed();
  }
  running(id: string): { pid: number; mb: number } | null { const r = this.runs.get(id); return r?.child.pid ? { pid: r.child.pid, mb: treeMB(r.child.pid) } : null; }
  close(): void { this.shut = true; clearInterval(this.timer); for (const s of this.parked.values()) s.close(); for (const id of [...this.runs.keys()]) this.stop(id); }
}
