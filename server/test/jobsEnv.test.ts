// A job's environment (the stored agent keys among it) reaches systemd-run
// through a 0600 EnvironmentFile, never its argv: a process lister sees argv.
import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup } from "./helpers";
import { startJob, sweepJobEnvFiles, writeJobEnvFile, jobArgv, readJobs } from "../engine/jobs";

const root = mkdtempSync(join(tmpdir(), "vc-jobenv-"));
afterAll(() => cleanup(root));

// Fakes built at runtime: no key-like literal in the source.
const fakeKey = "sk-or-v1-" + "x".repeat(64);
const otherKey = "lam-" + "y".repeat(40) + "'q\"$`\\";

describe("job environment file", () => {
  it("argv never holds a value; the file is 0600 in a 0700 dir, holds the vars, and is gone once the unit started", () => {
    const envDir = join(root, "run", "jobs");
    const seen: { argv: string[]; file?: string; body?: string; mode?: number; dirMode?: number }[] = [];
    const env = {
      logDir: join(root, "logs"),
      wrap: ["bwrap", "--"],
      envDir,
      env: { PATH: "/bin", HOME: "/home/c", OPENROUTER_API_KEY: fakeKey, OTHER_KEY: otherKey },
      exec: (cmd: string, args: string[]) => {
        if (cmd === "systemd-run") {
          const file = args.find((a) => a.startsWith("--property=EnvironmentFile="))?.slice("--property=EnvironmentFile=".length);
          const rec: (typeof seen)[number] = { argv: args, ...(file ? { file } : {}) };
          if (file && existsSync(file)) {
            rec.body = readFileSync(file, "utf8");
            rec.mode = statSync(file).mode & 0o777;
            rec.dirMode = statSync(envDir).mode & 0o777;
          }
          seen.push(rec);
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    };
    const out = startJob(env, "/vault", { command: "python train.py", name: "train" });
    expect(out).toMatch(/Started job/);
    const s = seen[0]!;
    const joined = s.argv.join("\n");
    expect(joined).not.toContain(fakeKey);
    expect(joined).not.toContain("y".repeat(40));
    expect(s.argv).not.toContain("-E");
    expect(s.argv).toContain("--property=Type=exec");
    expect(s.file!.startsWith(envDir)).toBe(true);
    // The file existed while systemd-run ran, with every variable in it.
    expect(s.body).toContain(`OPENROUTER_API_KEY='${fakeKey}'`);
    expect(s.body).toMatch(/^PATH='\/bin'$/m);
    // A value with a single quote: double quotes, \ before " $ ` and \.
    const bs = "\\";
    expect(s.body).toContain(`OTHER_KEY="lam-${"y".repeat(40)}'q${bs}"${bs}$${bs}\`${bs}${bs}"\n`);
    if (process.platform !== "win32") {
      expect(s.mode).toBe(0o600);
      expect(s.dirMode).toBe(0o700);
    }
    // ...and is removed once it returned.
    expect(existsSync(s.file!)).toBe(false);
    expect(readdirSync(envDir)).toEqual([]);
  });

  it("the file is removed when systemd-run fails too, and argv built directly carries only the path", () => {
    const envDir = join(root, "run2");
    let file = "";
    const env = {
      logDir: join(root, "logs2"),
      wrap: ["bwrap", "--"],
      envDir,
      env: { OPENROUTER_API_KEY: fakeKey },
      exec: (_cmd: string, args: string[]) => {
        file = args.find((a) => a.startsWith("--property=EnvironmentFile="))!.split("=").slice(2).join("=");
        return { status: 1, stdout: "", stderr: "Failed to start transient service unit" };
      },
    };
    expect(startJob(env, "/vault", { command: "true" })).toMatch(/StartJob failed/);
    expect(file).toBeTruthy();
    expect(existsSync(file)).toBe(false);
    const argv = jobArgv(env, "/vault", "x-1", "true", 60, "/run/user/1/vault-chat/jobs/x-1.env");
    expect(argv.join(" ")).not.toContain(fakeKey);
  });

  it("stale files (a crash between write and start) are swept; fresh ones and other files stay", () => {
    const dir = join(root, "sweep");
    const stale = writeJobEnvFile(dir, "old-1", { OPENROUTER_API_KEY: fakeKey });
    const fresh = writeJobEnvFile(dir, "new-1", { OPENROUTER_API_KEY: fakeKey });
    const old = (Date.now() - 10 * 60_000) / 1000;
    utimesSync(stale, old, old);
    // Still fresh for the one-minute sweep, but unambiguously before the
    // zero-age cutoff: filesystem mtimes can have sub-millisecond precision
    // beyond Date.now() even when the write has already completed.
    const recent = (Date.now() - 1000) / 1000;
    utimesSync(fresh, recent, recent);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.txt"), "keep");
    expect(sweepJobEnvFiles(dir)).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(join(dir, "notes.txt"))).toBe(true);
    expect(sweepJobEnvFiles(dir, 0)).toBe(1);
    expect(existsSync(fresh)).toBe(false);
    expect(sweepJobEnvFiles(join(root, "missing"))).toBe(0);
  });

  it("unsandboxed agent (wrap null): StartJob still starts, as a plain systemd unit that keeps its time limit, memory ceiling and low CPU/IO share", () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const env = {
      logDir: join(root, "logs-nowrap"),
      wrap: null,
      envDir: join(root, "run-nowrap"),
      env: { PATH: "/bin", HOME: "/home/c" },
      exec: (cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        return { status: 0, stdout: "", stderr: "" };
      },
    };
    const out = startJob(env, "/vault", { command: "python3 -m http.server 4321 --bind 127.0.0.1", name: "dev" });
    expect(out).toMatch(/^Started job dev-/);
    expect(out).not.toMatch(/bubblewrap/);
    const argv = calls.find((c) => c.cmd === "systemd-run")!.args;
    expect(argv).toContain("--property=MemoryMax=75%");
    expect(argv).toContain("--property=CPUWeight=20");
    expect(argv).toContain("--property=IOWeight=20");
    expect(argv).toContain("--property=RuntimeMaxSec=86400");
    expect(argv.some((a) => /bwrap|bubblewrap/.test(a))).toBe(false);
    expect(argv.slice(-3, -1)).toEqual(["sh", "-c"]);
    expect(argv.indexOf("sh")).toBe(argv.findIndex((a) => a.startsWith("--property=EnvironmentFile=")) + 1);
    expect(readJobs(env).map((j) => j.state)).toEqual(["running"]);
    // A memory ceiling is never dropped, with or without a sandbox.
    expect(jobArgv({ ...env, memoryMax: "2G" }, "/vault", "x-1", "true", 60, "/e")).toContain("--property=MemoryMax=2G");
  });

  it("a command reaches the shell as written: every $ is doubled for systemd's ExecStart expansion, which undoes it", () => {
    // 12-09: a key check ran `${!v}` per variable; systemd expanded it to nothing first, so every key read as invalid.
    const cmd = 'for v in A B; do echo "${!v} ${#v} ${v:-x} $v $$"; done';
    const argv = jobArgv({ logDir: "/l", wrap: null, env: {} }, "/vault", "x-1", cmd, 60, "/e");
    expect(argv.slice(-3, -1)).toEqual(["sh", "-c"]);
    expect(argv.at(-1)).toBe(cmd.replace(/\$/g, "$$$$"));
    // What systemd runs: "$$" -> "$" (no single $ is left for it to expand).
    expect(argv.at(-1)!.replace(/\$\$/g, "$")).toBe(cmd);
    expect(/(^|[^$])\$([^$]|$)/.test(argv.at(-1)!.replace(/\$\$/g, ""))).toBe(false);
  });

  it("the engine hands jobs no wrapper when the agent runs unsandboxed, the bubblewrap layer back with VC_AGENT_SANDBOX=1", async () => {
    const { jobWrap, agentOuter } = await import("../engine/index");
    const sb = { vault: "/v", outer: ["bwrap", "--die-with-parent", "--"], shell: null, denyRead: [], denyWrite: [] } as any;
    const prev = process.env.VC_AGENT_SANDBOX;
    try {
      delete process.env.VC_AGENT_SANDBOX;
      expect(jobWrap(agentOuter(sb))).toBeNull();
      process.env.VC_AGENT_SANDBOX = "1";
      expect(jobWrap(agentOuter(sb))).toEqual(["bwrap", "--"]);
    } finally {
      if (prev === undefined) delete process.env.VC_AGENT_SANDBOX;
      else process.env.VC_AGENT_SANDBOX = prev;
    }
  });
});

describe("box:jobs claude (claudeRunCommand)", () => {
  it("runs each prompt as a no-tools claude -p in a clean config, writes stamped stream-json beside it, refuses bad args", async () => {
    const { claudeRunCommand } = await import("../engine/jobs");
    const { spawnSync } = await import("node:child_process");
    expect(claudeRunCommand({ cli: "/c", node: "/n" }, { prompt: "rel.txt", model: "opus" })).toHaveProperty("error");
    expect(claudeRunCommand({ cli: "/c", node: "/n" }, { prompt: "/p", model: "opus; rm -rf /" })).toHaveProperty("error");
    expect(claudeRunCommand({ cli: "/c", node: "/n" }, { prompt: "/p", model: "opus", effort: "huge" })).toHaveProperty("error");
    if (process.platform === "win32") return;
    // A fake CLI: prints its argv (one per line), its config dir and whether an API key reached it, then the prompt.
    const dir = mkdtempSync(join(root, "cc-"));
    const cli = join(dir, "claude");
    writeFileSync(cli, `#!/bin/sh\nfor a in "$@"; do printf 'arg[%s]\\n' "$a"; done\nprintf 'cfg[%s]\\n' "$CLAUDE_CONFIG_DIR"\nprintf 'key[%s]\\n' "$ANTHROPIC_API_KEY"\ncat\n`, { mode: 0o755 });
    const prompts = join(dir, "prompts");
    mkdirSync(prompts);
    writeFileSync(join(prompts, "it's a.txt"), "make page a\n");
    writeFileSync(join(prompts, "b.txt"), "make page b\n");
    writeFileSync(join(prompts, "notes.md"), "not a prompt\n");
    const cmd = claudeRunCommand({ cli, node: process.execPath }, { prompt: prompts, model: "claude-opus-5-5", fast: true, effort: "high", parallel: 2 });
    expect(typeof cmd).toBe("string");
    const r = spawnSync("/bin/sh", ["-c", cmd as string], { encoding: "utf8", env: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k" } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("[done] 2 runs, 0 failed");
    expect(existsSync(join(prompts, "notes.jsonl"))).toBe(false);
    for (const [name, text] of [["it's a", "make page a"], ["b", "make page b"]]) {
      const lines = readFileSync(join(prompts, `${name}.jsonl`), "utf8").trim().split("\n");
      expect(lines.every((l) => /^\d{13} /.test(l))).toBe(true);
      const body = lines.map((l) => l.slice(14));
      expect(body[0]).toBe('{"type":"vc_start"}');
      for (const a of ["-p", "claude-opus-5-5", "stream-json", "--include-partial-messages", "--strict-mcp-config", "--no-session-persistence", '{"fastMode":true}', "high"]) expect(body).toContain(`arg[${a}]`);
      // No tools: --tools with an empty value; a clean config dir; the API key kept out beside the sign-in.
      expect(body[body.indexOf("arg[--tools]") + 1]).toBe("arg[]");
      expect(body.find((l) => l.startsWith("cfg["))).toMatch(/vc-cc-.*config/);
      expect(body).toContain("key[]");
      expect(body).toContain(text);
    }
  });
});
