// Programs on the laptop (server/laptopRun.ts with the app's half, src/laptopRun.ts), end to end but for the shell: a
// stand-in for its four commands (src-tauri/src/laptop_run.rs, tested there and on Windows) starts real programs here.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOnLaptop, type LaptopRunDeps } from "../../src/laptopRun";
import { laptopByVoice, talkOnly } from "../engine/claude/filePolicy";
import { quietSoon } from "../engine/engine";
import { _resetLaptopRuns, forRecord, laptopIo, laptopLog, laptopMcp, laptopRun, laptopRunRoute, laptopRuns, powershell, secretReach, stopLaptopRun, type LaptopDeps } from "../laptopRun";
import { jobsNoun, type JobsCtl } from "../model/jobs";
import { feedOpened, resetPresence } from "../show";
import { signal } from "../convlog/log";
import { cleanup } from "./helpers";
import { makeRig, type Rig } from "./longRig";

let dir = "";
let d: LaptopDeps;
let leave = () => {};
let able = true;
const started: string[] = [];
const signals: Record<string, unknown>[] = [];

/** The shell's commands, here. */
function shell(): LaptopRunDeps["native"] {
  const ps = new Map<string, { p: ChildProcess; out: Buffer[]; err: Buffer[]; code: number | null; done: boolean; why: string | null }>();
  return async (cmd, a: any) => {
    const x = ps.get(a.id);
    if (cmd === "laptop_start") {
      started.push([a.program, ...a.args].join(" "));
      const p = spawn(a.program, a.args, { cwd: a.cwd ?? dir, stdio: "pipe" });
      const r = { p, out: [] as Buffer[], err: [] as Buffer[], code: null as number | null, done: false, why: null as string | null };
      await new Promise<void>((ok, no) => (p.on("spawn", ok), p.on("error", (e) => no(new Error(`${a.program} could not start: ${e.message}`)))));
      p.stdin!.on("error", () => {}); // (written to after it closed: the shell answers an error, nothing more)
      p.stdout!.on("data", (b) => r.out.push(b));
      p.stderr!.on("data", (b) => r.err.push(b));
      p.on("close", (c) => ((r.code = c), (r.done = true)));
      if (a.limitMs) setTimeout(() => r.done || ((r.why = "time"), p.kill("SIGKILL")), a.limitMs).unref();
      ps.set(a.id, r);
      return p.pid as never;
    }
    if (!x) throw new Error("no such program");
    if (cmd === "laptop_poll") {
      for (let i = 0; i < a.waitMs / 5 && !x.out.length && !x.err.length && !x.done; i++) await new Promise((r) => setTimeout(r, 5));
      const running = !x.done;
      const [out, err] = [Buffer.concat(x.out.splice(0)).toString("base64"), Buffer.concat(x.err.splice(0)).toString("base64")];
      return { out, err, running, code: x.code, why: x.why } as never;
    }
    if (cmd === "laptop_write") return void (x.p.stdin!.write(Buffer.from(a.data, "base64")), a.close && x.p.stdin!.end()) as never;
    if (cmd === "laptop_stop") return void ((x.why = "stopped"), x.p.kill("SIGKILL")) as never;
    throw new Error(cmd);
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vc-laptop-"));
  able = true;
  started.length = signals.length = 0;
  leave = feedOpened(dir, "laptop");
  d = {
    stateDir: dir,
    conv: "chat-1",
    emit: (e) => {
      signals.push(e);
      void runOnLaptop(String(e.id), { native: shell(), able: async () => able, post: (b) => laptopRunRoute(String(e.id), JSON.parse(JSON.stringify(b)), 300), pause: (ms) => new Promise((r) => setTimeout(r, ms / 100)) });
    },
  };
});
afterEach(() => {
  leave();
  resetPresence();
  _resetLaptopRuns();
  rmSync(dir, { recursive: true, force: true });
});

describe("a command on the laptop", () => {
  it("comes back with its output, errors and exit code; the feed carries only its id", async () => {
    const r = await laptopRun(d, { program: "sh", args: ["-c", "echo héllo; echo bad >&2; exit 3"] });
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/exit code 3/);
    expect(r.text).toMatch(/output:\nhéllo/);
    expect(r.text).toMatch(/errors:\nbad/);
    expect(Object.keys(signals[0]!).sort()).toEqual(["id", "to", "type"]);
    expect((await laptopRun(d, { program: "sh", args: ["-c", "true"] })).ok).toBe(true);
  });
  it("is stopped at its time, or by its id", async () => {
    expect((await laptopRun(d, { program: "sleep", args: ["30"], timeout: 0.2 })).text).toMatch(/ran past its/);
    const r = await laptopRun(d, { program: "sleep", args: ["30"], wait: 0.1 });
    expect(r.text).toMatch(/still running/);
    const id = /laptop-[0-9a-f]+/.exec(r.text)![0];
    expect(laptopRuns()).toHaveLength(1);
    expect(stopLaptopRun(id).ok).toBe(true);
    expect((await laptopIo(d, { id, wait: 5 })).text).toMatch(/ended: stopped/);
    expect(laptopRuns()).toHaveLength(0);
  });
  it("one that stays is spoken to", async () => {
    const id = /laptop-[0-9a-f]+/.exec((await laptopRun(d, { program: "cat", keep: true, wait: 0.05 })).text)![0];
    expect((await laptopIo(d, { id, send: "one", wait: 5 })).text).toMatch(/output:\none/);
    expect((await laptopIo(d, { id, send: "two", wait: 5 })).text).toMatch(/output:\ntwo/);
    expect((await laptopIo(d, { id, close: true, wait: 5 })).text).toMatch(/exit code 0/);
  });
  it("says why when it did not run: an old app, no such program, a laptop that is away", async () => {
    expect((await laptopRun(d, { program: "no-such-x" })).text).toMatch(/Not run on the laptop: .*could not start/);
    able = false;
    expect((await laptopRun(d, { program: "true" })).text).toMatch(/needs its update/);
    leave();
    resetPresence();
    const n = signals.length;
    expect((await laptopRun(d, { program: "true" })).ok).toBe(false);
    expect(signals).toHaveLength(n);
  });
  it("a run is fetched once, and an unknown one never", async () => {
    let id = "";
    void laptopRun({ ...d, emit: (e) => (id = String(e.id)) }, { program: "true" });
    expect(await laptopRunRoute(id, { op: "take" })).toHaveProperty("spec");
    expect(await laptopRunRoute(id, { op: "take" })).toBeNull();
    expect(await laptopRunRoute("laptop-000000000000000000", { op: "take" })).toBeNull();
  });
});

describe("an MCP server on the laptop", () => {
  const server = `
    const say = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    console.log("a batch file's own words");
    let n = 0, buf = "";
    process.stdin.on("data", (b) => { buf += b; let i; while ((i = buf.indexOf("\\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (m.method === "initialize") say(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "toy", version: "1" } });
      if (m.method === "tools/list") say(m.id, { tools: [{ name: "count", description: "counts", inputSchema: { type: "object" } }] });
      if (m.method === "tools/call") say(m.id, { content: [{ type: "text", text: "n=" + ++n + " " + m.params.arguments.say }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] });
    } });`;
  it("lists its tools, calls one, keeps the same server, gives its pictures, starts again after a stop", async () => {
    writeFileSync(join(dir, "toy.cjs"), server);
    const at = { program: process.execPath, args: [join(dir, "toy.cjs")] };
    const list = await laptopMcp(d, at);
    expect(list.text).toMatch(/toy on the laptop \(laptop-[0-9a-f]+\), 1 tools:\n- count: counts/);
    expect((await laptopMcp(d, { ...at, tool: "count", input: { say: "a" } })).text).toMatch(/n=1 a/);
    const two = await laptopMcp({ ...d, save: () => "/x.png" }, { ...at, tool: "count", input: { say: "ü" }, save: true });
    expect(two.text).toMatch(/n=2 ü[\s\S]*saved: \/x\.png/);
    expect(two.images).toEqual([{ data: "iVBORw0KGgo=", mimeType: "image/png" }]);
    expect(started).toHaveLength(1);
    const id = /laptop-[0-9a-f]+/.exec(list.text)![0];
    stopLaptopRun(id);
    for (let i = 0; i < 200 && laptopRuns().length; i++) await new Promise((r) => setTimeout(r, 10));
    expect((await laptopMcp(d, { ...at, tool: "count", input: { say: "b" } })).text).toMatch(/n=1 b/);
    expect(started).toHaveLength(2);
  });
  it("a program that is no MCP server says so", async () => {
    const r = await laptopMcp(d, { program: "sh", args: ["-c", "echo nope >&2; exit 1"] });
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/did not answer as an MCP server/);
  });
});

describe("a link that freezes while the app looks connected (times a tenth of the real ones)", () => {
  type Link = { state: "up" | "frozen"; dropped: boolean; delay: number };
  let link: Link;
  let slowOut = 0;
  let thaw: (() => void)[] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const pass = async () => {
    await sleep(link.delay);
    if (link.state === "up") return;
    if (link.dropped) await new Promise(() => {});
    await new Promise<void>((r) => thaw.push(r));
  };
  const back = () => ((link.state = "up"), thaw.splice(0).forEach((f) => f()));
  const freeze = (dropped = false) => ((link.state = "frozen"), (link.dropped = dropped));
  const over = (pings: boolean): LaptopDeps => ({
    ...d,
    takeMs: 1_000,
    silentMs: 1_000,
    emit: (e) => {
      const id = String(e.id);
      void runOnLaptop(id, {
        native: shell(),
        able: async () => true,
        beatMs: 500,
        pause: (ms) => sleep(ms / 10),
        post: async (b) => {
          if (!pings && b.op === "alive") return new Promise(() => {}); // (an app from before this)
          await pass();
          if (b.op === "out") await sleep(slowOut);
          const { alive, ...old } = b;
          const r = await laptopRunRoute(id, JSON.parse(JSON.stringify(pings ? b : old)), b.op === "alive" ? 300 : 2_500);
          await pass();
          return r;
        },
      });
    },
  });
  beforeEach(() => ((link = { state: "up", dropped: false, delay: 0 }), (thaw = []), (slowOut = 0)));
  const took = async <T>(p: Promise<T>) => {
    const t = Date.now();
    return [await p, Date.now() - t] as const;
  };
  const toy = `
    const fs = require("node:fs");
    const say = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    let buf = "";
    process.stdin.on("data", (b) => { buf += b; let i; while ((i = buf.indexOf("\\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (m.method === "initialize") say(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "toy", version: "1" } });
      if (m.method === "tools/call") { const a = m.params.arguments; fs.appendFileSync(process.argv[2], a.say + "\\n"); setTimeout(() => say(m.id, { content: [{ type: "text", text: "did " + a.say }] }), a.ms || 0); } } });`;
  const mcp = () => {
    writeFileSync(join(dir, "toy.cjs"), toy);
    return { program: process.execPath, args: [join(dir, "toy.cjs"), join(dir, "did.txt")], tool: "x" };
  };
  const did = () => readFileSync(join(dir, "did.txt"), "utf8").trim().split("\n");

  it("a long quiet command on a live link is never cut: several times the silence limit", async () => {
    const at = mcp();
    const [[r, ms], tool] = await Promise.all([took(laptopRun(over(true), { program: "sh", args: ["-c", "sleep 4; echo done"] })), laptopMcp(over(true), { ...at, input: { say: "long", ms: 4_000 } })]);
    expect(r.text).toMatch(/exit code 0[\s\S]*done/);
    expect(ms).toBeGreaterThan(3_900);
    expect(tool.text).toMatch(/did long/);
  }, 20_000);
  it("nor on a slow link", async () => {
    link.delay = 250; // (2.5 s each way)
    const at = mcp();
    const [r, tool] = await Promise.all([laptopRun(over(true), { program: "sh", args: ["-c", "sleep 3; echo done"] }), laptopMcp(over(true), { ...at, input: { say: "slow", ms: 2_000 } })]);
    expect(r.text).toMatch(/exit code 0[\s\S]*done/);
    expect(tool.text).toMatch(/did slow/);
    expect(did()).toEqual(["slow"]);
  }, 20_000);
  it("an app from before this, which sends no sign of life, keeps the old rule", async () => {
    expect((await laptopRun(over(false), { program: "sh", args: ["-c", "sleep 2.5; echo done"] })).text).toMatch(/exit code 0[\s\S]*done/);
  }, 20_000);
  it("frozen before the command is fetched: said soon, and it does not run when the link is back", async () => {
    freeze();
    const [r, ms] = await took(laptopRun(over(true), { program: "true" }));
    expect(r).toMatchObject({ ok: false, text: expect.stringMatching(/isn't answering\. Nothing was run\. Don't try again at once/) });
    expect(ms).toBeLessThan(3_000);
    back();
    await sleep(300);
    expect(started).toHaveLength(0);
  });
  // `dropped`: what was on its way in the freeze never arrives, so the app must ask anew.
  for (const dropped of [false, true])
    it(`frozen during a command: said soon, that it may have run; the link back, its end is there to read${dropped ? " (requests lost)" : ""}`, async () => {
      const p = took(laptopRun(over(true), { program: "sh", args: ["-c", "sleep 1; echo done"] }));
      await sleep(500);
      freeze(dropped);
      const [r, ms] = await p;
      expect(r.ok).toBe(false);
      expect(r.text).toMatch(/isn't answering\. This was already handed to it, so it may have run/);
      expect(ms).toBeLessThan(4_000);
      back();
      const id = /laptop-[0-9a-f]+/.exec(r.text)![0];
      await sleep(1_000);
      expect((await laptopIo(d, { id, wait: 3 })).text).toMatch(/exit code 0[\s\S]*done/);
      expect(started).toHaveLength(1);
    });
  for (const dropped of [false, true])
    it(`frozen under an MCP server: calls fail soon, none of them runs late, the same server goes on after${dropped ? " (requests lost)" : ""}`, async () => {
      const [x, at] = [over(true), mcp()];
      expect((await laptopMcp(x, { ...at, input: { say: "one" } })).text).toMatch(/did one/);
      freeze(dropped);
      const [a, aMs] = await took(laptopMcp(x, { ...at, input: { say: "two" } }));
      expect(a.text).toMatch(/isn't answering\. This was already handed to it/);
      expect(aMs).toBeLessThan(3_000);
      const [b, bMs] = await took(laptopMcp(x, { ...at, input: { say: "three" } }));
      expect(b.text).toMatch(/isn't answering\. Nothing was run/);
      expect(bMs).toBeLessThan(900);
      back();
      await sleep(1_000);
      const [c, cMs] = await took(laptopMcp(x, { ...at, input: { say: "four" } }));
      expect(c.text).toMatch(/did four/);
      expect(cMs).toBeLessThan(2_000);
      expect(did().filter((l) => l !== "two")).toEqual(["one", "four"]);
      if (dropped) expect(did()).not.toContain("two");
      expect(started).toHaveLength(1);
    }, 20_000);
  it("a long output on its slow way up does not count as silence", async () => {
    slowOut = 2_000;
    expect((await laptopRun(over(true), { program: "echo", args: ["done"] })).text).toMatch(/exit code 0[\s\S]*done/);
  });
  it("a short stall is not noticed", async () => {
    const p = laptopRun(over(true), { program: "sh", args: ["-c", "sleep 1.5; echo done"] });
    await sleep(400);
    freeze();
    await sleep(500);
    back();
    expect((await p).text).toMatch(/exit code 0[\s\S]*done/);
  });
});

describe("its limits", () => {
  it("every command is in the record, without its secrets", async () => {
    await laptopRun(d, { program: "sh", args: ["-c", "echo secret-output", "--token", "abc123xyz"] });
    const raw = readFileSync(join(dir, "logs", "laptop.jsonl"), "utf8");
    expect(raw).toMatch(/echo secret-output/);
    expect(raw).not.toMatch(/abc123xyz/);
    expect(laptopLog(dir, "exit 0")).toHaveLength(1);
    expect(laptopLog(dir, "chat-1")).toHaveLength(2);
    expect(forRecord('login -Password "hunter two" https://u:pw12@x.y')).toBe("login -Password [redacted] https://u:[redacted]@x.y");
  });
  it("sign-ins, keys and browser profiles are not reached for, in a command or a line sent to one", async () => {
    for (const c of ["type C:\\Users\\x\\.ssh\\id_rsa", "cmdkey /list", 'copy "$env:LOCALAPPDATA\\Google\\Chrome\\User Data\\Default\\Login Data" .', "cat ~/.aws/credentials", "gh auth token"]) expect(secretReach(c), c).toBeTruthy();
    for (const c of ["Get-Process | Sort-Object CPU", "dir $env:LOCALAPPDATA\\Roblox", "cmd.exe /c %LOCALAPPDATA%\\Roblox\\mcp.bat", "Get-ChildItem *.keys.txt", "node build.js"]) expect(secretReach(c), c).toBeNull();
    expect((await laptopRun(d, { command: "type ~/.ssh/config" })).text).toMatch(/Not run/);
    const id = /laptop-[0-9a-f]+/.exec((await laptopRun(d, { program: "cat", keep: true, wait: 0.05 })).text)![0];
    expect((await laptopIo(d, { id, send: "cmdkey /list" })).text).toMatch(/Not sent/);
    expect(started).toHaveLength(1);
  });
  it("a side thread, an app's Ctrl+K or an outside client runs nothing; a voice neither, its worker may", async () => {
    const ctl = (turn: boolean) => ({ turn, list: () => "", status: () => "", control: async () => ({ ok: true, text: "" }), watch: () => () => {}, laptop: d }) as JobsCtl;
    for (const a of ["laptopRun", "laptopIo", "laptopMcp"]) expect((await jobsNoun(ctl(false)).actions[a]!.run({ program: "true", id: "x" }, "")).text).toMatch(/needs an owning turn/);
    expect(started).toHaveLength(0);
    expect((await jobsNoun(ctl(true)).actions.laptopRun!.run({ program: "true" }, "")).ok).toBe(true);
    const call = ["mcp__vault_chat__PluginAct", { plugin: "box:jobs", action: "laptopRun" }] as const;
    expect(laptopByVoice(...call, undefined, true)).toMatch(/Not while you are speaking/);
    // No telling is a no.
    for (const unsure of [null, undefined]) expect(laptopByVoice(...call, undefined, unsure)).toMatch(/Not while you are speaking/);
    expect(laptopByVoice(...call, undefined, false)).toBeNull();
    expect(laptopByVoice(...call, "agent-1", true)).toBeNull();
    expect(laptopByVoice("mcp__vault_chat__PluginAct", { plugin: "box:jobs", action: "list" }, undefined, true)).toBeNull();
  });
  it("a PowerShell line keeps its words and its exit code", () => {
    const p = powershell('Write-Output "a b"');
    expect(p.program).toBe("powershell.exe");
    expect(p.args.at(-1)).toContain('Write-Output "a b"');
    expect(p.args.at(-1)).toContain("exit $LASTEXITCODE");
  });
});

describe("in the engine", () => {
  let rig: Rig;
  beforeAll(async () => void (rig = await makeRig({ deps: { broadcast: (e: Record<string, unknown>) => (signal(rig.vault, e), e.type === "laptopRun" && d.emit(e)) } })));
  afterAll(() => (rig?.engine.stop(), cleanup(rig?.root)));

  it("a chat with Speak out loud on is spoken, until it is off", async () => {
    const { startAloud, endAloud } = await import("../speakAloud");
    const { convId, tid } = await rig.start("read this to me");
    expect(rig.backend.h.speaking(tid)).toBe(false);
    const r = await startAloud({ vault: rig.vault, engine: async () => rig.engine, elKey: () => "k", voiceId: () => "v", botUrl: "http://127.0.0.1:1", selfUrl: "", logDir: null } as any, { convId });
    expect(r.status).toBe(200);
    expect(rig.backend.h.speaking(tid)).toBe(true);
    // The voice's own turn is refused; the worker it sent does the work there (both of a tool call's checks: backend.ts).
    expect(rig.backend.h.readAloud(tid)).toBe(true);
    // Between two of its steps it is told when he is about to hear nothing; not while it still has much to say, nor when off.
    expect(quietSoon(0)).toMatch(/^\[He has heard all you wrote, then silence until you write again\. /);
    expect(quietSoon(3.2)).toMatch(/^\[He has about 3 s of your words left to hear, then silence/);
    expect([quietSoon(5), quietSoon(null), rig.backend.h.quietSoon(tid)]).toEqual([null, null, null]);
    for (const action of ["laptopRun", "laptopIo", "laptopMcp"]) {
      const call = ["mcp__vault_chat__PluginAct", { plugin: "box:jobs", action }] as const;
      expect(laptopByVoice(...call, undefined, rig.backend.h.speaking(tid))).toMatch(/Not while you are speaking/);
      expect(laptopByVoice(...call, "agent-1", rig.backend.h.speaking(tid)) ?? talkOnly(...call, "agent-1")).toBeNull();
    }
    endAloud("test");
    expect(rig.backend.h.speaking(tid)).toBe(false);
  });
  it("knows when a chat is spoken, whatever voice it is: a call, a reply being said, a page reading it, or anything that listens to it", async () => {
    const { convId, tid } = await rig.start("hello");
    const speaking = () => rig.backend.h.speaking(tid);
    expect(speaking()).toBe(false);
    const untap = rig.engine.tap(convId, () => {});
    expect(speaking()).toBe(true);
    untap();
    rig.engine.setTalker(convId, { model: "opus", rules: "" });
    expect(speaking()).toBe(true);
    rig.engine.setTalker(convId, null);
    rig.engine.setSpoken(convId, 60_000);
    expect(speaking()).toBe(true);
    rig.engine.setSpoken(convId, 0);
    rig.engine.said(convId, { add: "one" });
    expect(speaking()).toBe(true);
    expect(rig.backend.h.speaking("no-such-thread")).toBeNull();
  });
  it("every module that voices a chat hears it through tap(), which is what the refusal asks", () => {
    const dir = join(import.meta.dirname, "..");
    const voices = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => [f, readFileSync(join(dir, f), "utf8")] as const).filter(([f, t]) => f !== "main.ts" && /from "\.\/voiceProvider"/.test(t) && /\bengine\b[^\n]*\bisRunning\(/.test(t));
    expect(voices.map(([f]) => f)).toContain("voiceBrain.ts");
    for (const [f, t] of voices) expect(t, f).toMatch(/engine\.tap\(/);
  });
  it("a secret in a command or typed into a program is in no file of the box: its logs, its records", async () => {
    const { tid } = await rig.start("run it");
    const lines: string[] = [];
    const was = (["log", "warn", "error"] as const).map((k) => [k, console[k]] as const);
    for (const [k] of was) console[k] = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    try {
      const act = (action: string, args: unknown) => rig.backend.h.toolCall(tid, "PluginAct", { plugin: "box:jobs", action, args });
      const leaveRig = feedOpened(rig.vault, "laptop");
      await act("laptopRun", { program: "sh", args: ["-c", "true", "x", "--password", "canaryARG77"] });
      await act("laptopRun", { program: "no-such-x", args: ["--token=canaryBAD77"] });
      const id = /laptop-[0-9a-f]+/.exec((await act("laptopRun", { program: "cat", keep: true, wait: 0.05 })).text)![0];
      expect((await act("laptopIo", { id, send: "canaryTYPED77", wait: 5 })).text).toMatch(/output:\ncanaryTYPED77/);
      await act("laptopIo", { id, close: true, wait: 5 });
      leaveRig();
    } finally {
      for (const [k, f] of was) console[k] = f;
    }
    expect(started.join("\n")).toMatch(/canaryARG77/);
    const files = readdirSync(rig.root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
    expect(files.some((f) => f.endsWith("laptop.jsonl"))).toBe(true);
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toMatch(/canary/);
    expect(lines.join("\n")).not.toMatch(/canary/);
  });
});
