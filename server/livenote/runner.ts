// Runs the ```python run blocks of notes (src/livenote/blocks.ts says what a note can hold). One process per note, in a sandbox, started by
// the first run and stopped after 30 idle minutes. Code runs only through run(): Carl's Run or an agent's call. Opening,
// saving, syncing or restyling a note never does. A run's results are saved beside the note (Name.files), so they
// are there on reopen with no process alive.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { createServer as httpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, isIPv4, type Server, type Socket } from "node:net";
import { lookup } from "node:dns/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { isLink, ownDir, putFile, within } from "./within";
import { dataRoot, hash, knows, wordsOf, matchResults, pageSignatures, parseResults, pythonBlocks, signature, type Kernel, type Names, type Output, type Result, type RunState } from "../../src/livenote/blocks";
import { given, numbersIn, telling } from "../../src/livenote/trust";
import { findBwrap } from "../engine/sandbox-build";

export type RunnerOptions = {
  /** The folder holding kernel.py (server/livenote). */
  here: string;
  /** Where the notes' environments live, outside every vault. */
  stateDir: string;
  idleMs?: number;
  /** What one run may write (5 GB), how long one may go with nobody looking (12 h), and how often that is checked. */
  diskBytes?: number; awayMs?: number; guardMs?: number;
  /** After the runner wrote files of a note (vault-relative to `vault`): the box's file_changed. */
  wrote?: (vault: string, paths: string[]) => void;
  /** The other vaults on this box: where a note may have been moved or copied from (find). */
  vaults?: () => string[];
  /** Any session moved on (a run queued, output, an end). */
  changed?: () => void;
  /** May note code reach any public site? It may, unless this says no: then only the services connected by name (services). */
  net?: () => boolean;
  /** The connected services: `api("weather")` in a note goes to that host, its key added here, outside the sandbox. */
  services?: () => Record<string, Service>;
};
/** `notes`: the notes (vault paths) that may use it; "*": all. `value` never leaves this process but to `host`. */
export type Service = { host: string; header?: string; value?: string; notes: string[] | "*" };
type Job = { id: string; n: number; code: string; names: Names; shared?: Record<string, unknown>; from?: Record<string, string> };
type Live = RunState["live"][string];

/** An import whose package has another name on PyPI. */
const PACKAGE: Record<string, string> = {
  cv2: "opencv-python-headless", sklearn: "scikit-learn", skimage: "scikit-image", PIL: "pillow", yaml: "pyyaml", bs4: "beautifulsoup4", dateutil: "python-dateutil",
  dotenv: "python-dotenv", Bio: "biopython", serial: "pyserial", fitz: "pymupdf", docx: "python-docx", pptx: "python-pptx", OpenSSL: "pyopenssl", Crypto: "pycryptodome",
  jwt: "pyjwt", attr: "attrs", git: "gitpython", google: "protobuf", mpl_toolkits: "matplotlib", pylab: "matplotlib", umap: "umap-learn", hdbscan: "hdbscan", igraph: "igraph", louvain: "louvain",
  community: "python-louvain", wx: "wxpython", zmq: "pyzmq", tabulate: "tabulate", faiss: "faiss-cpu", ruamel: "ruamel.yaml", usb: "pyusb", magic: "python-magic", slugify: "python-slugify",
};
/** What pandas imports only when a method is called, so no import in the note names it. */
const PANDAS_ASKS: [RegExp, string][] = [
  [/\.(plot|hist|boxplot)\b/, "matplotlib"], [/\.(read_excel|to_excel)\b/, "openpyxl"], [/\.to_markdown\b/, "tabulate"], [/\.read_html\b/, "lxml"], [/\.(read_parquet|to_parquet)\b/, "pyarrow"], [/\.style\b/, "jinja2"],
];

const uv = () => process.env.VC_UV || "uv";
/** NixOS keeps no libraries where a wheel looks: the newest libstdc++ and zlib in the store, for the code's process only. */
let libs: string | null = null;
function wheelLibs(): string {
  if (libs !== null) return libs;
  libs = "";
  if (process.platform !== "linux" || !existsSync("/nix/store")) return libs;
  const names = readdirSync("/nix/store");
  const newest = (re: RegExp, lib: string) => names.filter((n) => re.test(n) && existsSync(join("/nix/store", n, "lib", lib))).sort((a, b) => a.slice(33).localeCompare(b.slice(33), undefined, { numeric: true })).pop();
  return (libs = [newest(/-gcc-[\d.]+-lib$/, "libstdc++.so.6"), newest(/-zlib-[\d.]+$/, "libz.so.1")].filter(Boolean).map((n) => join("/nix/store", n!, "lib")).join(":"));
}

/** The app's typeface, for charts: Inter where the system has it. */
let font: string | null = null;
function chartFont(): string {
  if (font !== null) return font;
  font = "";
  const dirs = existsSync("/nix/store") ? readdirSync("/nix/store").filter((n) => /-inter-[\d.]+$/.test(n)).map((n) => join("/nix/store", n, "share/fonts/truetype")) : ["/usr/share/fonts/truetype/inter", "/usr/share/fonts/inter"];
  for (const d of dirs) if (existsSync(d)) font = readdirSync(d).filter((f) => /^Inter(Variable|-Regular)\.ttf$/.test(f)).map((f) => join(d, f))[0] ?? font;
  return font;
}

function run(cmd: string, args: string[], timeoutMs = 300_000): Promise<{ code: number; err: string }> {
  return new Promise((done) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
    let err = "";
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stderr!.on("data", (d) => (err = (err + d).slice(-8000)));
    p.on("error", (e) => (clearTimeout(t), done({ code: -1, err: e.message })));
    p.on("close", (code) => (clearTimeout(t), done({ code: code ?? -1, err })));
  });
}

// ---------------------------------------------------------------- the way out to the internet

/** May the code reach this address? Public ones only: not this machine (the box's server trusts it), not the local
 *  network, not the tailnet. The rule the app's web pages follow (src/inlineWeb.ts). */
export function publicAddress(ip: string): boolean {
  if (!isIPv4(ip)) return false; // IPv4 only: one rule to get right
  const [a, b, c] = ip.split(".").map(Number) as [number, number, number, number];
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && (b & 0xc0) === 64) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
}
async function publicIp(host: string): Promise<string> {
  const all = await lookup(host, { all: true, family: 4 });
  const ip = all.find((x) => publicAddress(x.address))?.address;
  if (!ip) throw new Error("not a public address");
  return ip; // connected to by address: a second lookup cannot answer something else
}
/** An HTTP(S) proxy on a unix socket, the sandbox's only network (server/livenote/proxy.py is its other end). */
export function egress(sock: string, open: () => boolean = () => false, service: (name: string) => Service | string = () => "no such service", go: typeof httpsRequest = httpsRequest): Server {
  rmSync(sock, { force: true });
  const s = httpServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? "");
      const named = /^([a-z0-9-]+)\.service$/.exec(u.hostname)?.[1];
      if (named) return await toService(service(named), named, u, req, res, go);
      if (!open()) throw new Error("the internet is off for notes");
      if (u.protocol !== "http:") throw new Error("only http and https");
      const up = httpRequest({ host: await publicIp(u.hostname), port: Number(u.port) || 80, path: u.pathname + u.search, method: req.method, headers: { ...req.headers, host: u.host } }, (r) => (res.writeHead(r.statusCode ?? 502, r.headers), r.pipe(res)));
      up.on("error", (e) => (res.headersSent ? res.destroy() : (res.writeHead(502), res.end(e.message))));
      req.pipe(up);
    } catch (e) {
      res.writeHead(403);
      res.end(`a note's code can reach public sites only: ${(e as Error).message}`);
    }
  });
  s.on("connect", async (req, c: Socket, head) => {
    c.on("error", () => {});
    const [host, port] = String(req.url).split(":") as [string, string];
    try {
      if (!open()) throw new Error("the internet is off for notes");
      const up = connect(Number(port) || 443, await publicIp(host), () => (c.write("HTTP/1.1 200 OK\r\n\r\n"), up.write(head), up.pipe(c), c.pipe(up)));
      up.on("error", () => c.destroy());
      c.on("close", () => up.destroy());
    } catch {
      c.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
  });
  s.listen(sock);
  return s;
}

const ANSWER_MAX = 20_000_000;
/** One call to a connected service: to its own host only, over https, the key put in here and taken out of the answer
 *  (some services echo a request back), so neither the code, a saved result nor a log ever holds it. */
async function toService(s: Service | string, name: string, u: URL, req: IncomingMessage, res: ServerResponse, go: typeof httpsRequest): Promise<void> {
  if (typeof s === "string") return void (res.writeHead(403), res.end(s));
  const { host: _h, authorization: _a, cookie: _c, "proxy-connection": _p, "accept-encoding": _e, ...headers } = req.headers;
  const up = go({ host: await publicIp(s.host), servername: s.host, port: 443, path: u.pathname + u.search, method: req.method, headers: { ...headers, host: s.host, ...(s.header && s.value ? { [s.header]: s.value } : {}) } }, (r) => {
    const parts: Buffer[] = [];
    let n = 0;
    r.on("data", (d: Buffer) => ((n += d.length) > ANSWER_MAX ? r.destroy(new Error("the answer is over 20 MB")) : parts.push(d)));
    r.on("error", (e) => (res.writeHead(502), res.end(`${name}: ${e.message}`)));
    r.on("end", () => {
      // A redirect would carry the key to another host: it is handed back, not followed.
      res.writeHead(r.statusCode === undefined || (r.statusCode >= 300 && r.statusCode < 400) ? 502 : r.statusCode, { "content-type": r.headers["content-type"] ?? "text/plain" });
      res.end(without(Buffer.concat(parts).toString("utf8"), s.value));
    });
  });
  up.on("error", (e) => (res.headersSent ? res.destroy() : (res.writeHead(502), res.end(`${name}: ${without(e.message, s.value)}`))));
  req.pipe(up);
}
/** `text` with every form of the key blacked out: as it is, its bare token ("Bearer x"), url-encoded, base64. */
export function without(text: string, value: string | undefined): string {
  if (!value) return text;
  const forms = [value, ...value.split(/\s+/).filter((x) => x.length >= 8)];
  for (const f of new Set(forms.flatMap((x) => [x, encodeURIComponent(x), JSON.stringify(x).slice(1, -1), Buffer.from(x).toString("base64")]))) if (f.length >= 6) text = text.split(f).join("[key]");
  return text;
}

// ---------------------------------------------------------------- one note's session

/** What a file a block read holds now: its content, or for a big one its size and time. */
function fileSig(p: string): string {
  try {
    const st = statSync(p);
    return st.size > 20e6 ? `${st.size}:${st.mtimeMs}` : createHash("sha1").update(readFileSync(p)).digest("hex").slice(0, 12);
  } catch { return "gone"; }
}
function savedResults(dir: string): Result[] {
  try {
    if (isLink(dir) || isLink(join(dir, "results.jsonl"))) return [];
    return parseResults(readFileSync(join(dir, "results.jsonl"), "utf8"));
  } catch {
    return [];
  }
}

class Session {
  v = 1;
  resultsV = 1;
  kernel: Kernel = "off";
  python = "";
  note = "";
  results: Result[];
  live: Record<string, Live> = {};
  private proc: ChildProcess | null = null;
  private pid = 0;
  private gone: (why: string) => void = () => {};
  private queue: Job[] = [];
  private pumping = false;
  private ready: (() => void) | null = null;
  private settle: { missing?: (names: string[]) => void; done?: (r: { ok: boolean; ms: number }) => void } = {};
  /** Which run each name came from in this process: name → that block's signature. */
  private origin = new Map<string, string>();
  private stopping: string | null = null;
  /** This process has pandas (some block imported it). */
  private pandas = false;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private net: Server | null = null;
  private waiters = new Set<() => void>();
  /** The page's blocks when it last ran, and when somebody last looked. */
  private page: string[] = [];
  private seen = Date.now();
  readonly env: string;
  /** The folder of its results. */
  root: string;
  /** Where its way out stands (a scratch run has its own beside the note's). */
  readonly sockDir: string;
  /** `path`: the note, Name.md (or a Name.vc folder). */
  constructor(public path: string, readonly vault: string, private o: RunnerOptions, private analyze: (codes: string[]) => Promise<Analysis[]>, /** Tries code beside the note: nothing it gives is kept. */ private scratch = false) {
    this.root = dataRoot(wordsOf(path));
    this.env = join(o.stateDir, "note-env", createHash("sha256").update(path).digest("hex").slice(0, 16));
    this.sockDir = scratch ? mkdtempSync(join(tmpdir(), "note-try-")) : this.env;
    this.results = this.read();
  }
  /** The file is another one now (the note was renamed, its results came to it). */
  reread(path = this.path): void {
    this.path = path;
    this.root = dataRoot(wordsOf(path));
    this.results = this.read();
    this.resultsV++;
    this.bump();
  }
  private read(): Result[] {
    return savedResults(this.root);
  }
  /** Something others see changed. */
  bump(): void {
    this.v++;
    for (const w of [...this.waiters]) w();
    this.o.changed?.();
  }
  wait(after: number, ms: number): Promise<void> {
    this.seen = Date.now();
    if (this.v > after) return Promise.resolve();
    return new Promise((r) => {
      const w = () => (this.waiters.delete(w), clearTimeout(t), r());
      const t = setTimeout(w, ms);
      this.waiters.add(w);
    });
  }
  state(resultsV: number): RunState {
    return { v: this.v, kernel: this.kernel, python: this.python, note: this.note, live: this.live, resultsV: this.resultsV, ...(resultsV === this.resultsV ? {} : { results: this.results }) };
  }

  /** Queue blocks of the note as it is now (`codes`: every block, top to bottom; `which`: the ones to run). */
  async enqueue(codes: string[], which: number[], above = false): Promise<string[]> {
    if (!this.pumping) this.results = this.read(); // a sync or an undo may have changed the file since
    const names = await this.analyze(codes);
    const all = [...this.results, ...Object.entries(this.live).map(([id, l]) => ({ id, n: l.n, code: l.code }))].filter((r, i, l) => l.findIndex((x) => x.id === r.id) === i);
    const of = matchResults(codes, all);
    const ids = codes.map((c, i) => (of[i]! >= 0 ? all[of[i]!]!.id : hash(`${c}\u0000${i}\u0000${Date.now()}\u0000${Math.random()}`).slice(0, 8)));
    // The page's order now, for results that moved; blocks gone for good give their results up (an undo re-runs).
    this.results = this.results.filter((r) => ids.includes(r.id)).map((r) => ({ ...r, n: ids.indexOf(r.id) }));
    this.names = names;
    this.page = codes;
    if (above) which = this.withAbove(codes, names, which);
    for (const i of which) {
      if (i < 0 || i >= codes.length) continue;
      const id = ids[i]!;
      if (this.queue.some((j) => j.id === id)) continue;
      this.queue.push({ id, n: i, code: codes[i]!, names: names[i]! });
      this.live[id] = { status: "waiting", out: [], code: codes[i]!, n: i };
    }
    this.bump();
    // An open page of this note starts following (an agent's run shows as it happens, not at its end).
    if (!this.scratch) this.o.wrote?.(this.vault, [`${this.root.slice(this.vault.length + 1)}/results.jsonl`]);
    void this.pump();
    return ids;
  }
  private names: Analysis[] = [];
  /** These blocks and, before them, the ones above that make a name they read and have not run as they stand now. */
  private withAbove(codes: string[], names: Analysis[], which: number[]): number[] {
    const { sigs } = pageSignatures(codes.map((code, i) => ({ code, ...names[i]! }))), all = new Set(which), todo = [...which];
    for (let i = todo.pop(); i !== undefined; i = todo.pop()) for (const u of names[i]?.uses ?? []) {
      let k = i - 1;
      while (k >= 0 && !names[k]!.defs.includes(u)) k--;
      if (k >= 0 && !all.has(k) && this.origin.get(u) !== sigs[k]) all.add(k), todo.push(k);
    }
    return [...all].sort((a, b) => a - b);
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (let j = this.queue.shift(); j; j = this.queue.shift()) await this.one(j);
    } finally {
      this.pumping = false;
      if (this.kernel === "busy") this.kernel = "idle";
      this.rest();
      this.bump();
    }
  }
  private say(id: string, say: string): void {
    const l = this.live[id];
    if (l) l.say = say;
    this.bump();
  }

  private async one(j: Job): Promise<void> {
    this.job = j;
    const l = (this.live[j.id] = { status: "running", since: Date.now(), out: [], code: j.code, n: j.n } as Live);
    this.stopping = null;
    this.kernel = this.proc ? "busy" : "starting";
    this.bump();
    let end = { ok: false, ms: 0 };
    try {
      await this.start((s) => this.say(j.id, s));
      const imports = (this.names[j.n] as Analysis | undefined)?.imports ?? (await this.analyze([j.code]))[0]!.imports;
      if (imports.includes("pandas")) this.pandas = true;
      const also = this.pandas ? PANDAS_ASKS.filter(([re]) => re.test(j.code)).map(([, m]) => m) : [];
      if (imports.length + also.length) await this.install(j.id, [...new Set([...imports, ...also])]);
      if (this.stopping) throw new Error(this.stopping);
      delete l.say;
      l.since = Date.now();
      this.kernel = "busy";
      this.bump();
      const guard = this.guard();
      end = await new Promise((done) => {
        this.settle.done = done;
        this.tell({ op: "exec", id: j.id, n: j.n + 1, code: j.code });
      });
      guard();
    } catch (e) {
      l.out.push({ type: "error", name: (e as { title?: string }).title ?? "Could not run", message: String((e as Error).message ?? e), lines: [], trace: String((e as { trace?: string }).trace ?? "") });
    }
    this.settle = {};
    this.explain(j, l.out);
    // What it ran on: its code and the runs its names came from, in this process.
    const from: Record<string, string> = {};
    for (const u of j.names.uses) if (this.origin.has(u)) from[u] = this.origin.get(u)!;
    const sig = signature(j.code, from);
    for (const d of j.names.defs) this.origin.set(d, sig);
    if (end.ok) this.share(j);
    this.save({ id: j.id, n: j.n, code: j.code, sig, ok: end.ok, ms: end.ms, at: new Date().toISOString(), defs: j.names.defs, uses: j.names.uses, ...(j.from ? { from: j.from } : {}), ...(end.ok && j.shared ? { gives: Object.keys(j.shared) } : {}), out: l.out });
    this.job = null;
    delete this.live[j.id];
    if (!end.ok) {
      // What waits behind a failure was asked for with it (Run all): it does not run on half a page.
      for (const q of this.queue) delete this.live[q.id];
      this.queue = [];
    }
    this.bump();
  }

  /** While a block runs. Time alone never ends it: a long honest run is fine, and the page says how long it has been. What
   *  ends it: filling the disk, or half a day with nobody looking. */
  private guard(): () => void {
    const pid = this.pid, wrote = new Map<number, number>(), most = this.o.diskBytes ?? 5e9, away = this.o.awayMs ?? 12 * 3600_000;
    let from = -1;
    const look = () => {
      const up = new Map<number, number>();
      for (const d of readdirSync("/proc")) if (/^\d+$/.test(d)) try { up.set(+d, +/^.*\) \S (\d+)/s.exec(readFileSync(`/proc/${d}/stat`, "utf8"))![1]!); } catch { /* ended */ }
      const ours = (p: number): boolean => { for (let n = 0; p > 1 && n < 50; n++) { if (p === pid) return true; p = up.get(p) ?? 0; } return false; };
      for (const p of up.keys()) if (ours(p)) try { const x = readFileSync(`/proc/${p}/io`, "utf8"); wrote.set(p, +/^write_bytes: (\d+)/m.exec(x)![1]! - +/^cancelled_write_bytes: (\d+)/m.exec(x)![1]!); } catch { /* ended */ }
      const sum = [...wrote.values()].reduce((a, b) => a + b, 0);
      if (from < 0) from = sum;
      const d = statfsSync(this.vault), free = d.bavail * d.bsize;
      if (sum - from > most) this.stop(`It wrote more than ${Math.round(most / 1e8) / 10} GB in one run, so it was stopped before it filled the disk.`);
      else if (free < 1e9 && sum - from > 1e8) this.stop("The disk is nearly full, so it was stopped.");
      else if (Date.now() - this.seen > away) this.stop("It ran for half a day with nobody looking, so it was stopped.");
    };
    if (process.platform !== "linux") return () => {};
    this.seen = Date.now();
    look();
    const t = setInterval(() => { try { look(); } catch (e) { console.warn("[note] guard:", e); } }, this.o.guardMs ?? 3000);
    t.unref?.();
    return () => clearInterval(t);
  }

  /** A NameError about something an earlier block makes, in plain words. */
  private explain(j: Job, out: Output[]): void {
    const e = out.find((x) => x.type === "error");
    if (!e || e.type !== "error" || e.name !== "NameError") return;
    const name = /name '([^']+)' is not defined/.exec(e.message)?.[1];
    const at = name ? this.names.findIndex((x, i) => i < j.n && x.defs.includes(name)) : -1;
    if (at >= 0 && !this.origin.has(name!)) e.hint = `\`${name}\` is made in an earlier block that has not run since Python started. Run the blocks above first.`;
  }

  private job: Job | null = null;
  /** What this note shares with others (share() in its code), beside its results. A name no block on the page shares any
   *  more goes; while a block with share( in it has no good run to go by, what it may have shared stays. */
  private share(j: Job): void {
    const values = j.shared ?? {}, others = matchResults(this.page, this.results).flatMap((k, i) => (i === j.n || !/\bshare\s*\(/.test(this.page[i]!) ? [] : [this.results[k]]));
    const kept = others.some((r) => !r?.gives) ? null : new Set([...others.flatMap((r) => r!.gives!), ...Object.keys(values)]);
    if (this.scratch || !existsSync(wordsOf(this.path))) return;
    const f = join(this.root, "shared.json");
    let had: Record<string, unknown> = {};
    if (!j.shared && !existsSync(f)) return;
    ownDir(this.root);
    if (isLink(f)) rmSync(f);
    try { had = JSON.parse(readFileSync(f, "utf8")); } catch { /* the first */ }
    const next = JSON.stringify(Object.fromEntries(Object.entries({ ...had, ...values }).filter(([k]) => !kept || kept.has(k)).sort(([a], [b]) => (a < b ? -1 : 1))));
    if (next === JSON.stringify(had)) return;
    putFile(`${f}.tmp`, next);
    renameSync(`${f}.tmp`, f);
    this.o.wrote?.(this.vault, [`${this.root.slice(this.vault.length + 1)}/shared.json`]);
  }

  private save(r: Result): void {
    const old = this.results.find((x) => x.id === r.id);
    if (old && !r.ok) r.was = old.was; // (a failure says nothing: what the last good run said still stands)
    else if (old) {
      const say = (x: Result) => numbersIn(x.out.flatMap((o) => (o.type === "text" ? [o.text] : o.type === "table" ? o.rows.flat() : []))).filter(telling), now = say(r);
      const was = [...new Set([...say(old), ...(old.was ?? [])])].filter((n) => !given(n, now) && !now.some((x) => given(x, [n]))).slice(0, 300);
      if (was.length) r.was = was;
    }
    if (this.scratch) return void (this.results = [...this.results.filter((x) => x.id !== r.id), r]);
    const dir = join(this.root, "results");
    const wrote = ["results.jsonl"];
    if (!existsSync(wordsOf(this.path))) return void (this.results = [...this.results.filter((x) => x.id !== r.id), r]); // moved or deleted while it ran
    let k = 0;
    r.out = r.out.map((o) => {
      if (o.type !== "image" || !o.data) return o;
      const ext = o.mime === "image/png" ? "png" : o.mime === "image/jpeg" ? "jpg" : "svg";
      const put = (data: string, name: string): string => {
        ownDir(this.root);
        ownDir(dir);
        putFile(join(this.root, name), Buffer.from(data, "base64"));
        wrote.push(name);
        return name;
      };
      const { data, narrow, ...rest } = o;
      const file = put(data, `results/${r.id}-${++k}.${ext}`);
      return { ...rest, file, ...(narrow?.data ? { narrow: { w: narrow.w, h: narrow.h, file: put(narrow.data, `results/${r.id}-${k}n.${ext}`) } } : {}) };
    });
    this.results = [...this.results.filter((x) => x.id !== r.id), r].sort((a, b) => a.n - b.n);
    if (!existsSync(wordsOf(this.path))) return; // the note was moved or deleted while it ran
    ownDir(this.root);
    const tmp = join(this.root, `.results.${process.pid}.tmp`);
    putFile(tmp, this.results.map((x) => JSON.stringify(x) + "\n").join(""));
    renameSync(tmp, join(this.root, "results.jsonl"));
    const keep = new Set(this.results.flatMap((x) => x.out.flatMap((o) => (o.type === "image" && o.file ? [basename(o.file), ...(o.narrow?.file ? [basename(o.narrow.file)] : [])] : []))));
    if (existsSync(dir) && !isLink(dir)) for (const f of readdirSync(dir)) if (/^[0-9a-z]+-\d+n?\.(png|jpg|svg)$/.test(f) && !keep.has(f)) rmSync(join(dir, f), { force: true });
    this.resultsV++;
    const rel = this.root.slice(this.vault.length + 1);
    this.o.wrote?.(this.vault, wrote.map((f) => `${rel}/${f}`));
  }

  // ---- packages

  private async install(id: string, imports: string[]): Promise<void> {
    const missing = await new Promise<string[]>((r) => {
      this.settle.missing = r;
      this.tell({ op: "missing", id, names: imports });
    });
    for (const name of missing) {
      const pkg = PACKAGE[name] ?? name;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(pkg)) continue;
      this.say(id, `Installing ${pkg}…`);
      // Wheels only: installing never runs a stranger's setup.py on the box, outside the sandbox.
      const r = await run(uv(), ["pip", "install", "--python", join(this.env, "bin", "python"), "--only-binary", ":all:", "--compile-bytecode", "--color", "never", pkg]);
      if (r.code !== 0) {
        const none = /not found in the package registry|was not found|No solution found[\s\S]*(no versions|not found)/i.test(r.err) && !/no wheels|only-binary|building/i.test(r.err);
        const wheels = /no wheels|--only-binary|building source distributions is disabled|no usable wheels/i.test(r.err);
        const offline = /dns error|failed to fetch|connect error|timed out/i.test(r.err);
        const why = offline ? "The box could not reach PyPI." : wheels ? `The package ${pkg} exists but has no ready-made build for this Python (${this.python}).` : none ? `There is no package called ${pkg} on PyPI. Check the spelling, or if it is your own file, put ${name}.py next to this note.` : `Installing ${pkg} failed.`;
        throw Object.assign(new Error(why), { title: `No module named ${name}`, trace: r.err.trim() });
      }
      this.freeze();
    }
  }
  private freeze(): void {
    const p = spawn(uv(), ["pip", "freeze", "--python", join(this.env, "bin", "python")], { stdio: ["ignore", "pipe", "ignore"] });
    let s = "";
    p.stdout!.on("data", (d) => (s += d));
    p.on("error", () => {});
    p.on("close", (c) => {
      if (c === 0 && s.trim() && existsSync(wordsOf(this.path))) (ownDir(this.root), putFile(join(this.root, "env.txt"), s));
    });
  }

  // ---- the process

  private tell(m: object): void {
    this.proc?.stdin?.write(JSON.stringify(m) + "\n");
  }
  private async start(say: (s: string) => void): Promise<void> {
    if (this.idle) clearTimeout(this.idle);
    if (this.proc) return;
    say("Starting Python…");
    const py = join(this.env, "bin", "python");
    if (!existsSync(py)) {
      mkdirSync(dirname(this.env), { recursive: true });
      const r = await run(uv(), ["venv", "--no-project", "--python", process.env.VC_PYTHON ?? "python3", this.env]);
      if (r.code !== 0) throw Object.assign(new Error("Python could not be set up on the box."), { trace: r.err.trim() });
      const had = join(this.root, "env.txt");
      if (existsSync(had)) {
        say("Installing this note's packages…");
        const i = await run(uv(), ["pip", "install", "--python", py, "--only-binary", ":all:", "--compile-bytecode", "-r", had]);
        if (i.code !== 0) console.warn("[note] env.txt did not install; packages will come as they are imported:", i.err.slice(-300));
      }
    }
    const sock = join(this.sockDir, "net.sock");
    const args = sandbox({ here: this.o.here, env: this.env, vault: this.vault, cwd: dirname(this.path), also: this.scratch ? this.sockDir : undefined, readonly: this.scratch });
    if (args) this.net = egress(sock, () => this.o.net?.() ?? true, (name) => {
      const s = this.o.services?.()[name], me = this.path.slice(this.vault.length + 1);
      return !s ? `No service called ${name} is connected.` : s.notes !== "*" && !s.notes.includes(me) ? `This note is not allowed to use ${name}.` : s;
    });
    const cmd = [...(args ?? []), py, "-u", join(this.o.here, "kernel.py")];
    const p = (this.proc = spawn(cmd[0]!, cmd.slice(1), {
      cwd: dirname(this.path),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: `${join(this.env, "bin")}:/usr/bin:/bin`, HOME: "/tmp", LANG: "C.UTF-8", MPLBACKEND: "module://note_backend", MPLCONFIGDIR: "/tmp/mpl", PYTHONPATH: this.o.here, PYTHONDONTWRITEBYTECODE: "1", LD_LIBRARY_PATH: wheelLibs(), NOTE_FONT: chartFont(), NOTE_VAULT: this.vault, ...(args ? { NOTE_PROXY_SOCK: sock } : {}), ...(process.env.SSL_CERT_FILE ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : existsSync("/etc/ssl/certs/ca-certificates.crt") ? { SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt" } : {}) },
    }));
    this.pid = p.pid ?? 0;
    let buf = "", err = "";
    p.stdout!.setEncoding("utf8").on("data", (d: string) => {
      buf += d;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          this.heard(JSON.parse(line));
        } catch { /* not ours */ }
      }
    });
    p.stderr!.on("data", (d) => (err = (err + d).slice(-4000)));
    p.stdin!.on("error", () => {});
    const gone = (this.gone = (why: string) => {
      if (this.proc !== p) return;
      this.proc = null;
      this.net?.close();
      this.kernel = "off";
      this.origin.clear();
      const l = Object.values(this.live).find((x) => x.status === "running");
      if (l && this.settle.done) l.out.push({ type: "error", name: this.stopping ? "Stopped" : "Python stopped", message: this.stopping ?? why, lines: [], trace: err.trim() });
      this.settle.done?.({ ok: false, ms: 0 });
      this.settle.missing?.([]);
      this.ready?.();
      this.bump();
    });
    p.on("error", (e) => gone(e.message));
    p.on("exit", (code, sig) => gone(sig === "SIGKILL" || code === 137 ? "It was ended by the box, most likely for using too much memory. Its variables are gone; the saved results stay." : `It ended (${sig ?? code}). Its variables are gone; the saved results stay.`));
    await new Promise<void>((r, no) => {
      const t = setTimeout(() => no(new Error("Python did not start in 30 s.")), 30_000);
      this.ready = () => (clearTimeout(t), (this.ready = null), r());
    });
    if (!this.proc) throw Object.assign(new Error("Python did not start on the box."), { trace: err.trim() });
  }
  private heard(m: any): void {
    if (m.ev === "ready") return (this.python = m.python), this.ready?.();
    if (m.ev === "missing") return this.settle.missing?.(m.names);
    if (m.ev === "done") return this.settle.done?.({ ok: m.ok, ms: m.ms });
    if (m.ev === "share" && this.job?.id === m.id) return void (this.job!.shared = { ...this.job!.shared, ...m.values });
    if (m.ev === "read" && this.job?.id === m.id) {
      for (const p of (m.files as string[]).slice(0, 200)) if (typeof p === "string" && within(this.vault, p)) this.job!.from = { ...this.job!.from, [relative(this.vault, p)]: fileSig(p) };
      return;
    }
    if (m.ev === "used" && this.job?.id === m.id) return void (this.job!.from = { ...this.job!.from, [m.note]: hash(m.text) });
    const l = this.live[m.id];
    if (m.ev !== "out" || !l) return;
    const o = m.out as Output, last = l.out[l.out.length - 1];
    if (o.type === "text" && last?.type === "text" && last.name === o.name) last.text += o.text;
    else l.out.push(o);
    this.bump();
  }
  private rest(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop("It rested after half an hour without a run."), this.o.idleMs ?? 30 * 60_000);
    this.idle.unref?.();
  }

  /** Stop what runs (and what waits), keep the variables. */
  interrupt(): void {
    for (const q of this.queue) delete this.live[q.id];
    this.queue = [];
    if (this.pumping) {
      this.stopping = "you stopped it";
      if (this.pid && this.proc) try { sigint(this.pid); } catch { /* gone */ }
    }
    this.bump();
  }
  /** End the process: the next run starts clean. Results stay. */
  stop(why = "Python was restarted."): void {
    for (const q of this.queue) delete this.live[q.id];
    this.queue = [];
    this.note = why;
    const p = this.proc;
    if (this.pumping) this.stopping = why;
    if (p?.pid) try { process.kill(-p.pid, "SIGKILL"); } catch { /* gone */ }
    // Gone at once, not when the exit is heard: a run asked for right after starts a new process.
    if (p) this.gone(why);
    else this.bump();
  }
}

/** Ctrl+C for the code only: bwrap is the parent, python its descendant (a signal to bwrap would end them all). */
function sigint(pid: number): void {
  const kids = (p: number): number[] => {
    try {
      return readFileSync(`/proc/${p}/task/${p}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  let at = pid;
  for (let i = 0; i < 6; i++) {
    if (readFileSync(`/proc/${at}/cmdline`, "utf8").split("\0").some((a, k) => k < 1 && /python/.test(basename(a)))) break;
    const next = kids(at)[0];
    if (!next) break;
    at = next;
  }
  process.kill(at, "SIGINT");
}

/** The sandbox the code runs in: it sees the vault (it can read and write there, as Carl's own scripts would), its
 *  packages and the system's libraries; not the home, the keys, other vaults, the vault's history or chats, the box's
 *  server or the local network. Null: no bubblewrap here (not Linux): the caller says so. */
export function sandbox(o: { here: string; env: string; vault: string; cwd: string; /** One more folder it sees. */ also?: string; /** The vault cannot be written (a scratch run). */ readonly?: boolean }): string[] | null {
  const bw = findBwrap();
  if (!bw) {
    if (process.env.VC_SANDBOX_UNSAFE === "1") return null;
    throw new Error("The box has no sandbox (bubblewrap), so code is not run.");
  }
  const ro = ["/nix", "/usr", "/bin", "/lib", "/lib64", "/etc/ssl", "/etc/static", "/etc/profiles", "/run/current-system", "/etc/fonts", "/etc/localtime"].filter((d) => existsSync(d));
  const hidden = [".git", ".vault-chat"].map((d) => join(o.vault, d)).filter((d) => existsSync(d) && statSync(d).isDirectory());
  return [
    bw, "--unshare-all", "--die-with-parent", "--new-session", "--proc", "/proc", "--dev", "/dev", "--size", "2000000000", "--tmpfs", "/tmp",
    ...ro.flatMap((d) => ["--ro-bind", d, d]),
    o.readonly ? "--ro-bind" : "--bind", o.vault, o.vault, ...(o.also ? ["--ro-bind", o.also, o.also] : []), ...hidden.flatMap((d) => ["--tmpfs", d]),
    "--ro-bind", o.env, o.env, "--ro-bind", o.here, o.here,
    "--chdir", o.cwd, "--",
  ];
}

// ---------------------------------------------------------------- the runner

type Analysis = Names & { imports: string[]; error: string | null };

export class NoteRunner {
  private sessions = new Map<string, Session>();
  private an: { p: ChildProcess; seq: number; wait: Map<number, (a: Analysis[]) => void> } | null = null;
  private cache = new Map<string, Analysis>();
  private subs = new Set<() => void>();
  private o: RunnerOptions;
  constructor(o: RunnerOptions) {
    this.o = { ...o, changed: () => (o.changed?.(), this.subs.forEach((f) => f())) };
  }
  onChange(fn: () => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }
  /** The notes with a session: whether Python is up, what runs. */
  list(vault: string): { note: string; python: Kernel; running: number }[] {
    return [...this.sessions.values()].filter((s) => s.vault === vault).map((s) => ({ note: s.path.slice(vault.length + 1), python: s.kernel, running: Object.keys(s.live).length }));
  }

  /** `root`: the note on disk (…/Name.md), inside `vault`. */
  session(vault: string, root: string): Session {
    let s = this.sessions.get(root);
    if (!s) {
      // Renamed in its folder with its Python up: the same process goes on, its variables with it.
      const ids = new Set(savedResults(dataRoot(wordsOf(root))).map((r) => r.id));
      const was = [...this.sessions.values()].find((x) => x.kernel !== "off" && dirname(x.path) === dirname(root) && !existsSync(wordsOf(x.path)) && !existsSync(x.root) && x.results.some((r) => ids.has(r.id)));
      if (was) {
        this.sessions.delete(was.path);
        was.reread(root);
        this.sessions.set(root, (s = was));
      }
    }
    if (!s) this.sessions.set(root, (s = new Session(root, vault, this.o, (c) => this.analyze(c))));
    return s;
  }
  /** Names each block makes and reads (parsed in a helper that never runs code). */
  async analyze(codes: string[]): Promise<Analysis[]> {
    const need = [...new Set(codes.filter((c) => !this.cache.has(c)))];
    if (need.length) {
      const got = await new Promise<Analysis[]>((r) => {
        if (!this.an) {
          const p = spawn(process.env.VC_PYTHON ?? "python3", ["-I", "-u", join(this.o.here, "kernel.py"), "--analyze"], { stdio: ["pipe", "pipe", "ignore"] });
          const an = (this.an = { p, seq: 0, wait: new Map() });
          let buf = "";
          p.stdout!.setEncoding("utf8").on("data", (d: string) => {
            buf += d;
            for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
              const m = JSON.parse(buf.slice(0, i)) as { id: number; out: Analysis[] };
              buf = buf.slice(i + 1);
              an.wait.get(m.id)?.(m.out);
              an.wait.delete(m.id);
            }
          });
          const gone = () => {
            if (this.an === an) this.an = null;
            for (const w of an.wait.values()) w([]);
          };
          p.on("error", gone);
          p.on("close", gone);
          p.stdin!.on("error", () => {});
        }
        const id = ++this.an.seq;
        this.an.wait.set(id, r);
        this.an.p.stdin!.write(JSON.stringify({ id, codes: need }) + "\n");
      });
      need.forEach((c, i) => got[i] && this.cache.set(c, got[i]!));
      if (this.cache.size > 4000) for (const k of [...this.cache.keys()].slice(0, 1000)) this.cache.delete(k);
    }
    return codes.map((c) => this.cache.get(c) ?? { defs: [], uses: [], imports: [], error: "not analysed" });
  }

  /** Run blocks of a note: `codes` as the editor has them, or (an agent) the file's own; `which`: indexes, or "all". */
  async run(vault: string, root: string, codes: string[] | null, which: number[] | "all", above = false): Promise<{ ids: string[]; v: number }> {
    const c = codes ?? pythonBlocks(readFileSync(wordsOf(root), "utf8")).map((b) => b.code);
    const s = this.session(vault, root);
    const ids = await s.enqueue(c, which === "all" ? c.map((_, i) => i) : which, above);
    return { ids, v: s.v };
  }
  /** The note as an agent reads it after a run: each block's state in words, images by file. */
  async report(vault: string, root: string): Promise<unknown> {
    const s = this.session(vault, root);
    while (Object.keys(s.live).length) await s.wait(s.v, 10_000);
    const blocks = pythonBlocks(readFileSync(wordsOf(root), "utf8"));
    const names = await this.analyze(blocks.map((b) => b.code));
    const { sigs } = pageSignatures(blocks.map((b, i) => ({ code: b.code, ...names[i]! })));
    const of = matchResults(blocks.map((b) => b.code), s.results);
    return {
      python: s.kernel,
      blocks: blocks.map((b, i) => {
        const r = s.results[of[i]!];
        if (!r) return { block: i + 1, line: b.line, state: "never run" };
        return { block: i + 1, line: b.line, state: r.sig !== sigs[i] ? "out of date" : r.ok ? "ok" : "failed", ms: r.ms, out: r.out.map(brief) };
      }),
    };
  }
  /** Code tried beside a note (an agent finding its answer): the note's own blocks first, then it, in a process of its
   *  own that is ended after. Nothing is saved and the note's variables are untouched. */
  async try(vault: string, note: string, codes: string[], code: string, ms = 60_000): Promise<unknown> {
    const s = new Session(note, vault, { ...this.o, wrote: undefined, changed: undefined }, (c) => this.analyze(c), true);
    s.results = [];
    const end = setTimeout(() => s.stop(`It took over ${ms / 1000} s.`), ms);
    try {
      await s.enqueue([...codes, code], [...codes.keys(), codes.length]);
      while (Object.keys(s.live).length) await s.wait(s.v, 10_000);
      const r = s.results.find((x) => x.n === codes.length), bad = s.results.find((x) => !x.ok);
      return r ? { ok: r.ok, ms: r.ms, out: r.out.map(brief) } : { ok: false, error: `block ${(bad?.n ?? 0) + 1} of the note failed first`, out: bad?.out.map(brief) };
    } finally {
      clearTimeout(end);
      s.stop();
      rmSync(s.sockDir, { recursive: true, force: true });
    }
  }

  // ---- notes that stand on other notes (use("Prices") in one, share(…) in the other)

  /** Every note here that used another, and what it had from it. */
  private async links(vault: string): Promise<Map<string, Record<string, string>>> {
    const out = new Map<string, Record<string, string>>(), todo = [vault];
    for (let n = 0; todo.length && n < 30_000; n++) {
      const dir = todo.pop()!;
      for (const k of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!k.isDirectory() || k.name.startsWith(".") || k.name === "node_modules") continue;
        const p = join(dir, k.name);
        if (!k.name.endsWith(".files")) { todo.push(p); continue; }
        const from = Object.assign({}, ...savedResults(p).map((r) => r.from ?? {})) as Record<string, string>;
        if (Object.keys(from).length && existsSync(`${p.slice(0, -6)}.md`)) out.set(`${p.slice(vault.length + 1, -6)}.md`, from);
      }
    }
    return out;
  }
  private sharedNow(vault: string, note: string): string {
    if (!/\.md$/i.test(note) || existsSync(join(vault, note)) && !existsSync(join(dataRoot(join(vault, note)), "shared.json"))) return within(vault, join(vault, note)) ? fileSig(join(vault, note)) : "";
    const f = join(dataRoot(join(vault, note)), "shared.json");
    if (!within(vault, f) || isLink(f)) return "";
    try { return hash(readFileSync(f, "utf8")); } catch { return ""; }
  }
  /** What this note stands on and what stands on it, nearest first; `stale`: something under it changed since it ran. */
  async network(vault: string, note: string): Promise<{ uses: { note: string; stale: boolean }[]; usedBy: { note: string; stale: boolean }[] }> {
    const all = await this.links(vault), me = note.slice(vault.length + 1);
    const memo = new Map<string, boolean>();
    const stale = (n: string): boolean => {
      if (memo.has(n)) return memo.get(n)!;
      memo.set(n, false); // (a circle ends here)
      const v = Object.entries(all.get(n) ?? {}).some(([o, h]) => this.sharedNow(vault, o) !== h || stale(o));
      memo.set(n, v);
      return v;
    };
    const usedBy: string[] = [];
    for (let at = [me]; at.length; ) {
      at = [...all].filter(([n, f]) => n !== me && !usedBy.includes(n) && at.some((x) => x in f)).map(([n]) => n);
      usedBy.push(...at);
    }
    return { uses: Object.entries(all.get(me) ?? {}).map(([n, h]) => ({ note: n, stale: this.sharedNow(vault, n) !== h || stale(n) })), usedBy: usedBy.map((n) => ({ note: n, stale: stale(n) })) };
  }
  /** Run again every note that stands on this one and is out of date, each after what it stands on. */
  async update(vault: string, note: string): Promise<{ ran: string[]; failed: string[] }> {
    const ran: string[] = [], failed: string[] = [];
    for (;;) {
      const all = await this.links(vault), { usedBy } = await this.network(vault, note);
      const next = usedBy.find((n) => n.stale && !ran.includes(n.note) && !failed.includes(n.note) && !Object.keys(all.get(n.note)!).some((o) => usedBy.some((x) => x.note === o && x.stale && !failed.includes(o) && !ran.includes(o))));
      if (!next) return { ran, failed };
      const p = join(vault, next.note);
      await this.run(vault, p, null, "all");
      const r = (await this.report(vault, p)) as { blocks: { state: string }[] };
      (r.blocks.some((b) => b.state === "failed") ? failed : ran).push(next.note);
    }
  }
  /** Results left behind when something else than the app moved, renamed or copied this note: the ones that know its code,
   *  in this vault or another one here. The old note is gone: they move; it is still there: they are copied. */
  async find(vault: string, note: string, codes: string[]): Promise<boolean> {
    const mine = dataRoot(wordsOf(note));
    if (mine === note || !codes.some((c) => c.trim()) || knows(codes, savedResults(mine)) > 0) return false;
    type Left = { dir: string; gone: boolean; score: number; at: number };
    let best = null as Left | null;
    for (const v of [vault, ...(this.o.vaults?.() ?? []).filter((x) => x !== vault)]) {
      const todo = [v];
      for (let n = 0; todo.length && n < 30_000; n++) {
        const dir = todo.pop()!;
        const kids = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const k of kids) {
          if (!k.isDirectory() || k.name.startsWith(".") || k.name === "node_modules") continue;
          const p = join(dir, k.name);
          if (!k.name.endsWith(".files") || !existsSync(join(p, "results.jsonl"))) {
            todo.push(p);
            continue;
          }
          if (p === mine) continue;
          const c = { dir: p, gone: v === vault && !existsSync(`${p.slice(0, -6)}.md`), score: knows(codes, savedResults(p)), at: statSync(join(p, "results.jsonl")).mtimeMs };
          if (c.score >= 0.5 && (!best || (c.gone !== best.gone ? c.gone : c.score !== best.score ? c.score > best.score : c.at > best.at))) best = c;
        }
      }
      if (best) break;
    }
    if (!best || !existsSync(wordsOf(note))) return false;
    // (what stood here knew none of this code: another note's, whose name this one took)
    if (isLink(mine)) rmSync(mine);
    rmSync(join(mine, "results.jsonl"), { force: true });
    rmSync(join(mine, "results"), { recursive: true, force: true });
    if (best.gone && !existsSync(mine)) renameSync(best.dir, mine);
    else {
      cpSync(best.dir, mine, { recursive: true });
      if (best.gone) rmSync(best.dir, { recursive: true, force: true });
    }
    const s = this.session(vault, note);
    s.reread();
    this.o.wrote?.(vault, [`${mine.slice(vault.length + 1)}/results.jsonl`]);
    return true;
  }
  /** The note moved: its session ends (the next run starts one at the new place; the results went with the folder). */
  close(root: string): void {
    this.sessions.get(root)?.stop();
    this.sessions.delete(root);
  }
  closeAll(): void {
    for (const k of [...this.sessions.keys()]) this.close(k);
    this.an?.p.kill();
  }
}
function brief(o: Output): unknown {
  if (o.type === "text") return o.text.length > 1500 ? `${o.text.slice(0, 700)}\n… ${o.text.length - 1400} more characters …\n${o.text.slice(-700)}` : o.text;
  if (o.type === "image") return { image: o.file };
  if (o.type === "table") return { table: o.shape, columns: o.columns, first: o.rows.slice(0, 5) };
  if (o.type === "error") return { error: `${o.name}: ${o.message}`, ...(o.hint ? { hint: o.hint } : {}), lines: o.lines };
  return { html: `${o.html.length} characters` };
}
