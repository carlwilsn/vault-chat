// A server update never ends running agent work. 2026-12-09 03:39: the updater waited 10 min for background workers,
// then had the old server hand over anyway; Claude Code ran as that server's child, so a Fable worker died
// mid-command and the next server could only resume it. Now every session's CLI runs under a relay of its own
// (claude/relay.ts): the old server holds each idle session's output, lets go of it, and the next server attaches to
// the same running CLI. The worker, its command and the chat go on as if nothing happened.
//
// The real thing: two real servers in the blue-green slots (A as its unit's own server, which ends its unit's processes
// when it goes, as on the box), the real Claude Code CLI against the scripted API, an Agent-tool worker in the middle
// of a long command when A hands over.
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp, cleanup, makeVault, makeKeyStore, startServer, waitFor, freePort, type Running } from "./helpers";
import { fakeAnthropic, chatText, lastToolResult, type FakeApi } from "./claudeFakeApi";

const UNIT = (port: number) => `/user.slice/user-1000.slice/user@1000.service/app.slice/vault-chat-server@${port}.service`;
const children = (pid: number): number[] => spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout.split("\n").map(Number).filter((n) => n > 0);
const cmdline = (pid: number): string => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch {
    return "";
  }
};
const isRelay = (pid: number) => /relay-[0-9a-f]+\.mjs/.test(cmdline(pid));
/** A process and its descendants, leaving out the relays' subtrees (on the box those are units of their own). */
const ownTree = (pid: number): number[] => children(pid).filter((k) => !isRelay(k)).flatMap((k) => [k, ...ownTree(k)]);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const MARK = `vc-kept-worker-${process.pid}`;
const firstUser = (body: any): string => chatText({ messages: (body?.messages ?? []).filter((m: any) => m.role === "user").slice(0, 1) });
/** What the tool answered (Claude Code may add a note of its own after it, so not only the last message is looked at). */
const answered = (body: any, tool: string): string => {
  const parts = (body?.messages ?? []).flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
  const id = parts.filter((b: any) => b?.type === "tool_use" && b.name === tool).at(-1)?.id;
  const c = parts.find((b: any) => b?.type === "tool_result" && b.tool_use_id === id)?.content;
  return typeof c === "string" ? c : (c ?? []).map((x: any) => x?.text ?? "").join("\n");
};
const called = (body: any, tool: string): boolean =>
  (body?.messages ?? []).some((m: any) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b: any) => b?.type === "tool_use" && b.name === tool));

describe.skipIf(process.platform !== "linux")("a hand-over with a background worker running", () => {
  let home = "";
  const running: Running[] = [];
  let api: FakeApi | null = null;
  afterAll(async () => {
    for (const s of running) await s.stop().catch(() => {});
    await api?.close().catch(() => {});
    spawnSync("pkill", ["-f", MARK]);
    if (home) cleanup(home);
  });

  it("passes the running session to the next server: the worker's command never stops, and its report reaches the chat there", async () => {
    home = tmp();
    const vault = makeVault(join(home, "vault"));
    const secrets = await makeKeyStore(join(home, "secrets"), { "service.claude-code": "sk-ant-oat01-canary-not-real" });
    mkdirSync(join(home, "state"), { recursive: true });
    api = await fakeAnthropic();
    let handedOver = false;
    let workerResult = "";
    const workerLookups: string[] = [];
    let lookingSince = 0;
    let chatHeard = "";
    let lookupResult = "";
    api.respond = async (body) => {
      const mine = firstUser(body);
      const result = lastToolResult(body);
      if (mine.includes("WORKER-TASK")) {
        if (!called(body, "Bash")) return { toolCall: { name: "Bash", args: { command: `'${process.execPath}' -e 'setTimeout(() => {}, 600000)' ${MARK}`, description: "a long step", timeout: 600000 } } };
        // vault-chat's tools in the worker, started before the hand-over and never resumed since.
        if (!called(body, "mcp__vault_chat__Lookup")) {
          workerResult = result ?? chatText({ messages: body.messages.slice(-1) });
          return { toolCall: { name: "mcp__vault_chat__Lookup", args: { query: "anything" } } };
        }
        // Again and again, through the first seconds after the hand-over: each call must be answered.
        workerLookups.push(answered(body, "mcp__vault_chat__Lookup"));
        lookingSince ||= Date.now();
        if (Date.now() - lookingSince < 3_000) {
          await new Promise((r) => setTimeout(r, 100));
          return { toolCall: { name: "mcp__vault_chat__Lookup", args: { query: "anything" } } };
        }
        return { text: handedOver ? "WORKER DONE after the hand-over." : "WORKER DONE early (never expected)." };
      }
      if (mine.includes("Start the slow worker") && !called(body, "Agent")) {
        return { toolCall: { name: "Agent", args: { description: "slow worker", prompt: "WORKER-TASK: run the long step, then report.", subagent_type: "general-purpose", run_in_background: true } } };
      }
      const recent = chatText({ messages: body.messages.slice(-3) });
      if (recent.includes("WORKER DONE after the hand-over") && !called(body, "mcp__vault_chat__Lookup")) {
        chatHeard = recent;
        // vault-chat's own tools, on the session the last server started: bound again on this one.
        return { toolCall: { name: "mcp__vault_chat__Lookup", args: { query: "anything" } } };
      }
      if (chatHeard && called(body, "mcp__vault_chat__Lookup") && !lookupResult) {
        lookupResult = answered(body, "mcp__vault_chat__Lookup") || "(no result)";
        return { text: "The worker reported." };
      }
      return { text: "Started it." };
    };

    const [pub, pa, pb] = [await freePort(), await freePort(), await freePort()];
    const fs = join(home, "cgroup");
    mkdirSync(join(fs, UNIT(pa)), { recursive: true });
    const selfCgroup = join(home, "self-cgroup");
    writeFileSync(selfCgroup, `0::${UNIT(pa)}\n`);
    const slot = (port: number, own: boolean) => ({
      home,
      vault,
      secrets,
      anthropic: api!.url,
      extra: {
        VC_PORT: String(pub),
        VC_BACKEND_PORT: String(port),
        ...(own ? { VC_TEST_CGROUP_FS: fs, VC_TEST_SELF_CGROUP: selfCgroup, VC_TEST_PARENT_COMM: "systemd" } : {}),
      },
    });
    const a = await startServer(slot(pa, true));
    running.push(a);
    const A = `http://127.0.0.1:${pa}`;
    // A new chat starts on the parked process (warmSpare, 3 s after start): it, too, runs under a relay.
    await waitFor(() => readdirSync(join(home, "state", "claude", "r")).some((f) => f.endsWith(".sock")), 30_000, 100);
    await new Promise((r) => setTimeout(r, 1500));

    const sent = await (await fetch(A + "/message", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Start the slow worker." }) })).json();
    expect(sent.ok).toBe(true);
    let sleeper = 0;
    await waitFor(async () => {
      const h = await (await fetch(A + "/api/v1/health")).json();
      sleeper = Number(spawnSync("pgrep", ["-f", `setTimeout.*${MARK}`], { encoding: "utf8" }).stdout.split("\n").find(Boolean) ?? 0);
      return h.busy.runs === 0 && h.busy.workers > 0 && h.busy.keepsWork === true && sleeper > 0;
    }, 90_000, 200).catch(async (e) => {
      throw new Error(`${e.message}\n${a.logs().slice(-4000)}\nworker's step: ${workerResult.slice(0, 1500)}`);
    });
    expect(a.logs()).toMatch(/spare claimed for cc-/);
    // The CLI runs under a relay, not as the server's own process.
    expect(ownTree(a.proc.pid!)).not.toContain(sleeper);

    // B stands by; A is asked to hand over and does at once, ending every process of its own unit as on the box.
    const nextP = startServer(slot(pb, false));
    await waitFor(() => existsSync(join(home, "state", "standby")), 60_000, 50);
    // On the box seconds can pass between the two servers (4 s, 12-25), long enough for Claude Code to try the tools
    // and back off: B is held for a while after A is gone.
    const standby = children(process.pid).find((p) => p !== a.proc.pid && /vault-chat-server\.mjs/.test(cmdline(p)))!;
    process.kill(standby, "SIGSTOP");
    writeFileSync(join(fs, UNIT(pa), "cgroup.procs"), [a.proc.pid!, ...ownTree(a.proc.pid!)].join("\n") + "\n");
    handedOver = true;
    a.proc.kill("SIGUSR2");
    expect(await a.exited).toBe(0);
    expect(a.logs()).not.toContain("hand-over declined");
    expect(a.logs()).toMatch(/1 session\(s\) handed to the next server/);
    expect(a.logs()).not.toMatch(/saved for the next server to resume/);
    expect(alive(sleeper)).toBe(true);
    await new Promise((r) => setTimeout(r, 6_000));
    process.kill(standby, "SIGCONT");

    const b = await nextP;
    running.push(b);
    const B = `http://127.0.0.1:${pb}`;
    expect(b.logs()).toContain("[owner] took over");
    await waitFor(() => /took over cc-[\w-]+ from the last server \(relay [0-9a-f]+, 1 background task\(s\) running\)/.test(b.logs()), 30_000, 100).catch((e) => {
      throw new Error(`${e.message}\n${b.logs().slice(-4000)}`);
    });
    // B counts the worker as its own, and its command is the same process, never restarted.
    expect((await (await fetch(B + "/api/v1/health")).json()).busy.workers).toBeGreaterThan(0);
    expect(alive(sleeper)).toBe(true);
    expect(b.logs()).not.toMatch(/The box restarted \(an update\)/);

    // The command ends: the worker reports, and the chat, now on B, takes the report in a turn of its own.
    process.kill(sleeper, "SIGTERM");
    await waitFor(() => !!chatHeard, 90_000, 200).catch((e) => {
      throw new Error(`${e.message}\nworker got: ${workerResult.slice(0, 800)}\n${b.logs().slice(-4000)}`);
    });
    expect(workerResult).not.toBe("");
    // The running worker's own vault-chat tools answer from B, from its first call on (12-25: every worker lost them at
    // every update, for good; then, at the same address, for the seconds Claude Code took to connect again).
    expect(workerLookups.length).toBeGreaterThan(3);
    expect(workerLookups.filter((x) => !/^Lookup needs a few words/.test(x))).toEqual([]);
    // Its vault-chat tools answer from B (the last server's MCP endpoint went with it).
    await waitFor(() => !!lookupResult, 60_000, 200);
    expect(lookupResult).toMatch(/^Lookup needs a few words/);
    await waitFor(async () => {
      const rows = (await (await fetch(B + "/api/v2/conversations")).json()).rows as any[];
      const row = rows.find((x) => x.id === sent.convId);
      return !!row && !row.running;
    }, 60_000, 200);
  }, 240_000);

  it("a stalled worker wakes its chat once, with one line, and the next server does not say it again; a finished one is never said", async () => {
    const h = tmp();
    const stopped: Running[] = [];
    const sapi = await fakeAnthropic("Done.");
    try {
      const vault = makeVault(join(h, "vault"));
      const secrets = await makeKeyStore(join(h, "secrets"), { "service.claude-code": "sk-ant-oat01-canary-not-real" });
      mkdirSync(join(h, "state"), { recursive: true });
      const pub = await freePort();
      const start = async () => {
        const port = await freePort();
        const s = await startServer({ home: h, vault, secrets, anthropic: sapi.url, extra: { VC_PORT: String(pub), VC_BACKEND_PORT: String(port), VC_WORKER_WATCH_MS: "300" } });
        stopped.push(s);
        return { s, url: `http://127.0.0.1:${port}` };
      };
      const idle = (url: string) => waitFor(async () => (await (await fetch(url + "/api/v1/health")).json()).busy.runs === 0, 60_000, 100);
      const alarms = (s: Running) => s.logs().split("\n").filter((l) => /worker w\w+ of .*waking its chat/.test(l));
      const a = await start();
      const sent = await (await fetch(a.url + "/message", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Hello." }) })).json();
      await waitFor(async () => ((await (await fetch(`${a.url}/api/v2/conversations/${sent.convId}/checkpoint`)).json()).picture?.items ?? []).some((x: any) => x.kind === "assistant"), 60_000, 100);
      await idle(a.url);
      await a.s.stop();

      // What the last server knew of two workers of that session, both quiet for an hour: one stopped to wait on its
      // own background work, which is gone; the other said it finished.
      const find = (dir: string, name: RegExp): string[] => readdirSync(dir, { recursive: true }).map(String).filter((f) => name.test(f)).map((f) => join(dir, f));
      const file = find(join(h, "state"), /(^|\/)handover\.json$/)[0]!;
      const handed = JSON.parse(readFileSync(file, "utf8"));
      expect(handed.sessions).toHaveLength(1);
      const session = find(join(h, "state", "claude", "config", "projects"), /^[^/]+\/[0-9a-f-]{36}\.jsonl$/)[0]!.replace(/\.jsonl$/, "");
      const ago = Date.now() - 3_600_000;
      mkdirSync(join(session, "subagents"), { recursive: true });
      for (const id of ["wstalled", "wfinished"]) {
        const f = join(session, "subagents", `agent-${id}.jsonl`);
        writeFileSync(f, JSON.stringify({ type: "assistant", timestamp: new Date(ago).toISOString(), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "My report." }] } }) + "\n");
        utimesSync(f, ago / 1000, ago / 1000);
      }
      handed.sessions[0].translator.tasks.push(["wstalled", "the stalled one"], ["wfinished", "the finished one"]);
      handed.sessions[0].translator.views.push(["wstalled", { status: "interim", at: ago }], ["wfinished", { status: "completed", at: ago, final: true }]);
      writeFileSync(file, JSON.stringify(handed));

      const lines = async (url: string) => ((await (await fetch(`${url}/api/v2/conversations/${sent.convId}/checkpoint`)).json()).picture.items as any[]).filter((x) => /stopped \d+ min ago before it was done/.test(JSON.stringify(x)));
      const b = await start();
      await waitFor(() => alarms(b.s).length > 0, 60_000, 100).catch((e) => { throw new Error(`${e.message}\n${b.s.logs().slice(-3000)}`); });
      await waitFor(async () => (await lines(b.url)).length > 0, 60_000, 100);
      await new Promise((r) => setTimeout(r, 3000));
      await idle(b.url);
      expect(alarms(b.s)).toHaveLength(1);
      expect(alarms(b.s)[0]).toContain("wstalled");
      const said = await lines(b.url);
      expect(said).toHaveLength(1);
      expect(said[0].text).toMatch(/^Worker "the stalled one" stopped \d+ min ago before it was done$/);
      await b.s.stop();

      const c = await start();
      await waitFor(() => /took over cc-[\w-]+ from the last server/.test(c.s.logs()), 30_000, 100).catch((e) => { throw new Error(`${e.message}\n${c.s.logs().slice(-3000)}`); });
      await new Promise((r) => setTimeout(r, 4000));
      expect(alarms(c.s)).toEqual([]);
      expect(await lines(c.url)).toHaveLength(1);
    } finally {
      for (const s of stopped) await s.stop().catch(() => {});
      await sapi.close().catch(() => {});
      cleanup(h);
    }
  }, 240_000);

  it("a stop passes an idle session on too: the next server to start takes up its background shell, still running", async () => {
    const h = tmp();
    const stopped: Running[] = [];
    const sapi = await fakeAnthropic("Done.");
    try {
      const vault = makeVault(join(h, "vault"));
      const secrets = await makeKeyStore(join(h, "secrets"), { "service.claude-code": "sk-ant-oat01-canary-not-real" });
      mkdirSync(join(h, "state"), { recursive: true });
      const mark = `${MARK}-stop`;
      sapi.script.push({ toolCall: { name: "Bash", args: { command: `sh -c 'sleep 300; :' ${mark}`, run_in_background: true, description: "a background shell" } } });
      sapi.script.push({ text: "Started it." });
      const [pub, pa, pb] = [await freePort(), await freePort(), await freePort()];
      const slot = (port: number) => ({ home: h, vault, secrets, anthropic: sapi.url, extra: { VC_PORT: String(pub), VC_BACKEND_PORT: String(port) } });
      const a = await startServer(slot(pa));
      stopped.push(a);
      const A = `http://127.0.0.1:${pa}`;
      const sent = await (await fetch(A + "/message", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Start the shell." }) })).json();
      expect(sent.ok).toBe(true);
      let shell = 0;
      await waitFor(async () => {
        const hh = await (await fetch(A + "/api/v1/health")).json();
        shell = Number(spawnSync("pgrep", ["-f", `^sh -c sleep 300; : ${mark}$`], { encoding: "utf8" }).stdout.split("\n")[0]) || 0;
        return hh.busy.runs === 0 && hh.busy.workers > 0 && shell > 0;
      }, 60_000, 100).catch((e) => {
        throw new Error(`${e.message}\n${a.logs().slice(-3000)}`);
      });
      expect(await a.stop()).toBe(143);
      expect(a.logs()).toMatch(/1 session\(s\) handed to the next server/);
      expect(alive(shell)).toBe(true);
      const b = await startServer(slot(pb));
      stopped.push(b);
      await waitFor(() => /took over cc-[\w-]+ from the last server \(relay [0-9a-f]+, 1 background task\(s\) running\)/.test(b.logs()), 30_000, 100).catch((e) => {
        throw new Error(`${e.message}\n${b.logs().slice(-3000)}`);
      });
      expect((await (await fetch(`http://127.0.0.1:${pb}/api/v1/health`)).json()).busy.workers).toBeGreaterThan(0);
      expect(alive(shell)).toBe(true);
      expect(b.logs()).not.toMatch(/The box restarted/);
      process.kill(shell, "SIGKILL");
    } finally {
      for (const s of stopped) await s.stop().catch(() => {});
      await sapi.close().catch(() => {});
      cleanup(h);
    }
  }, 180_000);
});
