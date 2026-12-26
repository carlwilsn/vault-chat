// The box sync keeps a record of what the box has (refs/remotes/box/<branch>), and skips the push while that record says
// nothing is new: a record ahead of the box is an edit that silently never leaves the laptop. So the record is compared
// with the box after every single git command of a cycle, whatever becomes of the push, and the edit must then arrive.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Git, GitOut } from "../../src/boxSync/git";
import { boxSyncCycle, type BoxSyncReport } from "../../src/boxSync/cycle";

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const root = mkdtempSync(join(tmpdir(), "vc-sync-records-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd: dir, env: ENV, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
const real = (cwd: string, args: string[], input?: string) =>
  new Promise<GitOut>((done, fail) => {
    const p = spawn("git", args, { cwd, env: ENV });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", fail).on("close", (code) => done({ out, err, code: code ?? -1 }));
    p.stdin.on("error", () => {}).end(input ?? "");
  });

/** A branch as it is on the disk now (git itself is asked only when the ref is packed: this is read after every command). */
function ref(dir: string, gitDir: string, name: string): string {
  try { return readFileSync(join(gitDir, name), "utf8").trim(); } catch { /* packed, or none */ }
  return spawnSync("git", ["rev-parse", "-q", "--verify", name], { cwd: dir, env: ENV, encoding: "utf8" }).stdout.trim();
}

/** The push to the box, as a test wants it to go: `send` is the real one. */
type Push = (send: () => Promise<GitOut>) => Promise<GitOut>;

/** A laptop and its box, in sync, in a folder of their own. */
class Pair {
  readonly laptop: string;
  readonly box: string;
  constructor(base: string) {
    [this.laptop, this.box] = [join(base, "laptop"), join(base, "git", "v.git")];
    writeFileSync(join(this.laptop, ".vault-chat", "sync.json"), JSON.stringify({ hub: "laptop", box: base, vault: "v" }));
  }
  head = () => git(this.laptop, "rev-parse", "HEAD");
  boxHas = () => git(this.box, "rev-parse", "master");
  edit = (text: string) => (writeFileSync(join(this.laptop, "note.md"), text), git(this.laptop, "commit", "-qam", text.trim()));

  /** The record is something the box has. */
  recordHolds(when: string): void {
    const rec = ref(this.laptop, join(this.laptop, ".git"), "refs/remotes/box/master"), has = ref(this.box, this.box, "refs/heads/master");
    if (!rec || rec === has) return;
    expect(spawnSync("git", ["merge-base", "--is-ancestor", rec, "refs/heads/master"], { cwd: this.box, env: ENV }).status, `the record is ahead of the box ${when}`).toBe(0);
  }

  /** The machine under the sync; a record ahead of the box is caught at the command that made it. */
  machine(push: Push): { git: Git; wrong: unknown[] } {
    const wrong: unknown[] = [];
    return {
      wrong,
      git: {
        run: async (cwd, args, o) => {
          const send = () => real(cwd, args, o?.input);
          try {
            return args.includes("push") && args.includes("box") ? await push(send) : await send();
          } finally {
            try { this.recordHolds(`after git ${args.join(" ")}`); } catch (e) { wrong.push(e); }
          }
        },
        hold: async () => "lease",
        release: async () => {},
        sizes: async (dir, paths) => paths.map((p) => (existsSync(join(dir, p)) ? statSync(join(dir, p)).size : null)),
        readText: async (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
        writeText: async (p, text) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, text), true),
        exists: async (p) => existsSync(p),
      },
    };
  }
  async cycle(push: Push = (send) => send()): Promise<BoxSyncReport> {
    const m = this.machine(push);
    const r = await boxSyncCycle(m.git, this.laptop);
    if (m.wrong.length) throw m.wrong[0];
    return r;
  }
  /** The next ordinary cycle brings the box all there is. */
  async arrives(): Promise<void> {
    const r = await this.cycle();
    expect(r.ok, String(r.error)).toBe(true);
    expect(this.boxHas(), "the box has the laptop's last edit").toBe(this.head());
    expect(r.changes_waiting).toBe(0);
  }
}

const seed = join(root, "seed");
beforeAll(async () => {
  mkdirSync(join(seed, "git"), { recursive: true });
  git(seed, "init", "-q", "--bare", "-b", "master", "git/v.git");
  git(seed, "init", "-q", "-b", "master", "laptop");
  const l = join(seed, "laptop");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["gc.auto", "0"]] as const) git(l, "config", k, v);
  mkdirSync(join(l, ".vault-chat"));
  writeFileSync(join(l, "note.md"), "one\n");
  // (looked at in the tests, not here: a wrong record is then a test that fails, by name)
  await boxSyncCycle(new Pair(seed).machine((send) => send()).git, l);
});
let n = 0;
function pair(): Pair {
  const base = join(root, `t${++n}`);
  cpSync(seed, base, { recursive: true });
  return new Pair(base);
}

describe.concurrent("the record of what the box has", () => {
  it("the box rejects the push: said, still waiting, and sent once it takes it", async () => {
    const p = pair();
    const hook = join(p.box, "hooks", "pre-receive");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho no room >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    p.edit("two\n");
    for (let i = 0; i < 2; i++) {
      const r = await p.cycle();
      expect(r.ok).toBe(false);
      expect(r.error).toContain("no room");
      expect(r.changes_waiting).toBe(1);
    }
    rmSync(hook);
    await p.arrives();
  });

  it("the push is cut off before anything arrives: said, still waiting, sent by the next cycle", async () => {
    const p = pair();
    p.edit("two\n");
    const r = await p.cycle(async () => { throw new Error("git timed out"); });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("timed out");
    expect(r.changes_waiting).toBe(1);
    await p.arrives();
  });

  it("the push arrives but its answer is lost: not called sent on a guess, and the next cycle settles it", async () => {
    const p = pair();
    p.edit("two\n");
    const r = await p.cycle(async (send) => { await send(); throw new Error("connection reset"); });
    expect(r.ok).toBe(false);
    await p.arrives();
  });

  for (const [when, push] of [
    ["just before the push goes", async (p, send) => (p.edit("three\n"), send())],
    ["just after the box took the push", async (p, send) => { const sent = await send(); p.edit("three\n"); return sent; }],
  ] as [string, (p: Pair, send: () => Promise<GitOut>) => Promise<GitOut>][]) {
    it(`an edit made ${when}: it still waits, and the next cycle sends it`, async () => {
      const p = pair();
      p.edit("two\n");
      const r = await p.cycle((send) => push(p, send));
      expect(r.ok, String(r.error)).toBe(true);
      expect(p.boxHas()).not.toBe(p.head());
      expect(r.changes_waiting).toBe(1);
      await p.arrives();
    });
  }

  it("the app is closed mid-push: what is on the disk is still true, and the next start sends the edit", async () => {
    const p = pair();
    p.edit("two\n");
    let closed: () => void;
    const gone = new Promise<void>((r) => (closed = r));
    const m = p.machine(() => (closed(), new Promise(() => {})));
    void boxSyncCycle(m.git, p.laptop);
    await gone;
    expect(m.wrong).toEqual([]);
    p.recordHolds("when the app closed");
    await p.arrives();
  });
});
