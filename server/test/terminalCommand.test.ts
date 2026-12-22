// The `vault-chat` terminal command (server/deploy/vault-chat-terminal.mjs), run as he runs it, against a real server,
// then with that server gone, then as a laptop that reaches no box. Claude Code and ssh are stand-ins that say how they
// were called; nothing here touches a live port, systemd or a real sign-in.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, freePort, makeKeyStore, makeVault, startServer, tmp, waitFor, type Running } from "./helpers";
import { fakeAnthropic, type FakeApi } from "./claudeFakeApi";

const SCRIPT = join(__dirname, "..", "deploy", "vault-chat-terminal.mjs");

/** Run it, answering each prompt once its text shows (steps: [what to wait for, what to type]). */
async function terminal(env: Record<string, string>, steps: [string, string][]): Promise<string> {
  const p = spawn(process.execPath, [SCRIPT], { env: { PATH: "", VC_TERMINAL_WAIT_MS: "300", ...env }, stdio: ["pipe", "pipe", "pipe"] });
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
    // Writes the transcript a real one would, under the id it was given.
    program(join(home, ".local", "bin"), "claude", `echo "$*" > '${home}/called'; pwd >> '${home}/called'\nwhile [ $# -gt 0 ]; do case $1 in --session-id) id=$2;; --append-system-prompt-file) cp "$2" '${home}/prompt';; esac; shift; done\nmkdir -p "$HOME/.claude/projects/x"; echo '{}' > "$HOME/.claude/projects/x/$id.jsonl"`);
    const out = await terminal({ ...env, PATH: `${bin}:${process.env.PATH}` }, [["to search", "r"], ["[y/N]", ""], ["to search", "1"]]);
    expect(out).toContain("Using: Claude Code on the box. The vault-chat server is down (it is not running)");
    expect(out).toContain("Saved on the box, not in the app");
    expect(existsSync(join(home, "systemctl"))).toBe(false);
    const called = readFileSync(join(home, "called"), "utf8");
    const fork = /--resume (\S+) --fork-session/.exec(called)?.[1];
    expect(original).toContain(fork);
    expect(called).toContain(join(home, "vault"));
    expect(readFileSync(join(home, "prompt"), "utf8")).toContain("a remembered thing");
    expect(original.map((f) => readFileSync(f, "utf8"))).toEqual(before);
    expect(JSON.parse(readFileSync(join(state, "terminal-copies.json"), "utf8"))).toHaveLength(1);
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
