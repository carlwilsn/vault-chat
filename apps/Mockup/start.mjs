// Starts one version of vault-chat's mockup ($TREE) on 127.0.0.1:$PORT. Run by vault-chat in the app's sandbox: no
// network, that version read only, everything written goes to $DATA. A version with preview/disk-bridge.ts runs over a
// real folder ($DATA/vault, begun as a copy of ./vault); an older one runs over its built-in made-up vault.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
// BASE: the path the page is served under ("/program/18944/"), "/" on a port of its own.
const { TREE, DATA, APP, PORT, BASE = "/" } = process.env, IN = 8101, vault = `${DATA}/vault`, disk = existsSync(`${TREE}/preview/disk-bridge.ts`);
const run = (args, env = {}) => spawn(process.execPath, args, { cwd: TREE, stdio: "inherit", env: { ...process.env, ...env } }).on("exit", (c) => process.exit(c ?? 1));
if (disk) {
  if (!existsSync(vault)) (mkdirSync(DATA, { recursive: true }), cpSync(existsSync(`${APP}/vault`) ? `${APP}/vault` : `${TREE}/preview/fixtures/synthetic/vault`, vault, { recursive: true }));
  run(["--import", "tsx", "preview/disk-bridge.ts", "--vault", vault, "--port", "8100", "--state", "/tmp/state"]);
}
run(["preview/vite-child.mjs", "--tree", TREE, "--port", String(IN), "--side", "before", "--base", BASE, "--label", "mockup"], { VC_PREVIEW_CACHE_DIR: `${DATA}/cache/${TREE.replace(/\W+/g, "-").slice(-60)}`, ...(disk ? { VC_REALBOX: "http://127.0.0.1:8100", VC_PREVIEW_BASES: '{"disk":{"vaultName":"notes","dirs":[]}}' } : {}) });
const START = `${BASE}?${disk ? "scenario=disk&base=disk&tree=1" : "scenario=home"}`;
// Its document has an origin of its own (a sandbox): there a page has no storage, so it gets one that lasts as long as it does.
const STORE = `<script>for (const k of ["localStorage", "sessionStorage"]) try { window[k].length } catch { const m = new Map(); Object.defineProperty(window, k, { value: new Proxy({ getItem: (x) => m.get(String(x)) ?? null, setItem: (x, v) => void m.set(String(x), String(v)), removeItem: (x) => void m.delete(String(x)), clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null }, { get: (t, x) => (x === "length" ? m.size : t[x] ?? m.get(x)), ownKeys: () => [...m.keys()], getOwnPropertyDescriptor: (t, x) => (m.has(x) ? { value: m.get(x), enumerable: true, configurable: true } : undefined) }) }); }</script>`;
const up = createServer((q, r) => {
  const start = q.url === BASE, to = request({ host: "127.0.0.1", port: IN, path: start ? START : q.url, method: q.method, headers: { ...q.headers, "accept-encoding": "identity" } }, (x) => {
    if (start && x.statusCode < 400) { x.resume(); r.writeHead(302, { location: START }); return r.end(); }
    if (!/text\/html/.test(x.headers["content-type"] ?? "")) { r.writeHead(x.statusCode, x.headers); return x.pipe(r); }
    let t = ""; x.setEncoding("utf8"); x.on("data", (d) => (t += d)); x.on("end", () => { const { "content-length": _, ...h } = x.headers; r.writeHead(x.statusCode, h); r.end(t.replace(/<head[^>]*>/i, (m) => m + STORE)); });
  });
  to.on("error", (e) => { r.writeHead(502); r.end(String(e.message)); });
  q.pipe(to);
});
up.on("upgrade", (q, a, head) => {
  const b = connect(IN, "127.0.0.1", () => { b.write(`${q.method} ${q.url} HTTP/1.1\r\n${q.rawHeaders.reduce((s, h, i) => s + h + (i % 2 ? "\r\n" : ": "), "")}\r\n`); b.write(head); a.pipe(b); b.pipe(a); });
  for (const s of [a, b]) s.on("error", () => (a.destroy(), b.destroy()));
});
up.listen(Number(PORT), "127.0.0.1");
