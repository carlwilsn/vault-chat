// The agent's Glob and Grep, in the real Claude Code found and started as the live server does: its own ripgrep is
// itself started again, which a box that runs it through a loader (NixOS) cannot, and then every search of every
// folder said "No files found" (12-31). Only the model is a stand-in.
import { afterAll, expect, it } from "vitest";
import { BUILTIN_TOOL_NAMES } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, tmp } from "./helpers";
import { fakeAnthropic } from "./claudeFakeApi";
import { claudeCliEnv } from "../engine/claude/cliEnv";
import { findClaude } from "../engine/claude/install";
import { ClaudeSession } from "../engine/claude/session";

const SEARCH = ["Glob", "Grep"];
const root = tmp("vcfs-");
afterAll(() => cleanup(root));

it("Glob finds a file by name and Grep by what is in it", async () => {
  const cwd = join(root, "vault");
  const configDir = join(root, "config");
  mkdirSync(join(cwd, "notes"), { recursive: true });
  mkdirSync(configDir);
  writeFileSync(join(cwd, "notes", "turtle.md"), "the turtle waits\n");
  writeFileSync(join(cwd, "other.txt"), "nothing here\n");
  const found = findClaude({ stateDir: root, env: {} });
  if ("error" in found) throw new Error(`${found.error}: ${found.tried.join("; ")}`);
  const api = await fakeAnthropic();
  api.script.push({ call: { name: "Glob", args: { pattern: "**/*.md" } } }, { call: { name: "Grep", args: { pattern: "turtle waits" } } }, { text: "done" });
  const answers: string[] = [];
  let done = () => {};
  const ended = new Promise<void>((ok) => (done = ok));
  const session = new ClaudeSession({
    cli: found.install.cli,
    cwd,
    model: "haiku",
    configDir,
    allowedTools: SEARCH,
    disallowedTools: BUILTIN_TOOL_NAMES.filter((t) => !SEARCH.includes(t)),
    env: {
      ...claudeCliEnv({ processEnv: { PATH: process.env.PATH, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: "sk-ant-not-a-real-key" }, configDir, token: null, keys: {} }),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    onMessage: (m: any) => {
      if (m.type === "user" && Array.isArray(m.message?.content))
        for (const b of m.message.content) if (b.type === "tool_result") answers.push(typeof b.content === "string" ? b.content : (b.content ?? []).map((c: any) => c.text ?? "").join(""));
      if (m.type === "result") done();
    },
    onClosed: () => done(),
  });
  session.start();
  try {
    session.send({ text: "find the turtle" });
    await ended;
    expect(answers).toHaveLength(2);
    for (const a of answers) {
      expect(a).toContain("turtle.md");
      expect(a).not.toContain("other.txt");
    }
  } finally {
    session.close();
    await session.finished();
    await api.close();
  }
}, 120_000);
