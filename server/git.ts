// Git plumbing shared by the app's git commands and the box sync loop: one
// async mutex per repo (lib.rs:2549 repo_lock_for / 2599 with_repo_lock), a
// hard timeout that kills the whole child tree (lib.rs:3528 run_git_timeout),
// never-prompt env, and the "no file over 50 MB" staging rule.
import { spawn } from "node:child_process";
import { realpathSync, statSync, rmSync, readFileSync, readdirSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { killTree } from "./commands/proc";
import { LFS_MIN_BYTES, lfsFilterConfig, releaseExcludedBig, syncLfsAttributes, writeLfsFilterScript } from "./lfsAttrs";

export const GIT_TIMEOUT_MS = 90_000; // lib.rs:2464
const STALE_LOCK_MS = 10_000; // lib.rs:2465
/** A file over this goes through git as a Git LFS pointer, its bytes on the box (server/lfsAttrs.ts). */
export const MAX_FILE_BYTES = LFS_MIN_BYTES;
export const AGENT_GIT_NAME = "vault-chat-agent"; // lib.rs:2480
export const AGENT_GIT_EMAIL = "agent@vault-chat.local"; // lib.rs:2481

export type GitResult = { stdout: string; stderr: string; code: number };

export function runGit(
  cwd: string,
  args: string[],
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string; signal?: AbortSignal } = {},
): Promise<GitResult> {
  opts.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      GIT_OPTIONAL_LOCKS: "0",
      ...(opts.env ?? {}),
    };
    const child = spawn("git", ["-c", "credential.interactive=false", ...args], {
      cwd,
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const stop = () => killTree(child.pid);
    opts.signal?.addEventListener("abort", stop, { once: true });
    if (opts.signal?.aborted) stop();
    const cleanup = () => opts.signal?.removeEventListener("abort", stop);
    let stdout = "";
    let stderr = "";
    // Decoded as streams: a character split between two reads stays whole (a file name with an accent in a long status).
    child.stdout!.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr!.setEncoding("utf8").on("data", (d) => (stderr += d));
    if (opts.input !== undefined) {
      // git may end before it reads all of it: its exit code says so, never an unhandled EPIPE that ends the server.
      child.stdin!.on("error", () => {});
      child.stdin!.end(opts.input);
    }
    const t = opts.timeoutMs ?? GIT_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, t);
    child.on("error", (e) => {
      clearTimeout(timer); cleanup();
      reject(e.message);
    });
    child.on("close", (code) => {
      clearTimeout(timer); cleanup();
      if (opts.signal?.aborted) reject(opts.signal.reason);
      else if (timedOut) reject(`git timed out after ${Math.round(t / 1000)}s: git ${args.join(" ")}`);
      else resolve({ stdout, stderr, code: code ?? -1 });
    });
  });
}

/** Like runGit but rejects with the full stderr on a non-zero exit. */
export async function git(cwd: string, args: string[], opts: Parameters<typeof runGit>[2] = {}): Promise<string> {
  const r = await runGit(cwd, args, opts);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(" ")} (exit ${r.code}): ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout;
}

// ---- per-repo mutex ----

const locks = new Map<string, Promise<unknown>>();

function lockKey(repo: string): string {
  try {
    return realpathSync(repo).toLowerCase();
  } catch {
    return repo.replace(/[\\/]+$/, "").toLowerCase();
  }
}

/** lib.rs:2566 clear_stale_index_lock. */
function clearStaleIndexLock(repo: string): void {
  const lock = join(repo, ".git", "index.lock");
  try {
    const st = statSync(lock);
    if (Date.now() - st.mtimeMs >= STALE_LOCK_MS) rmSync(lock, { force: true });
  } catch {
    /* no lock */
  }
}

/** git holds a ref's lock for milliseconds; one this old was left by a git that was killed. */
const STALE_REF_LOCK_MS = 60_000;
/** Clear the locks a killed git (a timeout, a crash, power loss) left on `refs`: git never does, so every later commit,
 * push or fetch on that ref would fail. Returns the refs cleared. */
export function clearStaleRefLocks(gitDir: string, refs: string[]): string[] {
  return refs.filter((ref) => {
    const lock = join(gitDir, `${ref}.lock`);
    try {
      if (Date.now() - statSync(lock).mtimeMs < STALE_REF_LOCK_MS) return false;
      rmSync(lock, { force: true });
      return true;
    } catch {
      return false; // no lock
    }
  });
}

/** Serialize every mutating git sequence on `repo` in this process — the app's
 * end-of-turn commits and the sync loop share it. */
export function withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const key = lockKey(repo);
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(
    () => {
      clearStaleIndexLock(repo);
      return fn();
    },
    () => {
      clearStaleIndexLock(repo);
      return fn();
    },
  );
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

/** lib.rs:2587 abort_stuck_merge_or_rebase. */
export async function abortStuckMergeOrRebase(repo: string): Promise<void> {
  const g = join(repo, ".git");
  if (existsSync(join(g, "rebase-merge")) || existsSync(join(g, "rebase-apply"))) {
    await runGit(repo, ["rebase", "--abort"]).catch(() => {});
  }
  if (existsSync(join(g, "MERGE_HEAD"))) await runGit(repo, ["merge", "--abort"]).catch(() => {});
}

/** Paths git would stage with `add -A`, from `status --porcelain -z`. */
async function changedPaths(repo: string): Promise<{ path: string; deleted: boolean; untracked: boolean }[]> {
  const out = await git(repo, ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=dirty"]);
  const items = out.split("\0");
  const res: { path: string; deleted: boolean; untracked: boolean }[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (it.length < 4) continue;
    const xy = it.slice(0, 2);
    const path = it.slice(3);
    if (xy[0] === "R" || xy[0] === "C") i++; // rename: next item is the source
    res.push({ path, deleted: xy.includes("D"), untracked: xy === "??" });
  }
  return res;
}

/** A commit carries at most this much new content: a bigger set of new files is spread over the next
 * commits (the laptop uploads the history to GitHub a few commits at a time, so no commit may be huge). */
export const COMMIT_MAX_BYTES = 40 * 1024 * 1024;
/** Archives and compressed backups (by name). The box never commits a new one: bulk output a job makes belongs
 * in the vault's work area (`~/agent-work/<vault>/`), not in the synced, backed-up vault. */
export const ARCHIVE_RE = /\.(zip|tar|tgz|tbz2?|txz|gz|bz2|xz|zst|7z|rar)$/i;

export type StageResult = {
  /** Over 50 MB: staged as Git LFS pointers (their bytes stay in the box's LFS store). */
  lfs: string[];
  /** New archives: never staged (excluded for good); they belong in the work area. */
  archives: string[];
  /** Files left for the next commit so this one stays under COMMIT_MAX_BYTES of new content. */
  deferred: string[];
};

export type StageOpts = {
  commitMaxBytes?: number;
};

/** Stage what the box commits, by these rules (caller holds the repo lock):
 * - a file over 50 MB is staged as a Git LFS pointer (its own line in .gitattributes' managed block; a deleted,
 *   renamed or shrunk one loses it), its bytes in the box's LFS store;
 * - a new archive (.zip, .tar.gz, …) is never staged and is excluded for good: backups and exports go in the
 *   work area outside the vault;
 * - the commit's new content stays under 40 MB: the rest waits for the next commit;
 * - the conversation log is never staged. */
export async function stageForCommit(repo: string, gitArgs: string[] = [], opts: StageOpts = {}): Promise<StageResult> {
  const budget = opts.commitMaxBytes ?? COMMIT_MAX_BYTES;
  const res: StageResult = { lfs: [], archives: [], deferred: [] };
  const excludes: string[] = [];
  // The conversations are the server's event log, never synced by git: the log stays out of it
  // for good, and the older conversation files (tracked from before) are never staged (nor deleted).
  excludeLocally(repo, CONV_LOG_DIR + "/", true);
  await ensureLfsFilter(repo);
  releaseExcludedBig(repo, (p) => ARCHIVE_RE.test(p));
  // (Nor does what is never staged take from the budget: a file over what it left would wait for good.)
  const changes = (await changedPaths(repo)).filter((c) => !NEVER_STAGED.some((d) => c.path.startsWith(`${d}/`)));
  const sizes = new Map<string, { size: number; mtime: number }>();
  for (const c of changes) {
    if (c.deleted) continue;
    try {
      const st = statSync(join(repo, c.path));
      if (st.isFile()) sizes.set(c.path, { size: st.size, mtime: st.mtimeMs });
    } catch {
      /* vanished */
    }
  }
  const out = new Set<string>();
  for (const c of changes) {
    const st = sizes.get(c.path);
    if (!st) continue;
    if (c.untracked && ARCHIVE_RE.test(c.path)) {
      res.archives.push(c.path);
      excludeLocally(repo, c.path);
      out.add(c.path);
    } else if (st.size > MAX_FILE_BYTES) {
      res.lfs.push(c.path);
      // Its commit carries a pointer, not the bytes.
      st.size = 0;
    }
  }
  // Every file over 50 MB has its line before `add` runs the filter; the lines of deleted, renamed or shrunk
  // ones go (a change to .gitattributes `add -A` stages with the rest). File reads only.
  syncLfsAttributes(repo, res.lfs);
  // The commit's budget of new content, in path order; at least one file always goes.
  let total = 0;
  let any = false;
  for (const c of [...changes].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const st = sizes.get(c.path);
    if (!st || out.has(c.path)) continue;
    if (any && total + st.size > budget) {
      res.deferred.push(c.path);
      excludes.push(c.path);
      continue;
    }
    total += st.size;
    any = true;
  }
  // Pathspecs on stdin (a deferred set can be thousands of paths).
  const pathspecs = excludes.map((p) => `:(exclude,literal)${p}`).join("\0");
  if (pathspecs) await git(repo, [...gitArgs, "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: pathspecs });
  else await git(repo, [...gitArgs, "add", "-A", "--", "."]);
  // Unstaged again, whatever ignore rules say about them (a pathspec naming an ignored path makes `add` fail).
  await runGit(repo, ["reset", "-q", "--", ...NEVER_STAGED]);
  return res;
}

/** A hook Git LFS installs (every command line is `command -v git-lfs …` or `git lfs …`): the rule of
 * src-tauri/src/box_sync.rs is_lfs_hook. */
export function isLfsHook(body: string): boolean {
  return body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .every((l) => l.startsWith("command -v git-lfs") || l.startsWith("git lfs ") || l.startsWith("git-lfs "));
}

/** `-c core.hooksPath=<empty>` when every hook in `<repo>/.git/hooks` is Git LFS's and no core.hooksPath is set:
 * a real git-lfs that once ran in a box repo (a system-wide `git lfs install`) leaves a pre-push hook that fails
 * on every push to the hub, a local path ("batch request: missing protocol"); the box's LFS objects travel by
 * its own /git LFS endpoint, never by that hook. Otherwise nothing (a hook of Carl's runs). */
export async function lfsHooksOffArgs(repo: string): Promise<string[]> {
  const dir = join(repo, ".git", "hooks");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  let any = false;
  for (const n of names) {
    if (n.endsWith(".sample")) continue;
    const p = join(dir, n);
    try {
      if (!statSync(p).isFile()) continue;
      if (!isLfsHook(readFileSync(p, "utf8"))) return [];
    } catch {
      return [];
    }
    any = true;
  }
  if (!any) return [];
  if ((await runGit(repo, ["config", "--get", "core.hooksPath"])).stdout.trim()) return [];
  return ["-c", `core.hooksPath=${join(repo, ".git", "vault-chat-no-hooks").replace(/\\/g, "/")}`];
}

const lfsConfigured = new Map<string, string>();

/** The box's own Git LFS filter for `repo` (server/lfsAttrs.ts): the script in .git and the repo's filter.lfs
 * config, written only when they differ (the config checked once per process). */
export async function ensureLfsFilter(repo: string): Promise<void> {
  try {
    if (!statSync(join(repo, ".git")).isDirectory()) return;
  } catch {
    return;
  }
  const gitDir = writeLfsFilterScript(repo);
  const want = lfsFilterConfig(gitDir);
  const key = JSON.stringify(want);
  if (lfsConfigured.get(lockKey(repo)) === key) return;
  for (const [k, v] of Object.entries(want)) {
    const r = await runGit(repo, ["config", "--local", "--get", k]);
    if (r.stdout.replace(/\r?\n$/, "") !== v) await git(repo, ["config", "--local", k, v]);
  }
  lfsConfigured.set(lockKey(repo), key);
}

/** The conversation event log (server/convlog). */
export const CONV_LOG_DIR = ".vault-chat/events";
/** Never committed by the box: the log, and the conversation files from before it. */
export const NEVER_STAGED = [CONV_LOG_DIR, ".vault-chat/conversations"];

export function excludeLocally(repo: string, rel: string, dir = false): void {
  if (dir) {
    const p = join(repo, ".git", "info", "exclude");
    let cur = "";
    try {
      cur = readFileSync(p, "utf8");
    } catch {
      mkdirSync(dirname(p), { recursive: true });
    }
    const line = "/" + rel.replace(/\\/g, "/");
    if (!cur.split(/\r?\n/).includes(line)) appendFileSync(p, (cur && !cur.endsWith("\n") ? "\n" : "") + line + "\n");
    return;
  }
  const p = join(repo, ".git", "info", "exclude");
  let cur = "";
  try {
    cur = readFileSync(p, "utf8");
  } catch {
    mkdirSync(dirname(p), { recursive: true });
  }
  const line = "/" + rel.replace(/\\/g, "/").replace(/([*?[\]!#\\])/g, "\\$1");
  if (!cur.split(/\r?\n/).includes(line)) {
    appendFileSync(p, (cur && !cur.endsWith("\n") ? "\n" : "") + line + "\n");
  }
}

/** Identity flags (lib.rs:2532 run_git_as) for the agent. */
export const AGENT_IDENTITY_ARGS = ["-c", `user.name=${AGENT_GIT_NAME}`, "-c", `user.email=${AGENT_GIT_EMAIL}`];

/** Listeners told what a commit left out (the sync status + its alerts). Registered by server/sync.ts. */
type StageListener = (repo: string, r: StageResult) => void;
const stageListeners: StageListener[] = [];
export function onStageResult(fn: StageListener): void {
  stageListeners.push(fn);
}
export function reportStageResult(repo: string, r: StageResult): void {
  if (!r.archives.length) return;
  for (const fn of stageListeners) {
    try {
      fn(repo, r);
    } catch {
      /* listener bug must not break a commit */
    }
  }
}

/** The same repository (paths compared as the repo lock does). */
export function sameRepo(a: string, b: string): boolean {
  return lockKey(a) === lockKey(b);
}
