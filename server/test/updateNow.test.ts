// The server swap starts when a ship is accepted (server/updateNow.ts), never the live updater: systemctl is a stand-in.
import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startUpdateNow, UPDATE_UNIT } from "../updateNow";

let stop = () => {};
afterEach(() => stop());

function box() {
  const root = mkdtempSync(join(tmpdir(), "update-now-"));
  const repo = join(root, "repo"), stateDir = join(root, "state"), shipRuns = join(root, "runs");
  for (const d of [repo, join(stateDir, "failed"), shipRuns]) mkdirSync(d, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "main");
  const commit = (file: string) => {
    mkdirSync(join(repo, file, ".."), { recursive: true });
    writeFileSync(join(repo, file), String(Math.random()));
    git("add", "-A");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  const build = (rev: string, says = rev, log = true) => {
    const dist = join(shipRuns, `ship-${rev.slice(0, 6)}`, rev, "dist-server");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "vault-chat-server.mjs"), "");
    writeFileSync(join(dist, "server-version.json"), JSON.stringify({ rev: says }));
    if (log) writeFileSync(join(dist, "..", "..", `${rev}-build-server.log`), "");
  };
  const unit = { state: "inactive", starts: 0, looks: 0, diffs: 0 };
  const run = async (cmd: string, args: string[]) => {
    if (cmd === "git") {
      if (args.includes("diff")) unit.diffs++;
      try {
        return { ok: true, out: execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() };
      } catch {
        return { ok: false, out: "" };
      }
    }
    expect(cmd).toBe("systemctl");
    expect(args.at(-1)).toBe(UPDATE_UNIT);
    if (args.includes("start")) unit.starts++;
    else unit.looks++;
    return { ok: true, out: unit.state };
  };
  const start = (serverRev: string) => (stop = startUpdateNow({ repo, stateDir, shipRuns, serverRev, run, retryMs: 20 }));
  return { stateDir, commit, build, unit, start };
}
const quiet = () => new Promise((r) => setTimeout(r, 500));

it("an accepted server change starts the updater once, as soon as its build is finished", async () => {
  const b = box();
  b.start(b.commit("server/main.ts"));
  await quiet();
  const rev = b.commit("server/engine/x.ts");
  b.build(rev, rev, false);
  await quiet();
  expect(b.unit.starts).toBe(0); // the ship's build is not finished
  b.build(rev);
  await vi.waitFor(() => expect(b.unit.starts).toBe(1), 5_000);
  await quiet();
  expect(b.unit.starts).toBe(1);
});

it("a pass already running is waited for, then the newest main gets one pass", async () => {
  const b = box();
  const old = b.commit("server/main.ts");
  b.unit.state = "activating";
  b.build(b.commit("server/a.ts"));
  b.start(old); // as after a swap: a ship was accepted meanwhile
  await vi.waitFor(() => expect(b.unit.looks).toBeGreaterThan(3), 5_000);
  expect(b.unit.diffs).toBe(1); // waiting repeats no diff
  b.build(b.commit("server/b.ts"));
  await quiet();
  expect(b.unit.starts).toBe(0);
  b.unit.state = "inactive";
  await vi.waitFor(() => expect(b.unit.starts).toBe(1), 5_000);
  await quiet();
  expect(b.unit.starts).toBe(1);
});

it("nothing is asked for a change the server does not run, a build that failed here, or one that says it is another", async () => {
  const b = box();
  b.start(b.commit("server/main.ts"));
  for (const f of ["src/App.tsx", "server/test/x.test.ts", "docs/x.md"]) b.build(b.commit(f));
  await quiet();
  expect(b.unit.looks).toBe(0);
  const bad = b.commit("server/bad.ts");
  writeFileSync(join(b.stateDir, "failed", bad), "why");
  b.build(bad);
  await quiet();
  const other = b.commit("server/other.ts");
  b.build(other, bad);
  await quiet();
  expect(b.unit.starts).toBe(0);
});
