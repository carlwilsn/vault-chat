// server/git.ts runGit: what git prints and reads, whole, whatever the pipe's chunks are.
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runGit } from "../git";
import { startBoxSync, syncStatus, type BoxSync, type SyncStatus } from "../sync";
import { cleanup, git, makeVault, sh, tmp, waitFor } from "./helpers";

let root: string;
let repo: string;
beforeEach(() => {
  root = tmp("vcgitrun-");
  repo = makeVault(join(root, "v"));
});
afterEach(() => cleanup(root));

it("a character split between two reads of git's output stays whole", async () => {
  const body = "a" + "é".repeat(400_000);
  writeFileSync(join(repo, "f"), body);
  sh(repo, "git", ["add", "f"]);
  expect((await runGit(repo, ["cat-file", "blob", ":f"])).stdout === body).toBe(true);
});

it("git ending before it read its input is a non-zero exit, not a crash", async () => {
  const r = await runGit(repo, ["no-such-command"], { input: "x".repeat(5_000_000) });
  expect(r.code).not.toBe(0);
});

it("a vault whose sync could not start at boot starts syncing once it can, without a new server", async () => {
  const bare = join(root, "v.git");
  sh(root, "git", ["init", "--bare", "-q", "-b", "master", bare]);
  git(repo, "checkout", "-q", "-b", "elsewhere");
  const env = { VC_VAULT: repo, VC_BARE_REPO: bare, VC_STATE_DIR: join(root, "state"), VC_SYNC: "1", VC_SYNC_INTERVAL_MS: "60000" };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const said: string[] = [];
  let started: BoxSync | null = null;
  try {
    started = await startBoxSync(async (title) => said.push(title), 100);
    expect(started).toBeNull();
    expect((syncStatus() as SyncStatus).lastError).toMatch(/refusing to sync/);
    git(repo, "checkout", "-q", "box");
    await waitFor(() => (syncStatus() as SyncStatus).ok, 20_000, 50);
    expect(sh(bare, "git", ["rev-parse", "refs/heads/box"])).toBe(git(repo, "rev-parse", "HEAD"));
    expect(said).toEqual(["Box sync not running"]);
  } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
