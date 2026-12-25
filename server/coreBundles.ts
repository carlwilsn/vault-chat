// The app's core bundles on the box (src/coreBundle.ts says what they are). The box builds the laptop app's frontend
// from accepted main itself, so a frontend fix reaches the laptop with no GitHub release, no Windows build and no
// installer; it serves the bundle over the box's own authenticated routes, and lands it with the existing plugin.change
// record for the part app/core.
//
//   store     <state>/core-bundles/<version>/manifest.json + files/<path> (outside every vault), written by
//             scripts/core-publish.ts; <state>/core-bundles/work/<commit12>/ is a build's scratch and its result.json.
//   publisher on while Carl's setting corePublish is true (the default; false: nothing is built, no bundle lands (a
//             keep on app/core is refused) and none is offered; the laptop runs its installed core).
//             When main moves (a watch on its ref), each second while a build runs, else every 5 s: main of the vault-chat repo on this box (VC_CORE_REPO, default ~/vc/projects/vault-chat;
//             VC_CORE_PUBLISH=0 turns it off for good). A new main starts one build through the existing StartJob path
//             (server/engine/jobs.ts startJobWith: its memory ceiling, low CPU/IO share, outside this server's memory: a
//             vite build takes ~3.6 GB). Two failed builds of one commit: given up.
//             When the ship gate built and boot-checked that commit already (its sandbox, before main moved) and
//             handed it over in core-bundles/prebuilt/<commit>/ (dist/ + boot.json), the job stores those bytes
//             (scripts/core-publish.ts --prebuilt) instead of building again: seconds, not ~45 s + the boot check.
//   land      the newest built bundle nobody decided on (newestUndecidedCore) goes through the one gate (server/gate.ts
//             landCore, coreGate): a pass is a plugin.change keep by "gate" (it becomes the core every window and launch
//             runs: the laptop's loader takes it when Carl presses OK, src/coreFollow.ts, and falls back by itself when it
//             does not boot, which switches the record back), a fail a discard. Switch back returns to what it replaced.
//   routes    GET /api/v2/core: the offer (the version in effect, its sha256, needs), this box's API, recent builds.
//             GET /api/v2/core/<version>/manifest.json, GET /api/v2/core/<version>/files/<path>: the bundle's bytes.
//             GET /api/v2/core/landed/<from>/<to>: main's commit subjects between two commits (the laptop's Landed card),
//             and which of them are flagged.
//   flags     a UI-only change is accepted on its fast checks and its slow checks finish behind the card; when they fail,
//             the ship writes core-bundles/flags/<commit>.json ({commit, title, why, at, logs}: main has the change, a
//             fix follows). A flag is over once a later main commit's stored gate results pass what failed (flagFixed).
//             The publisher's look sees one come or go and signals core.flag; the Ready card says so in one line, and
//             box:jobs state ships names it (server/landing.ts).
//             A switch (the laptop's loader fell back, or the agent's word) is a plugin.change through /api/v2/supervisor.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BUILT_IN, decision, landing, type ChangeKind, type ChangeRecord } from "../src/pluginDrafts";
import { CORE_BOX_API, CORE_PART, CORE_VERSION_RE, bundlePath, coreCard, coreChangesSince, parseLooks, manifestProblem, safeCorePath, type CoreCommit, type CoreManifest, type CoreOffer } from "../src/coreBundle";
import { probeJob, readJobs, reapJobs, startJobWith, type JobEnv } from "./engine/jobs";

export const coreRoot = (stateDir: string) => join(stateDir, "core-bundles");

let configured: { stateDir: string; vault: string } | null = null;
/** At boot: the box's state folder (the store's parent) and the main vault (whose log holds the app/core records).
 *  Unset (a test, a tool run alone): app/core has no bundles. */
export function configureCore(c: { stateDir: string; vault: string } | null): void {
  configured = c;
}
export const coreStateDir = (): string | null => configured?.stateDir ?? null;
export const coreVault = (): string | null => configured?.vault ?? null;
const workDir = (stateDir: string) => join(coreRoot(stateDir), "work");

export type StoredCore = { version: string; sha256: string; text: string; manifest: CoreManifest };

/** A stored bundle's manifest, checked (its bytes hash to its version). */
export function readCoreManifest(stateDir: string, version: string): StoredCore | null {
  if (!CORE_VERSION_RE.test(version)) return null;
  try {
    const text = readFileSync(join(coreRoot(stateDir), version, "manifest.json"), "utf8");
    const sha256 = createHash("sha256").update(text).digest("hex");
    if (!sha256.startsWith(version)) return null;
    const manifest = JSON.parse(text) as CoreManifest;
    return manifestProblem(manifest) ? null : { version, sha256, text, manifest };
  } catch {
    return null;
  }
}

/** One file of a stored bundle, or null (not in its manifest, or not there). */
export function readCoreFile(stateDir: string, version: string, path: string): Buffer | null {
  const m = readCoreManifest(stateDir, version);
  if (!m || !safeCorePath(path) || !m.manifest.files.some((f) => f.path === path)) return null;
  try {
    return readFileSync(join(coreRoot(stateDir), version, "files", path));
  } catch {
    return null;
  }
}

/** The stored bundles, newest build first. */
export function storedCores(stateDir: string): StoredCore[] {
  let names: string[] = [];
  try {
    names = readdirSync(coreRoot(stateDir)).filter((n) => CORE_VERSION_RE.test(n));
  } catch {
    /* none yet */
  }
  return names
    .map((n) => readCoreManifest(stateDir, n))
    .filter((m): m is StoredCore => !!m)
    .sort((a, b) => b.manifest.builtAt.localeCompare(a.manifest.builtAt));
}

/** The bundle in effect by the app/core records (null: the installed app's own, "built-in"). */
export function coreOffer(stateDir: string, changes: readonly ChangeRecord[], on = true): CoreOffer | null {
  if (!on) return null;
  const l = landing(changes);
  if (!l || l.version === BUILT_IN) return null;
  const m = readCoreManifest(stateDir, l.version);
  if (!m) return null;
  return { version: m.version, sha256: m.sha256, commit: m.manifest.commit, commitTime: m.manifest.commitTime, needs: m.manifest.needs, seq: l.seq };
}

/**
 * A change on app/core (supervisor.ts setPluginChange): which version it lands and what it replaced, or why not.
 * keep: a stored bundle (the gate, the agent). switch: to `version` (a stored one, or built-in), else back to what the
 * newest landing replaced. discard: a bundle that never lands (nothing moves).
 */
export function coreLanding(stateDir: string, changes: readonly ChangeRecord[], change: ChangeKind, version: string): { ok: true; version: string; from: string; text: string } | { ok: false; status: number; error: string } {
  const now = landing(changes)?.version ?? BUILT_IN;
  const known = (v: string) => v === BUILT_IN || !!readCoreManifest(stateDir, v);
  if (change === "switch") {
    // An auto-revert names the copy it undoes (as for a plugin's switch): that is the core now, so it goes back to what
    // the newest landing replaced, never "to" the core it already is.
    const l = landing(changes);
    const to = version && !(version === now && l?.version === now) ? version : l?.from || BUILT_IN;
    if (!known(to)) return { ok: false, status: 404, error: `no core bundle ${to} on this box` };
    if (to === now) return { ok: false, status: 409, error: `the core is ${now} already` };
    return { ok: true, version: to, from: now, text: `the core is ${to === BUILT_IN ? "the installed app's own" : to} now (was ${now})` };
  }
  if (!known(version) || version === BUILT_IN) return { ok: false, status: 404, error: `no core bundle ${version} on this box` };
  if (change === "keep") {
    if (version === now) return { ok: false, status: 409, error: `the core is ${now} already` };
    const need = readCoreManifest(stateDir, version)!.manifest.needs.boxApi;
    if (need > CORE_BOX_API) return { ok: false, status: 409, error: `${version} needs box API ${need}; this box serves ${CORE_BOX_API}` };
    return { ok: true, version, from: now, text: `the core is ${version} now (was ${now})` };
  }
  return { ok: true, version, from: now, text: `${version} will not land` };
}

/** The box's vault-chat repo (the publisher builds its main). */
export const coreRepo = (): string => process.env.VC_CORE_REPO ?? join(homedir(), "vc", "projects", "vault-chat");

const commitsCache = new Map<string, CoreCommit[]>();
/** Main's newest first-parent commits up to `commit` (newest first, at most `n`), for the card's words; [] when the repo
 *  can't say. A commit's history never changes: kept once read. */
export function coreCommits(repo: string, commit: string, n = 40, exec: Exec = realExec): CoreCommit[] {
  if (!/^[0-9a-f]{40}$/.test(commit)) return [];
  const hit = commitsCache.get(commit);
  if (hit) return hit;
  // One record per commit (\x1e): hash, time, subject, its Look trailers, then the paths it changed.
  const r = exec("git", ["-C", repo, "log", "--first-parent", `-n${n}`, "--format=%x1e%H%x09%ct%x09%s%x09%(trailers:key=Look,valueonly=true,separator=%x1f)", "--name-only", commit]);
  if (r.status !== 0) return [];
  const out: CoreCommit[] = [];
  for (const rec of r.stdout.split("\x1e")) {
    const [head = "", ...paths] = rec.split("\n");
    const [h, t, title = "", looks = ""] = head.split("\t");
    if (!h || !/^[0-9a-f]{40}$/.test(h) || !Number.isFinite(Number(t))) continue;
    const kinds = paths.map((p) => p.trim()).filter(Boolean).map(bundlePath);
    const look = parseLooks(looks);
    out.push({ commit: h, time: Number(t), title: title.slice(0, 400), frontend: kinds.some((k) => k.frontend), visible: kinds.some((k) => k.visible) || look.length > 0, ...(look.length ? { look } : {}) });
  }
  if (out.length) commitsCache.set(commit, out);
  return out;
}

export type CoreFlag = { commit: string; title: string; why: string; at: number; /** the ship's run folder */ logs?: string };
/** The ship's flags (slow checks failed after a commit was accepted), newest first. */
export function coreFlags(stateDir: string): CoreFlag[] {
  const dir = join(coreRoot(stateDir), "flags");
  const out: CoreFlag[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => /^[0-9a-f]{40}\.json$/.test(n));
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      const j = JSON.parse(readFileSync(join(dir, n), "utf8"));
      if (j?.commit !== n.slice(0, 40)) continue;
      out.push({ commit: j.commit, title: String(j.title ?? "").slice(0, 400), why: String(j.why ?? "").slice(0, 600), at: Number(j.at) || 0, ...(typeof j.logs === "string" ? { logs: j.logs } : {}) });
    } catch {
      /* half written: the next look reads it */
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

type GateRow = { gate: string; exitCode: number; inherited?: string; planned?: unknown; tests?: { file: string; name: string; status: string }[] };
type GateResults = { revision: string; at: number; gates: GateRow[] };
const gateCache = (logs: string) => `${dirname(logs)}.gate-cache`;
/** The ship's stored gate results (beside the run folder a flag names) written since `since`: a reader by commit. A
 *  check a ship did not run is carried over from the main before it, so a failure stays in every later commit's results
 *  until its check runs again and passes. Each file (~400 KB) is parsed only when its commit is asked for. */
function gateResults(logs: string, since: number): (commit: string) => GateResults | null {
  const dir = gateCache(logs);
  const files = new Map<string, string>();
  for (const n of existsSync(dir) ? readdirSync(dir) : []) {
    if (!/^[0-9a-f]{40}\.json$/.test(n)) continue;
    const p = join(dir, n);
    let fd: number | null = null;
    try {
      if (statSync(p).mtimeMs < since) continue;
      const head = Buffer.alloc(80);
      fd = openSync(p, "r");
      readSync(fd, head, 0, 80, 0);
      const c = /^\{"revision":"([0-9a-f]{40})"/.exec(head.toString("utf8"))?.[1];
      if (c) files.set(c, p);
    } catch {
      /* removed meanwhile */
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }
  return (commit) => {
    try {
      const j = JSON.parse(readFileSync(files.get(commit) ?? "", "utf8")) as GateResults;
      return Array.isArray(j.gates) ? j : null;
    } catch {
      return null;
    }
  };
}
/** What failed in a commit's results: a test by file and name, any other check by its own name. */
const failures = (r: GateResults): string[] =>
  r.gates.flatMap((g) => (g.tests ? g.tests.filter((t) => t.status === "failed").map((t) => JSON.stringify([g.gate, t.file, t.name])) : g.exitCode !== 0 ? [g.gate] : []));

/** Whether what failed behind `f` passes at `to`: some main commit from f's to `to` has results without any of f's
 *  failures. When f's own results name none (its check timed out, or a later full run passed it), only a full run of
 *  the check the flag names counts. Nothing readable: not fixed. */
export function flagFixed(f: CoreFlag, repo: string, to: string, exec: Exec = realExec): boolean {
  if (!f.logs) return false;
  const r = exec("git", ["-C", repo, "log", "--first-parent", "--reverse", "--format=%H", `${f.commit}..${to}`]);
  if (r.status !== 0) return false;
  const later = r.stdout.split("\n").map((x) => x.trim()).filter(Boolean);
  // f's own results are stored shortly before its flag is written.
  const results = gateResults(f.logs, f.at - 60 * 60_000);
  const own = results(f.commit);
  const failed = own ? failures(own) : [];
  if (failed.length) return later.some((c) => {
    const x = results(c);
    return !!x && !failures(x).some((k) => failed.includes(k));
  });
  return [f.commit, ...later].some((c) => {
    const x = results(c);
    const g = x && x.at > f.at ? x.gates.find((y) => f.why.startsWith(`${y.gate}:`)) : undefined;
    return !!g && g.exitCode === 0 && !g.inherited && !g.planned;
  });
}

/** The flags on main's first-parent commits in from..to (the changes a Ready card brings) that `to` does not fix; null
 *  when the repo can't say. */
export function coreFlagged(stateDir: string, repo: string, from: string, to: string, exec: Exec = realExec): CoreFlag[] | null {
  const flags = coreFlags(stateDir);
  if (!flags.length) return [];
  if (![from, to].every((c) => /^[0-9a-f]{7,40}$/.test(c))) return null;
  const r = exec("git", ["-C", repo, "log", "--first-parent", "-n200", "--format=%H", `${from}..${to}`]);
  if (r.status !== 0) return null;
  const range = new Set(r.stdout.split("\n").map((x) => x.trim()));
  return flags.filter((f) => range.has(f.commit) && !flagFixed(f, repo, to, exec));
}

/** Main's first-parent commit subjects in from..to (newest first, at most `n`), for the laptop's Landed card
 *  (src/landed.ts); null when the repo can't say (a commit it doesn't have). */
export function coreLanded(repo: string, from: string, to: string, n = 50, exec: Exec = realExec): string[] | null {
  if (![from, to].every((c) => /^[0-9a-f]{7,40}$/.test(c))) return null;
  const r = exec("git", ["-C", repo, "log", "--first-parent", `-n${n}`, "--format=%s", `${from}..${to}`]);
  return r.status === 0 ? r.stdout.split("\n").map((x) => x.trim().slice(0, 400)).filter(Boolean) : null;
}

/**
 * The gate's runner for a core bundle (src/gateResult.ts, kind frontend-core), on the box's stored bytes before any
 * laptop is offered it: its manifest is one a loader takes, every file is there with the size and sha256 the manifest
 * says (a torn or tampered build fails), index.html loads only files the bundle has (a missing chunk would leave the
 * window blank until the loader falls back), and it needs no newer box than this one. pass: nothing found. Pure reading.
 */
export function judgeCore(stateDir: string, version: string): { verdict: "pass" | "fail"; reasons: string[]; commit: string | null } {
  if (!CORE_VERSION_RE.test(version)) return { verdict: "fail", reasons: ["not a core bundle version"], commit: null };
  let text: string;
  try {
    text = readFileSync(join(coreRoot(stateDir), version, "manifest.json"), "utf8");
  } catch {
    return { verdict: "fail", reasons: [`no stored bundle ${version}`], commit: null };
  }
  if (!createHash("sha256").update(text).digest("hex").startsWith(version)) return { verdict: "fail", reasons: ["its manifest does not hash to its version"], commit: null };
  let m: CoreManifest;
  try {
    m = JSON.parse(text) as CoreManifest;
  } catch {
    return { verdict: "fail", reasons: ["its manifest is not JSON"], commit: null };
  }
  const bad = manifestProblem(m);
  if (bad) return { verdict: "fail", reasons: [`its manifest is not one a loader takes: ${bad}`], commit: null };
  const reasons: string[] = [];
  if (m.needs.boxApi > CORE_BOX_API) reasons.push(`it needs box API ${m.needs.boxApi}; this box has ${CORE_BOX_API}`);
  const files = new Set(m.files.map((f) => f.path));
  for (const f of m.files) {
    let b: Buffer;
    try {
      b = readFileSync(join(coreRoot(stateDir), version, "files", f.path));
    } catch {
      reasons.push(`${f.path} is missing`);
      continue;
    }
    if (b.length !== f.size || createHash("sha256").update(b).digest("hex") !== f.sha256) reasons.push(`${f.path} is not the file its manifest names`);
    if (reasons.length > 8) break;
  }
  try {
    const html = readFileSync(join(coreRoot(stateDir), version, "files", "index.html"), "utf8");
    for (const [, ref] of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"'#?]+)/gi)) {
      if (/^(?:[a-z]+:)?\/\//i.test(ref) || ref.startsWith("data:")) continue;
      const p = ref.replace(/^\.?\//, "");
      if (!files.has(p)) reasons.push(`index.html loads ${p}, which the bundle does not have`);
    }
  } catch {
    /* reported above as missing */
  }
  // Its boot (scripts/core-publish.ts bootCheck, written by the build before it counts as built): the bundle in place
  // of the source of its own commit in the harness. A bundle built before the boot check, or one it could not run on,
  // is judged on its files alone (said so).
  let boot = "no boot check (built before it)";
  try {
    const b = JSON.parse(readFileSync(join(coreRoot(stateDir), version, "boot.json"), "utf8")) as { verdict?: string | null; reasons?: string[]; error?: string };
    if (b.verdict === "fail") reasons.push(`it does not boot as its source does: ${(b.reasons ?? []).join("; ").slice(0, 400)}`);
    else if (b.verdict === "pass" || b.verdict === "borderline") boot = `it boots as its source does${b.verdict === "borderline" ? ` (${(b.reasons ?? []).join("; ").slice(0, 200)})` : ""}`;
    else boot = `the boot check could not run: ${String(b.error ?? "").slice(0, 200)}`;
  } catch {
    /* no boot.json */
  }
  return reasons.length ? { verdict: "fail", reasons: reasons.slice(0, 10), commit: m.commit } : { verdict: "pass", reasons: [`${m.files.length} files as the manifest says; index.html loads only its own files; box API ${m.needs.boxApi}`, boot], commit: m.commit };
}

/**
 * The core bundle to land (server/gate.ts landCore), or null: the newest stored bundle, unless it is the one in effect,
 * was kept or discarded, was switched away from (it failed somewhere, or Carl went back from it), or needs a newer box
 * API. Older undecided bundles never land: the newest carries every fix before it. `what`: its changes in words.
 */
export function newestUndecidedCore(stateDir: string, changes: readonly ChangeRecord[], on = true, commitsOf: (commit: string) => CoreCommit[] = () => []): { version: string; what: string; commits?: CoreCommit[] } | null {
  if (!on) return null;
  const newest = storedCores(stateDir)[0];
  if (!newest) return null;
  const v = newest.version;
  if (landing(changes)?.version === v || decision(changes, v) !== null || changes.some((c) => c.change === "switch" && c.from === v)) return null;
  const m = newest.manifest;
  if (m.needs.boxApi > CORE_BOX_API) return null;
  const commits = commitsOf(m.commit);
  // The words here are over the core in effect on the box's records; the laptop says them again over the core it runs.
  const kept = coreOffer(stateDir, changes, on);
  const since = commits.length ? coreChangesSince(commits, { commit: kept?.commit ?? null, time: kept?.commitTime ?? null }) : null;
  // Only tests or scripts changed: the same app under another commit's name, so no card and no reload for it.
  if (kept && since?.every((c) => c.frontend === false)) return null;
  const card = coreCard(since, m.commit);
  // The titles the line does not already say.
  const rest = card.changes.filter((t) => !card.what.includes(t));
  return {
    version: v,
    what: commits.length ? card.what + (rest.length ? `: ${rest.slice(0, 3).join("; ")}${rest.length > 3 ? `; and ${rest.length - 3} more` : ""}` : "") : `the app's frontend from main ${m.commit.slice(0, 12)} (${new Date(m.commitTime * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC)`,
    ...(commits.length ? { commits } : {}),
  };
}

// ---------------------------------------------------------------- the publisher

/** "waiting": written by older boxes (a built bundle that needed a newer box); read as built. */
type Attempt = { commit: string; at: number; tries: number; state: "building" | "built" | "failed" | "waiting"; version?: string; error?: string; job?: string };
type PubState = { attempts: Attempt[] };
const pubFile = (stateDir: string) => join(coreRoot(stateDir), "publisher.json");

export function readPublisher(stateDir: string): PubState {
  try {
    const v = JSON.parse(readFileSync(pubFile(stateDir), "utf8")) as PubState;
    return Array.isArray(v?.attempts) ? v : { attempts: [] };
  } catch {
    return { attempts: [] };
  }
}
function writePublisher(stateDir: string, s: PubState): void {
  mkdirSync(coreRoot(stateDir), { recursive: true });
  const f = pubFile(stateDir);
  writeFileSync(f + ".tmp", JSON.stringify({ attempts: s.attempts.slice(-20) }, null, 1));
  renameSync(f + ".tmp", f);
}

export type Exec = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
const realExec: Exec = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: (r.stderr || r.error?.message) ?? "" };
};

export type PublisherDeps = {
  stateDir: string;
  repo: string;
  /** The app/core change records now (the main vault's supervisor). */
  changes: () => readonly ChangeRecord[];
  exec?: Exec;
  now?: () => number;
  /** How long one build may run (default 40 min). */
  buildMs?: number;
  /** Whether Carl turned publishing on (the corePublish setting). Off: the tick does nothing at all. */
  on: () => boolean;
  /** Start the build job (default: startJobWith, the StartJob path). Tests replace it. */
  startJob?: typeof startJobWith;
  /** A started job's state (default: probeJob). */
  probe?: typeof probeJob;
  /** After each look: land the newest built bundle through the gate (server/gate.ts landCore); a line when it did. */
  land?: () => string | null;
  /** A flag the ship wrote since the publisher started (coreFlags), or one main fixed since: the box signals it
   *  (core.flag). */
  flagged?: (f: CoreFlag) => void;
};

const MAX_TRIES = 2;

/** The shell a build job runs: a snapshot of the commit (git archive), the repo's node_modules, then its own script. */
/** The ship gate's own build of a commit, handed over after it accepted it (dist/ + boot.json), or null. */
export function prebuiltFor(root: string, commit: string): string | null {
  const dir = join(root, "prebuilt", commit);
  return existsSync(join(dir, "dist", "index.html")) && existsSync(join(dir, "boot.json")) ? dir : null;
}

export function buildShell(repo: string, commit: string, root: string, prebuilt: string | null = null): string {
  const w = join(root, "work", commit.slice(0, 12));
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return [
    "set -e",
    "(set -o pipefail) 2>/dev/null && set -o pipefail",
    `rm -rf ${q(w + "/src")} ${q(w + "/dist")} ${q(w + "/result.json")}`,
    `mkdir -p ${q(w + "/src")}`,
    `git -C ${q(repo)} archive ${commit} | tar -x -C ${q(w + "/src")}`,
    `ln -s ${q(repo + "/node_modules")} ${q(w + "/src/node_modules")}`,
    `cd ${q(w + "/src")}`,
    `exec nice -n 10 node --import tsx scripts/core-publish.ts --repo ${q(repo)} --commit ${commit} --root ${q(root)} --work ${q(w)}${prebuilt ? ` --prebuilt ${q(prebuilt)}` : ""}`,
  ].join("\n");
}

/** One look: start a build for a new main, or take a finished build's result (stored; the gate lands it: landCore).
 *  Returns what it did (for the log). */
export function publishTick(d: PublisherDeps): string {
  if (!d.on()) return "off";
  const exec = d.exec ?? realExec;
  const now = (d.now ?? Date.now)();
  const env: JobEnv = { logDir: workDir(d.stateDir), wrap: null, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? homedir(), NODE_OPTIONS: "--max-old-space-size=4096", LANG: "C.UTF-8" }, memoryMax: "6G", max: 1 };
  // Ended build jobs are marked ended in the job registry first: nothing else reaps it, and a finished build left
  // "running" there filled the one-job cap, so every later main was refused ("1 jobs are already running").
  reapJobs(env);
  const st = readPublisher(d.stateDir);
  const head = exec("git", ["-C", d.repo, "rev-parse", "--verify", "refs/heads/main^{commit}"]);
  const main = head.status === 0 ? head.stdout.trim() : "";
  if (!/^[0-9a-f]{40}$/.test(main)) return `no main in ${d.repo}`;
  // A build under way: its result, or its end without one.
  const running = st.attempts.find((a) => a.state === "building");
  if (running) {
    const result = join(workDir(d.stateDir), running.commit.slice(0, 12), "result.json");
    let r: { ok?: boolean; version?: string; error?: string } | null = null;
    try {
      r = JSON.parse(readFileSync(result, "utf8"));
    } catch {
      /* not finished */
    }
    if (!r) {
      const job = running.job ? readJobs(env).find((j) => j.id === running.job) : undefined;
      const alive = !!job && (d.probe ?? probeJob)(env, job).state === "running";
      if (alive && now - running.at < (d.buildMs ?? 40 * 60_000)) return `building ${running.commit.slice(0, 12)}`;
      if (alive && job) exec("systemctl", ["--user", "stop", `vc-job-${job.id}`]);
      running.state = "failed";
      running.error = alive ? "the build ran too long" : "the build ended without a result (see its log in core-bundles/work)";
      writePublisher(d.stateDir, st);
      return `build of ${running.commit.slice(0, 12)} failed: ${running.error}`;
    }
    if (!r.ok || !r.version) {
      running.state = "failed";
      running.error = String(r.error ?? "failed").slice(0, 300);
      writePublisher(d.stateDir, st);
      return `build of ${running.commit.slice(0, 12)} failed: ${running.error}`;
    }
    running.state = "built";
    running.version = r.version;
    writePublisher(d.stateDir, st);
    pruneCores(d.stateDir, d.changes());
    return `built core ${r.version} (main ${running.commit.slice(0, 12)}): the gate lands it on the laptop`;
  }
  // A new main: one build at a time, MAX_TRIES per commit.
  const tried = st.attempts.filter((a) => a.commit === main);
  if (tried.some((a) => a.state !== "failed") || tried.length >= MAX_TRIES) return "up to date";
  mkdirSync(workDir(d.stateDir), { recursive: true });
  const command = buildShell(d.repo, main, coreRoot(d.stateDir), prebuiltFor(coreRoot(d.stateDir), main));
  const started = (d.startJob ?? startJobWith)(env, d.repo, { command, name: `core-${main.slice(0, 8)}`, timeout: Math.round((d.buildMs ?? 40 * 60_000) / 1000) + 300 });
  if (!started.job) {
    st.attempts.push({ commit: main, at: now, tries: tried.length + 1, state: "failed", error: `could not start the build: ${started.text.slice(0, 200)}` });
    writePublisher(d.stateDir, st);
    return "could not start the build";
  }
  st.attempts.push({ commit: main, at: now, tries: tried.length + 1, state: "building", job: started.job.id });
  writePublisher(d.stateDir, st);
  pruneCores(d.stateDir, d.changes());
  return `building core from main ${main.slice(0, 12)}`;
}

/** Keep the bundle in effect, what it replaced, and the 4 newest; old work folders go. */
export function pruneCores(stateDir: string, changes: readonly ChangeRecord[]): void {
  const keep = new Set<string>();
  const l = landing(changes);
  if (l) keep.add(l.version).add(l.from ?? "");
  for (const c of storedCores(stateDir).slice(0, 4)) keep.add(c.version);
  for (const c of storedCores(stateDir)) if (!keep.has(c.version)) rmSync(join(coreRoot(stateDir), c.version), { recursive: true, force: true });
  try {
    const pre = join(coreRoot(stateDir), "prebuilt");
    const dirs = readdirSync(pre).map((n) => ({ n, t: statSync(join(pre, n)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { n } of dirs.slice(3)) rmSync(join(pre, n), { recursive: true, force: true });
  } catch {
    /* none handed over */
  }
  try {
    const st = readPublisher(stateDir);
    const live = new Set(st.attempts.filter((a) => a.state === "building").map((a) => a.commit.slice(0, 12)));
    const dirs = readdirSync(workDir(stateDir)).filter((n) => statSync(join(workDir(stateDir), n)).isDirectory());
    for (const n of dirs.sort().slice(0, Math.max(0, dirs.length - 3))) if (!live.has(n)) rmSync(join(workDir(stateDir), n), { recursive: true, force: true });
  } catch {
    /* nothing to prune */
  }
}

/** The publisher's look intervals: while a build runs (its result.json lands it at once), and otherwise (the fallback:
 *  main moving is an event, watchMain). */
export const PUBLISH_BUSY_MS = 1_000;
export const PUBLISH_IDLE_MS = 5_000;

let stopPublisher: (() => void) | null = null;
export const stopCorePublisher = (): void => stopPublisher?.();
/** main of `repo` moving (the ship's update-ref writes refs/heads/main or packed-refs): `fn`, a few ms later. Returns
 *  the stop. A watch that cannot start leaves only the timed look. */
export function watchMain(repo: string, fn: () => void): () => void {
  const offs: (() => void)[] = [];
  let soon: ReturnType<typeof setTimeout> | null = null;
  const kick = () => {
    if (soon) return;
    soon = setTimeout(() => {
      soon = null;
      fn();
    }, 150);
    soon.unref?.();
  };
  const git = join(repo, ".git");
  for (const [dir, names] of [[join(git, "refs", "heads"), ["main", "main.lock"]], [git, ["packed-refs", "packed-refs.lock"]]] as const) {
    try {
      const w = watch(dir, { persistent: false }, (_e, name) => {
        if (!name || names.includes(String(name) as never)) kick();
      });
      w.on("error", () => {});
      offs.push(() => w.close());
    } catch {
      /* no watch here: the timed look still sees it */
    }
  }
  return () => {
    for (const off of offs) off();
    if (soon) clearTimeout(soon);
  };
}

/** At boot (the box that owns the log): look when main moves (watchMain), every second while a build runs (its result
 *  lands at once), else every 5 s. Off with VC_CORE_PUBLISH=0, or with no repo. */
export function startCorePublisher(d: Omit<PublisherDeps, "repo"> & { repo?: string }): boolean {
  const repo = d.repo ?? coreRepo();
  if (process.env.VC_CORE_PUBLISH === "0" || process.platform !== "linux" || !existsSync(join(repo, ".git")) || !existsSync(join(repo, "node_modules"))) return false;
  stopPublisher?.();
  let lastLine = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  // Flags already there at start were signalled by the box before (or are old): only new ones are.
  const seenFlags = new Set(coreFlags(d.stateDir).map((f) => f.commit));
  const MAIN = "refs/heads/main";
  const fixedFlags = new Set(coreFlags(d.stateDir).filter((f) => flagFixed(f, repo, MAIN)).map((f) => f.commit));
  let fixLook = "";
  // A flag still open is looked at again only when main moved or a ship stored results.
  const lookFixed = () => {
    const open = coreFlags(d.stateDir).filter((f) => f.logs && !fixedFlags.has(f.commit));
    if (!open.length) return;
    const main = realExec("git", ["-C", repo, "rev-parse", MAIN]).stdout.trim();
    const key = [main, ...open.map((f) => `${f.commit} ${statSync(gateCache(f.logs!), { throwIfNoEntry: false })?.mtimeMs}`)].join(" ");
    if (key === fixLook) return;
    fixLook = key;
    for (const f of open) {
      if (!flagFixed(f, repo, MAIN)) continue;
      fixedFlags.add(f.commit);
      console.log(`[core] what failed behind ${f.commit.slice(0, 12)} passes on main now (${f.title})`);
      d.flagged?.(f);
    }
  };
  const look = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = null;
    let line = "";
    try {
      line = publishTick({ ...d, repo });
      if (line !== lastLine && line !== "up to date" && !line.startsWith("building ")) console.log(`[core] ${line}`);
      lastLine = line;
      if (d.on()) {
        const landed = d.land?.();
        if (landed) console.log(`[core] ${landed}`);
      }
      for (const f of coreFlags(d.stateDir)) {
        if (seenFlags.has(f.commit)) continue;
        seenFlags.add(f.commit);
        console.log(`[core] slow checks failed behind ${f.commit.slice(0, 12)} (${f.title})`);
        d.flagged?.(f);
      }
      lookFixed();
    } catch (e) {
      console.error(`[core] ${(e as Error).message}`);
    }
    // A build under way (just started, or still running): its result is looked for each second, so a stored bundle
    // lands within a second of its build (report 37: two 5 s ticks were 5-10 s of every landing).
    const busy = line.startsWith("building ");
    timer = setTimeout(look, busy ? PUBLISH_BUSY_MS : PUBLISH_IDLE_MS);
    timer.unref?.();
  };
  const unwatch = watchMain(repo, look);
  stopPublisher = () => {
    stopped = true;
    unwatch();
    if (timer) clearTimeout(timer);
  };
  timer = setTimeout(look, PUBLISH_IDLE_MS);
  timer.unref?.();
  return true;
}

/** GET /api/v2/core and the bundle's bytes. */
export function coreRoute(stateDir: string, changes: readonly ChangeRecord[], sub: string, on = true): { status: number; json?: unknown; bytes?: Buffer; type?: string } {
  if (sub === "" || sub === "/") {
    const st = readPublisher(stateDir);
    return { status: 200, json: { part: CORE_PART, boxApi: CORE_BOX_API, publish: on, offer: coreOffer(stateDir, changes, on), builds: st.attempts.slice(-5).map(({ job: _j, ...a }) => a), flags: coreFlags(stateDir).slice(0, 5) } };
  }
  const l = /^\/landed\/([0-9a-f]{7,40})\/([0-9a-f]{7,40})$/.exec(sub);
  if (l) {
    const subjects = coreLanded(coreRepo(), l[1]!, l[2]!);
    const flagged = subjects ? (coreFlagged(stateDir, coreRepo(), l[1]!, l[2]!) ?? []) : [];
    return subjects ? { status: 200, json: { from: l[1], to: l[2], subjects, flagged } } : { status: 404, json: { error: "the box's repo can't list those commits" } };
  }
  const m = /^\/([0-9a-f]{8})\/(manifest\.json|files\/(.+))$/.exec(sub);
  if (!m) return { status: 404, json: { error: "no such route" } };
  if (m[2] === "manifest.json") {
    const s = readCoreManifest(stateDir, m[1]!);
    return s ? { status: 200, bytes: Buffer.from(s.text), type: "application/json" } : { status: 404, json: { error: `no core bundle ${m[1]}` } };
  }
  let path: string;
  try {
    path = decodeURIComponent(m[3]!);
  } catch {
    return { status: 400, json: { error: "bad path" } };
  }
  const b = readCoreFile(stateDir, m[1]!, path);
  return b ? { status: 200, bytes: b, type: "application/octet-stream" } : { status: 404, json: { error: "not in that bundle" } };
}

/** For health: the core in effect and the newest build. */
export function coreHealth(stateDir: string, changes: readonly ChangeRecord[], on = true): Record<string, unknown> {
  const offer = coreOffer(stateDir, changes, on);
  const last = readPublisher(stateDir).attempts.at(-1);
  const l = landing(changes);
  return {
    boxApi: CORE_BOX_API,
    publish: on ? "on" : "off (setting corePublish)",
    version: offer?.version ?? BUILT_IN,
    commit: offer?.commit ?? null,
    ...(l ? { by: l.by, reason: l.reason, at: l.at } : {}),
    ...(last ? { lastBuild: { commit: last.commit.slice(0, 12), state: last.state, ...(last.version ? { version: last.version } : {}), ...(last.error ? { error: last.error } : {}) } } : {}),
  };
}
