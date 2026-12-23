// The apps' host (src/apps/model.ts says what an app is). One per vault, on the box. It
//   - finds the apps in the vault and says what each keeps and does (list, describe);
//   - runs their actions, whoever asks: Carl's click in a page, the agent, another app, the clock. An action is a
//     function over the state, run in a sandbox on the file as it is now; when the file changed while it ran (the
//     agent wrote it, another action) it runs again on the new file, so nobody's change is written over;
//   - keeps what was done, by whom, and undoes one of them without the others (a three-way merge);
//   - runs the background parts Carl switched on, inside their caps, and tells the ones that follow another app.
//
// The caps (LIMITS; per app in the Apps list): memory (the kernel's: prlimit), time per action, actions an hour, AI
// asks a day (none until Carl gives some). An app reaches: its own data file, the files its page declares, the apps it
// names in `uses` once Carl allowed each. No network, no other file, no environment.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, extname, join, resolve } from "node:path";
import { APPS_DIR, KERNEL, actionsOf, appName, appOf, everyMs, goodName, kindOf, mayHold, pageOf, type ActionInfo, type AppManifest, type StateKind } from "../../src/apps/model";
import { merge3 } from "../../src/merge3";
import { mergeJson } from "../../src/apps/mergeJson";
import { Programs, type RunState } from "./process";
import { findBwrap } from "../engine/sandbox-build";
import { within } from "../livenote/within";

export const LIMITS = {
  /** Memory one app's actions may take, MB: [default, most]. */
  memoryMB: [128, 512] as const,
  /** One action, start to end, ms. */
  actionMs: 5_000,
  /** Actions an hour by one app's background part and the apps it calls: [default, most]. */
  perHour: [240, 2_000] as const,
  /** Calls one after another from app to app. */
  depth: 4,
  /** App processes alive at once; one rests (ends) after `restMs` without work. */
  processes: 6,
  restMs: 20_000,
  stateBytes: 8 * 1024 * 1024,
  pageBytes: 24 * 1024 * 1024,
};

export type Who = string; // "carl", "agent", "clock", "app:<name>"
export type Switches = { on?: boolean; memoryMB?: number; perHour?: number; asksPerDay?: number; uses?: Record<string, boolean>; };
export type AppRow = {
  id: string; name: string; about: string; icon?: string; height?: number; file: string | null; opens: string[];
  uses: { name: string; allowed: boolean; /** Carl has not said yes or no yet. */ asks?: boolean }[];
  background: { clock: { every: string; do: string }[]; follow: { app: string; do: string }[] };
  on: boolean; open: number; process: number | null; memoryMB: number; memoryCap: number; perHour: number; ranHour: number; asksPerDay: number;
  last: { at: number; who: Who; action: string; ok: boolean; said?: string } | null;
  next: number | null; error?: string; kind?: string;
  /** What its own `glance` says of its state now (only where the list is shown: it is run for that). */
  glance?: string;
};
export type State = { v: number; text: string | null; kind: StateKind; missing: boolean };
/** Something the box knows, as an app's state: read it, hear it change. Never written by an app. */
export type Source = { about: string; read: () => unknown; watch: (fn: () => void) => () => void; actions?: Record<string, { about: string; args: Record<string, string>; run: (a: any, who: Who) => unknown }> };
export type Sub = { app: string; file?: string | null; after: number; error?: string; page?: string; draft?: number; /** Not shown: another app on screen reads it. */ peek?: boolean };
/** `page`: the page's version now, when it is not the one the window has. */
export type Change = { app: string; file: string | null; state?: State; error?: string; page?: string; /** Its page as far as it is written (the agent is at it). */ draft?: string; /** app "box:open": show this. */ open?: { app?: string; file?: string } };
export type Act = { at: number; who: Who; action: string; args: string; ok: boolean; said?: string; id: number; changed: boolean };

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 12);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const msg = (e: unknown) => String((e as Error)?.message ?? e);
const norm = (p: string) => p.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");

type Loaded = { id: string; stamp: string; m: AppManifest | null; error?: string; code?: string; size: number };

/** An app's process: its actions loaded, one run at a time asked over a pipe. */
class Worker {
  private p: ChildProcess;
  private seq = 0;
  private waits = new Map<number, { ok: (v: any) => void; no: (e: Error) => void; ask: Ask; timer: NodeJS.Timeout }>();
  private err = "";
  private rest: NodeJS.Timeout | null = null;
  ready: Promise<ActionInfo[]>;
  busy = 0;
  gone = false;
  used = Date.now();
  constructor(name: string, code: string, readonly memoryMB: number, private onEnd: () => void) {
    const bw = findBwrap();
    if (!bw) throw new Error("The box has no sandbox (bubblewrap), so apps' actions are not run.");
    const here = resolve(import.meta.dirname, "worker.mjs");
    const ro = ["/nix", "/usr", "/lib", "/lib64"].filter((d) => existsSync(d));
    // prlimit --data: the kernel refuses memory past the cap (heap, buffers, all of it), whatever the script does.
    const args = [`--data=${memoryMB * 1048576}`, "--core=0", bw, "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--proc", "/proc", "--dev", "/dev", ...ro.flatMap((d) => ["--ro-bind", d, d]), "--ro-bind", here, "/app/worker.mjs", "--chdir", "/", "--",
      process.execPath, `--max-old-space-size=${Math.max(24, Math.floor(memoryMB * 0.6))}`, "--max-semi-space-size=4", "/app/worker.mjs"];
    this.p = spawn("prlimit", args, { stdio: ["pipe", "pipe", "pipe"] });
    this.p.stderr!.on("data", (d) => (this.err = (this.err + d).slice(-2000)));
    this.p.stdin!.on("error", () => {});
    let buf = "";
    this.p.stdout!.setEncoding("utf8").on("data", (d: string) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) this.heard(JSON.parse(buf.slice(0, i)));
    });
    this.p.on("error", (e) => this.end(e.message));
    this.p.on("close", (code, sig) => this.end(/out of memory|allocation failed/i.test(this.err) || code === 134 || code === 133 || sig === "SIGABRT" || sig === "SIGTRAP" ? `it went over its memory limit (${memoryMB} MB)` : `it stopped (${sig ?? code})`));
    this.ready = this.send({ op: "load", name, code, kernel: KERNEL }, { use: async () => null }).then((r) => r.actions as ActionInfo[]);
    this.ready.catch(() => {});
  }
  get pid(): number | null { return this.p.pid ?? null; }
  private end(why: string): void {
    if (this.gone) return;
    this.gone = true;
    if (this.rest) clearTimeout(this.rest);
    for (const w of this.waits.values()) (clearTimeout(w.timer), w.no(new Error(why)));
    this.waits.clear();
    this.onEnd();
  }
  stop(why = "it was stopped"): void {
    this.end(why);
    this.p.kill("SIGKILL");
  }
  private heard(m: any): void {
    const w = this.waits.get(m.id);
    if (!w) return;
    if (m.call) {
      const answer = (o: object) => !this.gone && this.p.stdin!.write(JSON.stringify({ op: "answer", call: m.call, ...o }) + "\n");
      return void w.ask.use(m.app, m.action, m.args ?? {}, !!m.change).then((value) => answer({ ok: true, value: value ?? null }), (e) => answer({ ok: false, error: msg(e) }));
    }
    this.waits.delete(m.id);
    clearTimeout(w.timer);
    m.ok ? w.ok(m) : w.no(new Error(m.error));
  }
  private send(m: object, ask: Ask): Promise<any> {
    if (this.gone) return Promise.reject(new Error("it was stopped"));
    const id = ++this.seq;
    this.busy++;
    this.used = Date.now();
    if (this.rest) clearTimeout(this.rest);
    return new Promise<any>((ok, no) => {
      const timer = setTimeout(() => this.stop(`it took longer than ${LIMITS.actionMs / 1000} s, so it was stopped`), LIMITS.actionMs);
      this.waits.set(id, { ok, no, ask, timer });
      this.p.stdin!.write(JSON.stringify({ id, ...m }) + "\n");
    }).finally(() => {
      this.busy--;
      if (!this.busy && !this.gone) (this.rest = setTimeout(() => this.stop("it rested"), LIMITS.restMs)).unref();
    });
  }
  async run(name: string, args: unknown, kind: StateKind | null, text: string | null, ctx: object, ask: Ask): Promise<{ text?: string; from?: string; result: unknown }> {
    await this.ready;
    return this.send({ op: "run", name, args, kind, text, ctx }, ask);
  }
}
type Ask = { use: (app: string, action: string, args: any, change: boolean) => Promise<unknown> };

export type HostOptions = {
  vault: string;
  /** Where the switches and the record of what was done are kept (the box's state, not the vault). */
  stateDir: string;
  /** Files an action wrote, for whoever shows them. */
  wrote?: (rel: string[]) => void;
  sources?: Record<string, Source>;
  /** The loopback ports for apps' programs (server/apps/process.ts), as many as may run at once; absent: any two. */
  ports?: number[];
  /** Programs reached under a path of the window's own origin (Programs, `under`). */
  under?: (port: number) => string;
  /** Put a question of Carl's, asked from inside an app (app "": from the menu, for a new one), to the agent: what it says when it is done. */
  ask?: (q: { app: string; file: string | null; text: string; ui: string; state: string }) => Promise<string>;
  now?: () => number;
  /** Carl's time zone until a page of his says it. */
  tz?: string;
  log?: (s: string) => void;
};

export class AppHost {
  private loaded = new Map<string, Loaded>();
  private workers = new Map<string, Worker>();
  private states = new Map<string, { v: number; text: string | null; stamp: string }>();
  private queues = new Map<string, Promise<unknown>>();
  private journal = new Map<string, { acts: Act[]; undo: Map<number, { before: string; after: string; had: boolean }> }>();
  private switches: Record<string, Switches> = {};
  private due = new Map<string, number>();
  private ran = new Map<string, number[]>();
  private waiters = new Set<() => void>();
  /** Per window: the apps it shows, and when it last asked (a window that stopped asking is closed). */
  private opened = new Map<string, { at: number; subs: string[]; files: (string | null)[]; peeks: string[]; list: boolean }>();
  private seq = 0;
  private timer: NodeJS.Timeout | null = null;
  tz: string;
  readonly now: () => number;
  constructor(readonly o: HostOptions) {
    this.now = o.now ?? Date.now;
    this.tz = o.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    mkdirSync(join(o.stateDir, "acts"), { recursive: true });
    try { this.switches = JSON.parse(readFileSync(join(o.stateDir, "switches.json"), "utf8")); } catch { /* none yet */ }
    this.programs = new Programs({ stateDir: o.stateDir, ports: o.ports ?? [0, 0], under: o.under, changed: () => this.listChanged() });
    this.sources = { ...o.sources, "box:apps": this.own() };
  }
  readonly sources: Record<string, Source>;
  readonly programs: Programs;
  /** A window shows an app that is a program: start it, or say how it stands. */
  run(word: string, o: { yes?: boolean; version?: string; again?: boolean }): RunState {
    const l = this.find(word);
    if (!l.m!.process) throw new Error(`${l.m!.name} is not a program`);
    return this.programs.open(l.id, this.full(dirname(l.id)), l.m!.process, o);
  }
  private dirty = new Set<string>();
  /** A source is watched only while something shows it or follows it: otherwise it costs nothing. */
  private watched = new Map<string, () => void>();
  private watchSources(want: Set<string>): void {
    for (const [n, off] of this.watched) if (!want.has(n)) (off(), this.watched.delete(n));
    for (const n of want) if (!this.watched.has(n) && this.sources[n]) (this.dirty.add(n), this.watched.set(n, this.sources[n]!.watch(() => { this.dirty.add(n); this.wake(); if (n !== "box:apps") this.followers(n); })));
  }
  private listeners = new Set<() => void>();
  onList(fn: () => void): () => void { this.listeners.add(fn); return () => void this.listeners.delete(fn); }
  private listChanged = () => { for (const f of this.listeners) f(); };
  /** The apps themselves, as a state an app can show (Apps.html): what each is, whether it runs, Carl's switches. */
  private own(): Source {
    const text = "text: its name";
    return {
      about: "every app in this vault: what it is, what it keeps, whether its background part is on, what it did last, a glance at it",
      read: () => { if (this.hub()) void this.look(); return { apps: this.list().map((a) => { const g = this.glances.get(a.id); return g?.text ? { ...a, glance: g.text } : a; }) }; },
      watch: (fn) => {
        // Bursts count once; while someone looks, the memory numbers are taken again every 3 s.
        let t: NodeJS.Timeout | null = null;
        const soon = () => { t ??= setTimeout(() => ((t = null), fn()), 150); t.unref?.(); };
        this.listeners.add(soon);
        const again = setInterval(() => { if (this.hub()) soon(); }, 3000);
        again.unref?.();
        return () => { this.listeners.delete(soon); clearInterval(again); if (t) clearTimeout(t); };
      },
      actions: {
        switch: { about: "Turn an app's background part on or off", args: { app: text, on: "yes/no" }, run: (a) => { this.set(String(a.app), { on: a.on === true }); return null; } },
        allow: { about: "Let an app use another one, or stop letting it", args: { app: text, use: "text: the other app", on: "yes/no" }, run: (a) => { this.set(String(a.app), { uses: { [String(a.use)]: a.on === true } }); return null; } },
        limit: { about: "An app's caps: memory in MB, actions an hour", args: { app: text, memoryMB: "number?", perHour: "number?" }, run: (a) => { this.set(String(a.app), JSON.parse(JSON.stringify({ memoryMB: a.memoryMB, perHour: a.perHour }))); return null; } },
        stop: { about: "End what an app has running now", args: { app: text }, run: (a) => { this.halt(String(a.app)); return null; } },
      },
    };
  }
  /** Each app's `glance`, run again only when its state or its page is another one; one after another, and only while
   *  something shows the list. A source nobody else watches (the agents at work) is looked at again every 30 s. */
  private glances = new Map<string, { of: string; text: string }>();
  private looking = false;
  /** An app that shows the apps is open. */
  private hub(): boolean { return [...this.opened.values()].some((o) => Date.now() - o.at < 25_000 && o.subs.some((x) => this.load(x)?.m?.state === "box:apps")); }
  private async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    let any = false;
    try {
      for (const l of this.apps()) {
        if (!l.m || !l.code?.trim() || l.m.state === "box:apps") continue;
        try {
          const home = this.home(l), of = `${l.stamp}|${home?.includes(":") && !this.watched.has(home) ? Math.floor(Date.now() / 30_000) : home ? this.state(home).v : 0}|${/\bnow\b/.test(l.code) ? Math.floor(Date.now() / 60_000) : 0}`;
          if (this.glances.get(l.id)?.of === of) continue;
          const has = (await this.worker(l).ready).some((a) => a.name === "glance");
          const r = has ? (await this.act(l.id, null, "glance", {}, { who: "agent" })).result : "";
          if (this.glances.get(l.id)?.text !== String(r ?? "")) any = true;
          this.glances.set(l.id, { of, text: clip(String(r ?? ""), 160) });
        } catch (e) { this.glances.set(l.id, { of: `${l.stamp}|${Math.floor(Date.now() / 30_000)}`, text: `Can’t say: ${clip(msg(e), 120)}` }); }
      }
    } finally { this.looking = false; }
    if (any) this.listChanged();
  }
  /** End an app's processes now; its background part stays as it is switched. */
  halt(word: string): void {
    const l = this.find(word);
    this.workers.get(l.id)?.stop("it was stopped");
    this.programs.stop(l.id, "You stopped it");
    this.wake();
  }
  start(): void {
    this.watchDirs();
    let n = 0;
    this.timer = setInterval(() => { if (++n % 30 === 0) this.watchDirs(); void this.tick(); }, 1000);
    this.timer.unref();
  }
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.watchSources(new Set());
    for (const w of this.dirs.values()) w.close();
    this.dirs.clear();
    for (const w of [...this.workers.values()]) w.stop();
    this.programs.close();
    this.wake();
  }

  // ---------------------------------------------------------------- the apps in the vault

  private full(rel: string): string {
    const p = resolve(this.o.vault, norm(rel));
    if (!p.startsWith(resolve(this.o.vault) + "/") || !within(this.o.vault, p)) throw new Error(`${rel} is outside this vault`); // (nor through a link code left there)
    return p;
  }
  private load(id: string): Loaded | null {
    const name = appName(id);
    if (!name || norm(id) !== pageOf(name)) return null;
    let st;
    try { st = statSync(this.full(id)); } catch { return null; }
    const stamp = `${st.mtimeMs}:${st.size}`, had = this.loaded.get(id);
    if (had?.stamp === stamp) return had;
    const l: Loaded = { id, stamp, m: null, size: st.size };
    try {
      if (st.size > LIMITS.pageBytes) throw new Error(`the page is over ${LIMITS.pageBytes >> 20} MB`);
      // The declaration is in the head of the page: a page that is no app costs one small read.
      const fd = openSync(this.full(id), "r"), b = Buffer.alloc(Math.min(65536, st.size));
      try { readSync(fd, b, 0, b.length, 0); } finally { closeSync(fd); }
      l.m = appOf(b.toString("utf8"));
      if (l.m) {
        l.m.name = name;
        l.code = actionsOf(readFileSync(this.full(id), "utf8"));
      }
    } catch (e) { l.error = msg(e); }
    const w = this.workers.get(id);
    if (w && had?.code !== l.code) w.stop("its page changed");
    this.loaded.set(id, l);
    return l;
  }
  /** Carl's order for the menu, kept with the apps (.apps/.order.json): the names, first to last. */
  order(ids: string[]): void {
    const f = join(this.o.vault, APPS_DIR, ".order.json");
    writeFileSync(`${f}.tmp`, JSON.stringify(ids.map(appName).filter(Boolean)) + "\n");
    renameSync(`${f}.tmp`, f);
    this.listChanged();
  }
  private pages(): string[] {
    let names: string[] = [];
    try { names = JSON.parse(readFileSync(join(this.o.vault, APPS_DIR, ".order.json"), "utf8")); } catch { /* by name */ }
    const at = (id: string) => { const i = Array.isArray(names) ? names.indexOf(appName(id)!) : -1; return i < 0 ? 1e6 : i; };
    try {
      return readdirSync(join(this.o.vault, APPS_DIR), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => pageOf(e.name)).sort((a, b) => at(a) - at(b) || a.localeCompare(b));
    } catch { return []; }
  }
  apps(): Loaded[] {
    return this.pages().map((p) => this.load(p)!).filter((l) => l && (l.m || l.error));
  }
  /** An app by its path, file name or name. */
  find(word: string): Loaded {
    const w = norm(String(word ?? "").trim());
    if (/\.html?$/i.test(w)) { const l = this.load(w); if (l?.m) return l; if (l?.error) throw new Error(`${w}: ${l.error}`); }
    const low = w.toLowerCase(), all = this.apps();
    const l = all.find((x) => x.m?.name.toLowerCase() === low.replace(/^app:/, ""));
    if (!l?.m) throw new Error(`there is no app “${word}” in this vault. There is: ${all.map((x) => x.m?.name).filter(Boolean).join(", ") || "none"}`);
    return l;
  }
  /** The app that opens this kind of file. */
  opener(file: string): string | null {
    const e = extname(file).toLowerCase();
    return (e && this.apps().find((l) => l.m?.opens.includes(e))?.id) || null;
  }
  /** Where an app's state is: a source's name, a vault path, or null (it keeps none). `file`: the one it was opened on. */
  home(l: Loaded, file?: string | null): string | null {
    const m = l.m!;
    if (m.state?.startsWith("box:")) return m.state;
    if (file) {
      const f = norm(file), own = m.state && this.beside(l, m.state) === f;
      if (!own && !m.opens.includes(extname(f).toLowerCase())) throw new Error(`${m.name} does not open ${extname(f) || "this kind of"} files`);
      if (!own && !mayHold(f)) throw new Error(`no app may write ${f}`);
      this.full(f);
      return f;
    }
    if (!m.state) return null;
    const f = this.beside(l, m.state);
    if (!mayHold(m.state)) throw new Error(`${m.name} says it keeps its state in ${m.state}, which no app may write`);
    this.full(f);
    return f;
  }
  private beside(l: Loaded, name: string): string { return `${dirname(l.id)}/${norm(name)}`; }

  /** The last version of an app's page that ran: what shows, and whose actions run, when the newest one is broken. */
  good(word: string, text?: string): { text: string | null } {
    const l = this.load(norm(word)), f = join(this.o.stateDir, "good", `${sha(norm(word))}.html`);
    if (!l) throw new Error(`there is no ${word}`);
    if (text === undefined) { try { return { text: readFileSync(f, "utf8") }; } catch { return { text: null }; } }
    // Kept only when it is the file as it is now, so a page can never have something else kept in its name.
    if (readFileSync(this.full(l.id), "utf8") === text) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
    return { text: null };
  }
  /** A file beside the page that its declaration names (`files`): its vault path. */
  may(word: string, name: string): string {
    const l = this.find(word);
    if (!l.m!.files.includes(name)) throw new Error(`${l.m!.name} does not say it reads ${name}`);
    const f = this.beside(l, name);
    this.full(f);
    if (norm(name).split("/").some((s) => s.startsWith("."))) throw new Error(`no app may read ${name}`);
    return f;
  }

  /** A copy of an app: its folder, as `as` (else "Name 2") in this vault or another one (`vault`: its folder on disk).
   *  Without `data` it starts empty. Its switches do not go with it: a copy does nothing by itself until Carl says so. */
  copy(word: string, o: { as?: string; data: boolean; vault?: string }): { app: string; name: string } {
    const l = this.find(word), to = resolve(o.vault ?? this.o.vault), base = (o.as ?? l.m!.name).trim();
    if (!goodName(base)) throw new Error(`“${base}” cannot be an app's name`);
    if (o.as && existsSync(join(to, dirname(pageOf(base))))) throw new Error(`there is already an app “${base}” there`);
    let name = base;
    for (let i = 2; existsSync(join(to, dirname(pageOf(name)))); i++) name = `${base.replace(/ \d+$/, "")} ${i}`;
    const from = this.full(dirname(l.id)), dir = join(to, dirname(pageOf(name))), state = l.m!.state && !l.m!.state.includes(":") ? join(from, norm(l.m!.state)) : null;
    const tmp = join(to, APPS_DIR, `.copy-${process.pid}-${++this.seq}`);
    cpSync(from, tmp, { recursive: true, filter: (f) => (o.data || f !== state) && !/\.tmp$/.test(f) });
    renameSync(tmp, dir); // (whole or not there at all)
    if (to === resolve(this.o.vault)) (this.o.wrote?.([pageOf(name)]), this.changed(pageOf(name)));
    return { app: pageOf(name), name };
  }

  // ---------------------------------------------------------------- state

  /** The state now. Its number goes up each time the content differs from what was last seen here. */
  state(home: string): State {
    const kind = home.includes(":") ? "json" : kindOf(home);
    let text: string | null = null, stamp = "";
    if (home.includes(":")) {
      const s = this.sources[home];
      if (!s) throw new Error(`the box has no “${home}”`);
      const had = this.states.get(home);
      // (read again only when it says it changed)
      if (had && this.watched.has(home) && !this.dirty.has(home)) return { v: had.v, text: had.text, kind, missing: false };
      this.dirty.delete(home);
      text = JSON.stringify(s.read());
    } else {
      try {
        const p = this.full(home), st = statSync(p);
        stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
        const had = this.states.get(home);
        // (a write in the same millisecond with the same size keeps its stamp: within 50 ms of the change, look again)
        if (had && had.stamp === stamp && Date.now() - st.mtimeMs > 50) return { v: had.v, text: had.text, kind, missing: had.text === null };
        if (st.size > LIMITS.stateBytes) throw new Error(`${home} is over ${LIMITS.stateBytes >> 20} MB, more than an app's state may be`);
        text = kind === "bytes" ? readFileSync(p).toString("base64") : readFileSync(p, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    const had = this.states.get(home);
    const v = had ? (had.text === text ? had.v : had.v + 1) : Date.now();
    this.states.set(home, { v, text, stamp });
    return { v, text, kind, missing: text === null };
  }
  private wake(): void {
    for (const w of [...this.waiters]) w();
  }
  /** A file changed on disk, whoever wrote it. */
  changed(rel: string): void {
    const f = norm(rel);
    this.drafts.delete(f);
    if (f === APPS_DIR || f === `${APPS_DIR}/.order.json` || /^\.apps\/[^/]+(\/app\.html)?$/.test(f)) (this.load(f), this.listChanged());
    else if (this.states.has(f)) this.listChanged();
    this.wake();
    if (this.states.has(f)) this.followers(f);
  }
  /** The next change of any of these (`after`: the numbers the caller has), or nothing within `ms`. `client`: one wait
   *  at a time per window; a new one ends the last, so what it follows can change at once. */
  private clients = new Map<string, () => void>();
  async wait(client: string, subs: Sub[], ms: number): Promise<Change[]> {
    this.clients.get(client)?.();
    const t = Date.now();
    const peeks = subs.filter((s) => s.peek).map((s) => s.app), mine = subs.filter((s) => !s.app.startsWith("box:") && !s.peek), was = this.opened.get(client)?.subs.join(), subsNow = mine.map((s) => s.app);
    this.opened.set(client, { at: t, subs: subsNow, files: mine.map((s) => s.file ?? null), peeks, list: mine.length + peeks.length < subs.length });
    if (was !== subsNow.join()) this.listChanged();
    this.watchDirs();
    let over = false;
    const look = (): Change[] => {
      const out: Change[] = [];
      for (const x of this.toOpen.splice(0)) (out.push({ app: "box:open", file: null, open: x.app ? { app: x.app } : { file: x.file! } }), x.done());
      for (const s of subs) {
        const key = { app: s.app, file: s.file ?? null };
        try {
          const home = s.app.startsWith("box:") ? s.app : this.home(this.find(s.app), s.file);
          const st = home ? this.state(home) : null;
          if (st && st.v !== s.after) out.push({ ...key, state: st });
        } catch (e) { if (msg(e) !== s.error && !s.peek) out.push({ ...key, error: msg(e) }); }
        const page = s.page === undefined || s.app.startsWith("box:") ? undefined : this.version(s.app);
        if (page !== undefined && page !== s.page) out.push({ ...key, page });
        const d = this.drafts.get(s.app);
        if (d && s.draft !== undefined && d.n !== s.draft) out.push({ ...key, draft: `${d.n}:${d.text}` });
      }
      return out;
    };
    for (;;) {
      const out = look();
      const left = ms - (Date.now() - t);
      if (out.length || over || left <= 0) return out;
      await new Promise<void>((r) => {
        const done = () => { clearTimeout(timer); this.waiters.delete(done); if (this.clients.get(client) === cut) this.clients.delete(client); r(); };
        const cut = () => { over = true; done(); };
        const timer = setTimeout(cut, left);
        this.waiters.add(done);
        this.clients.set(client, cut);
      });
    }
  }
  page(id: string): string | null {
    const l = this.load(norm(id));
    return l && l.size <= LIMITS.pageBytes ? readFileSync(this.full(l.id), "utf8") : null;
  }
  /** The agent opens an app (or a file in its app) on Carl's screen: the window that asks next shows it, beside what is
   *  open. Answers whether a window did, within 3 s. */
  private toOpen: { app?: string; file?: string; done: () => void }[] = [];
  async show(o: { app?: string; file?: string }): Promise<{ shown: boolean }> {
    const t = o.app ? { app: this.find(o.app).id } : { file: norm(o.file ?? "") };
    if (t.file && !this.opener(t.file)) throw new Error(`no app opens ${t.file}`);
    return new Promise((r) => {
      const x = { ...t, done: () => (clearTimeout(late), r({ shown: true })) };
      const late = setTimeout(() => { this.toOpen = this.toOpen.filter((y) => y !== x); r({ shown: false }); }, 3000);
      this.toOpen.push(x);
      this.wake();
    });
  }
  async ask(word: string, file: string | null, text: string, ui: string): Promise<string> {
    if (!this.o.ask) throw new Error("no agent can be asked here");
    if (!text.trim()) throw new Error("there is nothing asked");
    const l = this.find(word), home = this.home(l, file);
    return this.o.ask({ app: l.m!.name, file, text, ui, state: home ? clip(this.state(home).text ?? "", 6000) : "" });
  }
  /** A page while it is written: the windows that show the app draw it as far as it goes. Its file is written whole,
   *  after (then the draft goes). */
  private drafts = new Map<string, { n: number; text: string }>();
  draft(word: string, text: string): void {
    const id = this.find(word).id;
    this.drafts.set(id, { n: (this.drafts.get(id)?.n ?? 0) + 1, text });
    this.wake();
  }
  /** What the last window that showed a page said was wrong with it (null: nothing since its last change). */
  private wrong = new Map<string, { of: string; why: string }>();
  bad(id: string, why: string): void { this.wrong.set(norm(id), { of: this.version(norm(id)), why: clip(why, 400) }); this.listChanged(); }
  /** Whether an app is sound, for whoever wrote it: its declaration, its actions loaded in the sandbox, its glance run on
   *  its state, and what a window that shows it said. */
  async check(word: string): Promise<{ ok: boolean; app: string; problems: string[]; actions: string[]; seen: boolean }> {
    const problems: string[] = [];
    let l: Loaded, actions: string[] = [];
    try { l = this.find(word); } catch (e) { return { ok: false, app: word, problems: [msg(e)], actions, seen: false }; }
    if (l.m!.name && !l.m!.about) problems.push("its declaration has no “about”");
    try {
      const d = await this.describe(l.id);
      actions = d.actions.map((a) => a.name);
      for (const c of [...l.m!.background.clock, ...l.m!.background.follow]) if (!actions.includes(c.do)) problems.push(`its background part does “${c.do}”, which is no action of it`);
      if (actions.includes("glance")) await this.act(l.id, null, "glance", {}, { who: "agent" });
      else if (actions.length) problems.push("it has no “glance”, so the Apps list has nothing to say of it");
    } catch (e) { problems.push(msg(e)); }
    const w = this.wrong.get(l.id), seen = [...this.opened.values()].some((o) => Date.now() - o.at < 25_000 && o.subs.includes(l.id));
    if (w && w.of === this.version(l.id)) problems.push(`on screen: ${w.why}`);
    return { ok: !problems.length, app: l.id, problems, actions, seen };
  }
  /** A new app: its folder, with a page that says it is being written. */
  make(name: string, about: string): { app: string } {
    const n = name.trim();
    if (!goodName(n)) throw new Error(`“${n}” cannot be an app's name`);
    if (existsSync(this.full(dirname(pageOf(n))))) throw new Error(`there is already an app “${n}”`);
    mkdirSync(this.full(dirname(pageOf(n))), { recursive: true });
    writeFileSync(this.full(pageOf(n)), `<!doctype html>\n<script type="application/json" id="app">\n${JSON.stringify({ name: n, about })}\n</script>\n<script>\nview(() => html\`<p class="none">Being written.</p>\`);\n</script>\n`);
    if (this.switches[pageOf(n)]) (delete this.switches[pageOf(n)], this.saveSwitches()); // (what Carl allowed an earlier app of this name)
    this.o.wrote?.([pageOf(n)]);
    this.changed(pageOf(n));
    return { app: pageOf(n) };
  }
  /** A page's version: its file's time and size. */
  version(id: string): string {
    try { const st = statSync(this.full(id)); return `${st.mtimeMs}:${st.size}`; } catch { return "gone"; }
  }
  /** The folders of what is open or switched on, watched here: whoever writes there (a shell, the agent, a sync) is seen
   *  at once. A folder, not the file: a file replaced by a new one would be lost. */
  private dirs = new Map<string, FSWatcher>();
  private watchDirs(): void {
    const want = new Set<string>([APPS_DIR]), sources = new Set<string>();
    const shown = [...this.opened.values()].filter((o) => Date.now() - o.at < 60_000).flatMap((o) => [...o.subs.map((app, i) => [app, o.files[i] ?? null] as const), ...o.peeks.map((app) => [app, null] as const)]);
    for (const [app, file] of [...shown, ...Object.entries(this.switches).filter(([, s]) => s.on).map(([id]) => [id, null] as const)]) {
      want.add(dirname(norm(app)));
      try { const h = this.home(this.find(app), file); if (h?.includes(":")) sources.add(h); else if (h) want.add(dirname(h)); } catch { /* said to the window */ }
    }
    if ([...this.opened.values()].some((o) => o.list && Date.now() - o.at < 60_000)) sources.add("box:apps");
    // (what an app that is on follows)
    for (const [id, s] of Object.entries(this.switches)) if (s.on) for (const f of this.load(id)?.m?.background.follow ?? []) try { const h = this.home(this.find(f.app)); if (h?.includes(":")) sources.add(h); else if (h) want.add(dirname(h)); } catch { /* no such app */ }
    this.watchSources(sources);
    for (const [d, w] of this.dirs) if (!want.has(d)) (w.close(), this.dirs.delete(d));
    for (const d of want) {
      if (this.dirs.has(d)) continue;
      try {
        const w = watch(d === "." ? resolve(this.o.vault) : this.full(d), (_e, f) => { const n = String(f ?? ""); if (n && !n.endsWith(".tmp")) this.changed(d === "." ? n : `${d}/${n}`); });
        w.on("error", () => (w.close(), this.dirs.delete(d)));
        this.dirs.set(d, w);
      } catch { /* not there (yet) */ }
    }
  }
  /** A window went away: nothing is open there. */
  leave(client: string): void {
    this.clients.get(client)?.();
    this.opened.delete(client);
    this.watchDirs();
    this.listChanged();
    this.wake();
  }

  // ---------------------------------------------------------------- actions

  sw(id: string): Switches { return this.switches[id] ?? {}; }
  private cap(id: string, k: "memoryMB" | "perHour"): number { return Math.min(LIMITS[k][1], Math.max(k === "memoryMB" ? 96 : 1, this.sw(id)[k] ?? LIMITS[k][0])); }
  private worker(l: Loaded): Worker {
    const had = this.workers.get(l.id);
    if (had && !had.gone && had.memoryMB === this.cap(l.id, "memoryMB")) return had;
    had?.stop("its limits changed");
    if (this.workers.size >= LIMITS.processes) {
      const idle = [...this.workers.entries()].filter(([, w]) => !w.busy).sort((a, b) => a[1].used - b[1].used)[0];
      if (!idle) throw new Error("too many apps are at work at once; try again in a moment");
      idle[1].stop("another app needed its place");
    }
    const w: Worker = new Worker(l.id, l.code ?? "", this.cap(l.id, "memoryMB"), () => { if (this.workers.get(l.id) === w) this.workers.delete(l.id); this.listChanged(); });
    this.workers.set(l.id, w);
    return w;
  }
  /** What an app is and can do, for whoever wants to use it. */
  async describe(word: string): Promise<{ id: string; name: string; about: string; state: string | null; opens: string[]; actions: ActionInfo[] }> {
    const l = this.find(word), home = this.home(l), src = home?.includes(":") ? this.sources[home] : null;
    const own = l.code?.trim() ? await this.worker(l).ready : [];
    const theirs = Object.entries(src?.actions ?? {}).map(([name, a]) => ({ name, about: a.about, args: a.args, changes: true }));
    return { id: l.id, name: l.m!.name, about: l.m!.about, state: home, opens: l.m!.opens, actions: [...own, ...theirs] };
  }
  /** One action, from start to end. Throws, in words, when it did not happen (then nothing was changed). */
  async act(word: string, file: string | null, name: string, args: unknown, c: { who: Who; now?: number; seed?: number; tz?: string; depth?: number; root?: string } = { who: "agent" }): Promise<{ result: unknown; state: State | null; id: number }> {
    if (c.tz) { try { new Intl.DateTimeFormat("en", { timeZone: c.tz }); if (c.who === "carl") this.tz = c.tz; } catch { c = { ...c, tz: undefined }; } }
    const l = this.find(word), home = this.home(l, file), depth = c.depth ?? 0, root = c.root ?? l.id;
    if (depth > LIMITS.depth) throw new Error("apps called each other too many times in a row, so it was stopped");
    if (c.who !== "carl" && c.who !== "agent") this.count(root);
    const src = home?.includes(":") ? this.sources[home] : null;
    if (src?.actions && Object.hasOwn(src.actions, name)) {
      if (c.who !== "carl" && c.who !== "agent") throw new Error("an app cannot turn another one's switches");
      const r = await src.actions[name]!.run(args ?? {}, c.who);
      this.wake();
      return { result: r ?? null, state: this.state(home!), id: 0 };
    }
    const info = (await this.worker(l).ready).find((a) => a.name === name), readOnly = info && !info.changes;
    const go = async () => {
      const ctx = { now: c.now ?? this.now(), seed: c.seed ?? Math.floor(Math.random() * 2 ** 31), who: c.who, tz: c.tz ?? this.tz, since: this.last(l.id)?.at ?? null };
      for (let tries = 0; ; tries++) {
        const before = home ? this.state(home) : null;
        // What it asks other apps to do happens once, after its own change is in.
        const later: { app: string; action: string; args: unknown }[] = [];
        const out = await this.worker(l).run(name, args ?? {}, before?.kind ?? null, before?.text ?? null, ctx, {
          use: async (app, action, a, change) => {
            const other = this.find(app);
            this.allowed(l, other);
            if (change) return void later.push({ app: other.id, action, args: a });
            return (await this.act(other.id, null, action, a, { who: `app:${l.m!.name}`, depth: depth + 1, root, tz: ctx.tz })).result;
          },
        });
        if (readOnly && out.text !== undefined) throw new Error(`${name} only reads`);
        if (out.text !== undefined && home && !src) {
          if (this.state(home).v !== before!.v) { if (tries < 6) continue; throw new Error("the file keeps changing"); }
          this.write(home, out.text, before!.kind);
        }
        const state = home ? this.state(home) : null, changed = out.text !== undefined;
        const id = readOnly ? 0 : this.note(l, home, { who: c.who, action: name, args: clip(JSON.stringify(args ?? {}), 300), ok: true, changed, ...(typeof out.result === "string" ? { said: clip(out.result, 200) } : {}) }, changed ? { before: before!.text ?? out.from ?? "", after: out.text!, had: true } : null);
        for (const x of later) await this.act(x.app, null, x.action, x.args, { who: `app:${l.m!.name}`, depth: depth + 1, root, tz: ctx.tz }).catch((e) => { throw new Error(`${name} is done, but ${this.find(x.app).m!.name} did not ${x.action}: ${msg(e)}`); });
        if (changed && home) this.followers(home, depth + 1, root);
        return { result: out.result, state, id };
      }
    };
    if (readOnly || !home || src) return go();
    // One change to a file at a time.
    const turn = (this.queues.get(home) ?? Promise.resolve()).then(go, go);
    this.queues.set(home, turn.catch(() => {}));
    return turn;
  }
  private write(home: string, text: string, kind: StateKind): void {
    if (text.length > LIMITS.stateBytes * 1.4) throw new Error(`that would make ${home} too big (over ${LIMITS.stateBytes >> 20} MB)`);
    const p = this.full(home), tmp = `${p}.${process.pid}.tmp`;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(tmp, kind === "bytes" ? Buffer.from(text, "base64") : text);
    renameSync(tmp, p);
    this.o.wrote?.([home]);
    this.wake();
  }
  private allowed(l: Loaded, other: Loaded): void {
    if (other.id === l.id) return;
    const named = l.m!.uses.some((u) => { try { return this.find(u).id === other.id; } catch { return false; } });
    if (!named) throw new Error(`${l.m!.name} does not say it uses ${other.m!.name}`);
    if (!this.sw(l.id).uses?.[other.id]) throw new Error(`Carl has not let ${l.m!.name} use ${other.m!.name} yet (the Apps page has the switch)`);
  }
  /** A page of `from` calls another app (vc.app.of). */
  actFrom(from: string, app: string, name: string, args: unknown, c: { who: Who; tz?: string }): ReturnType<AppHost["act"]> {
    this.allowed(this.find(from), this.find(app));
    return this.act(app, null, name, args, { ...c, who: `app:${this.find(from).m!.name}`, root: this.find(from).id });
  }

  // ---------------------------------------------------------------- what was done

  private record(key: string) {
    let j = this.journal.get(key);
    if (!j) {
      j = { acts: [], undo: new Map() };
      try { j.acts = readFileSync(join(this.o.stateDir, "acts", `${sha(key)}.jsonl`), "utf8").trimEnd().split("\n").slice(-100).map((x) => JSON.parse(x)); } catch { /* none */ }
      this.journal.set(key, j);
      this.seq = Math.max(this.seq, ...j.acts.map((a) => a.id ?? 0));
    }
    return j;
  }
  private note(l: Loaded, home: string | null, a: Omit<Act, "at" | "id">, undo: { before: string; after: string; had: boolean } | null): number {
    const j = this.record(l.id), act: Act = { id: ++this.seq, at: this.now(), ...a };
    j.acts.push(act);
    if (j.acts.length > 200) j.acts.splice(0, 100);
    if (undo && undo.before.length + undo.after.length < 4e6) j.undo.set(act.id, undo);
    for (const k of [...j.undo.keys()].slice(0, Math.max(0, j.undo.size - 40))) j.undo.delete(k);
    appendFileSync(join(this.o.stateDir, "acts", `${sha(l.id)}.jsonl`), JSON.stringify({ ...act, home }) + "\n");
    this.listChanged();
    return act.id;
  }
  acts(word: string): Act[] { return this.record(this.find(word).id).acts; }
  private last(id: string): Act | null { return this.record(id).acts.at(-1) ?? null; }
  /** Take back one action (the last one by `who` when none is named), leaving everything done since. */
  undo(word: string, file: string | null, id: number | null, who: Who): Promise<{ undone: Act; state: State }> {
    const l = this.find(word), home = this.home(l, file);
    if (!home || home.includes(":")) throw new Error("this app keeps no file, so there is nothing to take back");
    const go = async () => {
      const j = this.record(l.id), a = id ? j.acts.find((x) => x.id === id) : [...j.acts].reverse().find((x) => x.who === who && x.changed && j.undo.has(x.id));
      const u = a && j.undo.get(a.id);
      if (!a || !u) throw new Error("there is nothing to undo");
      const now = this.state(home), text = now.text === u.after ? u.before : (now.kind === "json" && u.had ? mergeJson : merge3)(u.after, now.text ?? "", u.before);
      if (text === null) throw new Error("the same thing was changed since, so it was left as it is");
      this.write(home, text, now.kind);
      j.undo.delete(a.id);
      this.note(l, home, { who, action: "undo", args: a.action, ok: true, changed: true }, null);
      this.followers(home);
      return { undone: a, state: this.state(home) };
    };
    const turn = (this.queues.get(home) ?? Promise.resolve()).then(go, go);
    this.queues.set(home, turn.catch(() => {}));
    return turn;
  }

  // ---------------------------------------------------------------- the background

  private count(root: string): void {
    const t = (this.ran.get(root) ?? []).filter((x) => x > this.now() - 3_600_000);
    this.ran.set(root, t);
    if (t.length >= this.cap(root, "perHour")) throw new Error(`it has done its ${this.cap(root, "perHour")} actions for this hour`);
    t.push(this.now());
  }
  private saveSwitches(): void {
    const f = join(this.o.stateDir, "switches.json");
    writeFileSync(`${f}.tmp`, JSON.stringify(this.switches, null, 1));
    renameSync(`${f}.tmp`, f);
    this.listChanged();
    this.wake();
  }
  /** Carl's switches for one app: its background part on or off, whom it may use, its caps. */
  set(word: string, s: Switches): void {
    const l = this.find(word), was = this.sw(l.id);
    const uses = { ...was.uses };
    for (const [k, v] of Object.entries(s.uses ?? {})) uses[this.find(k).id] = !!v;
    this.switches[l.id] = { ...was, ...s, uses };
    if (s.on === false) { this.due.delete(l.id); const w = this.workers.get(l.id); if (w && !w.busy) w.stop("it was switched off"); }
    this.saveSwitches();
    this.watchDirs();
  }
  /** Every second: the background parts that are due. */
  private ticking = false;
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const [id, s] of Object.entries(this.switches)) {
        if (!s.on) continue;
        const l = this.load(id);
        if (!l?.m) continue;
        for (const c of l.m.background.clock) {
          const key = `${id}|${c.do}`, ms = everyMs(c.every);
          const at = this.due.get(key) ?? this.now();
          if (this.now() < at) continue;
          this.due.set(key, this.now() + ms);
          await this.back(l, c.do, c.args ?? {}, "clock");
        }
      }
    } finally { this.ticking = false; }
  }
  private async back(l: Loaded, action: string, args: unknown, who: Who, depth = 0, root = l.id): Promise<void> {
    try { await this.act(l.id, null, action, args, { who, depth, root }); }
    catch (e) {
      const m = msg(e), last = this.last(l.id);
      if (last?.ok === false && last.said === m && last.action === action) last.at = this.now();
      else this.note(l, null, { who, action, args: "", ok: false, said: clip(m, 200), changed: false }, null);
      this.wake();
    }
  }
  /** Tell the apps that follow this state (and are switched on) that it changed; bursts count once. */
  private told = new Map<string, NodeJS.Timeout>();
  private followers(home: string, depth = 1, root?: string): void {
    for (const [id, s] of Object.entries(this.switches)) {
      if (!s.on) continue;
      const l = this.load(id);
      for (const f of l?.m?.background.follow ?? []) {
        try { if (this.home(this.find(f.app)) !== home) continue; this.allowed(l!, this.find(f.app)); } catch { continue; }
        const key = `${id}|${f.app}|${f.do}`;
        if (this.told.has(key)) continue;
        const t = setTimeout(() => { this.told.delete(key); void this.back(l!, f.do, {}, `app:${this.find(f.app).m!.name}`, depth, root ?? id); }, 400);
        t.unref();
        this.told.set(key, t);
      }
    }
  }
  /** The Apps list: every app, whether it runs, what it takes, what it did last. */
  list(): AppRow[] {
    return this.apps().map((l) => {
      const m = l.m, s = this.sw(l.id), w = this.workers.get(l.id), prog = m?.process ? this.programs.running(l.id) : null, hour = (this.ran.get(l.id) ?? []).filter((x) => x > this.now() - 3_600_000).length;
      let file: string | null = null, error = l.error;
      try { file = m ? this.home(l) : null; } catch (e) { error = msg(e); }
      const dues = (m?.background.clock ?? []).map((c) => this.due.get(`${l.id}|${c.do}`)).filter((x): x is number => !!x), a = this.last(l.id);
      return {
        id: l.id, name: m?.name ?? appName(l.id) ?? l.id, about: m?.about ?? "", ...(m?.icon ? { icon: m.icon } : {}), ...(m?.height ? { height: m.height } : {}), file, opens: m?.opens ?? [],
        uses: (m?.uses ?? []).map((u) => { try { const o = this.find(u); return { name: o.m!.name, allowed: !!s.uses?.[o.id], ...(s.uses && o.id in s.uses ? {} : { asks: true }) }; } catch { return { name: u, allowed: false }; } }),
        background: { clock: (m?.background.clock ?? []).map(({ every, do: d, about }) => ({ every, do: d, ...(about ? { about: clip(String(about), 100) } : {}) })), follow: m?.background.follow ?? [] },
        on: !!s.on, open: [...this.opened.values()].filter((o) => Date.now() - o.at < 40_000).reduce((n, o) => n + o.subs.filter((x) => x === l.id).length, 0),
        process: prog?.pid ?? (w && !w.gone ? w.pid : null), memoryMB: prog?.mb ?? (w && !w.gone ? treeMB(w.pid) : 0), memoryCap: m?.process?.memoryMB ?? this.cap(l.id, "memoryMB"), perHour: this.cap(l.id, "perHour"), ranHour: hour, asksPerDay: s.asksPerDay ?? 0,
        last: a ? { at: a.at, who: a.who, action: a.action, ok: a.ok, ...(a.said ? { said: a.said } : {}) } : null,
        next: s.on && dues.length ? Math.min(...dues) : null, ...(error ? { error } : {}), ...(m?.process ? { kind: "process" } : {}),
      };
    });
  }
}

/** Memory a process and its children hold now, MB. */
export function treeMB(pid: number | null): number {
  if (!pid) return 0;
  const kids = new Map<number, number[]>();
  try {
    for (const p of readdirSync("/proc")) {
      if (!/^\d+$/.test(p)) continue;
      try { const pp = Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/status`, "utf8"))?.[1]); (kids.get(pp) ?? kids.set(pp, []).get(pp)!).push(Number(p)); } catch { /* gone */ }
    }
  } catch { return 0; }
  let kb = 0;
  const walk = (p: number) => {
    try { kb += Number(/^RssAnon:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/status`, "utf8"))?.[1] ?? 0); } catch { /* gone */ }
    for (const k of kids.get(p) ?? []) walk(k);
  };
  walk(pid);
  return Math.round(kb / 1024);
}

