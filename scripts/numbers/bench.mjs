#!/usr/bin/env node
// Agent behaviour benchmark (report 24, rule 9: "the agent must stay good").
//
//   node bench.mjs --server <dir holding vault-chat-server.mjs> --modules <node_modules> --label <name> [--only a,b] [--port 18871] [--out <dir>]
// (Moved here from reports/24-cleanup-plan/bench on 12-09 so the nightly numbers run it: scripts/numbers/nightly.sh.)
//
// It runs one vault-chat server build against a SAFE COPY of the box data, never the live
// vaults, chats or ports: the newest secret-filtered real-data capture of the ship gate
// (host-ship-runs/*/real-capture) plus the vaults' files (no .git), in a bubblewrap
// sandbox whose /home/carlwilsn is that copy, so every absolute path lands in the copy.
// Read-only binds: the Nix store, /etc, the server build, node_modules, and the key store
// (the engine signs in to Claude with it; nothing here reads it). Sync, voice, Tailscale
// and pushes are off; the laptop is never linked. Each ask goes to a fresh chat; the run
// records success (the ask's check, written in asks.mjs before any run), tokens and turns.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ASKS, staleAsk } from "./asks.mjs";
import { addFixtures } from "./fixtures.mjs";
import { patient } from "./patient.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = "/home/carlwilsn";
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const server = arg("server");
const modules = arg("modules");
const label = arg("label", "run");
const port = Number(arg("port", "18871"));
const only = arg("only")?.split(",");
const askTimeout = Number(arg("timeout", "480")) * 1000;
if (!server || !modules) throw new Error("--server and --modules are required");
if ([8848, 8857].includes(port)) throw new Error("never the live ports");

const sh = (cmd, args, opts = {}) => { const r = spawnSync(cmd, args, { stdio: "inherit", ...opts }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The box's main vault, by the server's own env file (that one line only).
const MAIN = /^VC_VAULT=.*\/([A-Za-z0-9._-]+)\/?\s*$/m.exec(readFileSync(join(HOME, ".config/vault-chat-server.env"), "utf8"))?.[1] ?? "school2";

// ---- the copy
const runs = join(HOME, "agent-work/vault-chat/host-ship-runs");
const capture = readdirSync(runs).map((d) => join(runs, d, "real-capture")).filter((d) => existsSync(join(d, "manifest.json"))).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
if (!capture) throw new Error("no real-data capture");
const run = join("/tmp/vc-bench", `${label}-${Date.now()}`);
const tree = join(run, "tree");
mkdirSync(run, { recursive: true });
console.log(`[bench] ${label}: copy of ${capture} -> ${run}`);
sh("cp", ["-a", join(capture, "tree"), tree]);
for (const v of [MAIN, "vault-chat"]) {
  const dst = join(tree, "vc/vaults", v);
  mkdirSync(dst, { recursive: true });
  sh("rsync", ["-a", "--max-size=30m", "--exclude=.git", "--exclude=.vault-chat", "--exclude=boards", `${HOME}/vc/vaults/${v}/`, `${dst}/`]);
  for (const f of ["MEMORY.md", "rules.md"]) { const s = `${HOME}/vc/vaults/${v}/.vault-chat/${f}`; if (existsSync(s) && !existsSync(join(dst, ".vault-chat", f))) sh("cp", [s, join(dst, ".vault-chat", f)]); }
  rmSync(join(dst, ".vault-chat/local/wakes.json"), { force: true });
  const g = { env: { PATH: process.env.PATH, HOME: "/tmp", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } };
  sh("git", ["init", "-q", dst], g);
  mkdirSync(join(tree, "vc/.hub/vaults"), { recursive: true });
  sh("git", ["init", "--bare", "-q", join(tree, "vc/.hub/vaults", `${v}.git`)], g);
}
addFixtures(join(tree, "vc/vaults", MAIN));
const state = join(tree, ".local/state/vault-chat-server");
// As the ship gate's real copy does: a checkpoint's position names its log's file identity, which a copy changes.
const manifest = JSON.parse(readFileSync(join(capture, "manifest.json"), "utf8"));
for (const e of manifest.files.filter((f) => f.relative.endsWith(".ckpt.json"))) {
  const target = join(tree, e.relative);
  const ck = JSON.parse(readFileSync(target, "utf8"));
  if (!ck.position) continue;
  const st = statSync(target.replace(/\.ckpt\.json$/, ".jsonl"));
  ck.position = { ...ck.position, dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs };
  writeFileSync(target, JSON.stringify(ck));
}
// Nothing captured may wake on its own and spend turns: no wakes, no work list, no jobs.
for (const p of ["work", "wakes.json", "jobs", "host-build-watch.json"]) rmSync(join(state, p), { recursive: true, force: true });
mkdirSync(join(state, "claude"), { recursive: true });

// ---- the server, in the sandbox
const bash = "/run/current-system/sw/bin/bash";
const bw = [
  "--die-with-parent", "--unshare-all", "--share-net", "--new-session",
  "--tmpfs", "/", "--proc", "/proc", "--dev", "/dev",
  "--ro-bind", "/nix/store", "/nix/store", "--dir", "/run/current-system", "--ro-bind", "/run/current-system/sw", "/run/current-system/sw",
  "--ro-bind", "/etc", "/etc", "--dir", "/bin", "--ro-bind", bash, "/bin/sh", "--ro-bind", bash, "/bin/bash",
  "--dir", "/usr/bin", "--ro-bind", "/run/current-system/sw/bin/env", "/usr/bin/env",
  "--tmpfs", "/tmp", "--dir", HOME,
  "--bind", join(tree, "vc"), `${HOME}/vc`,
  "--dir", `${HOME}/.local/state`, "--bind", state, `${HOME}/.local/state/vault-chat-server`,
  "--dir", `${HOME}/.config`, "--ro-bind", `${HOME}/.config/vault-chat`, `${HOME}/.config/vault-chat`,
  "--ro-bind", server, "/work/dist-server", "--ro-bind", modules, "/work/node_modules",
  "--chdir", "/work",
];
const env = {
  PATH: "/etc/profiles/per-user/carlwilsn/bin:/run/current-system/sw/bin", HOME, TMPDIR: "/tmp", LANG: "C.UTF-8",
  VC_MASTER: `${HOME}/vc`, VC_STATE_DIR: `${HOME}/.local/state/vault-chat-server`, VC_VAULT: `${HOME}/vc/vaults/${MAIN}`, VC_VAULT_NAME: MAIN,
  VC_HOST: "127.0.0.1", VC_PORT: String(port), VC_VOICE_PIPELINE_PORT: String(port + 1), VC_VOICE_PIPELINE: "off", VC_VOICE_BRAIN: "off",
  VC_SYNC: "0", VC_TAILSCALE: "", VC_LOCALSTORAGE: "/tmp/ls.json", VC_TOKEN_FILE: "/tmp/token", VC_PUSH_SUBS: "/tmp/push.json",
};
writeFileSync(join(run, "server.log"), "");
const logs = [];
let child, exited = false;
// The server in its sandbox; startServer() again after a stop is a box restart on the same copy.
const startServer = () => {
  exited = false;
  child = spawn(process.env.BWRAP ?? "/nix/store/y0ra9qr3rz81d9wl7dfrldv3j25dc98q-bubblewrap-0.12.0/bin/bwrap", [...bw, process.execPath, "/work/dist-server/vault-chat-server.mjs"], { env, stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { logs.push(String(d)); writeFileSync(join(run, "server.log"), logs.join("")); });
  child.once("exit", (c) => { exited = true; console.log(`[bench] server exited ${c}`); });
};
startServer();
const base = `http://127.0.0.1:${port}`;
const { once, get, post, slow } = patient({ base, exited: () => exited, log: (l) => console.log(`[bench] ${l}`) });

const stop = () => { if (!exited) child.kill("SIGTERM"); };
process.on("SIGINT", () => { stop(); process.exit(130); });

try {
  let health;
  const want = JSON.parse(readFileSync(join(server, "server-version.json"), "utf8")).rev;
  for (const until = Date.now() + 120_000; Date.now() < until; await sleep(500)) {
    if (exited) throw new Error("server exited before ready:\n" + logs.join("").slice(-3000));
    try { health = await once("/api/v1/health"); if (health.rev !== want) throw new Error(`port ${port} answers build ${health.rev}, not ${want}: another server holds it`); if (health.engine?.claude?.signedIn) break; } catch (e) { if (/another server/.test(String(e))) throw e; }
  }
  if (!health?.engine?.claude?.signedIn) throw new Error("engine not signed in: " + JSON.stringify(health?.engine?.claude ?? health).slice(0, 400));
  console.log(`[bench] server ${health.rev?.slice(0, 8)} up, model ${health.engine?.model ?? "?"}`);

  const vault = join(tree, "vc/vaults", MAIN);
  const file = (rel) => { try { return readFileSync(join(vault, rel), "utf8"); } catch { return null; } };
  const turnsFile = join(state, "logs/turns.jsonl");
  const turnsOf = (conv) => [`${turnsFile}.1`, turnsFile].flatMap((f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n") : [])).flatMap((l) => { try { const r = JSON.parse(l); return r.ev === "turn" && conv.startsWith(r.conv) ? [r] : []; } catch { return []; } });
  const toolInputsOf = (from, to) => {
    const out = {};
    const root = join(state, "claude/config/projects");
    if (!existsSync(root)) return out;
    for (const d of readdirSync(root)) for (const f of readdirSync(join(root, d))) {
      if (!f.endsWith(".jsonl") || statSync(join(root, d, f)).mtimeMs < from) continue;
      for (const l of readFileSync(join(root, d, f), "utf8").split("\n")) {
        try { const e = JSON.parse(l); const at = Date.parse(e.timestamp ?? ""); if (!(at >= from && at <= to)) continue; for (const b of e.message?.content ?? []) if (b?.type === "tool_use") (out[b.name] ??= []).push(JSON.stringify(b.input)); } catch {}
      }
    }
    return out;
  };
  const walk = (dir, ext, since, acc = []) => {
    if (!existsSync(dir)) return acc;
    for (const n of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, n.name);
      if (n.isDirectory()) { if (n.name !== "conversations" && n.name !== "events") walk(p, ext, since, acc); }
      else if (p.endsWith(ext) && statSync(p).mtimeMs > since) acc.push({ path: relative(vault, p), text: readFileSync(p, "utf8").slice(0, 200_000) });
    }
    return acc;
  };

  const results = [];
  for (const ask of ASKS.filter((a) => (!only && !a.optIn) || only?.includes(a.id))) {
    const t0 = Date.now();
    const stale = staleAsk(ask, file);
    if (stale) { results.push({ id: ask.id, kind: ask.kind, ok: false, why: stale }); console.log(`[bench] FAIL ${ask.id} ${stale}`); continue; }
    const before = Object.fromEntries((ask.needs ?? []).map(([rel]) => [rel, file(rel)]));
    const text = typeof ask.text === "function" ? ask.text(file) : ask.text;
    const sent = await post("/api/v2/intent", { type: "send", convId: `bench-${ask.id}-${t0}`, clientId: `bench-${ask.id}-${t0}`, text, client: "laptop" });
    const convId = sent.convId;
    let pic = null;
    if (!convId) { results.push({ id: ask.id, kind: ask.kind, ok: false, why: "send refused: " + JSON.stringify(sent) }); continue; }
    for (const until = t0 + askTimeout; Date.now() < until; await sleep(2000)) {
      try { pic = (await once(`/api/v2/conversations/${encodeURIComponent(convId)}/checkpoint`)).picture; } catch { continue; }
      if (!pic?.meta?.running && pic?.items?.some((i) => i.kind === "assistant") && turnsOf(convId).length) break;
    }
    await sleep(1500);
    // An ask that tests a box restart: stop the server after a while, start it again on the same copy.
    if (ask.restartAfterMs) {
      await sleep(ask.restartAfterMs);
      console.log("[bench] restarting the server (a box restart)");
      child.kill("SIGTERM");
      for (const until = Date.now() + 30_000; !exited && Date.now() < until; await sleep(250)) {}
      if (!exited) child.kill("SIGKILL");
      await sleep(1000);
      startServer();
      for (const until = Date.now() + 120_000; Date.now() < until; await sleep(500)) {
        try { const h = await once("/api/v1/health"); if (h.engine?.claude?.signedIn) break; } catch {}
      }
      console.log("[bench] server back up");
    }
    // An ask that expects a later turn of its own (a wakeup the agent scheduled): wait for its words.
    if (ask.followUp) {
      for (const until = Date.now() + ask.followUp.ms; Date.now() < until; await sleep(5000)) {
        try { pic = (await once(`/api/v2/conversations/${encodeURIComponent(convId)}/checkpoint`)).picture; } catch { continue; }
        if (!pic?.meta?.running && (pic?.items ?? []).some((i) => i.kind === "assistant" && ask.followUp.re.test(i.text ?? ""))) break;
      }
      await sleep(1500);
    }
    pic = (await get(`/api/v2/conversations/${encodeURIComponent(convId)}/checkpoint`)).picture;
    const turns = turnsOf(convId);
    const toolInputs = toolInputsOf(t0, Date.now());
    const rows = (await get("/api/v2/conversations")).rows ?? [];
    const ctx = {
      reply: [...(pic?.items ?? [])].reverse().find((i) => i.kind === "assistant")?.text ?? "",
      tools: turns.flatMap((t) => (t.tools ?? []).map((x) => x.name)),
      toolInputs, file, was: (rel) => before[rel] ?? null, api: get, title: rows.find((r) => r.id === convId)?.title,
      newFiles: (dirRel, ext) => walk(join(vault, dirRel), ext, t0),
    };
    let ok, why;
    try { const r = await ask.check(ctx); ok = r === true; why = ok ? "" : String(r); } catch (e) { ok = false; why = "check threw: " + e; }
    const tok = turns.reduce((a, t) => { for (const k of ["in", "out", "cacheRead", "cacheWrite"]) a[k] += t.tokens?.[k] ?? 0; return a; }, { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });
    const r = { id: ask.id, kind: ask.kind, ok, why, convId, turns: turns.length, calls: turns.reduce((a, t) => a + (t.calls ?? 0), 0), tokens: { ...tok, total: tok.in + tok.out + tok.cacheRead + tok.cacheWrite }, ms: Date.now() - t0, tools: ctx.tools, reply: ctx.reply.slice(0, 300) };
    results.push(r);
    console.log(`[bench] ${ok ? "PASS" : "FAIL"} ${ask.id} ${r.tokens.total} tok ${r.turns} turns ${Math.round(r.ms / 1000)} s ${why}`);
  }
  const foreign = existsSync(turnsFile) ? readFileSync(turnsFile, "utf8").split("\n").filter((l) => l.includes('"ev":"turn"') && !results.some((r) => r.convId && l.includes(`"conv":"${r.convId.slice(0, 12)}`))).length : 0;
  const totals = results.map((r) => r.tokens?.total ?? 0).sort((a, b) => a - b);
  const summary = {
    label, rev: health.rev, at: new Date().toISOString(), asks: results.length, passed: results.filter((r) => r.ok).length,
    tokensSum: totals.reduce((a, b) => a + b, 0), tokensMedian: totals[Math.floor(totals.length / 2)] ?? 0,
    turnsSum: results.reduce((a, r) => a + (r.turns ?? 0), 0), foreignTurns: foreign, copy: run,
    slowAnswers: slow.length, slowestMs: Math.max(0, ...slow.map((x) => x.ms)),
  };
  const outDir = arg("out", join(HERE, "results"));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${label}.json`), JSON.stringify({ summary, results }, null, 1));
  console.log("[bench] " + JSON.stringify(summary));
} finally {
  stop();
  await sleep(1500);
}
