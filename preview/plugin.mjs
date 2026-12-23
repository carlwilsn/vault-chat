// The preview's Vite plugin, added to each tree's dev server (vite-child.mjs).
// It never edits the tree: it injects the boot module ahead of /src/main.tsx,
// reroutes the reused server/commands ports' node imports to in-memory shims,
// serves fixtures and the phone page, and sends a CSP that blocks every
// outside origin at the browser level.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { renderPhone } from "./phone.mjs";
import { desktopInventory, phoneInventory, galleryModule } from "./inventory.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)); // <harness>/preview

/**
 * The preview's own names for the globals @tauri-apps/* talks through. Framed inside the real app (the laptop viewer's
 * dev pane, src/plugins/viewer/WebPane.tsx), WebView2 runs Tauri's init scripts in every subframe too (wry: "Windows:
 * scripts are always added to subframes"), so the page already has a read-only `isTauri` and `__TAURI_INTERNALS__`
 * (invoke, metadata... non-writable) whose IPC refuses the dev origin: the fake (runtime/ipc.ts) could not take them
 * over and the app came up empty. The preview's copy of @tauri-apps/* reads these names instead, which nothing else
 * sets; the fake also takes the real names where they are free (a plain browser, the gate's built core bundle).
 */
export const TAURI_GLOBALS = { __TAURI_INTERNALS__: "__VCP_TAURI_INTERNALS__", __TAURI_EVENT_PLUGIN_INTERNALS__: "__VCP_TAURI_EVENT_PLUGIN_INTERNALS__", isTauri: "__VCP_IS_TAURI__" };
/** A @tauri-apps/* module's source, reading the preview's names (TAURI_GLOBALS). */
export function renameTauriGlobals(code) {
  return code
    .replace(/\b__TAURI_INTERNALS__\b/g, TAURI_GLOBALS.__TAURI_INTERNALS__)
    .replace(/\b__TAURI_EVENT_PLUGIN_INTERNALS__\b/g, TAURI_GLOBALS.__TAURI_EVENT_PLUGIN_INTERNALS__)
    .replace(/\(globalThis \|\| window\)\.isTauri\b/g, `(globalThis || window).${TAURI_GLOBALS.isTauri}`);
}
// This dev server's identity: after a lost HMR socket the client asks for it (/__preview/boot) and
// reconnects when it is the same server (a proxy hiccup) instead of reloading the page; a restarted
// server (a new id) still reloads, as Vite does.
const BOOT_ID = `${process.pid}-${Date.now().toString(36)}`;
const VITE_CLIENT = /[\\/]vite[\\/]dist[\\/]client[\\/]client\.mjs(\?|$)/;

/** Vite's HMR client, for a page opened through any host: the socket stays on the page's own origin, and a lost one reconnects in place. */
function patchViteClient(code, base) {
  // The fallback target is the dev server's own 127.0.0.1:<port>, which only a browser on this machine reaches
  // (and the network guard refuses from any other host): fall back to the same origin again instead.
  let out = code.replace("const directSocketHost = __HMR_DIRECT_TARGET__;", "const directSocketHost = socketHost;");
  out = out.replace(/await waitForSuccessfulPing\(url\.href\);\s*location\.reload\(\);/, (m) =>
    [
      "await waitForSuccessfulPing(url.href);",
      `let vcSame = false; try { vcSame = (await (await fetch(${JSON.stringify(base + "__preview/boot")}, { cache: "no-store" })).text()) === ${JSON.stringify(BOOT_ID)}; } catch {}`,
      'if (vcSame) { console.log("[vite] same server: reconnecting without a reload"); await new Promise((r) => setTimeout(r, 1000)); transport.connect(createHMRHandler(handleMessage)); }',
      "else location.reload();",
    ].join("\n"),
  );
  if (out === code || !out.includes("vcSame")) console.warn("[preview] vite client: HMR patch did not apply (Vite changed?)");
  return out;
}

const TAURI_MODULE = /[\\/]@tauri-apps[\\/][^?]*\.[cm]?js(\?|$)/;
/** The same rename for Vite's dependency pre-bundling (esbuild), where plugin transforms don't run. */
export const tauriGlobalsEsbuild = {
  name: "vc-preview-tauri-globals",
  setup(b) {
    b.onLoad({ filter: /[\\/]@tauri-apps[\\/].*\.[cm]?js$/ }, (a) => ({ contents: renameTauriGlobals(readFileSync(a.path, "utf8")), loader: "js" }));
  },
};
const HARNESS = resolve(HERE, "..");
const GALLERY_ID = String.fromCharCode(0) + "vc-preview-gallery";
const posix = (p) => p.replace(/\\/g, "/");

const TEXT_EXT = new Set([
  "", ".md", ".markdown", ".txt", ".json", ".jsonl", ".html", ".htm", ".css", ".js", ".mjs", ".ts", ".tsx", ".py", ".ipynb",
  ".tex", ".bib", ".csv", ".tsv", ".yaml", ".yml", ".toml", ".sh", ".ps1", ".rs", ".go", ".c", ".h", ".cpp", ".java", ".svg",
  ".xml", ".ini", ".cfg", ".gitignore", ".vaultchatignore", ".log", ".r", ".jl", ".sql", ".lua", ".rb",
]);
const LAZY_TEXT_OVER = 2 * 1024 * 1024;

/** Fixture bases: name → { vault folder name, directories overlaid in order
 *  (each mounted at a prefix inside the vault) }. */
export function baseDirs() {
  const out = {
    synthetic: {
      vaultName: "summer-demo",
      dirs: [
        { dir: join(HARNESS, "demo-vault"), prefix: "guide/" },
        { dir: join(HERE, "fixtures", "synthetic", "vault"), prefix: "" },
      ],
    },
  };
  // Bases a caller names (the core boot check, scripts/core-boot.ts: the synthetic vault and an empty folder laid
  // over it): VC_PREVIEW_BASES='{"name": {"vaultName": "v", "dirs": ["/abs/dir", ...]}}', later dirs over earlier.
  try {
    const extra = JSON.parse(process.env.VC_PREVIEW_BASES || "{}");
    for (const [n, b] of Object.entries(extra)) if (b && Array.isArray(b.dirs)) out[n] = { vaultName: String(b.vaultName || n), dirs: b.dirs.map((dir) => ({ dir: String(dir), prefix: "" })) };
  } catch {
    /* not JSON: no extra bases */
  }
  const priv = join(HERE, "fixtures", "private");
  if (existsSync(priv))
    for (const n of readdirSync(priv)) {
      const v = join(priv, n, "vault");
      if (existsSync(v)) out[n] = { vaultName: n, dirs: [{ dir: v, prefix: "" }] };
    }
  return out;
}

function walk(dir, root, acc) {
  for (const n of readdirSync(dir)) {
    if (n === ".git" || n === "node_modules") continue;
    const p = join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, root, acc);
    else acc.set(posix(relative(root, p)), { path: p, size: st.size, mtime: st.mtimeMs });
  }
  return acc;
}

/** `prefix` = the side's Vite base ("/before/"): lazy fixture URLs are fetched
 *  by the page, which is served under it. */
function loadBase(name, prefix = "/") {
  const b = baseDirs()[name];
  if (!b) throw new Error(`unknown fixture base "${name}"`);
  const all = new Map();
  for (const { dir, prefix } of b.dirs) if (existsSync(dir)) for (const [rel, f] of walk(dir, dir, new Map())) all.set(prefix + rel, f);
  const files = {};
  const lazy = {};
  for (const [rel, f] of all) {
    const ext = extname(rel).toLowerCase();
    const isText = (TEXT_EXT.has(ext) || rel.startsWith(".")) && f.size <= LAZY_TEXT_OVER;
    if (isText) files[rel] = readFileSync(f.path, "utf8");
    else lazy[rel] = { url: `${prefix}__preview/fixture/${encodeURIComponent(name)}/${rel.split("/").map(encodeURIComponent).join("/")}`, size: f.size };
  }
  return { name, vaultName: b.vaultName, files, lazy, mtime: Date.parse("2026-10-09T18:00:00Z") };
}

function fixtureFile(name, rel) {
  const b = baseDirs()[name];
  if (!b) return null;
  for (const { dir, prefix } of [...b.dirs].reverse()) {
    if (!rel.startsWith(prefix)) continue;
    const p = resolve(dir, rel.slice(prefix.length));
    if (!p.startsWith(resolve(dir))) return null;
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  return null;
}

const MIME = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".mp4": "video/mp4", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".json": "application/json" };

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline' blob:",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self' ws://127.0.0.1:* ws://localhost:* data: blob:",
  "worker-src 'self' blob:",
  "frame-src 'self' blob: data: about: https://www.youtube-nocookie.com http://localhost:* https://*.ts.net:*",
  "child-src 'self' blob: data:",
  "frame-ancestors http://127.0.0.1:* http://localhost:*",
].join("; ");

// A real site in a mockup's Browser (VC_PREVIEW_WEB=1, webEmbed.ts) stands inside this small page, which has a policy of its
// own. The app's own policy stays shut: opened there, every app page and every page note code prints could carry data out in an
// address. For the same reason only the app itself may open this page (a page in a sandboxed frame says cross-site).
const WEB_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-src https:; frame-ancestors 'self'";
export function webWrapper(raw, site) {
  let u = null;
  try { u = new URL(raw ?? ""); } catch { /* said below */ }
  if (site !== "same-origin" || u?.protocol !== "https:") return null;
  const href = u.href.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style><iframe src="${href}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" referrerpolicy="no-referrer"></iframe>`;
}

/**
 * @param {{ side: string, tree: string, label: string, base?: string }} opts
 * `base` is the side's Vite base ("/before/" or "/after/"): the shell proxies
 * each side under it on its own origin, so every frame is same-origin with the
 * shell (no cross-port iframes).
 */
export function previewPlugin(opts) {
  const memfs = posix(join(HERE, "runtime", "shims", "memfs.ts"));
  const pathShim = posix(join(HERE, "runtime", "shims", "path.ts"));
  const busShim = posix(join(HERE, "runtime", "shims", "bus.ts"));
  const atomicShim = posix(join(HERE, "runtime", "shims", "atomic.ts"));
  const asyncHooksShim = posix(join(HERE, "runtime", "shims", "async_hooks.ts"));
  const serverDir = posix(join(HARNESS, "server")) + "/";
  const boot = posix(join(HERE, "runtime", "boot.ts"));
  const scenariosEntry = join(HERE, "scenarios", "index.ts");
  let server;

  return {
    name: "vc-preview",
    enforce: "pre",
    configureServer(s) {
      server = s;
      const prefix = opts.base ?? "/";
      s.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? "/", "http://x");
        // Vite strips the base after this middleware; strip it here for our routes.
        if (prefix !== "/" && (url.pathname + "/").startsWith(prefix)) url.pathname = "/" + url.pathname.slice(prefix.length);
        res.setHeader("Content-Security-Policy", CSP);
        res.setHeader("Access-Control-Allow-Origin", "*");
        if (url.pathname === "/__web") {
          const page = process.env.VC_PREVIEW_WEB === "1" ? webWrapper(url.searchParams.get("url"), req.headers["sec-fetch-site"]) : null;
          res.statusCode = page ? 200 : 403;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          if (page) res.setHeader("Content-Security-Policy", WEB_CSP);
          return void res.end(page ?? "not from this page");
        }
        // [roleplay] /__realbox/* → a real vault-chat server (VC_REALBOX): see host.ts realBox.
        if (url.pathname.startsWith("/__realbox/") && process.env.VC_REALBOX) {
          // Only the app's own page: a page or a program shown inside it (another origin) reaches no file and no switch here.
          if (/^(cross-site|same-site)$/.test(req.headers["sec-fetch-site"] ?? "")) { res.statusCode = 403; return void res.end('{"error":"not from this page"}'); }
          const chunks = [];
          for await (const c of req) chunks.push(c);
          try {
            const up = await fetch(process.env.VC_REALBOX + url.pathname.slice("/__realbox".length) + url.search, {
              method: req.method,
              headers: { "Content-Type": "application/json", ...(req.headers.range ? { range: req.headers.range } : {}) },
              body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
            });
            res.statusCode = up.status;
            res.setHeader("content-type", up.headers.get("content-type") ?? "application/json");
            for (const h of ["accept-ranges", "content-range"]) if (up.headers.get(h)) res.setHeader(h, up.headers.get(h));
            return void res.end(Buffer.from(await up.arrayBuffer()));
          } catch (e) {
            res.statusCode = 502;
            return void res.end(JSON.stringify({ error: `realbox: ${e?.message ?? e}` }));
          }
        }
        // /__preview/lab → the REAL lab proxy (server/labProxy.ts) and the real local voice-lab service (VC_LAB_PORT, default 8871).
        // The fake box's gateway sends a page's /api/v2/lab/* calls here; the token check itself is unit-tested (liveBridge.test.ts).
        if (url.pathname === "/__preview/lab" && req.method === "POST") {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          try {
            const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const mod = await s.ssrLoadModule(resolve(HARNESS, "server", "labProxy.ts"));
            if (process.env.VC_LAB_PORT) mod.labTarget.port = Number(process.env.VC_LAB_PORT);
            const out = await mod.labCall(["tool:voice-lab.*"], b.method, b.path, b.headers ?? {}, b.bodyBase64 ? Buffer.from(b.bodyBase64, "base64") : null);
            res.setHeader("content-type", "application/json");
            return void res.end(JSON.stringify({ ok: true, status: out.status, headers: out.headers, bodyBase64: out.body.toString("base64") }));
          } catch (e) {
            res.statusCode = 502;
            return void res.end(JSON.stringify({ error: String(e?.message ?? e) }));
          }
        }
        // A built core bundle the gate boots (VC_PREVIEW_CORE_FILES; ?core=1): its /assets/ under this side's prefix
        // (serve.mjs serves the same files at the root, where the bundle's own absolute imports land).
        if (url.pathname.startsWith("/assets/") && process.env.VC_PREVIEW_CORE_FILES) {
          const dir = resolve(process.env.VC_PREVIEW_CORE_FILES);
          const p = resolve(dir, "." + decodeURIComponent(url.pathname));
          if (!p.startsWith(dir + "/") || !existsSync(p) || !statSync(p).isFile()) return void ((res.statusCode = 404), res.end("not in the bundle"));
          res.setHeader("content-type", { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".woff": "font/woff", ".wasm": "application/wasm" }[extname(p).toLowerCase()] ?? MIME[extname(p).toLowerCase()] ?? "application/octet-stream");
          // Bundle files keep their names from build to build (vite.config.ts): never from a cache.
          res.setHeader("cache-control", "no-store");
          return void res.end(readFileSync(p));
        }
        if (url.pathname.startsWith("/__preview/fixture/")) {
          const [, , , base, ...rest] = url.pathname.split("/");
          const p = fixtureFile(decodeURIComponent(base), rest.map(decodeURIComponent).join("/"));
          if (!p) return void ((res.statusCode = 404), res.end("no such fixture"));
          res.setHeader("content-type", MIME[extname(p).toLowerCase()] ?? "application/octet-stream");
          res.setHeader("cache-control", "max-age=3600");
          return void res.end(readFileSync(p));
        }
        if (url.pathname === "/__preview/boot") {
          res.setHeader("content-type", "text/plain");
          res.setHeader("cache-control", "no-store");
          return void res.end(BOOT_ID);
        }
        if (url.pathname === "/__preview/info") {
          res.setHeader("content-type", "application/json");
          return void res.end(JSON.stringify({ side: opts.side, tree: opts.tree, label: opts.label, bases: Object.keys(baseDirs()) }));
        }
        if (url.pathname === "/__preview/scenarios.json") {
          try {
            const mod = await s.ssrLoadModule(scenariosEntry);
            const list = mod.scenarios.map((x) => ({ id: x.id, title: x.title, group: x.group, notes: x.notes, surfaces: x.surfaces ?? ["desktop"], phonePage: x.phone?.page ?? null, narrate: { desktop: !!x.narrate?.length, phone: !!x.phone?.narrate?.length } }));
            res.setHeader("content-type", "application/json");
            return void res.end(JSON.stringify(list));
          } catch (e) {
            res.statusCode = 500;
            return void res.end(String(e?.stack ?? e));
          }
        }
        if (url.pathname.startsWith("/__vendor/katex/")) {
          const rel = url.pathname.slice("/__vendor/katex/".length);
          const p = resolve(opts.tree, "node_modules", "katex", "dist", rel);
          if (!existsSync(p)) return void ((res.statusCode = 404), res.end());
          res.setHeader("content-type", MIME[extname(p).toLowerCase()] ?? "application/octet-stream");
          return void res.end(readFileSync(p));
        }
        if (url.pathname === "/__preview/inventory") {
          try {
            const surface = url.searchParams.get("surface") ?? "desktop";
            let html = surface === "phone" ? phoneInventory(opts.tree) : desktopInventory(opts.tree);
            const nav = `<p style="margin:0 0 10px"><a style="color:#6aa2ff" href="?surface=desktop">desktop</a> · <a style="color:#6aa2ff" href="?surface=phone">phone</a></p>`;
            html = html.replace("<main>", "<main>" + nav);
            if (surface !== "phone") html = await s.transformIndexHtml("/__preview/inventory", html);
            res.setHeader("content-type", "text/html; charset=utf-8");
            return void res.end(html);
          } catch (e) {
            res.statusCode = 500;
            return void res.end(String(e?.stack ?? e));
          }
        }
        if (url.pathname === "/phone" || url.pathname === "/phone.html") {
          try {
            let html = await renderPhone({ tree: opts.tree, server: s, scenario: url.searchParams.get("scenario") ?? "home", base: url.searchParams.get("base") ?? "synthetic", side: opts.side, scenariosEntry, loadBase, prefix, phoneVariant: url.searchParams.get("phone"), narrate: url.searchParams.get("narrate") });
            // Root-relative links (icons, manifest) live under the side's base.
            if (prefix !== "/") html = html.replace(/\b(href|src)="\/(?!\/)/g, (m, a, i, all) => (all.startsWith(prefix.slice(1), i + m.length) ? m : `${a}="${prefix}`));
            res.setHeader("content-type", "text/html; charset=utf-8");
            res.setHeader("cache-control", "no-store");
            return void res.end(html);
          } catch (e) {
            res.statusCode = 500;
            res.setHeader("content-type", "text/plain");
            return void res.end(String(e?.stack ?? e));
          }
        }
        next();
      });
    },
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        const u = new URL(ctx.originalUrl ?? ctx.path ?? "/", "http://x");
        if (u.pathname.startsWith("/__preview/")) return html; // inventory page: no app boot
        const base = u.searchParams.get("base") ?? "synthetic";
        const tag = `<script type="module" src="/@vc-preview/entry?base=${encodeURIComponent(base)}"></script>\n    `;
        const needle = /<script type="module" src="\/src\/main\.tsx"><\/script>/;
        if (!needle.test(html)) throw new Error("preview: /src/main.tsx entry not found in index.html — the boot can't be injected");
        // ?core=1 (the gate's boot of a built core bundle, VC_PREVIEW_CORE_FILES): the bundle's own entry and styles run
        // after the boot, in place of the source (served at /assets/ by serve.mjs).
        const core = u.searchParams.get("core") === "1" && process.env.VC_PREVIEW_CORE_FILES ? coreEntry(process.env.VC_PREVIEW_CORE_FILES) : null;
        return html.replace(needle, (m) => tag + (core ?? m)).replace("<title>vault-chat</title>", `<title>vault-chat · ${opts.label}</title>`);
      },
    },
    transform(code, id) {
      // @tauri-apps/* served unbundled (excluded from, or not yet in, the pre-bundle): the preview's names too.
      if (VITE_CLIENT.test(id)) return { code: patchViteClient(code, opts.base ?? "/"), map: null };
      return TAURI_MODULE.test(id) ? { code: renameTauriGlobals(code), map: null } : null;
    },
    resolveId(id, importer) {
      if (id === "/@vc-preview/gallery") return GALLERY_ID;
      if (id.startsWith("/@vc-preview/entry")) return "\0vc-preview-entry" + (id.includes("?") ? id.slice(id.indexOf("?")) : "");
      if (id.startsWith("virtual:vc-preview-base/")) return "\0" + id;
      const imp = importer ? posix(importer) : "";
      if (imp.startsWith(serverDir) || imp.includes("/preview/runtime/shims/")) {
        if (id === "node:fs" || id === "fs") return memfs;
        if (id === "node:path" || id === "path") return pathShim;
        if (id === "node:async_hooks" || id === "async_hooks") return asyncHooksShim;
        if (id === "../bus" && imp.startsWith(serverDir + "commands/")) return busShim;
        if (id === "../atomic" && imp.startsWith(serverDir + "commands/")) return atomicShim;
      }
      return null;
    },
    load(id) {
      if (id === "\0vc-preview-gallery") return galleryModule();
      if (id.startsWith("\0vc-preview-entry")) {
        const q = new URLSearchParams(id.slice("\0vc-preview-entry".length).replace(/^\?/, ""));
        const base = q.get("base") ?? "synthetic";
        return `import base from "virtual:vc-preview-base/${base}";\nimport { boot } from "/@fs/${boot}";\nboot(base);\n`;
      }
      if (id.startsWith("\0virtual:vc-preview-base/")) {
        const name = id.slice("\0virtual:vc-preview-base/".length);
        return `export default ${JSON.stringify(loadBase(name, opts.base ?? "/"))};`;
      }
      return null;
    },
  };
}

/** A built core bundle's entry tags (its index.html's module script and stylesheets), or a script that says why not. */
function coreEntry(dir) {
  try {
    const html = readFileSync(join(dir, "index.html"), "utf8");
    const tags = [...html.matchAll(/<script\b[^>]*\btype="module"[^>]*\bsrc="\/assets\/[^"]+"[^>]*><\/script>|<link\b[^>]*\brel="stylesheet"[^>]*\bhref="\/assets\/[^"]+"[^>]*>/g)].map((m) => m[0]);
    if (!tags.some((t) => t.startsWith("<script"))) return `<script>console.error("core bundle: no module entry in its index.html")</script>`;
    return tags.join("\n    ");
  } catch (e) {
    return `<script>console.error(${JSON.stringify(`core bundle: ${e?.message ?? e}`)})</script>`;
  }
}

export { loadBase };
