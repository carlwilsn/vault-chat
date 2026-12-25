import { it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { markLanded, onLanded, partOf, shipLandings, shipsChanged, shipsText } from "../landing";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "landing-repo-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const commit = (file: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), String(Math.random()));
    git("add", "-A");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit };
}

const result = (from: string, sha: string) => `exit=0\nbranch=agent/x\nAccepted ${sha}. Laptop sync/CI and actual box/laptop health pending; not Shipped.\nTo github.com:x/y.git\n   ${from.slice(0, 8)}..${sha.slice(0, 8)}  main -> main\n`;

it("maps changed files to the parts that must run them", () => {
  expect(partOf("src/App.tsx")).toBe("core");
  expect(partOf("index.html")).toBe("core");
  expect(partOf("server/main.ts")).toBe("server");
  expect(partOf("phone/src/shell/Header.tsx")).toBe("server");
  expect(partOf("src-tauri/src/lib.rs")).toBe("native");
  expect(partOf("test/harness/x.test.ts")).toBeNull();
  expect(partOf("server/test/landing.test.ts")).toBeNull();
  expect(partOf("src/foo.test.ts")).toBeNull();
  expect(partOf(".github/workflows/ship.yml")).toBeNull();
});

it("a ship lands only once every part it changed runs it, then writes <name>.landed and fires the watch", () => {
  const r = repo();
  const base = r.commit("README.md");
  const core = r.commit("src/App.tsx");
  const both = r.commit("server/main.ts");
  const docs = r.commit("docs/x.md");
  const work = mkdtempSync(join(tmpdir(), "landing-work-")), state = join(work, "state");
  mkdirSync(join(work, "ship-results"), { recursive: true });
  mkdirSync(state);
  writeFileSync(join(work, "ship-results", "a.result"), result(base, core));
  writeFileSync(join(work, "ship-results", "b.result"), result(core, both));
  writeFileSync(join(work, "ship-results", "docs.result"), result(both, docs));
  writeFileSync(join(work, "ship-results", "failed.result"), "exit=1\nError: boom\n");
  // The laptop still runs the base core; the box server runs `core` (before b's server change).
  writeFileSync(join(state, "host-builds.json"), JSON.stringify({ laptop: { host: "laptop", core: { commit: base } } }));
  const o = { workDir: work, stateDir: state, repo: r.dir, serverRev: core };
  let fired = 0;
  const off = onLanded(() => fired++);

  const now = shipLandings(o);
  expect(now.map((l) => [l.name, l.parts.join(","), l.landed])).toEqual(expect.arrayContaining([["a", "core", false], ["b", "server", false], ["docs", "", true]]));
  expect(now.find((l) => l.name === "failed")).toBeUndefined();
  expect(shipsText(o)).toMatch(/a \([0-9a-f]{8}, accepted \d+ min ago\): NOT LANDED, waiting on laptop core \(runs [0-9a-f]{8}; Carl's OK/);
  expect(markLanded(o)).toEqual(["docs"]);
  expect(readFileSync(join(work, "ship-results", "docs.landed"), "utf8")).toMatch(/nothing to install/);
  expect(fired).toBe(1);

  // Carl presses OK: the laptop reloads into a core that has `both` (a descendant of a's commit).
  writeFileSync(join(state, "host-builds.json"), JSON.stringify({ laptop: { host: "laptop", core: { commit: both } } }));
  expect(markLanded(o)).toEqual(["a"]);
  expect(readFileSync(join(work, "ship-results", "a.landed"), "utf8")).toMatch(new RegExp(`live: laptop core runs ${both.slice(0, 12)}`));
  expect(existsSync(join(work, "ship-results", "b.landed"))).toBe(false);
  // The box swaps to a server with b.
  expect(markLanded({ ...o, serverRev: docs })).toEqual(["b"]);
  expect(markLanded({ ...o, serverRev: docs })).toEqual([]);
  expect(shipsText(o)).toMatch(/b \(.*\): LANDED/);
  expect(fired).toBe(3);
  // The name shipped again (a later change): its old .landed does not count for the new commit.
  const again = r.commit("src/Again.tsx");
  writeFileSync(join(work, "ship-results", "a.result"), result(docs, again));
  expect(shipsText(o)).toMatch(/a \(.*\): NOT LANDED/);
  off();
});

it("a native ship waits for the installed app whose release tag's parent has it", () => {
  const r = repo();
  const base = r.commit("README.md");
  const nat = r.commit("src-tauri/src/lib.rs");
  const work = mkdtempSync(join(tmpdir(), "landing-native-")), state = join(work, "state");
  mkdirSync(join(work, "ship-results"), { recursive: true });
  mkdirSync(state);
  writeFileSync(join(work, "ship-results", "n.result"), result(base, nat));
  writeFileSync(join(state, "host-builds.json"), JSON.stringify({ laptop: { host: "laptop", nativeVersion: "1.0.0" } }));
  const o = { workDir: work, stateDir: state, repo: r.dir, serverRev: nat };
  expect(markLanded(o)).toEqual([]);
  expect(shipsText(o)).toMatch(/waiting on laptop app \(installer\)/);
  // The release: a version-only child of `nat`, tagged; the laptop installs it.
  r.git("checkout", "-q", "--detach");
  r.commit("package.json");
  r.git("tag", "v1.0.1");
  writeFileSync(join(state, "host-builds.json"), JSON.stringify({ laptop: { host: "laptop", nativeVersion: "1.0.1" } }));
  expect(markLanded(o)).toEqual(["n"]);
});

it("a ship whose slow checks failed after acceptance says so, landed or not, until a later main fixes it", () => {
  const r = repo();
  const base = r.commit("README.md"), ui = r.commit("src/App.tsx"), fix = r.commit("src/Fix.tsx");
  const work = mkdtempSync(join(tmpdir(), "landing-flag-")), state = join(work, "state"), runs = join(work, "runs");
  for (const d of [join(work, "ship-results"), join(state, "core-bundles", "flags"), `${runs}.gate-cache`]) mkdirSync(d, { recursive: true });
  writeFileSync(join(work, "ship-results", "ui.result"), result(base, ui));
  const stored = (revision: string, status: string) => writeFileSync(join(`${runs}.gate-cache`, `${revision}.json`), JSON.stringify({ revision, at: Date.now(), gates: [{ gate: "test:server", exitCode: status === "failed" ? 1 : 0, tests: [{ file: "x.test.ts", name: "a", status }] }] }));
  const o = { workDir: work, stateDir: state, repo: r.dir, serverRev: fix };
  expect(shipsText(o)).not.toMatch(/LATER CHECKS/);
  stored(ui, "failed");
  writeFileSync(join(state, "core-bundles", "flags", `${ui}.json`), JSON.stringify({ commit: ui, title: "UI", why: "test:server: new named failure a", at: Date.now(), logs: join(runs, "ship-1") }));
  expect(shipsText(o)).toMatch(/^ui .*NOT LANDED.*; LATER CHECKS FAILED, not fixed on main yet: test:server: new named failure a$/);
  writeFileSync(join(state, "host-builds.json"), JSON.stringify({ laptop: { core: { commit: ui } } }));
  expect(shipsText(o)).toMatch(/: LANDED; LATER CHECKS FAILED/);
  stored(fix, "passed");
  expect(shipsText(o)).toMatch(/: LANDED$/);
  let fired = 0;
  const off = onLanded(() => fired++);
  shipsChanged();
  expect(fired).toBe(1);
  off();
});

it("ships accepted before landing was first followed are left alone", () => {
  const r = repo();
  const base = r.commit("README.md"), core = r.commit("src/a.ts");
  const work = mkdtempSync(join(tmpdir(), "landing-old-"));
  mkdirSync(join(work, "ship-results"), { recursive: true });
  writeFileSync(join(work, "ship-results", "old.result"), result(base, core));
  expect(shipLandings({ workDir: work, stateDir: work, repo: r.dir, serverRev: "", since: Date.now() + 60_000 })).toEqual([]);
});
