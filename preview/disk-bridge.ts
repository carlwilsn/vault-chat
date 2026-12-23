// The preview's local bridge to a REAL folder (dev only; the scenario is `disk`, scenarios/disk.ts). The preview's vault
// normally lives in the page's memory; with this, its file commands act on a real directory, so a real agent, a shell or
// a Python process can work on the same files. Nothing here is imported by the app.
//
//   node --import tsx preview/disk-bridge.ts --vault <dir> [--port 18990]
//   VC_REALBOX=http://127.0.0.1:18990 VC_PREVIEW_BASES='{"disk":{"vaultName":"notes","dirs":[]}}' node preview/serve.mjs --port 18991
//
// Served: the vault's file commands (server/commands/fs.ts, the box's own ports, plus the few desktop ones), files as
// bytes, a long poll of changes made by anyone but the page (as the box's file_changed), and the box's `.vc` routes.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fsCommands } from "../server/commands/fs";
import { AppHost } from "../server/apps/host";
import { appsRoute } from "../server/apps/routes";
import { workersSource } from "../server/apps/workers";
import { NoteRunner } from "../server/livenote/runner";
import { pythonRoute } from "../server/livenote/routes";
import { NoteAsks } from "../server/livenote/ask";
import { within } from "../server/livenote/within";
import { webLook } from "./webLook";
import { askMail } from "./askMail";
import { claudeApp, claudeSide, OFF, type Claude } from "./claudeAsks";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1]! : d;
};
const VAULT = resolve(arg("vault") ?? ".");
const PORT = Number(arg("port", "18990"));
if ([8848, 8857, 1497, 1498, 1499].includes(PORT)) throw new Error("that port is in use by the live box");
mkdirSync(VAULT, { recursive: true });
/** The vault's path as the page knows it (preview/runtime/boot.ts vaultPathFor). */
const PAGE = arg("page", "/home/carl/vaults/notes")!;

const toDisk = (p: unknown) => {
  const s = String(p ?? "");
  if (s !== PAGE && !s.startsWith(PAGE + "/")) throw `outside the test vault: ${s}`;
  const d = resolve(VAULT + s.slice(PAGE.length));
  if ((d !== VAULT && !d.startsWith(VAULT + "/")) || !within(VAULT, d)) throw `outside the test vault: ${s}`;
  return d;
};
const toPage = <T,>(v: T): T => {
  if (typeof v === "string") return (v.startsWith(VAULT) ? PAGE + v.slice(VAULT.length) : v) as T;
  if (Array.isArray(v) && typeof v[0] !== "number") return v.map(toPage) as T;
  if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "text" ? x : toPage(x)])) as T;
  return v;
};

/** The page's own writes, so the watch does not echo them back. */
const own = new Map<string, number>();
const changed: { n: number; rel: string }[] = [];
let n = 0;
const waiters = new Set<() => void>();
const touched = (rel: string) => {
  if (!rel || rel.startsWith(".git") || rel.endsWith(".tmp")) return;
  apps.changed(rel); // (every write, the page's own too: an app's state is what the file says)
  if (Date.now() - (own.get(rel) ?? 0) < 400) return;
  if (changed.length && changed[changed.length - 1]!.rel === rel && !waiters.size) return;
  changed.push({ n: ++n, rel });
  for (const w of [...waiters]) w();
};
// Each folder on its own: Node's recursive watch hears nothing more of a file once it was replaced by a rename (as apps save).
const watched = new Map<string, FSWatcher>();
function follow(dir: string, told: boolean): void {
  if (watched.has(dir) || /(^|\/)(\.git|node_modules)$/.test(dir)) return;
  try {
    const w = watch(dir, (_e, f) => {
      const p = join(dir, String(f ?? ""));
      if (!f) return;
      touched(relative(VAULT, p).replace(/\\/g, "/"));
      const is = lstatSync(p, { throwIfNoEntry: false });
      if (!is) for (const [d, x] of [...watched]) if (d === p || d.startsWith(p + "/")) x.close(), watched.delete(d); // (gone; one of its name may come again)
      if (is?.isDirectory() && !watched.has(p)) follow(p, true);
    });
    w.on("error", () => (w.close(), watched.delete(dir)));
    watched.set(dir, w);
    w.on("close", () => watched.get(dir) === w && watched.delete(dir));
    for (const k of readdirSync(dir, { withFileTypes: true })) {
      if (k.isDirectory()) follow(join(dir, k.name), told);
      else if (told) touched(relative(VAULT, join(dir, k.name)).replace(/\\/g, "/")); // written before its folder was followed
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[disk-bridge] watch:", e); }
}
setTimeout(() => follow(VAULT, false), 0); // (once the apps below are there)

const desktop: Record<string, (a: any) => unknown> = {
  path_exists: ({ path }) => existsSync(path),
  create_dir: ({ path }) => void mkdirSync(path, { recursive: true }),
  rename_path: ({ from, to }) => {
    if (existsSync(to)) throw `already exists: ${to}`;
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
    return null;
  },
  copy_path: ({ from, to }) => void cpSync(from, to, { recursive: true }),
  write_binary_file_unique: ({ dir, name, bytes }) => {
    mkdirSync(dir, { recursive: true });
    let p = join(dir, name);
    for (let i = 1; existsSync(p); i++) p = join(dir, name.replace(/(\.[^.]*)?$/, (e: string) => `-${i}${e}`));
    writeFileSync(p, Buffer.from(bytes));
    return p;
  },
};
const PATHS = ["path", "from", "to", "dir", "vault", "cwd"];
function disk(cmd: string, args: Record<string, any>): unknown {
  const a = { ...args };
  for (const k of PATHS) if (typeof a[k] === "string") a[k] = toDisk(a[k]);
  for (const k of ["path", "from", "to"]) if (a[k] && /^(write|delete|edit|rename|copy)/.test(cmd)) own.set(relative(VAULT, a[k]), Date.now());
  const fn = desktop[cmd] ?? fsCommands[cmd];
  if (!fn) throw `not a file command: ${cmd}`;
  return toPage(fn(a as never)) ?? null;
}

const body = async (req: IncomingMessage) => {
  const c: Buffer[] = [];
  for await (const x of req) c.push(x as Buffer);
  return c.length ? JSON.parse(Buffer.concat(c).toString("utf8")) : {};
};
const json = (res: ServerResponse, status: number, v: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(v));
};
const MIME: Record<string, string> = { ".mp4": "video/mp4", ".webm": "video/webm", ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".mp3": "audio/mpeg" };

const net = !process.argv.includes("--no-net");
/** The box's own runner and routes, not a stand-in: what server/http.ts serves, on this folder. */
const runner = new NoteRunner({
  here: resolve(import.meta.dirname, "../server/livenote"),
  stateDir: resolve(arg("state", join(VAULT, "..", "disk-bridge-state"))!),
  net: () => net,
  // Connected services: --services <file> {name: {host, header?, env?, notes}}. The key itself is read from the environment
  // by its name, never from the file.
  services: () => {
    const f = arg("services");
    if (!f || !existsSync(f)) return {};
    const all = JSON.parse(readFileSync(f, "utf8")) as Record<string, { host: string; header?: string; env?: string; prefix?: string; notes: string[] | "*" }>;
    return Object.fromEntries(Object.entries(all).map(([k, s]) => [k, { host: s.host, header: s.header, notes: s.notes, value: s.env && process.env[s.env] ? (s.prefix ?? "") + process.env[s.env] : undefined }]));
  },
  wrote: (_v, paths) => {
    for (const rel of paths) {
      own.set(rel, Date.now()); // announced once, here
      changed.push({ n: ++n, rel });
    }
    for (const w of [...waiters]) w();
  },
});
/** Who answers Ctrl+K: a real Claude Code (--asks <model>), signed in by the CLAUDE_CONFIG_DIR this process alone is given;
 *  or, for tests, whoever reads the mailboxes (--mail, --ask); or nobody, and each question is told so at once. */
const claude: Claude | null = arg("asks") ? {
  model: arg("asks")!, cli: arg("cli"), cwd: VAULT, effort: arg("effort") as "low" | undefined, ...(arg("ask-limit") ? { limitMs: Number(arg("ask-limit")) } : {}),
  env: () => Object.fromEntries(Object.entries(process.env).filter(([k]) => k === "CLAUDE_CONFIG_DIR" || !/^CLAUDE|KEY|TOKEN|SECRET/.test(k))),
} : null;
const sides = claude && claudeSide(claude);
const noteAsks = arg("asks") || arg("mail") ? new NoteAsks({
  ...(arg("mail") ? { by: askMail(resolve(arg("mail")!)) } : {}), // a test hookup: agents somebody else runs answer, through this folder
  wrote: (paths) => wrote(paths), runner, vault: VAULT, model: () => claude!.model, effort: () => claude!.effort, cli: claude?.cli, limitMs: claude?.limitMs, env: () => claude!.env(),
  log: (l) => appendFileSync(join(resolve(arg("state")!), "asks.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...l }) + "\n"),
}) : undefined;
/** The vault's apps (server/apps/host.ts): real, as the runner above. --vaults '{"Research":"/dir"}': where a copy may go. */
const wrote = (paths: string[]) => {
  for (const rel of paths) (own.set(rel, Date.now()), changed.push({ n: ++n, rel }));
  for (const w of [...waiters]) w();
};
// --workers '{"configDir":…,"threads":…,"events":[…],"ships":…}': the box's own agents, read only (server/apps/workers.ts).
const sources = arg("workers") ? { "box:workers": workersSource(JSON.parse(arg("workers")!)) } : {};
// Ctrl+K inside an app: as the side thread below, a file in --ask <dir>/apps that whoever answers (server/apps/cli.mjs
// asks) takes; its `listening` file says someone does.
async function askAgent(q: Parameters<typeof claudeApp>[3]): Promise<string> {
  if (claude) return claudeApp(claude, apps, VAULT, q);
  if (!arg("ask")) throw new Error(OFF);
  const dir = join(arg("ask", "/nowhere")!, "apps"), ear = join(dir, "listening");
  if (!existsSync(ear) || Date.now() - statSync(ear).mtimeMs > 60_000) throw new Error("No agent is listening in this mockup now.");
  const f = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  writeFileSync(`${f}.json`, JSON.stringify(q));
  for (const t = Date.now(); Date.now() - t < 280_000; await new Promise((r) => setTimeout(r, 60))) if (existsSync(`${f}.answer`)) return readFileSync(`${f}.answer`, "utf8");
  throw new Error("The agent did not answer.");
}
const apps = new AppHost({ vault: VAULT, stateDir: join(resolve(arg("state", join(VAULT, "..", "disk-bridge-state"))!), "apps"), wrote, log: console.error, sources, ask: askAgent, ports: JSON.parse(arg("app-ports", "[0,0]")!), ...(arg("app-ports") ? { under: (port: number) => `/program/${port}/` } : {}) });
apps.start();
const VAULTS = JSON.parse(arg("vaults", "{}")!) as Record<string, string>;
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => (runner.closeAll(), apps.close(), process.exit(0)));

/** Ctrl+K's side thread. This test instance is signed in to no model, so a request is put in --ask <dir>/<id>.json and
 *  whoever answers it (an agent beside the preview) writes <id>.answer.json: {text, proposals: [{newText, …}]}. */
const ASK = arg("ask");
let asks = 0;
async function side(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (sides) {
    const [, , , , id, stop] = url.pathname.split("/");
    if (req.method === "POST") return json(res, 200, id ? (stop && sides.stop(id), { ok: true }) : sides.start(await body(req)));
    const s = await sides.poll(id!, Number(url.searchParams.get("after") ?? 0), 20_000);
    return s ? json(res, 200, s) : json(res, 404, { error: "that question is gone" });
  }
  if (!ASK) return json(res, 503, { error: OFF });
  if (req.method === "POST" && url.pathname === "/api/v1/side") {
    const id = `ask${++asks}-${Date.now()}`;
    mkdirSync(ASK, { recursive: true });
    writeFileSync(join(ASK, `${id}.json`), JSON.stringify(await body(req), null, 1));
    return json(res, 200, { id, v: 0 });
  }
  const id = url.pathname.split("/")[4]!;
  const f = join(ASK, `${id}.answer.json`);
  if (req.method === "POST") { // stopped: whoever waits for it is told so (else its polls go on, and six of them block the page's requests)
    if (url.pathname.endsWith("/stop") && !existsSync(f)) mkdirSync(ASK, { recursive: true }), writeFileSync(f, JSON.stringify({ text: "", proposals: [] }));
    return json(res, 200, { ok: true });
  }
  for (const t = Date.now(); !existsSync(f) && Date.now() - t < 20_000; ) await new Promise((r) => setTimeout(r, 100));
  if (!existsSync(f)) return json(res, 200, { text: "", v: 0, done: false });
  json(res, 200, { v: 1, done: true, error: null, ...JSON.parse(readFileSync(f, "utf8")) });
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  try {
    if (url.pathname === "/disk") {
      const { cmd, args } = await body(req);
      try { return json(res, 200, { ok: disk(cmd, args) }); } catch (e) {
        // A file that is not there yet (a note never run has no results) is an answer, not a fault of the bridge.
        if (/^(read|list|edit|delete)_/.test(cmd) && typeof args?.path === "string" && !existsSync(toDisk(args.path))) return json(res, 200, { error: `not there: ${args.path}` });
        throw e;
      }
    }
    if (url.pathname === "/raw") {
      const p = toDisk(url.searchParams.get("path"));
      const b = readFileSync(p); // (first: a file that is not there must not throw after the head is sent, which ends the bridge)
      const type = MIME[extname(p).toLowerCase()] ?? "application/octet-stream", r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      if (!r || Number(r[1]) >= b.length) return void (res.writeHead(200, { "content-type": type, "accept-ranges": "bytes" }), res.end(b));
      const from = Number(r[1]), to = Math.min(r[2] ? Number(r[2]) : b.length - 1, b.length - 1); // (a part: how a film is moved through)
      res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${from}-${to}/${b.length}`, "content-length": to - from + 1 });
      return void res.end(b.subarray(from, to + 1));
    }
    if (url.pathname === "/watch") {
      const after = Number(url.searchParams.get("after") ?? -1);
      if (after < 0) return json(res, 200, { n, paths: [] });
      if (n <= after) await new Promise<void>((r) => { const w = () => (waiters.delete(w), r()); waiters.add(w); setTimeout(w, 20_000); });
      return json(res, 200, { n, paths: [...new Set(changed.filter((c) => c.n > after).map((c) => c.rel))] });
    }
    if (url.pathname === "/api/v1/vault/file" && req.method === "GET") {
      const p = resolve(VAULT, url.searchParams.get("path") ?? "");
      if (!p.startsWith(VAULT + "/") || !within(VAULT, p) || !existsSync(p)) return json(res, 404, { error: "no such file" });
      const b = readFileSync(p);
      return json(res, 200, { path: relative(VAULT, p), size: b.length, mtimeMs: statSync(p).mtimeMs, base64: b.toString("base64") });
    }
    if (url.pathname === "/web") return process.argv.includes("--web") ? json(res, 200, await webLook(url.searchParams.get("url") ?? "")) : json(res, 404, { error: "no web here" });
    if (url.pathname === "/caps") return json(res, 200, ["/api/v1/vault/file", "/api/v1/python/", "/api/v2/live/", "/api/v2/apps/", "/api/v1/side"]);
    // (for the scripts that switch it) whether note code may use the internet, and who answers Ctrl+K
    if (url.pathname === "/mockup") return json(res, 200, { net, answers: claude ? "on" : arg("mail") || ASK ? "test" : "off" });
    if (url.pathname === "/api/v1/python/ask" && !noteAsks) return json(res, 503, { error: OFF });
    if (url.pathname.startsWith("/api/v1/side")) return await side(req, res, url);
    const vc = await pythonRoute(runner, VAULT, req.method ?? "GET", url, () => body(req), noteAsks);
    if (vc) return json(res, vc.status, vc.body);
    const ap = await appsRoute(apps, req.method ?? "GET", url.pathname, () => body(req), VAULTS);
    if (ap) return json(res, ap.status, ap.body);
    // A page in the vault, as the box admits it: only what every page has (no services asked, none given).
    if (url.pathname === "/api/v2/live/manifest") return json(res, 200, { caps: [], refused: [], hash: "preview" });
    if (url.pathname === "/api/v2/live/token") return json(res, 200, { token: "preview", exp: Date.now() + 3_600_000 });
    json(res, 404, { error: `the bridge has no ${url.pathname}` });
  } catch (e) {
    json(res, 500, { error: typeof e === "string" ? e : String((e as Error)?.message ?? e) });
  }
}).listen(PORT, "127.0.0.1", () => console.log(`[disk-bridge] http://127.0.0.1:${PORT}  ${VAULT}`));
