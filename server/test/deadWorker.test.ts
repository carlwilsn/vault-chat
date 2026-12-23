// No silent dead worker (report 37, lever 4), end to end: the real engine, backend and Claude Code CLI against the
// scripted API, four chats each with a real background worker:
//  - A's worker stops to wait on its own background command (an interim notice), then the chat's Claude Code process
//    is killed under it (12-02, chat-move: its Monitor died with an update and it sat 1.7 h): the chat is woken and
//    told to resume that worker by name. While its command lives, it is never flagged.
//  - B's worker is refused a call by vault-chat's policy and stops (11-26, tilecomposer: blocked by the live-call
//    hook, it stopped and sat 82 min): its chat is woken within about a minute.
//  - C's worker queues a ship request: the box waits for the result itself and, when it lands, wakes the chat to
//    resume the worker with it (no worker sits in a wait loop).
//  - D's worker waits on its own command, goes on by itself when that ends, and finishes with a report that says
//    "still running" (12-22: read as an interim notice, then as a dead worker): its chat is never woken.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp, cleanup, patient } from "./helpers";
import { fakeAnthropic, chatText, type FakeApi } from "./claudeFakeApi";
import { findClaude, type ClaudeInstall } from "../engine/claude/install";
import { claudePaths } from "../engine/claude/paths";
import { ClaudeCodeBackend } from "../engine/claude/backend";
import { McpRuntime } from "../mcp/runtime";

const root = tmp("vcdw-");
const vault = join(root, "vault");
mkdirSync(join(vault, ".vault-chat", "conversations"), { recursive: true });
mkdirSync(join(vault, ".vault-chat", "events", "sessions"), { recursive: true });
process.env.VC_VAULT = vault;
process.env.VC_STATE_DIR = join(root, "state");
process.env.VC_LOCALSTORAGE = join(root, "ls.json");
process.env.VC_PUSH_SUBS = join(root, "subs.json");
process.env.VC_TOKEN_FILE = join(root, "token");
process.env.VC_SECRETS_DIR = join(root, "secrets");
// The watch looks every 2 s here (15 s on the box): what is timed is the minute it gives a stopped worker.
process.env.VC_WORKER_WATCH_MS = "2000";

const MARK = `vc-dead-worker-${process.pid}`;
const work = join(root, "agent-work");
const submit = join(work, "bin", "submit");
const result = join(work, "ship-results", "t1.result");

let api: FakeApi;
let engine: any;
let claude: ClaudeCodeBackend;
let readConv: (v: string, id: string) => Promise<any>;

const firstUser = (body: any): string => chatText({ messages: (body?.messages ?? []).filter((m: any) => m.role === "user").slice(0, 1) });
const called = (body: any, tool: string): boolean =>
  (body?.messages ?? []).some((m: any) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b: any) => b?.type === "tool_use" && b.name === tool));
const until = async (fn: () => boolean | Promise<boolean>, ms: number, what: string) => {
  const t0 = Date.now();
  while (!(await fn())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};

/** When each thing happened (ms), and what each chat's wake turn said. */
const at: Record<string, number> = {};
const woke: Record<string, string> = {};

beforeAll(async () => {
  const found = findClaude({ stateDir: join(root, "state"), env: {} });
  if ("error" in found) throw new Error(`${found.error}: ${found.tried.join("; ")}`);
  api = await fakeAnthropic();
  mkdirSync(join(work, "bin"), { recursive: true });
  mkdirSync(join(work, "ship-requests"), { recursive: true });
  mkdirSync(join(work, "ship-results"), { recursive: true });
  // The ship lane's submit, as it answers: the request it queued.
  writeFileSync(submit, `#!/bin/sh\necho "submitted ${work}/ship-requests/$2.req (agent/x @ abc1234)"\n`);
  chmodSync(submit, 0o755);

  await import("../shims/globals");
  const { registerAll } = await import("../commands/registry");
  const { conversationCommands } = await import("../commands/conversations");
  const { fsCommands } = await import("../commands/fs");
  registerAll(fsCommands);
  registerAll(conversationCommands);
  (await import("../../src/store")).useStore.setState({ vaultPath: vault, conversationsLoaded: true });
  readConv = (await import("../engine/convs")).readConv;
  const { configureContext } = await import("../context");
  configureContext({ vault, agentModel: "haiku" });

  const paths = claudePaths(join(root, "state"));
  claude = new ClaudeCodeBackend({
    install: (found as { install: ClaudeInstall }).install,
    paths,
    vault,
    feedSessionsDir: join(vault, ".vault-chat", "events", "sessions"),
    env: () => ({
      PATH: process.env.PATH ?? "",
      HOME: paths.configDir,
      CLAUDE_CONFIG_DIR: paths.configDir,
      ANTHROPIC_BASE_URL: api.url,
      ANTHROPIC_API_KEY: "sk-ant-not-a-real-key",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    }),
    mcp: new McpRuntime(),
    fileTools: [],
    maxSessions: 16,
    log: (l: string) => void (process.env.VC_DW_DEBUG && appendFileSync(process.env.VC_DW_DEBUG + ".log", `[backend] ${l}\n`)),
  } as any);
  const { Engine } = await import("../engine/engine");
  engine = new Engine({
    vault,
    backend: claude,
    ledger: { settle: async () => ({ calls: 0, usd: 0, missing: 0, byId: {} }), has: () => false } as any,
    jobEnv: { logDir: join(root, "jobs"), wrap: null, env: {} } as any,
    model: () => "haiku",
    webSearchModel: "x",
    apiKey: () => null,
    notify: async () => "sent",
    broadcast: () => {},
    log: (l: string) => void (process.env.VC_DW_DEBUG && appendFileSync(process.env.VC_DW_DEBUG + ".log", `[engine] ${l}\n`)),
    vaultName: "school2",
  });
  engine.start();

  const respond = (body: any): any => {
    const mine = firstUser(body);
    if (process.env.VC_DW_DEBUG) appendFileSync(process.env.VC_DW_DEBUG, JSON.stringify({ t: Date.now(), mine: mine.slice(-1500), last: chatText({ messages: body.messages.slice(-1) }).slice(0, 300), tools: (body.tools ?? []).map((x: any) => x.name).join(",") }) + "\n");
    const recent = chatText({ messages: body.messages.slice(-3) });
    // A worker's request carries its task as text (its first message, or after a copy of its chat's context).
    const all = chatText(body);
    const worker = ["A", "B", "C", "D"].find((k) => all.includes(`WORKER-${k}: do the task`));
    // The workers.
    if (worker === "A") {
      if (!called(body, "Bash")) return { toolCall: { name: "Bash", args: { command: `sleep 600 # ${MARK}`, description: "wait on my own step", run_in_background: true } } };
      at.aStopped ??= Date.now();
      return { text: "Waiting on my own background step." };
    }
    if (worker === "B") {
      if (!called(body, "Bash")) return { toolCall: { name: "Bash", args: { command: `until [ -f ${work}/ship-results/b.result ]; do sleep 5; done`, description: "wait for my result" } } };
      at.bStopped ??= Date.now();
      return { text: "I could not run my wait, so I stop here." };
    }
    if (worker === "C") {
      if (!called(body, "Bash")) return { toolCall: { name: "Bash", args: { command: `${submit} /tmp/wt t1 "the change"`, description: "submit the change" } } };
      if (recent.includes("Your ship result for t1 is in")) return { text: "Accepted: done." };
      woke.cHook = recent;
      at.cStopped ??= Date.now();
      return { text: "Submitted." };
    }
    if (worker === "D") {
      if (!called(body, "Bash")) return { toolCall: { name: "Bash", args: { command: "sleep 3", description: "wait on my own step", run_in_background: true } } };
      if (!recent.includes("<task-notification>")) return { text: "I will confirm when it lands." };
      at.dDone ??= Date.now();
      return { text: "It landed; the 2 background workers are still running." };
    }
    // The chats.
    for (const k of ["A", "B", "C", "D"]) {
      // Each chat's "you" layer (after Carl's words) names the other chats' messages too.
      if (!mine.split("<you")[0]!.includes(`Start worker ${k}.`)) continue;
      if (!called(body, "Agent")) return { toolCall: { name: "Agent", args: { description: `worker ${k}`, prompt: `WORKER-${k}: do the task, then report.`, subagent_type: "general-purpose", run_in_background: true } } };
      if (/Your worker "worker [ABCD]"|Resume each of these Agent-tool workers|Ship result for t1/.test(all) && !woke[k]) {
        woke[k] = all.slice(all.search(/Your worker "worker [ABCD]"|Resume each of these Agent-tool workers|Ship result for t1/));
        at[`woke${k}`] = Date.now();
      }
      return { text: "OK." };
    }
    return { text: "OK." };
  };
  api.respond = (body) => {
    try {
      const r = respond(body);
      if (process.env.VC_DW_DEBUG) appendFileSync(process.env.VC_DW_DEBUG, JSON.stringify({ t: Date.now(), answer: r }) + "\n");
      return r;
    } catch (e) {
      if (process.env.VC_DW_DEBUG) appendFileSync(process.env.VC_DW_DEBUG, JSON.stringify({ t: Date.now(), error: String((e as Error).stack) }) + "\n");
      throw e;
    }
  };
}, 120_000);

afterAll(async () => {
  engine?.stop();
  claude?.stop();
  spawnSync("pkill", ["-f", MARK]);
  await api?.close();
  cleanup(root);
});

/** The pid of the Claude Code process that runs `pid` (its nearest ancestor that is the CLI). */
function cliOf(pid: number, cli: string): number {
  let p = pid;
  for (let i = 0; i < 8 && p > 1; i++) {
    const cmd = (() => {
      try {
        return readFileSync(`/proc/${p}/cmdline`, "utf8");
      } catch {
        return "";
      }
    })();
    if (cmd.includes(cli) || /claude/.test(cmd.split("\0")[0] ?? "") || cmd.includes("claude-agent-sdk")) return p;
    p = Number(readFileSync(`/proc/${p}/stat`, "utf8").split(") ")[1]?.split(" ")[1] ?? 0);
  }
  return 0;
}

describe.skipIf(process.platform !== "linux")("a worker that stops, is refused or waits on a ship is never left dead", () => {
  it("each chat is woken: a refused worker within about a minute, a killed waiting worker at once, a ship result when it lands", async () => {
    const conv = async (k: string) => {
      const r = await engine.message({ text: `Start worker ${k}.`, convId: `dwork-${k.toLowerCase()}` });
      expect(r, JSON.stringify(r)).toMatchObject({ convId: `dwork-${k.toLowerCase()}` });
      return r.convId as string;
    };
    // A first chat takes the parked process the backend warms (its first request is not the test's to script).
    await engine.message({ text: "Hello.", convId: "dwork-warm" });
    await until(async () => (await readConv(vault, "dwork-warm"))?.state === "idle", patient(60_000), "the warm-up chat");
    const [a, b, c, d] = [await conv("A"), await conv("B"), await conv("C"), await conv("D")];
    await until(() => !!(at.aStopped && at.bStopped && at.cStopped && at.dDone), patient(120_000), "the four workers to stop");

    // C: the hook told the worker the box waits, and its wait is a durable ship wake.
    expect(woke.cHook).toContain("the box now waits for");
    const { readWakes } = await import("../engine/wakes");
    await until(() => readWakes(vault).some((w) => w.ship?.result === result), 10_000, "the ship wait");
    // A's worker is interim with its own command alive: Claude Code names the worker as its parent.
    const threadA = (await readConv(vault, a)).threadId;
    const liveA = (claude as any).live.get(threadA);
    await until(() => liveA.translator.workerViews().some((w: any) => w.view.status === "interim" && w.children === 1), 30_000, "A's worker interim with one live child").catch((e) => {
      throw new Error(`${e.message}: ${JSON.stringify(liveA.translator.workerViews())} running=${JSON.stringify([...liveA.translator.running])} parents=${JSON.stringify([...liveA.translator.parents])}`);
    });

    // The result lands: C's chat is woken to resume its worker by name, and the worker is resumed with it.
    writeFileSync(result, "ACCEPTED t1 -> main abc1234\n");
    const landed = Date.now();
    await until(() => !!woke.C, patient(30_000), "C's chat to be woken by the ship result");
    const workerC = (claude as any).live.get((await readConv(vault, c)).threadId).translator.workerViews()[0].id;
    expect(woke.C).toContain(`SendMessage {to: "${workerC}"`);
    expect(woke.C).toContain("ACCEPTED t1");
    expect(at.wokeC - landed).toBeLessThan(15_000);

    // B: refused, it stopped; its chat is woken in about a minute, saying why.
    await until(() => !!woke.B, patient(120_000), "B's chat to be woken");
    const workerB = (claude as any).live.get((await readConv(vault, b)).threadId).translator.workerViews()[0].id;
    expect(woke.B).toContain(`SendMessage {to: "${workerB}"`);
    expect(woke.B).toMatch(/refused one of its calls \(vault-chat: run this wait in the background/);
    const bLag = at.wokeB - at.bStopped;
    expect(bLag).toBeGreaterThanOrEqual(55_000);
    expect(bLag).toBeLessThan(80_000);
    // A, a minute and more into its wait with its command alive, was never flagged.
    expect(Date.now() - at.aStopped).toBeGreaterThan(60_000);
    expect(woke.A).toBeUndefined();
    // D finished more than a minute ago: finished, and never called dead.
    await until(() => Date.now() - at.dDone > 70_000, 80_000, "D's minute");
    expect((claude as any).live.get((await readConv(vault, d)).threadId).translator.workerViews()).toEqual([expect.objectContaining({ children: 0, view: expect.objectContaining({ status: "completed" }) })]);
    expect(woke.D).toBeUndefined();

    // A: its chat's Claude Code is killed under the waiting worker; the chat is told to resume it by name.
    const sleeper = Number(spawnSync("pgrep", ["-f", `sleep 600 # ${MARK}`], { encoding: "utf8" }).stdout.split("\n").find(Boolean) ?? 0);
    expect(sleeper).toBeGreaterThan(0);
    const cli = cliOf(sleeper, (claude as any).o.install.cli);
    expect(cli).toBeGreaterThan(0);
    const killed = Date.now();
    process.kill(cli, "SIGKILL");
    await until(() => !!woke.A, patient(60_000), "A's chat to be woken after the kill");
    const workerA = liveA.translator.workerViews()[0]?.id ?? "";
    expect(woke.A).toContain("Resume each of these Agent-tool workers");
    expect(woke.A).toContain(`SendMessage {to: "${workerA}"`);
    expect(at.wokeA - killed).toBeLessThan(60_000);
    console.log(`[dead-worker] woken after: refused-stop ${Math.round(bLag / 1000)} s, kill ${Math.round((at.wokeA - killed) / 1000)} s, ship result ${Math.round((at.wokeC - landed) / 1000)} s`);
  }, 300_000);
});
