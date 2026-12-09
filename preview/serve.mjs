// `npm run preview` → http://localhost:1500
//
//   node preview/serve.mjs [--before <dir|git-ref>] [--after <dir|git-ref>] [--port 1500]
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
import { connect } from "node:net";
import { existsSync, readFileSync, mkdirSync, symlinkSync, statSync, appendFileSync } from "node:fs";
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
for (const [side, t] of Object.entries(sides)) {
  const child = spawn(process.execPath, [join(HERE, "vite-child.mjs"), "--tree", t.dir, "--port", String(PORTS[side]), "--side", side, "--label", t.label, "--base", `/${side}/`], {
    cwd: t.dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pre = (s) => s.toString().split(/\r?\n/).filter(Boolean).map((l) => `[${side}] ${l}`).join("\n");
  child.stdout.on("data", (d) => console.log(pre(d)));
  child.stderr.on("data", (d) => console.error(pre(d)));
  child.on("exit", (code) => console.error(`[preview] ${side} dev server exited (${code})`));
  children.push(child);
}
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
  const m = /^\/(before|after)(\/|$)/.exec(pathname);
  return m && sides[m[1]] ? m[1] : null;
}

function proxy(req, res, side) {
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
  const side = sideOf(url.pathname);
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
  const side = sideOf(new URL(req.url ?? "/", "http://x").pathname);
  if (!side) return void socket.destroy();
  const up = connect(PORTS[side], "127.0.0.1", () => {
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
