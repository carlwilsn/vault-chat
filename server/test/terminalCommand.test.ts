// The `vault-chat` terminal command (server/deploy/vault-chat-terminal.mjs), run as he runs it, against a real server,
// then with that server gone, then as a laptop that reaches no box. Claude Code and ssh are stand-ins that say how they
// were called; nothing here touches a live port, systemd or a real sign-in.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, freePort, makeKeyStore, makeVault, startServer, tmp, waitFor, type Running } from "./helpers";
import { fakeAnthropic, type FakeApi } from "./claudeFakeApi";

const SCRIPT = join(__dirname, "..", "deploy", "vault-chat-terminal.mjs");

/** Run it, answering each prompt once its text shows (steps: [what to wait for, what to type]). */
async function terminal(env: Record<string, string>, steps: [string, string][], args: string[] = []): Promise<string> {
  const p = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: "", VC_TERMINAL_WAIT_MS: "300", ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const gone = new Promise<void>((r) => p.once("exit", () => r()));
  let seen = 0;
  try {
    for (const [until, type] of steps) {
      await waitFor(() => out.indexOf(until, seen) >= 0, 20_000).catch(() => { throw new Error(`never showed "${until}":\n${out}`); });
      seen = out.indexOf(until, seen) + until.length;
      await new Promise((r) => setTimeout(r, 100));
      p.stdin.write(`${type}\n`);
    }
    await Promise.race([gone, new Promise((_, no) => setTimeout(() => no(new Error(`did not end:\n${out}`)), 20_000))]);
  } finally {
    p.kill("SIGKILL");
  }
  return out;
}

function program(dir: string, name: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/bin/sh\nif [ "$1" = --version ]; then echo 2.1.0; exit 0; fi\n${body}\n`, { mode: 0o755 });
}

describe.skipIf(process.platform !== "linux")("vault-chat in a terminal", () => {
  let home: string;
  let api: FakeApi;
  let srv: Running;
  let env: Record<string, string>;
  let state: string;

  beforeAll(async () => {
    home = tmp("vcterm-");
    state = join(home, "state");
    const vault = makeVault(join(home, "vault"));
    mkdirSync(join(vault, ".vault-chat"), { recursive: true });
    writeFileSync(join(vault, ".vault-chat", "MEMORY.md"), "- a remembered thing\n");
    api = await fakeAnthropic();
    srv = await startServer({ home, vault, secrets: await makeKeyStore(join(home, "secrets"), {}), anthropic: api.url });
    writeFileSync(join(state, "active-backend"), String(srv.port));
    env = { HOME: home, VC_SERVER_STATE: state, VC_PORT: String(srv.port) };
  });
  afterAll(async () => {
    await srv?.stop();
    await api?.close();
    cleanup(home);
  });

  const rows = async () => (await (await fetch(`${srv.base}/api/v2/conversations`)).json()).rows as { id: string; title: string }[];

  it("server up: a chat started there is the app's chat, and goes on there", async () => {
    expect(readFileSync(join(state, "bin", "vault-chat-terminal.mjs"), "utf8")).toBe(readFileSync(SCRIPT, "utf8"));
    // The last "REPLY to" is the first reply, shown again: he quits at once after sending, and the message still arrives.
    const out = await terminal(env, [["to search", "n"], ["leave.", "first words"], ["REPLY to", "/back"], ["to search", "first words"], ['with "first words"', "1"], ["You: first words", "and more"], ["REPLY to", "/quit"]]);
    expect(out).toContain("Using: the vault-chat server");
    const made = (await rows()).filter((r) => r.title.startsWith("first words"));
    expect(made).toHaveLength(1);
    const his = async () => (await (await fetch(`${srv.base}/api/v2/conversations/${made[0]!.id}/checkpoint`)).json()).picture.items.filter((i: any) => i.kind === "user").map((i: any) => i.text);
    // Sent while the first turn still ends, it waits on the server until then.
    for (let i = 0; i < 40 && (await his()).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await his()).toEqual(["first words", "and more"]);
  });

  it("server down: Claude Code on a copy; the chat's own session is not touched, and nothing restarts without a yes", async () => {
    await srv.stop();
    const sessions = join(state, "claude", "config", "projects");
    const original = readdirSync(sessions, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")).map((f) => join(sessions, f));
    const before = original.map((f) => readFileSync(f, "utf8"));
    const bin = join(home, "bin");
    program(bin, "systemctl", `echo "$*" >> '${home}/systemctl'`);
    program(bin, "journalctl", "exit 0");
    // Writes the transcript a real one would, under the id it was given.
    program(join(home, ".local", "bin"), "claude", `echo "$*" > '${home}/called'; pwd >> '${home}/called'\nwhile [ $# -gt 0 ]; do case $1 in --session-id) id=$2;; --append-system-prompt-file) cp "$2" '${home}/prompt';; esac; shift; done\nmkdir -p "$HOME/.claude/projects/x"; echo '{}' > "$HOME/.claude/projects/x/$id.jsonl"`);
    const out = await terminal({ ...env, PATH: `${bin}:${process.env.PATH}` }, [["to search", "r"], ["[y/N]", ""], ["to search", "1"]]);
    expect(out).toContain("Using: Claude Code on the box. The vault-chat server is down (it is not running)");
    expect(out).toContain("Saved on the box, not in the app");
    expect(readFileSync(join(home, "systemctl"), "utf8")).not.toMatch(/restart|start |stop/);
    const called = readFileSync(join(home, "called"), "utf8");
    const fork = /--resume (\S+) --fork-session/.exec(called)?.[1];
    expect(original).toContain(fork);
    expect(called).toContain(join(home, "vault"));
    expect(readFileSync(join(home, "prompt"), "utf8")).toContain("a remembered thing");
    expect(original.map((f) => readFileSync(f, "utf8"))).toEqual(before);
    expect(JSON.parse(readFileSync(join(state, "terminal-copies.json"), "utf8"))).toHaveLength(1);
  });

  it("server down, a restart that does not help: why it is down, then Claude Code in the project with the evidence", async () => {
    const h = join(home, "broken");
    const vault = join(h, "vc", "vaults", "main");
    const project = join(h, "vc", "projects", "vault-chat");
    const st = join(h, "state");
    for (const d of [join(vault, ".git"), join(vault, ".vault-chat"), project, join(st, "claude")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(project, "AGENTS.md"), "the project's rules\n");
    writeFileSync(join(st, "active-backend"), "8851");
    writeFileSync(join(st, "claude", "threads.json"), JSON.stringify({ t: { file: join(vault, ".vault-chat", "x.jsonl") } }));
    const bin = join(h, "bin");
    program(bin, "systemctl", `echo "$*" >> '${h}/systemctl'\ncase "$*" in *show*server@*) printf 'ActiveState=failed\\nResult=exit-code\\nExecMainStatus=1\\nNRestarts=5\\n';; esac`);
    program(bin, "journalctl", `echo "2026-12-22T16:40:01-0600 box node[12]: boot failed: TypeError: no path"`);
    program(join(h, ".local", "bin"), "claude", `if [ "$1 $2" = "auth status" ]; then [ -e '${h}/in' ] && echo '{"loggedIn": true}' || echo '{"loggedIn": false}'; exit 0; fi\nif [ "$1 $2" = "auth login" ]; then touch '${h}/in'; exit 0; fi\npwd > '${h}/called'; echo "$*" >> '${h}/called'\nwhile [ $# -gt 0 ]; do case $1 in --append-system-prompt-file) cp "$2" '${h}/prompt';; esac; shift; done`);
    const e = { HOME: h, VC_SERVER_STATE: st, VC_PORT: String(await freePort()), VC_TERMINAL_RESTART_MS: "300", PATH: `${bin}:${process.env.PATH}` };
    const out = await terminal(e, [["to search", "r"], ["[y/N]", "y"], ["f has Claude Code look", "f"], ["to search", "q"]]);
    expect(out).toContain("Its service: failed, exit-code, exit 1, restarted 5 times.");
    expect(out).toContain("Last error in its log: boot failed: TypeError: no path");
    expect(readFileSync(join(h, "systemctl"), "utf8").match(/^--user restart .*$/gm)).toEqual(["--user restart vault-chat-server@8851.service"]);
    // Logged out in this terminal: Claude Code's own login ran, then the session.
    expect(out).toContain("Claude Code is logged out in this terminal");
    expect(existsSync(join(h, "in"))).toBe(true);
    const called = readFileSync(join(h, "called"), "utf8");
    expect(called.split("\n")[0]).toBe(project);
    expect(readFileSync(/Read (\S+\.txt)/.exec(called)![1]!, "utf8")).toContain("boot failed: TypeError: no path");
    expect(readFileSync(join(h, "prompt"), "utf8")).toContain("the project's rules");
  });

  it("agents signed out: says so, and offers Claude Code on the box itself", async () => {
    const http = createServer((q, r) => {
      r.setHeader("content-type", "application/json");
      r.end(JSON.stringify(q.url!.startsWith("/api/v2/conversations") ? { rows: [] } : { ok: true, engine: { claude: { signedIn: false, tokenOk: false } } }));
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    try {
      const out = await terminal({ ...env, VC_PORT: String((http.address() as AddressInfo).port), PATH: process.env.PATH! }, [["to search", "c"], ["beside the vault-chat server", "q"]]);
      expect(out).toContain("Your agents are signed out of Claude");
      expect(out).not.toContain("The vault-chat server is down");
    } finally {
      http.closeAllConnections();
      http.close();
    }
  });

  it("reinstall: a download that the release key did not sign is not installed", async () => {
    let base = "";
    const sig = Buffer.from(`untrusted comment: x\n${Buffer.concat([Buffer.from("ED"), Buffer.alloc(72)]).toString("base64")}\n`).toString("base64");
    const http = createServer((q, r) => r.end(q.url!.endsWith("latest.json") ? JSON.stringify({ version: "9.9.9", platforms: { "windows-x86_64": { url: `${base}/setup.exe`, signature: sig } } }) : "not ours"));
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    try {
      expect(await terminal({ ...env, VC_TERMINAL_RELEASES: base }, [], ["reinstall"])).toContain("not signed by vault-chat's release key: not installed");
    } finally {
      http.closeAllConnections();
      http.close();
    }
  });

  it("a laptop: SSH first; no box, its own copy of a vault; no Claude Code, what to do", async () => {
    const lap = join(home, "lap");
    mkdirSync(join(lap, "vc", "vaults", "notes", ".git"), { recursive: true });
    writeFileSync(join(lap, "vc", ".vault-chat-master.json"), JSON.stringify({ box: `http://127.0.0.1:${await freePort()}` }));
    const bin = join(lap, "bin");
    const on = { HOME: lap, VC_SERVER_STATE: join(lap, "none"), PATH: bin };
    program(bin, "ssh", `echo "$*" > '${lap}/ssh'; exit 0`);
    await terminal(on, [["user name on", "someone"]]);
    expect(readFileSync(join(lap, "ssh"), "utf8")).toContain("someone@127.0.0.1 exec $SHELL -lc");
    program(bin, "ssh", "echo 'ssh: no route' >&2; exit 255");
    // The name was kept: not asked again.
    const none = await terminal(on, []);
    expect(none).toContain("The box cannot be reached");
    expect(none).toContain("claude.ai/install");
    program(join(lap, ".local", "bin"), "claude", `/bin/pwd 2>/dev/null || pwd`);
    const local = await terminal(on, []);
    expect(local).toContain("Using: Claude Code on this computer's copy of a vault");
    expect(local).toContain(join(lap, "vc", "vaults", "notes"));
  });
});
