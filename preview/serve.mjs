// `npm run preview` → http://localhost:1500
//
//   node preview/serve.mjs [--before <dir|git-ref>] [--after <dir|git-ref>] [--port 1500] [--standing]
//
// --standing (the box's kept-warm preview, vc-preview-warm.service on :1499): besides before/after it serves any
// worktree of this repository on demand under /w-<key>/ (GET /api/open?tree=<dir> starts or reuses its Vite and
// answers {url}), so a worker proving a UI change reuses a warm server instead of starting its own (report 37, lever 6).
//
// Before defaults to this tree. After is optional: a directory (another
// worktree/checkout of vault-chat) or a git ref of this repo, which is
// exported (git archive) into preview/.cache/trees/<ref>/ — read-only, never a
// worktree. Each tree gets its own Vite dev server as a child process with
// cwd = the tree (:1520 before, :1521 after), served under /before/ and
// /after/. The shell is served here, and both sides are reverse-proxied
// through this same origin (/before/*, /after/*, HMR websocket included), so
// every frame is same-origin with the shell: no cross-port iframes (the Claude
// desktop app's browser pane answers 502 for those).
import { spawn, execFileSync } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { existsSync, readFileSync, mkdirSync, symlinkSync, statSync, appendFileSync, realpathSync } from "node:fs";
import { join, resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
const PORT = Number(opt("port", process.env.PREVIEW_PORT ?? 1500));
const PORTS = { before: Number(opt("before-port", 1520)), after: Number(opt("after-port", 1521)) };
const STANDING = argv.includes("--standing");

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A directory as-is, or a git ref exported into the cache. */
function materialize(spec, label) {
  if (!spec || spec === ".") {
    // A source archive (the box's core build, scripts/core-publish.ts) is no git checkout: it is still "this tree".
    let rev = "";
    try {
      rev = ` (${sh("git", ["rev-parse", "--short", "HEAD"], ROOT)})`;
    } catch {
      /* not a git checkout */
    }
    return { dir: ROOT, label: label === "before" ? `this tree${rev}` : "this tree" };
  }
  const asDir = resolve(spec);
  if (existsSync(join(asDir, "package.json"))) {
    let rev = "";
    try {
      rev = ` @ ${sh("git", ["rev-parse", "--abbrev-ref", "HEAD"], asDir)} ${sh("git", ["rev-parse", "--short", "HEAD"], asDir)}`;
    } catch {
      /* not a git checkout */
    }
    return { dir: asDir, label: `${asDir}${rev}` };
  }
  // A git ref of this repository.
  const sha = sh("git", ["rev-parse", "--verify", `${spec}^{commit}`], ROOT);
  const dir = join(HERE, ".cache", "trees", `${spec.replace(/[^\w.-]+/g, "_")}-${sha.slice(0, 8)}`);
  if (!existsSync(join(dir, "package.json"))) {
    mkdirSync(dir, { recursive: true });
    console.log(`[preview] exporting ${spec} (${sha.slice(0, 8)}) → ${dir}`);
    execFileSync("sh", ["-c", `git archive ${sha} | tar -x -C "${dir.replace(/\\/g, "/")}"`], { cwd: ROOT, stdio: "inherit" });
  }
  ensureDeps(dir);
  return { dir, label: `${spec} @ ${sha.slice(0, 8)}` };
}

/** node_modules for an exported tree: share this tree's when the lockfiles match. */
function ensureDeps(dir) {
  if (existsSync(join(dir, "node_modules"))) return;
  const same = readFileSync(join(dir, "package-lock.json"), "utf8") === readFileSync(join(ROOT, "package-lock.json"), "utf8");
  if (same) {
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "junction");
    console.log(`[preview] ${dir}: lockfile matches, sharing node_modules`);
  } else {
    console.log(`[preview] ${dir}: lockfile differs, running npm ci (one time)…`);
    execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir, stdio: "inherit", shell: process.platform === "win32" });
  }
}

// The big PDF fixture is generated, not committed.
if (!existsSync(join(HERE, "fixtures", "synthetic", "vault", "papers", "attention-survey.pdf")))
  execFileSync(process.execPath, [join(HERE, "fixtures", "synthetic", "make-big-pdf.mjs")], { stdio: "inherit" });

const sides = { before: materialize(opt("before", "."), "before") };
const afterSpec = opt("after", null);
if (afterSpec) sides.after = materialize(afterSpec, "after");

const children = [];
/** One Vite dev server for one tree, served under /<side>/ on PORTS[side]. `env`: extra environment for it. */
function startSide(side, t, env = {}) {
  const child = spawn(process.execPath, [join(HERE, "vite-child.mjs"), "--tree", t.dir, "--port", String(PORTS[side]), "--side", side, "--label", t.label, "--base", `/${side}/`], {
    cwd: t.dir,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const pre = (s) => s.toString().split(/\r?\n/).filter(Boolean).map((l) => `[${side}] ${l}`).join("\n");
  child.stdout.on("data", (d) => console.log(pre(d)));
  child.stderr.on("data", (d) => console.error(pre(d)));
  child.on("exit", (code) => console.error(`[preview] ${side} dev server exited (${code})`));
  children.push(child);
  return child;
}
for (const [side, t] of Object.entries(sides)) startSide(side, t);

// ---- standing mode: any worktree of this repository, on demand (LRU, stopped when idle)
const TREES_MAX = Number(process.env.VC_PREVIEW_TREES ?? 3);
const TREE_IDLE_MS = 30 * 60_000;
/** side -> { dir, child, used, ready } */
const trees = new Map();
const commonDir = (dir) => resolve(dir, sh("git", ["rev-parse", "--git-common-dir"], dir));
const keyOf = (dir) => "w-" + createHash("sha1").update(dir).digest("hex").slice(0, 8);
const answers = (port) => new Promise((ok) => { const r = httpRequest({ host: "127.0.0.1", port, path: "/", method: "HEAD" }, (x) => (x.resume(), ok(true))); r.on("error", () => ok(false)); r.end(); });
function stopTree(side) {
  const t = trees.get(side);
  if (!t) return;
  trees.delete(side);
  delete sides[side];
  delete PORTS[side];
  t.child.kill();
}
/** A worktree of this repository, served under /w-<key>/: started once, then reused. */
function openTree(spec) {
  const dir = realpathSync(resolve(spec));
  if (!existsSync(join(dir, "package.json")) || !existsSync(join(dir, "src", "main.tsx"))) throw new Error(`${dir} is not a vault-chat tree`);
  if (commonDir(dir) !== commonDir(ROOT)) throw new Error(`${dir} is not a worktree of ${ROOT}`);
  if (dir === realpathSync(ROOT)) return { side: "before", ready: Promise.resolve() };
  const side = keyOf(dir);
  const had = trees.get(side);
  if (had && had.child.exitCode === null) return (had.used = Date.now()), had;
  if (trees.size >= TREES_MAX) stopTree([...trees.entries()].sort((a, b) => a[1].used - b[1].used)[0][0]);
  const used = new Set(Object.values(PORTS));
  let port = PORT + 30;
  while (used.has(port)) port++;
  PORTS[side] = port;
  ensureDeps(dir);
  // Its own optimized-deps cache (Vite's dep hash includes the root, so another tree's cannot be reused: the first
  // start optimizes for ~8 s, which is why the box opens a tree at the worker's first edit, long before its proof).
  const cache = join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? "/tmp", ".cache"), "vc-preview", side);
  let rev = "";
  try {
    rev = ` @ ${sh("git", ["rev-parse", "--abbrev-ref", "HEAD"], dir)} ${sh("git", ["rev-parse", "--short", "HEAD"], dir)}`;
  } catch {
    /* detached or gone */
  }
  sides[side] = { dir, label: `${dir}${rev}` };
  const child = startSide(side, sides[side], { VC_PREVIEW_CACHE_DIR: cache });
  const t = { dir, child, used: Date.now(), side, ready: null };
  t.ready = (async () => {
    for (let i = 0; i < 600 && child.exitCode === null; i++) {
      if (await answers(port)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`the dev server for ${dir} did not start`);
  })();
  t.ready.catch(() => {});
  child.on("exit", () => trees.get(side) === t && (trees.delete(side), delete sides[side], delete PORTS[side]));
  trees.set(side, t);
  return t;
}
if (STANDING)
  setInterval(() => {
    for (const [side, t] of trees) if (Date.now() - t.used > TREE_IDLE_MS) stopTree(side);
  }, 60_000).unref();
const stop = () => {
  for (const c of children) c.kill();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
const config = () => ({
  // `url` is what the frames load: this origin, the side's prefix.
  sides: Object.fromEntries(Object.entries(sides).map(([k, v]) => [k, { url: `/${k}`, direct: `http://127.0.0.1:${PORTS[k]}/${k}`, label: v.label, tree: v.dir }])),
});

/** /before/… or /after/… → that side's dev server (path unchanged: it serves under the prefix). */
function sideOf(pathname) {
  const m = /^\/(before|after|w-[0-9a-f]{8})(\/|$)/.exec(pathname);
  if (m && trees.has(m[1])) trees.get(m[1]).used = Date.now();
  return m && sides[m[1]] ? m[1] : null;
}

/** /program/<port>/… → a program an app of the mockup runs (server/apps/process.ts), on this origin because the box's https
 *  proxy lets no page of another port be framed. The page is kept apart all the same: `sandbox` gives it an origin of its
 *  own, so it reaches no storage, cookie or page of this one, and what it asks of this server comes in as cross-site. */
const PROGRAMS = (process.env.VC_PREVIEW_PROGRAMS ?? "").split(",").map(Number).filter(Boolean);
const programOf = (pathname) => { const n = Number(/^\/program\/(\d+)\//.exec(pathname)?.[1]); return PROGRAMS.includes(n) ? n : null; };
function program(req, res, port) {
  const up = httpRequest({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers }, (r) => {
    const csp = r.headers["content-security-policy"];
    res.writeHead(r.statusCode ?? 502, { ...r.headers, "access-control-allow-origin": "*", "content-security-policy": [...[csp ?? []].flat(), "sandbox allow-scripts allow-forms allow-downloads allow-pointer-lock"] });
    r.pipe(res);
  });
  up.on("error", (e) => { if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }); res.end(e.message); });
  req.pipe(up);
}

function proxy(req, res, side) {
  // A program's page may read the app's own scripts, as anyone may; it changes nothing here.
  if (req.method !== "GET" && req.method !== "HEAD" && req.headers["sec-fetch-site"] === "cross-site") return void res.writeHead(403).end("not from this page");
  const up = httpRequest({ host: "127.0.0.1", port: PORTS[side], path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end(`preview: ${side} dev server: ${e.message}`);
  });
  req.pipe(up);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const side = sideOf(url.pathname), prog = programOf(url.pathname);
  if (prog) return program(req, res, prog);
  if (side) {
    if (url.pathname === `/${side}`) {
      res.writeHead(302, { location: `/${side}/${url.search}` });
      return void res.end();
    }
    return proxy(req, res, side);
  }
  try {
    if (url.pathname === "/api/interactions" && req.method === "POST") {
      // The interaction recorder (runtime/record.ts): a batch of events, one JSON line each.
      let body = "";
      for await (const c of req) body += c;
      const serverAt = new Date().toISOString();
      const lines = [].concat(JSON.parse(body || "[]")).map((x) => JSON.stringify({ ...x, serverAt }) + "\n").join("");
      const out = process.env.VC_INTERACTIONS ?? "/tmp/vault-chat-scratch/tiles/interactions.jsonl";
      mkdirSync(dirname(out), { recursive: true });
      appendFileSync(out, lines);
      res.setHeader("content-type", "application/json");
      return void res.end('{"ok":true}');
    }
    if (url.pathname === "/api/annotate" && req.method === "POST") {
      // The annotation tool (runtime/annotate.ts): one JSON line per note.
      let body = "";
      for await (const c of req) body += c;
      const line = JSON.stringify({ ...JSON.parse(body || "{}"), serverAt: new Date().toISOString() });
      const out = process.env.VC_ANNOTATIONS ?? "/tmp/vault-chat-scratch/tiles/annotations.jsonl";
      mkdirSync(dirname(out), { recursive: true });
      appendFileSync(out, line + "\n");
      res.setHeader("content-type", "application/json");
      return void res.end('{"ok":true}');
    }
    if (url.pathname === "/api/open" && STANDING) {
      // ?tree=<dir>: that worktree's warm preview; &wait=1 answers once its dev server is up.
      res.setHeader("content-type", "application/json");
      let t;
      try {
        t = openTree(url.searchParams.get("tree") ?? "");
      } catch (e) {
        res.statusCode = 400;
        return void res.end(JSON.stringify({ error: String(e?.message ?? e) }));
      }
      const t0 = Date.now();
      if (url.searchParams.get("wait")) await t.ready;
      return void res.end(JSON.stringify({ url: `http://localhost:${PORT}/${t.side}/`, side: t.side, waitedMs: Date.now() - t0 }));
    }
    if (url.pathname === "/api/config") {
      res.setHeader("content-type", "application/json");
      return void res.end(JSON.stringify(config()));
    }
    if (url.pathname === "/api/scenarios") {
      const r = await fetch(`http://127.0.0.1:${PORTS.before}/before/__preview/scenarios.json`);
      res.setHeader("content-type", "application/json");
      return void res.end(await r.text());
    }
    if (url.pathname === "/api/bases") {
      const r = await fetch(`http://127.0.0.1:${PORTS.before}/before/__preview/info`);
      res.setHeader("content-type", "application/json");
      return void res.end(JSON.stringify((await r.json()).bases));
    }
    // A built core bundle the gate boots (scripts/core-boot.ts coreBoot, VC_PREVIEW_CORE_FILES: its files/ dir):
    // its absolute /assets/… references land here, from this origin, as the native loader serves them at the app's.
    if (url.pathname.startsWith("/assets/") && process.env.VC_PREVIEW_CORE_FILES) {
      const dir = resolve(process.env.VC_PREVIEW_CORE_FILES);
      const file = resolve(dir, "." + decodeURIComponent(url.pathname));
      if (!file.startsWith(dir + "/") || !existsSync(file) || !statSync(file).isFile()) return void ((res.statusCode = 404), res.end("not in the bundle"));
      res.setHeader("content-type", { ...MIME, ".woff2": "font/woff2", ".woff": "font/woff", ".wasm": "application/wasm", ".mjs": "text/javascript" }[extname(file)] ?? "application/octet-stream");
      // Bundle files keep their names from build to build (vite.config.ts): never from a cache.
      res.setHeader("cache-control", "no-store");
      return void res.end(readFileSync(file));
    }
    let p = url.pathname === "/" ? "/index.html" : url.pathname;
    // Everything else is the shell.
    const dir = resolve(HERE, "shell");
    const file = resolve(dir, "." + p);
    if (!file.startsWith(dir) || !existsSync(file) || !statSync(file).isFile()) {
      res.statusCode = 404;
      return void res.end("not found");
    }
    res.setHeader("content-type", MIME[extname(file)] ?? "application/octet-stream");
    res.setHeader("cache-control", "no-store");
    res.end(readFileSync(file));
  } catch (e) {
    res.statusCode = 502;
    res.end(String(e?.message ?? e));
  }
});

// Websockets (Vite's HMR socket under /before/ or /after/): a raw pipe to that side's dev server, the
// upgrade request re-sent as it came. Without this the client's same-origin socket fails and Vite falls
// back to ws://127.0.0.1:<side port>, which a page opened through another host (the box's tailnet
// proxy, Carl's viewer) can't reach and the preview's network guard refuses: no hot reload there.
server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url ?? "/", "http://x"), side = sideOf(pathname), port = programOf(pathname) ?? (side && PORTS[side]);
  if (!port) return void socket.destroy();
  const up = connect(port, "127.0.0.1", () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    up.write(lines.join("\r\n") + "\r\n\r\n");
    if (head?.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  const close = () => {
    up.destroy();
    socket.destroy();
  };
  up.on("error", close);
  socket.on("error", close);
  up.on("close", close);
  socket.on("close", close);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`\n  vault-chat preview  →  http://localhost:${PORT}\n`);
  for (const [k, v] of Object.entries(config().sides)) console.log(`  ${k.padEnd(6)} ${v.url}  ${v.label}`);
  console.log("");
});
