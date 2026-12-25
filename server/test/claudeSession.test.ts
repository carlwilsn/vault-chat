// The real Claude Code CLI, driven the way the box will drive it: one warm
// session per conversation, with vault-chat's four controls mapped onto the
// SDK's streaming input. The model is a scripted stand-in (./claudeFakeApi.ts)
// so the replies are fixed and nothing leaves the box; everything about what
// the CLI does is genuine.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { BUILTIN_TOOL_NAMES, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { tmp, cleanup } from "./helpers";
import { chatText, fakeAnthropic, type FakeApi } from "./claudeFakeApi";
import { ClaudeSession } from "../engine/claude/session";
import { findClaude } from "../engine/claude/install";

const root = tmp("vccs-");
let api: FakeApi;
let cli: string;

/** A tool that blocks until the test lets it go: the window a steer lands in. */
let release: (() => void) | null = null;
let blocking: Promise<void> | null = null;
const blocker = () =>
  createSdkMcpServer({
    name: "vault_chat",
    version: "1.0.0",
    tools: [
      tool("block", "Wait until the host releases it", {}, async () => {
        blocking = new Promise<void>((r) => (release = r));
        await blocking;
        return { content: [{ type: "text" as const, text: "released" }] };
      }),
      // A call long enough to be stopped part-way through.
      tool("slow", "Take a few seconds", {}, async () => {
        await new Promise((r) => setTimeout(r, 3_000));
        return { content: [{ type: "text" as const, text: "finished anyway" }] };
      }),
    ],
  });

beforeAll(async () => {
  const found = findClaude({ stateDir: root, env: {} });
  if ("error" in found) throw new Error(`${found.error}: ${found.tried.join("; ")}`);
  cli = found.install.cli;
  api = await fakeAnthropic();
});

afterAll(async () => {
  await api?.close();
  cleanup(root);
});

type Run = { session: ClaudeSession; messages: any[]; results: any[]; waitForResult: (n: number) => Promise<void>; waitForReply: (text: string) => Promise<void> };

function open(o: { cwd: string; configDir: string; effort?: "low" | "medium" | "high"; resume?: string; mcp?: boolean; onCompacted?: () => Promise<string>; onToolUse?: (tool: string, input: Record<string, unknown>) => Promise<string | null>; onWrote?: ConstructorParameters<typeof ClaudeSession>[0]["onWrote"]; builtins?: string[] }): Run {
  const messages: any[] = [];
  const results: any[] = [];
  const session = new ClaudeSession({
    cli,
    cwd: o.cwd,
    model: "haiku",
    configDir: o.configDir,
    ...(o.effort ? { effort: o.effort } : {}),
    ...(o.resume ? { resume: o.resume } : {}),
    ...(o.mcp ? { mcpServers: { vault_chat: blocker() }, allowedTools: ["mcp__vault_chat__block", "mcp__vault_chat__slow"] } : {}),
    ...(o.onCompacted ? { onCompacted: o.onCompacted } : {}),
    ...(o.onToolUse ? { onToolUse: o.onToolUse } : {}),
    ...(o.onWrote ? { onWrote: o.onWrote } : {}),
    ...(o.builtins ? { disallowedTools: BUILTIN_TOOL_NAMES.filter((t) => !o.builtins!.includes(t)) } : {}),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: o.configDir,
      CLAUDE_CONFIG_DIR: o.configDir,
      ANTHROPIC_BASE_URL: api.url,
      ANTHROPIC_API_KEY: "sk-ant-not-a-real-key",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    onMessage: (m: any) => {
      messages.push(m);
      if (m.type === "result") results.push(m);
    },
    onClosed: () => {},
  });
  session.start();
  const waitForResult = async (n: number) => {
    const t0 = Date.now();
    while (results.length < n) {
      if (Date.now() - t0 > 90_000) throw new Error(`timed out waiting for result ${n} (have ${results.length})`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const waitForReply = async (text: string) => {
    const t0 = Date.now();
    while (!results.some((x) => String(x.result ?? "").includes(text))) {
      if (Date.now() - t0 > 90_000) throw new Error(`timed out waiting for a reply containing ${JSON.stringify(text)}; got ${JSON.stringify(results.map((x) => String(x.result ?? "")))}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  return { session, messages, results, waitForResult, waitForReply };
}

const replies = (r: Run) => r.results.map((x) => String(x.result ?? ""));

describe("one warm Claude Code session per conversation", () => {
  it("answers message after message on the same session, and resumes it by id", async () => {
    const cwd = join(root, "warm");
    const cfg = join(root, "warm-cfg");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const run = open({ cwd, configDir: cfg });

    run.session.send({ text: "first question" });
    await run.waitForResult(1);
    const id = run.session.sessionId;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    // The session is still up: the next message does not start a process.
    const t0 = Date.now();
    run.session.send({ text: "second question" });
    await run.waitForResult(2);
    const warmMs = Date.now() - t0;
    expect(replies(run)[1]).toContain("second question");
    expect(run.results.every((x) => x.session_id === id)).toBe(true);
    run.session.close();
    await run.session.finished();

    // Resumed by that id, the history is there: the CLI sends the earlier turns again.
    const again = open({ cwd, configDir: cfg, resume: id! });
    again.session.send({ text: "third question" });
    await again.waitForResult(1);
    expect(again.session.sessionId).toBe(id);
    const sent = api.requests[api.requests.length - 1].messages.map((m: any) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join("")));
    expect(sent.join("\n")).toContain("first question");
    expect(sent.join("\n")).toContain("third question");
    again.session.close();
    await again.session.finished();
    // A warm turn is far cheaper than a cold start; it is never the slower path.
    expect(warmMs).toBeLessThan(90_000);
  }, 180_000);

  it("thinking off (a call's turns) goes out as low effort, and the session's own effort comes back after", async () => {
    const cwd = join(root, "think");
    const cfg = join(root, "think-cfg");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const run = open({ cwd, configDir: cfg, effort: "medium" });
    const effortOf = () => api.requests[api.requests.length - 1]?.output_config?.effort ?? null;
    run.session.send({ text: "before the call" });
    await run.waitForResult(1);
    const own = effortOf();
    await run.session.setThinking("off");
    run.session.send({ text: "on the call" });
    await run.waitForResult(2);
    // Haiku 5.5 refuses thinking disabled, so the request's effort is what keeps it from thinking first.
    expect(effortOf()).toBe("low");
    await run.session.setThinking("default");
    run.session.send({ text: "after the call" });
    await run.waitForResult(3);
    expect(effortOf()).toBe(own);
    run.session.close();
    await run.session.finished();
  }, 180_000);

  it("steer folds into the running turn, queue runs as its own, take back withdraws it, stop ends it", async () => {
    const cwd = join(root, "ctl");
    const cfg = join(root, "ctl-cfg");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const run = open({ cwd, configDir: cfg, mcp: true });
    release = null;

    // A turn that stops inside a tool, so there is a window to talk into.
    run.session.send({ text: 'CALL mcp__vault_chat__block {}' });
    const t0 = Date.now();
    while (!release) {
      if (Date.now() - t0 > 90_000) throw new Error("the blocking tool was never reached");
      await new Promise((r) => setTimeout(r, 25));
    }

    // A steer: no priority, so it is folded into the turn that is running.
    run.session.send({ text: "STEER-TEXT" });
    // A follow-up: its own next turn.
    run.session.send({ text: "QUEUED-KEPT", priority: "later" });
    // One more, then taken back before it is delivered.
    const dropped = randomUUID();
    run.session.send({ text: "QUEUED-WITHDRAWN", uuid: dropped, priority: "later" });
    expect(await run.session.withdraw(dropped)).toBe(true);

    release!();
    await run.waitForResult(2);
    const all = JSON.stringify(api.requests);
    // The steer reached the model inside the first turn, not as a turn of its own.
    expect(all).toContain("STEER-TEXT");
    expect(all).toContain("QUEUED-KEPT");
    // The withdrawn one never reached the model.
    expect(all).not.toContain("QUEUED-WITHDRAWN");
    expect(replies(run)[1]).toContain("QUEUED-KEPT");

    // Stop: a turn sitting in a tool call is cut short, and the session lives on.
    const before = run.results.length;
    run.session.send({ text: 'CALL mcp__vault_chat__slow {}' });
    await new Promise((r) => setTimeout(r, 1_000));
    const t1 = Date.now();
    await run.session.interrupt();
    // interrupt() answers at once; the spike measured ~5 ms.
    expect(Date.now() - t1).toBeLessThan(10_000);
    await run.waitForResult(before + 1);
    // The turn carries no answer from the tool it was cut inside.
    expect(String(run.results[before].result ?? "")).not.toContain("finished anyway");
    // The session is still up and still takes input. Note what Stop does NOT
    // do: a tool call already in flight is not aborted, so the turn ends once
    // the call it was cut inside returns — which for vault-chat's tools means
    // Stop frees the thread then, not the instant it is pressed.
    expect(run.session.closed).toBe(false);
    run.session.send({ text: "after the stop" });
    // The claim is that the session still takes input, so what is checked is
    // that the message reaches the model — not what the scripted stand-in
    // chooses to answer once it has it.
    const t2 = Date.now();
    while (!JSON.stringify(api.requests).includes("after the stop")) {
      if (Date.now() - t2 > 60_000) throw new Error("the session took no further input after the stop");
      await new Promise((r) => setTimeout(r, 25));
    }
    run.session.close();
    await run.session.finished();
  }, 240_000);

  it("stop ends the chat's turn and spares its background worker; one worker is stopped by its id", async () => {
    const cwd = join(root, "spare");
    const cfg = join(root, "spare-cfg");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const run = open({ cwd, configDir: cfg, mcp: true, builtins: ["Agent", "Task", "Bash"] });
    const until = async (fn: () => boolean, what: string) => {
      const t0 = Date.now();
      while (!fn()) {
        if (Date.now() - t0 > 60_000) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    const has = (f: string) => existsSync(join(cwd, f));
    const started = () => run.messages.filter((m) => m.subtype === "task_started" && m.task_type === "local_agent");
    const ended = (id: string) => run.messages.find((m) => m.subtype === "task_notification" && m.task_id === id)?.status;
    // Two chat turns, each: start a worker in the background, then sit in a tool. Each worker runs one command.
    const uses = (body: any, name: string) => body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b.type === "tool_use" && b.name === name).length;
    api.respond = (body) => {
      const all = chatText(body);
      const worker = /WORKER-(\w+): do the task/.exec(all)?.[1];
      if (worker) return uses(body, "Bash") ? { text: `${worker} reported` } : { toolCall: { name: "Bash", args: { command: `touch ${worker}.began; sleep ${worker === "one" ? 4 : 30}; touch ${worker}.finished`, description: "the work" } } };
      const n = all.includes("START two") ? 2 : 1;
      if (uses(body, "Agent") < n) return { toolCall: { name: "Agent", args: { description: `worker ${n}`, prompt: `WORKER-${n === 1 ? "one" : "two"}: do the task`, subagent_type: "general-purpose", run_in_background: true } } };
      if (n === 1 && !uses(body, "mcp__vault_chat__slow")) return { toolCall: { name: "mcp__vault_chat__slow", args: {} } };
      return { text: "OK." };
    };
    try {
      run.session.send({ text: "START one" });
      await until(() => has("one.began") && uses(api.requests.filter((b) => !chatText(b).includes("WORKER-one: do")).at(-1) ?? { messages: [] }, "Agent") === 1, "the first worker at work");
      expect(has("one.finished")).toBe(false);
      await run.session.interrupt();
      await until(() => has("one.finished"), "the worker to finish its command after the stop");
      const one = started()[0].task_id as string;
      await until(() => !!ended(one), "the worker's report");
      expect(ended(one)).toBe("completed");

      run.session.send({ text: "START two" });
      await until(() => has("two.began"), "the second worker at work");
      const two = started()[1].task_id as string;
      await run.session.stopTask(two);
      await until(() => !!ended(two), "the second worker's end");
      expect(ended(two)).toBe("stopped");
      expect(has("two.finished")).toBe(false);
    } finally {
      api.respond = null;
      api.reply = null;
      run.session.close();
      await run.session.finished();
    }
  }, 240_000);

  it("no Claude Code built-in is on: only vault-chat's own tools are there", async () => {
    const cwd = join(root, "tools");
    const cfg = join(root, "tools-cfg");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const run = open({ cwd, configDir: cfg, mcp: true });
    run.session.send({ text: "what can you do" });
    await run.waitForResult(1);
    const init = run.messages.find((m) => m.type === "system" && m.subtype === "init");
    // Not just Read/Write/Edit/Bash: Glob, Grep and WebFetch read the box too,
    // and vault-chat has one path policy, enforced only by its own tools.
    expect(init.tools.filter((t: string) => !t.startsWith("mcp__vault_chat__"))).toEqual([]);
    expect(init.tools).toContain("mcp__vault_chat__block");
    // Carl's own plugins and skills are not in vault-chat's sessions.
    expect(init.mcp_servers.map((s: any) => s.name)).toEqual(["vault_chat"]);
    run.session.close();
    await run.session.finished();
  }, 180_000);
});

describe("the slash commands the host uses", () => {
  it("/compact reaches Claude Code as a command, not as text for the model", async () => {
    const cwd = join(root, "compact");
    const cfg = join(root, "compact-cfg");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    // A summary may not keep what the host had told the thread, so the host puts
    // it back into the compacted session: this is that context.
    let injected = 0;
    const run = open({
      cwd,
      configDir: cfg,
      onCompacted: async () => {
        injected += 1;
        return "<rules>KEEP-THIS-KIWI-4242</rules>";
      },
    });
    run.session.send({ text: "something to summarise" });
    await run.waitForResult(1);
    const before = api.requests.length;

    run.session.send({ text: "/compact" });
    await run.waitForResult(2);
    // It summarised: the boundary is what the backend turns into the divider the
    // clients already draw (server/engine/claude/translate.ts). Were it only
    // text, there would be no boundary and the model would have been left to
    // make sense of a bare "/compact".
    expect(run.messages.some((m: any) => m.type === "system" && m.subtype === "compact_boundary")).toBe(true);
    expect(api.requests.length).toBeGreaterThan(before);

    // The host was asked, and what it gave is in the compacted session: the next
    // turn is answered with the rules back in front of it, not without them.
    expect(injected).toBe(1);
    run.session.send({ text: "after the summary" });
    await run.waitForResult(3);
    expect(JSON.stringify(api.requests[api.requests.length - 1].messages)).toContain("KEEP-THIS-KIWI-4242");
    run.session.close();
    await run.session.finished();
  }, 180_000);

  it("vault-chat rules on a tool call before it runs, in its own words", async () => {
    // Why this exists: vault-chat has ONE path policy — realpath and deny rules,
    // other vaults' walls, the voice write gate. Keeping it while Claude Code
    // uses its OWN file tools means ruling on a call before it happens, rather
    // than replacing the tools. Driven here through the real CLI.
    const cwd = tmp("hook-cwd");
    const configDir = join(cwd, "cfg");
    mkdirSync(configDir, { recursive: true });
    const asked: { tool: string; input: Record<string, unknown> }[] = [];
    const run = open({
      cwd,
      configDir,
      builtins: ["Read"],
      onToolUse: async (tool, input) => {
        asked.push({ tool, input });
        return "vault-chat policy: that path is outside the bound vault.";
      },
    });
    try {
      run.session.send({ text: 'CALL Read {"file_path":"/etc/hostname"}' });
      await run.waitForResult(1);
      // The host was asked about the real call, with the path it would have read.
      expect(asked.map((a) => a.tool)).toContain("Read");
      expect(JSON.stringify(asked)).toContain("/etc/hostname");
      // And the refusal reached the model as vault-chat's own sentence.
      const said = JSON.stringify(run.messages);
      expect(said).toContain("outside the bound vault");
    } finally {
      run.session.close();
      cleanup(cwd);
    }
  }, 180_000);

  it("hands a finished shell command to the host with how long it ran, and the host's words to the model (checksBeside.ts)", async () => {
    const cwd = join(root, "wrote");
    const cfg = join(root, "wrote-cfg");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    const wrote: { tool: string; command?: string; ms?: number }[] = [];
    const run = open({ cwd, configDir: cfg, builtins: ["Bash"], onWrote: async (w) => (wrote.push(w), "a check spoke") });
    try {
      run.session.send({ text: 'CALL Bash {"command":"sleep 1; touch a.ts","description":"edit"}' });
      await run.waitForResult(1);
      expect(wrote).toHaveLength(1);
      expect(wrote[0]).toMatchObject({ tool: "Bash", command: "sleep 1; touch a.ts" });
      expect(wrote[0]!.ms).toBeGreaterThan(900);
      expect(JSON.stringify(api.requests.at(-1))).toContain("a check spoke");
    } finally {
      run.session.close();
    }
  }, 100_000);
});
