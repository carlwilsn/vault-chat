import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const host = process.env.TAURI_DEV_HOST;
// Pin the actual built checkout, including CI's version commit. Never infer it
// from the box's current revision or a release-health challenge at runtime.
let appRevision = "unknown";
try {
  const options = { cwd: new URL(".", import.meta.url), encoding: "utf8" as const, stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"] };
  // Cargo metadata may rewrite Cargo.lock's package version before Vite runs.
  // Pin the actual frontend inputs and native source/config, not generated build outputs.
  const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=normal", "--", "src", "src-tauri/src", "src-tauri/defaults", "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "package.json", "package-lock.json", "vite.config.ts", "tsconfig.json", "tsconfig.node.json", "index.html", "tailwind.config.js", "postcss.config.js"], options).trim();
  if (!dirty) appRevision = execFileSync("git", ["rev-parse", "HEAD"], options).trim();
} catch { /* dirty checkout / source archive: release health remains pending */ }
// The box's core build (scripts/core-publish.ts) builds a source archive of one accepted main commit and names it.
if (appRevision === "unknown" && /^[0-9a-f]{40}$/.test(process.env.VC_APP_REVISION ?? "")) appRevision = process.env.VC_APP_REVISION!;

// The version: package.json's (CI's release builds bump it on the tagged child); a box core build names its own
// (scripts/core-publish.ts coreAppVersion: "<newest release it contains>+core.<commit>").
const pkgVersion: string = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
const appVersion = /^\d+\.\d+\.\d+\+core\.[0-9a-f]{8}$/.test(process.env.VC_APP_VERSION ?? "") ? process.env.VC_APP_VERSION! : pkgVersion;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],
  // The app's version on every app-log line (src/debugLog.ts).
  define: { __APP_REVISION__: JSON.stringify(appRevision), __APP_VERSION__: JSON.stringify(appVersion) },

  // File names without a content hash: a change renames nothing, so only the chunks whose own code changed differ, and
  // the laptop's loader (src-tauri/src/core_loader.rs install: files by sha256) fetches only those (report 37: a one-file
  // edit refetched 32 files / 7.9 MB with hashed names, 2 files / 4.0 MB without). Nothing caches by name: the loader
  // serves each bundle at the app's origin with no cache headers, the box's routes carry the version in the path.
  // Workers keep a content hash: two pdfjs-dist copies each bring a pdf.worker.min.mjs, and which became "pdf2" depended
  // on build order (the standing gate's watch build and a one-shot build named them the other way round), so the
  // laptop refetched both (2.5 MB) for nothing. A hash names each by its own bytes.
  build: { rollupOptions: { output: { entryFileNames: "assets/[name].js", chunkFileNames: "assets/[name].js", assetFileNames: (a) => (/worker/.test(a.names?.[0] ?? "") ? "assets/[name]-[hash][extname]" : "assets/[name][extname]") } } },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
