// scripts/numbers/ships.py: each landed ship is tied to the ask it answers, and its ask -> ready time is split into
// parts that never overlap. Until 12-25 a ship its chat submitted itself, and any ask that opened a chat, was dropped
// ("no message of Carl's before it"), so the nightly sample froze. Made-up transcripts, the real script.
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";

const SCRIPT = resolve(__dirname, "../../scripts/numbers/numbers.py");
const T0 = 1_797_000_000;
const at = (s: number) => new Date((T0 + s) * 1000).toISOString();

type Line = Record<string, unknown>;
const carl = (heard: number, words: string, o: { sent?: number; front?: string } = {}): Line => ({ type: "user", timestamp: at(heard), sentAtMs: (T0 + (o.sent ?? heard)) * 1000, message: { role: "user", content: `${o.front ? `${o.front}\n\n` : ""}[Carl, on his laptop]\n${words}` } });
const note = (t: number, content: string, kind?: string): Line => ({ type: "user", timestamp: at(t), ...(kind ? { isMeta: true, origin: { kind } } : {}), message: { role: "user", content } });
let ids = 0;
/** A response from `from` to `to`, with the calls it makes (it ends the turn when there are none). */
const reply = (from: number, to: number, ...calls: [id: string, name: string, input: Line][]): Line[] => [
  { type: "api-request", timestamp: at(from) },
  { type: "assistant", timestamp: at(to), message: { id: `m${++ids}`, stop_reason: calls.length ? "tool_use" : "end_turn", content: calls.map(([id, name, input]) => ({ type: "tool_use", id, name, input })) } },
];
const result = (t: number, id: string, text = "ok"): Line => ({ type: "user", timestamp: at(t), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });
const bash = (command: string): Line => ({ command });
const submitted = (t: number, id: string, name: string) => result(t, id, `submitted /q/${name}.req (agent/${name} @ abc)`);

function box() {
  const dir = mkdtempSync(join(tmpdir(), "vc-numbers-ships-"));
  const write = (p: string, body: string, t: number) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
    utimesSync(join(dir, p), T0 + t, T0 + t);
  };
  mkdirSync(join(dir, "ships"));
  mkdirSync(join(dir, "projects"));
  const journal: string[] = [];
  return {
    chat: (vault: string, id: string, lines: Line[], t = 5000) => write(`projects/${vault}/${id}.jsonl`, lines.map((l) => JSON.stringify(l)).join("\n"), t),
    worker: (vault: string, chat: string, id: string, launch: string, lines: Line[]) => {
      write(`projects/${vault}/${chat}/subagents/agent-${id}.jsonl`, lines.map((l) => JSON.stringify(l)).join("\n"), 5000);
      write(`projects/${vault}/${chat}/subagents/agent-${id}.meta.json`, JSON.stringify({ toolUseId: launch }), 5000);
    },
    ship: (name: string, accepted: number, landed: number, o: { branch?: string; sha?: string; live?: string } = {}) => {
      write(`ships/${name}.result`, `exit=0\nbranch=${o.branch ?? `agent/${name}`}\nAccepted ${o.sha ?? "aaaaaaaaaaaa"}.\n`, accepted);
      write(`ships/${name}.landed`, `landed=${at(landed)}\nsha=${o.sha ?? "aaaaaaaaaaaa"}\n${o.live ?? ""}\n`, landed);
    },
    log: (t: number, line: string) => void journal.push(`${T0 + t}.000000 thinkbox ${line}`),
    builds: (lines: Line[]) => write("builds.jsonl", lines.map((l) => JSON.stringify(l)).join("\n"), 5000),
    numbers: (previous?: string) => {
      write("journal", journal.join("\n"), 5000);
      const out = join(dir, "out.json");
      const r = spawnSync("python3", ["-I", SCRIPT, "--no-scoreboard", "--now", String(T0 + 6000), "--ships", join(dir, "ships"), "--projects", join(dir, "projects"), "--repo", join(dir, "none"), "--journal", join(dir, "journal"), "--builds", join(dir, "builds.jsonl"), "--json", out, ...(previous ? ["--previous", previous] : [])], { encoding: "utf8" });
      expect(r.stderr).toBe("");
      return { file: out, ...JSON.parse(readFileSync(out, "utf8")) };
    },
  };
}
const row = (n: any, ship: string) => n.blue.per_ship.find((r: any) => r.ship === ship);
const seconds = (r: any) => Object.fromEntries(Object.entries(r.parts_min as Record<string, number>).filter(([, v]) => v).map(([k, v]) => [k, Math.round(v * 60)]));

it("a chat that ships by itself, its ask opening the chat behind the rules, after its vault moved: tied, and every second is in one part", () => {
  const b = box();
  const lines = [
    carl(60, "make it so", { sent: 0, front: "<rules>\nCarl's standing rules\n</rules>" }),
    ...reply(60, 70, ["a", "Bash", bash("git worktree add -b agent/dot /w/wt-dot main")]),
    result(80, "a"),
    ...reply(80, 100, ["b", "Bash", bash("cd /w/wt-dot && npx vitest run")]),
    result(160, "b"),
    ...reply(160, 170, ["c", "Bash", bash('~/bin/submit "$PWD" dot "A dot"')]),
    submitted(175, "c", "dot"),
    ...reply(175, 180), // it ends its turn while the ship waits
    note(295, "Ship result for dot: exit=1"), // the first gate run failed at 285: ten seconds with nobody on it
    ...reply(295, 305, ["d", "Bash", bash('~/bin/submit "$PWD" dot "A dot"')]),
    submitted(310, "d", "dot"),
    ...reply(311, 315),
    carl(900, "something else"),
  ];
  // The vault moved: an older, shorter copy of the same chat is left in the old vault's folder.
  b.chat("-old-vault", "chat-1", lines.slice(0, 4), 100);
  b.chat("-new-vault", "chat-1", lines);
  // Another chat only names the command, in a brief and in a grep, and is written last.
  b.chat("-new-vault", "chat-2", [carl(200, "look"), ...reply(200, 210, ["x", "Agent", { prompt: 'ship with bin/submit /w/wt-dot dot "A dot"' }], ["y", "Bash", bash("grep -rn bin/submit scripts")])], 5500);
  b.log(185, "systemd[1]: Starting Run simple-ship for queued vault-chat ship requests...");
  b.log(285, "systemd[1]: Finished Run simple-ship for queued vault-chat ship requests.");
  b.log(310, "systemd[1]: Starting Run simple-ship for queued vault-chat ship requests...");
  b.log(401, "systemd[1]: Finished Run simple-ship for queued vault-chat ship requests.");
  b.log(410, "env[1]: [core] built core 1234 (main aaaaaaaaaaaa): the gate lands it on the laptop");
  b.builds([{ host: "laptop", at: at(500), core: { commit: "aaaaaaaaaaaa" } }]);
  b.ship("dot", 400, 520, { live: "live: laptop core runs aaaaaaaaaaaa" });
  const n = b.numbers();
  expect(n.blue.coverage).toEqual({ matched: 1, total: 1, pct: 100 });
  const r = row(n, "dot");
  expect(r).toMatchObject({ ask: T0, ready: T0 + 520, via: "chat", submits: 2, gate_runs: 2 });
  expect(seconds(r)).toEqual({ dispatch: 60, inference: 50, tools: 80, queue: 10, gate: 190, idle: 10, landing: 30, carl: 90 });
  // The old headline: every response in the chat, the ones behind the queue and the gate too.
  expect(r.inference_min).toBe(1);
  expect(n.line).toContain("1/1 landed ships tied to an ask");
});

it("a worker's ships: the first from its launch, a later one from the message that asked for it; a dead worker is idle, a short gap unattributed", () => {
  const b = box();
  b.chat("-v", "chat-1", [
    carl(0, "first thing"),
    ...reply(0, 10, ["launch", "Agent", { prompt: "build it" }]),
    result(10, "launch"),
    ...reply(10, 12),
    carl(1090, "second thing"),
    ...reply(1090, 1095, ["send", "SendMessage", { message: "one more" }]),
    result(1096, "send"),
    ...reply(1096, 1099),
    carl(1130, "a word on something else"),
    ...reply(1130, 1140),
  ]);
  b.worker("-v", "chat-1", "w1", "launch", [
    note(12, "build it"),
    ...reply(30, 40, ["a", "Bash", bash("git worktree add -b agent/one /w/wt-one main")]),
    result(45, "a"),
    ...reply(65, 70, ["b", "Bash", bash("ls /w/wt-one")]),
    result(72, "b"),
    ...reply(1072, 1080, ["c", "Bash", bash('bin/submit /w/wt-one one "One"')]), // silent for 1000 s first
    submitted(1081, "c", "one"),
    note(1100, "One more", "coordinator"),
    ...reply(1100, 1120, ["d", "Bash", bash("git worktree add -b agent/two /w/wt-two main")]),
    result(1150, "d"),
    ...reply(1150, 1160, ["e", "Bash", bash('bin/submit /w/wt-two two "Two"')]),
    submitted(1161, "e", "two"),
    ...reply(1161, 1165),
  ]);
  b.log(1081, "systemd[1]: Starting Run simple-ship for queued vault-chat ship requests...");
  b.log(1301, "systemd[1]: Finished Run simple-ship for queued vault-chat ship requests.");
  b.ship("one", 1200, 1200);
  b.ship("two", 1300, 1300);
  const n = b.numbers();
  const one = row(n, "one"), two = row(n, "two");
  expect(one).toMatchObject({ ask: T0, via: "worker" });
  expect(seconds(one)).toEqual({ inference: 33, dispatch: 20, tools: 8, unattributed: 20, idle: 1000, gate: 119 });
  expect(two).toMatchObject({ ask: T0 + 1090, via: "message to its worker" });
  // One service run shipped both: the second waited for the first until 1200.
  expect(seconds(two)).toMatchObject({ queue: 39, gate: 100 });
  expect(Object.values(seconds(two)).reduce((a, x) => a + x, 0)).toBe(210);
});

it("a ship with no ask says which step failed, and a sample that did not change says since when", () => {
  const b = box();
  b.chat("-v", "chat-9", [
    note(0, "Wake: the nightly check. He wrote:\n[Carl, on his laptop] fix it"),
    ...reply(0, 10, ["a", "Bash", bash('bin/submit /w/wt-woke woke "Woke"')]),
    submitted(11, "a", "woke"),
    carl(300, "hello"),
    ...reply(300, 310, ["b", "Bash", bash('bin/submit /w/wt-said said "Said"')]),
    submitted(311, "b", "said"),
  ]);
  b.ship("woke", 100, 100);
  b.ship("said", 400, 400);
  b.ship("by-hand", 200, 200);
  const first = b.numbers();
  expect(first.blue.coverage).toEqual({ matched: 1, total: 3, pct: 33.3 });
  expect(first.blue.skipped).toEqual([
    { ship: "woke", skip: "chat chat-9 has no message of Carl's before the work began (1 later, 2 messages in all)" },
    { ship: "by-hand", skip: "no transcript ran bin/submit for it" },
  ]);
  expect(first.stale).toBeNull();
  const kept = `${first.file}.kept`;
  writeFileSync(kept, readFileSync(first.file));
  const again = b.numbers(kept);
  expect(again.stale.why).toMatch(/^the same 1 ships since \d{4}-\d\d-\d\d, and 2 landed ships are not tied to an ask$/);
  expect(again.line).toMatch(/^STALE SAMPLE/);
  b.ship("said", 400, 460);
  expect(b.numbers(kept).stale).toBeNull();
});

it("held behind the chat's other workers is not idle, a forked worker without request lines has its inference, and the clock counts once", () => {
  const b = box();
  b.chat("-v", "chat-1", [
    carl(0, "two things"),
    ...reply(0, 10, ["fork", "Agent", { prompt: "the first" }], ["side", "Agent", { prompt: "other" }]),
    result(10, "fork"),
    result(10, "side"),
    ...reply(10, 12), // the chat's turn is over
  ]);
  const chunks = (from: number, to: number, ...calls: Parameters<typeof reply>[2][]) => reply(from, to, ...calls).slice(1);
  b.worker("-v", "chat-1", "w1", "fork", [
    note(12, "the first"),
    ...chunks(12, 40, ["a", "Bash", bash("git worktree add -b agent/one /w/wt-one main")]),
    result(45, "a"),
    ...chunks(45, 60), // done, but nobody ships it
    note(1000, "Ship it", "coordinator"),
    ...chunks(1000, 1010, ["b", "Bash", bash('bin/submit /w/wt-one one "One"')]),
    submitted(1011, "b", "one"),
  ]);
  // The chat's other worker is at something else, and is done at 700.
  b.worker("-v", "chat-1", "w2", "side", [note(12, "other"), ...reply(12, 20, ["x", "Bash", bash("long job")]), result(690, "x"), ...reply(690, 700)]);
  b.log(1011, "systemd[1]: Starting Run simple-ship for queued vault-chat ship requests...");
  b.log(1101, "systemd[1]: Finished Run simple-ship for queued vault-chat ship requests.");
  b.ship("one", 1100, 1100);
  const n = b.numbers();
  expect(seconds(row(n, "one"))).toEqual({ inference: 63, dispatch: 2, tools: 6, held: 640, idle: 300, gate: 89 });
  expect(n.blue.actual.span_min).toBe(18.3);
  expect(n.blue.split.held).toMatchObject({ total_min: 10.7, actual_min: 10.7 });
  // As counted before: the fork's responses had no start, and held was idle.
  expect(n.blue.old_definitions).toEqual({ total_pct: 1.1, idle_and_held_pct: 85.5 });
});
