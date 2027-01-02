// The box sync loop against two local repos: the bare hub and the box's
// working copy, plus a "laptop" clone playing the other side.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, readFileSync, existsSync, mkdirSync, openSync, closeSync, ftruncateSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { runGit } from "../git";
import { BoxSync } from "../sync";
import { tmp, cleanup, makeVault, git, sh, waitFor } from "./helpers";

type AlertCall = { title: string; body: string };

describe("box sync loop", () => {
  let root: string;
  let bare: string;
  let box: string;
  let laptop: string;
  let alerts: AlertCall[];
  let sync: BoxSync;

  const head = (dir: string, ref = "HEAD") => git(dir, "rev-parse", ref).trim();
  const bareRef = (ref: string) => sh(bare, "git", ["rev-parse", ref]).trim();

  beforeEach(async () => {
    root = tmp("vcsync-");
    bare = join(root, "school2.git");
    sh(root, "git", ["init", "--bare", "-q", "-b", "master", bare]);
    box = makeVault(join(root, "school2"));
    alerts = [];
    sync = new BoxSync(box, bare, 60_000, async (title, body) => {
      alerts.push({ title, body });
    }, 0);
    await sync.ensure(false);
    laptop = join(root, "laptop");
  });

  afterEach(() => {
    sync.stop();
    cleanup(root);
  });

  function cloneLaptop() {
    sh(root, "git", ["clone", "-q", bare, laptop]);
    git(laptop, "config", "core.autocrlf", "false");
  }

  it("commits as the agent with [agent], pushes box to the bare repo", async () => {
    writeFileSync(join(box, "notes", "result.md"), "mission output\n");
    await sync.runOnce();
    expect(sync.status.ok).toBe(true);
    const log = git(box, "log", "-1", "--format=%an <%ae>|%s");
    expect(log.trim()).toMatch(/^vault-chat-agent <agent@vault-chat\.local>\|\[agent\] /);
    expect(bareRef("refs/heads/box")).toBe(head(box));
    expect(sync.status.steps.commit?.detail).toMatch(/committed 1 file/);
  });

  it("never commits the conversation log, nor an older conversation file (kept, never deleted)", async () => {
    // An older conversation file already in git, then changed; the log written beside it.
    mkdirSync(join(box, ".vault-chat", "conversations"), { recursive: true });
    writeFileSync(join(box, ".vault-chat", "conversations", "old.jsonl"), '{"id":"old"}\n');
    git(box, "add", "-A");
    git(box, "commit", "-q", "-m", "an older conversation");
    writeFileSync(join(box, ".vault-chat", "conversations", "old.jsonl"), '{"id":"old"}\n{"role":"user","content":"x"}\n');
    mkdirSync(join(box, ".vault-chat", "events"), { recursive: true });
    writeFileSync(join(box, ".vault-chat", "events", "c1.jsonl"), '{"seq":1}\n');
    writeFileSync(join(box, "notes", "real.md"), "a real change\n");
    await sync.runOnce();
    expect(sync.status.ok, JSON.stringify(sync.status.steps)).toBe(true);
    const files = git(box, "show", "--name-only", "--format=", "HEAD").trim().split("\n");
    expect(files).toEqual(["notes/real.md"]);
    expect(git(box, "ls-files", ".vault-chat/events").trim()).toBe("");
    expect(git(box, "ls-files", ".vault-chat/conversations").trim()).toBe(".vault-chat/conversations/old.jsonl");
    expect(existsSync(join(box, ".vault-chat", "conversations", "old.jsonl"))).toBe(true);
  });

  it("a backlog too big for one fetch reaches the laptop a commit at a time, the next once master has the last", async () => {
    await sync.runOnce();
    cloneLaptop();
    git(laptop, "fetch", "-q", "origin");
    git(laptop, "checkout", "-q", "-B", "master", "origin/box");
    git(laptop, "push", "-q", "origin", "master");
    sync = new BoxSync(box, bare, 60_000, async () => {}, 60_000, undefined, undefined, 50_000);
    await sync.runOnce();
    const commits: string[] = [];
    for (let i = 0; i < 3; i++) {
      writeFileSync(join(box, `big${i}.bin2`), randomBytes(40_000));
      git(box, "add", "-A");
      git(box, "commit", "-q", "-m", `big ${i}`);
      commits.push(head(box));
    }
    const take = () => {
      git(laptop, "fetch", "-q", "origin");
      git(laptop, "merge", "-q", "--ff-only", "origin/box");
      git(laptop, "push", "-q", "origin", "master");
    };
    await sync.runOnce();
    expect(bareRef("refs/heads/box")).toBe(commits[0]);
    expect(sync.status.steps.push?.detail).toMatch(/2 commit/);
    await sync.runOnce(); // the laptop has not taken it: nothing more is offered
    expect(bareRef("refs/heads/box")).toBe(commits[0]);
    for (const c of commits.slice(1)) {
      take();
      await sync.runOnce(); // the cycle its push triggers
      expect(sync.status.ok, JSON.stringify(sync.status.steps)).toBe(true);
      expect(bareRef("refs/heads/box")).toBe(c);
    }
    take();
    await sync.runOnce();
    expect(bareRef("refs/heads/master")).toBe(head(box));
    expect(sync.status.steps.push?.detail).toBeUndefined();
  });

  it("an empty vault whose hub cannot be read is a failure, not 'no commits yet'", async () => {
    const wc = join(root, "empty");
    sh(root, "git", ["init", "-q", "-b", "box", wc]);
    const fresh = new BoxSync(wc, bare, 60_000, async () => {}, 0);
    try {
      // Nothing pushed yet: fine.
      await fresh.runOnce();
      expect(fresh.status.ok, String(fresh.status.lastError)).toBe(true);
      const gone = new BoxSync(wc, join(root, "gone.git"), 60_000, async () => {}, 0);
      await gone.runOnce();
      gone.stop();
      expect(gone.status.ok).toBe(false);
      expect(gone.status.lastError).toMatch(/gone\.git/);
    } finally {
      fresh.stop();
    }
  });

  it("fast-forwards box to master once master contains it, and never merges", async () => {
    await sync.runOnce(); // publish box
    cloneLaptop();
    git(laptop, "checkout", "-q", "-b", "master", "origin/box");
    writeFileSync(join(laptop, "laptop.md"), "from the laptop\n");
    git(laptop, "add", "-A");
    git(laptop, "commit", "-q", "-m", "laptop edit");
    sh(laptop, "git", ["push", "-q", "origin", "master"], { VC_PUSHER: "http" });

    await sync.runOnce();
    expect(head(box)).toBe(bareRef("refs/heads/master"));
    expect(readFileSync(join(box, "laptop.md"), "utf8")).toBe("from the laptop\n");
    expect(bareRef("refs/heads/box")).toBe(bareRef("refs/heads/master"));
    expect(sync.status.steps.fastForward?.detail).toMatch(/fast-forwarded/);

    // Diverge: the box commits, the laptop commits without merging box.
    writeFileSync(join(box, "box-only.md"), "box\n");
    await sync.runOnce();
    writeFileSync(join(laptop, "laptop2.md"), "laptop 2\n");
    git(laptop, "add", "-A");
    git(laptop, "commit", "-q", "-m", "laptop edit 2");
    sh(laptop, "git", ["push", "-q", "origin", "master"], { VC_PUSHER: "http" });
    const boxBefore = head(box);
    await sync.runOnce();
    expect(head(box)).toBe(boxBefore); // no merge on the box
    expect(existsSync(join(box, "laptop2.md"))).toBe(false);
    expect(sync.status.ok).toBe(true);
    expect(sync.status.steps.fastForward?.detail).toMatch(/does not contain box/);
    expect(sync.status.ahead).toBe(1);
    expect(sync.status.behind).toBe(1);

    // The laptop merges box into master → the box fast-forwards again.
    git(laptop, "fetch", "-q", "origin");
    git(laptop, "merge", "-q", "--no-edit", "origin/box");
    sh(laptop, "git", ["push", "-q", "origin", "master"], { VC_PUSHER: "http" });
    await sync.runOnce();
    expect(head(box)).toBe(bareRef("refs/heads/master"));
    expect(existsSync(join(box, "laptop2.md"))).toBe(true);
    expect(git(box, "log", "--merges", "--format=%an", "HEAD").trim().split("\n").filter(Boolean)).not.toContain("vault-chat-agent");
  });

  it("commits a file over 50 MB as a Git LFS pointer: the bytes stay in the working copy and the LFS store, no alert", async () => {
    const big = join(box, "data", "huge.bin");
    mkdirSync(join(box, "data"), { recursive: true });
    const fd = openSync(big, "w");
    ftruncateSync(fd, 50 * 1024 * 1024 + 1);
    closeSync(fd);
    writeFileSync(join(box, "small.md"), "small\n");
    await sync.runOnce();
    expect(sync.status.ok).toBe(true);
    const tracked = git(box, "ls-files").split("\n");
    expect(tracked).toContain("small.md");
    expect(tracked).toContain("data/huge.bin");
    const pointer = sh(bare, "git", ["show", "box:data/huge.bin"]);
    expect(pointer).toMatch(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize 52428801\n$/);
    expect(sh(bare, "git", ["show", "box:.gitattributes"])).toContain("/data/huge.bin filter=lfs diff=lfs merge=lfs -text");
    expect(readFileSync(big).length).toBe(50 * 1024 * 1024 + 1);
    expect(alerts).toEqual([]);
    await sync.runOnce();
    expect(git(box, "status", "--porcelain").trim()).toBe("");
  });

  it("a pre-push hook Git LFS left behind (a system-wide git lfs install) never blocks the push to the hub", async () => {
    // Git LFS's own hook fails on every push to a local path ("batch request: missing protocol"); this one fails always.
    writeFileSync(
      join(box, ".git", "hooks", "pre-push"),
      '#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { echo >&2 "no git-lfs"; exit 2; }\ngit lfs nonexistent-subcommand-for-test "$@" || exit 1\n',
      { mode: 0o755 },
    );
    writeFileSync(join(box, "notes", "after-hook.md"), "x\n");
    await sync.runOnce();
    expect(sync.status.ok, sync.status.lastError ?? "").toBe(true);
    expect(bareRef("refs/heads/box")).toBe(head(box));
  });

  it("a hook of Carl's in the working copy still runs on the push", async () => {
    writeFileSync(join(box, ".git", "hooks", "pre-push"), "#!/bin/sh\necho refused-by-hook >&2\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(box, "notes", "carl-hook.md"), "x\n");
    await sync.runOnce();
    expect(sync.status.ok).toBe(false);
    expect(sync.status.lastError).toMatch(/refused-by-hook/);
  });

  it("never commits a new archive: excluded for good, reported, one alert naming the work area", async () => {
    // What filled the backup on 2026-10-22: a job wrote a .tar.gz of a board every 10 s into the vault.
    const dir = join(box, "Whiteboard Backups", "checkpoints-1");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 3; i++) writeFileSync(join(dir, `00${i}.tar.gz`), Buffer.alloc(1024, i));
    writeFileSync(join(box, "notes", "real.md"), "a real change\n");
    await sync.runOnce();
    expect(sync.status.ok, JSON.stringify(sync.status.steps)).toBe(true);
    expect(git(box, "ls-files").split("\n")).toEqual(expect.arrayContaining(["notes/real.md"]));
    expect(git(box, "ls-files", "Whiteboard Backups").trim()).toBe("");
    expect(sync.status.archivesSkipped).toHaveLength(3);
    const a = alerts.filter((x) => x.title === "Archives kept out of sync");
    expect(a).toHaveLength(1);
    expect(a[0]!.body).toMatch(/3 archives in Whiteboard Backups\/checkpoints-1\//);
    expect(a[0]!.body).toContain(`~/agent-work/school2/`);
    // The next one alerts again; the old ones do not.
    writeFileSync(join(dir, "003.tar.gz"), Buffer.alloc(10, 3));
    await sync.runOnce();
    await sync.runOnce();
    expect(alerts.filter((x) => x.title === "Archives kept out of sync")).toHaveLength(2);
    expect(git(box, "status", "--porcelain").trim()).toBe("");
  });

  it("the bare repo refuses a push to box over /git", async () => {
    await sync.runOnce();
    cloneLaptop();
    git(laptop, "checkout", "-q", "-b", "box", "origin/box");
    writeFileSync(join(laptop, "x.md"), "x\n");
    git(laptop, "add", "-A");
    git(laptop, "commit", "-q", "-m", "laptop writes box");
    expect(() => sh(laptop, "git", ["push", "-q", "origin", "box"], { VC_PUSHER: "http" })).toThrow(/written only by the box/);
  });

  it("a trigger that lands while a cycle is finishing gets its own cycle, not the next interval", async () => {
    // A push over /git (or an agent's write) that arrives after the running
    // cycle's fetch: the cycle's end used to replace the trigger's timer with
    // the full interval (60 s here), so the change waited a whole interval.
    const s = sync as unknown as { cycle: () => Promise<void>; stopped: boolean };
    s.stopped = false; // started, without start()'s first timer (it would fire mid-cycle and hide the bug)
    const cycle = s.cycle.bind(sync);
    let first = true;
    s.cycle = async () => {
      await cycle();
      if (!first) return;
      first = false;
      writeFileSync(join(box, "notes", "late.md"), "after the fetch\n"); // the cycle has already looked
      sync.trigger(); // still in flight: the cycle's finally has not run
    };
    await sync.runOnce();
    expect(git(box, "status", "--porcelain")).toContain("late.md");
    await waitFor(() => !sync.status.running && sync.status.ok && git(box, "status", "--porcelain").trim() === "" && bareRef("refs/heads/box") === head(box), 10_000, 50);
    expect(git(box, "show", "--name-only", "--format=", "HEAD").trim()).toBe("notes/late.md");
  });

  it("reports full stderr, alerts on persistent failure; the recovery is logged, never a buzz", async () => {
    const needs: boolean[] = [];
    sync = new BoxSync(box, join(root, "missing.git"), 60_000, async (title, body, _tag, needsYou) => {
      alerts.push({ title, body });
      needs.push(needsYou !== false);
    }, 0);
    await sync.runOnce();
    expect(sync.status.ok).toBe(false);
    expect(sync.status.steps.push?.ok).toBe(false);
    expect(sync.status.lastError).toMatch(/git push box \(exit \d+\): .+/);
    expect(alerts.map((a) => a.title)).toContain("Needs you: box sync is failing");
    await sync.runOnce();
    expect(alerts.filter((a) => a.title === "Needs you: box sync is failing")).toHaveLength(1);
    // Fix it: point at a real bare repo.
    sh(root, "git", ["init", "--bare", "-q", "-b", "master", join(root, "missing.git")]);
    await sync.runOnce();
    expect(sync.status.ok).toBe(true);
    expect(alerts.map((a) => a.title)).toContain("Box sync recovered");
    expect(needs).toEqual([true, false]);
  });

  it("a ref lock left by a killed git is cleared once it is old, never a fresh one", async () => {
    await sync.runOnce();
    writeFileSync(join(box, "after.md"), "x\n");
    const locks = [join(box, ".git/refs/heads/box.lock"), join(box, ".git/HEAD.lock"), join(bare, "refs/heads/box.lock")];
    for (const l of locks) writeFileSync(l, "");
    await sync.runOnce();
    expect(sync.status.ok, "a fresh lock may be a live git's").toBe(false);
    expect(locks.every((l) => existsSync(l))).toBe(true);
    const old = new Date(Date.now() - 5 * 60_000);
    for (const l of locks) utimesSync(l, old, old);
    await sync.runOnce();
    expect(sync.status.lastError).toBeNull();
    expect(bareRef("refs/heads/box")).toBe(head(box));
  });

  it("git's output keeps its letters when a chunk ends inside one", async () => {
    mkdirSync(join(box, "é"));
    const names = Array.from({ length: 3000 }, (_, i) => `é/${"語".repeat(50 + (i % 7))}${i}.md`);
    for (const n of names) writeFileSync(join(box, n), "");
    const r = await runGit(box, ["ls-files", "-z", "-o"]);
    expect(r.stdout.split("\0").filter(Boolean).sort()).toEqual(names.sort());
  });

  it("refuses to sync a working copy that is not on box", async () => {
    git(box, "checkout", "-q", "-b", "elsewhere");
    await sync.runOnce();
    expect(sync.status.ok).toBe(false);
    expect(sync.status.lastError).toMatch(/not "box"/);
  });

  it("without VC_INIT a missing bare repo is an error; with it both are created", async () => {
    const r2 = tmp("vcsync-init-");
    try {
      const s1 = new BoxSync(join(r2, "v"), join(r2, "v.git"), 60_000, async () => {});
      await expect(s1.ensure(false)).rejects.toThrow(/VC_INIT=1/);
      mkdirSync(join(r2, "v"));
      writeFileSync(join(r2, "v", "a.md"), "a\n");
      await s1.ensure(true);
      await s1.runOnce();
      expect(s1.status.ok).toBe(true);
      expect(sh(join(r2, "v.git"), "git", ["rev-parse", "refs/heads/box"]).trim()).toBe(head(join(r2, "v")));
      s1.stop();
    } finally {
      cleanup(r2);
    }
  });
});
