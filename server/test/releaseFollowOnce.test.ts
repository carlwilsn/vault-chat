// Following a release asks git about its history once, however many changes the journal holds (603 on 2026-12-25: a
// process each, every sync cycle, froze the box server); which changes a release carries is what git itself says.
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followAcceptedRelease, type PublishedChangeRelease } from "../changeShipping";

const roots: string[] = [], PATH = process.env.PATH;
afterEach(() => { process.env.PATH = PATH; for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function rig(count: number) {
  const root = mkdtempSync(join(tmpdir(), "vc-follow-once-")), repo = join(root, "repo"), bin = join(root, "bin"), log = join(root, "git.log"); roots.push(root);
  mkdirSync(repo); mkdirSync(bin);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const g = (...a: string[]) => execFileSync(real, ["-c", "user.name=T", "-c", "user.email=t@l", ...a], { cwd: repo, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main"); g("remote", "add", "origin", "git@github.com:carlwilsn/vault-chat.git");
  writeFileSync(join(repo, "package.json"), '{"version":"1.0.0"}'); g("add", "."); g("commit", "-qm", "base");
  const file = join(repo, ".git/vault-chat-shipping/accepted.json"); mkdirSync(join(repo, ".git/vault-chat-shipping"));
  const changes: any[] = [];
  const save = () => { writeFileSync(`${file}.t`, JSON.stringify({ format: 1, changes })); renameSync(`${file}.t`, file); };
  const add = (head?: string) => {
    const base = g("rev-parse", "HEAD");
    if (!head) { g("commit", "-q", "--allow-empty", "-m", `c${changes.length}`); head = g("rev-parse", "HEAD"); }
    changes.push({ id: `c${changes.length}`, source: { base, head, tree: g("rev-parse", "HEAD^{tree}"), branch: "agent/x" }, review: { base: "main" }, proofDir: "", preparedAt: "x", acceptedAt: "x" });
    save(); return head;
  };
  for (let i = 0; i < count; i++) add();
  const publish = (version: string): PublishedChangeRelease => {
    g("switch", "-q", "--detach"); writeFileSync(join(repo, "package.json"), JSON.stringify({ version })); g("commit", "-qam", `v${version} [skip ci]`);
    const revision = g("rev-parse", "HEAD"); g("switch", "-q", "main");
    return { id: `r${version}`, tag: `v${version}`, version, revision, publishedAt: "x" };
  };
  const follow = async (release: PublishedChangeRelease) => {
    writeFileSync(log, ""); writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`); chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${PATH}`;
    try { return await followAcceptedRelease(repo, { discover: async () => release, fetch: async () => {} }); } finally { process.env.PATH = PATH; }
  };
  const carried = () => Object.fromEntries(JSON.parse(readFileSync(file, "utf8")).changes.map((c: any) => [c.id, c.release?.version ?? null]));
  return { add, publish, follow, carried, launches: () => readFileSync(log, "utf8").trim().split("\n").length, reload: () => { changes.splice(0, changes.length, ...JSON.parse(readFileSync(file, "utf8")).changes); } };
}

describe("a followed release and its accepted changes", () => {
  it("launches as many git processes for forty changes as for four", async () => {
    const n: number[] = [];
    for (const count of [4, 40]) {
      const r = rig(count), v = r.publish("1.0.1");
      expect(await r.follow(v)).toEqual(v);
      expect(Object.values(r.carried())).toEqual(Array(count).fill("1.0.1"));
      expect(await r.follow(v)).toEqual(v); // the cycles after it, with nothing left to record
      n.push(r.launches());
    }
    expect(n[1]).toBe(n[0]);
  });
  it("marks exactly what each release carries, as changes and releases go on", async () => {
    const r = rig(2), one = r.publish("1.0.1");
    r.add(); // accepted after the release was cut
    await r.follow(one);
    expect(r.carried()).toEqual({ c0: "1.0.1", c1: "1.0.1", c2: null });
    r.reload(); r.add("f".repeat(40)); // a commit this repo does not have is in no release
    await r.follow(one);
    expect(r.carried()).toEqual({ c0: "1.0.1", c1: "1.0.1", c2: null, c3: null });
    const two = r.publish("1.0.2");
    await r.follow(two);
    expect(r.carried()).toEqual({ c0: "1.0.1", c1: "1.0.1", c2: "1.0.2", c3: null });
    await r.follow(one); // an older release again changes nothing
    expect(r.carried()).toEqual({ c0: "1.0.1", c1: "1.0.1", c2: "1.0.2", c3: null });
  });
});
