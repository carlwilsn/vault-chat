// scripts/release-notes.mjs: the "Install & restart" note names only what the installer brings.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const SCRIPT = resolve("scripts/release-notes.mjs");

test("the installer's note: native changes only, a plain line when there are none", () => {
  const dir = mkdtempSync(join(tmpdir(), "vc-notes-"));
  try {
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8" }).trim();
    const commit = (file: string, subject: string) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), subject);
      git("add", "-A");
      git("commit", "-q", "-m", subject);
      return git("rev-parse", "HEAD");
    };
    const note = (range: string) => execFileSync(process.execPath, [SCRIPT, range], { cwd: dir, encoding: "utf8", env: { ...process.env, ANTHROPIC_API_KEY: "" } }).trim();
    git("init", "-q");
    const start = commit("README.md", "start");
    commit("src/App.tsx", "Voice lives in one chat");
    commit("server/main.ts", "The server answers faster");
    commit(".github/workflows/ship.yml", "A CI step");
    const live = commit("src-tauri/Cargo.toml", "v0.0.2 [skip ci]");
    assert.equal(note(`${start}..${live}`), "- Nothing new to see: small upkeep of the installed app itself");
    commit("src-tauri/src/lib.rs", "The window opens faster");
    commit("scripts/download-node.mjs", "A newer Node");
    const end = commit("server/deploy/vault-chat-terminal.mjs", "vault-chat in a terminal");
    assert.equal(note(`${start}..${end}`), "- vault-chat in a terminal\n- A newer Node\n- The window opens faster");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the installer is told apart from the release's other jobs by paths that also start a release", () => {
  const ship = readFileSync(".github/workflows/ship.yml", "utf8");
  for (const p of ["src-tauri/**", "scripts/download-*.mjs", "scripts/pack-server-into-app.mjs"]) assert.ok(ship.includes(`- "${p}"`), p);
});
