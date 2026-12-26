// A save cut short (the server killed, the disk full) leaves the old file or the new one, never a piece of one: most
// readers take a file they can't parse for an empty one, and the next save then makes the loss final. So the file is
// looked at before, halfway through and after everything a save does to the disk, which is every moment it could be
// killed at; then the same save meets a full disk. The shared helper first (server/atomic.ts), then the stores.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";

const disk = vi.hoisted(() => ({ look: null as null | (() => void), full: false }));
vi.mock("node:fs", async (orig) => {
  const m = await orig<Record<string, any>>();
  const out: Record<string, any> = { ...m };
  const look = () => disk.look?.();
  // Text or bytes: half, a look, the rest. On a full disk the half is all there is.
  for (const op of ["writeFileSync", "appendFileSync", "writeSync"]) {
    out[op] = (to: any, data: any, ...rest: any[]) => {
      if (!disk.look || (op === "writeSync" && rest.length)) return m[op](to, data, ...rest);
      const all = Buffer.from(data), half = all.subarray(0, all.length >> 1);
      look();
      m[op](to, half, ...rest);
      look();
      if (disk.full) throw Object.assign(new Error("ENOSPC: made up"), { code: "ENOSPC" });
      m.appendFileSync(to, all.subarray(half.length));
      look();
      return op === "writeSync" ? all.length : undefined;
    };
  }
  out.copyFileSync = (from: string, to: string, ...rest: any[]) => (disk.look ? out.writeFileSync(to, m.readFileSync(from)) : m.copyFileSync(from, to, ...rest));
  for (const op of ["openSync", "renameSync", "rmSync", "unlinkSync", "truncateSync", "ftruncateSync"]) {
    out[op] = (...a: any[]) => { look(); try { return m[op](...a); } finally { look(); } };
  }
  return { ...out, default: out };
});
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { writeAtomic } from "../atomic";
import { writeFile } from "../context/files";
import { Programs } from "../apps/process";
import { pushSubsAdd } from "../commands/phone";
import { ConvLog } from "../convlog/log";
import { queueAct } from "../deviceQueue";
import { ClaudeCodeBackend } from "../engine/claude/backend";
import { writeJobs } from "../engine/jobs";
import { addWake } from "../engine/wakes";
import { startKeepGoing } from "../keepGoing";
import { newNotesForAgent } from "../noteWake";
import { globalNotes, writeGlobalNotes } from "../notesStorage";
import { promote } from "../owner";
import { keepPlanUsageIn, notePlanLimit } from "../planUsage";
import { registerFolder } from "../projectFolders";

const root = mkdtempSync(join(tmpdir(), "vc-atomic-"));
process.env.VC_STATE_DIR = join(root, "state");
process.env.VC_PUSH_SUBS = join(root, "subs.json");
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0, dir: string;
beforeEach(() => mkdirSync((dir = join(root, String(++n))), { recursive: true }));

const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : null);

type Save = (i: number) => unknown;
/** `save(i)` writes its store at `file`, different for each i. */
async function neverPartial(file: string, save: Save): Promise<void> {
  await save(1);
  const old = read(file);
  expect(old, "the store is where the test looks").toBeTruthy();
  const seen: (string | null)[] = [];
  const during = async (full: boolean, fn: () => unknown) => {
    Object.assign(disk, { look: () => void seen.push(read(file)), full });
    try { await fn(); } finally { Object.assign(disk, { look: null, full: false }); }
  };
  await during(true, async () => save(2)).catch(() => {}); // said to whoever saved
  expect(seen.length, "the save went through the watched disk").toBeGreaterThan(1);
  for (const s of [...seen, read(file)]) expect(s, "a full disk leaves the old file").toBe(old);
  // What the cut save left lying around does not stop the next one.
  seen.length = 0;
  await during(false, () => save(3));
  const now = read(file);
  expect(now).toBeTruthy();
  expect(now).not.toBe(old);
  for (const s of seen) expect([old, now], "killed at this moment, the file is neither the old one nor the new one").toContain(s);
}

describe("writeAtomic", () => {
  it("leaves the old file or the new one", () => neverPartial(join(dir, "f"), (i) => writeAtomic(join(dir, "f"), `${i} é `.repeat(50))));
  it("the same with a temporary name of the caller's", () => neverPartial(join(dir, "f"), (i) => writeAtomic(join(dir, "f"), `${i} `.repeat(50), join(dir, "mine"))));
  it("a first save cut short leaves no file", () => {
    const seen: (string | null)[] = [], f = join(dir, "f");
    Object.assign(disk, { look: () => void seen.push(read(f)), full: true });
    try { expect(() => writeAtomic(f, "whole")).toThrow(/ENOSPC/); } finally { Object.assign(disk, { look: null, full: false }); }
    expect(new Set([...seen, read(f)])).toEqual(new Set([null]));
  });
});

/** Each store by its own save: where its file is, and a change to it. */
const stores: Record<string, (d: string) => [file: string, save: Save]> = {
  "a project's memory and notes (context/files)": (d) => [join(d, "m.md"), (i) => writeFile(join(d, "m.md"), `# ${i}\n`.repeat(9))],
  "the wakes": (d) => [join(d, ".vault-chat", "local", "wakes.json"), (i) => void addWake(d, { conv: "c", at: i, reason: `r${i}` })],
  "the background jobs": (d) => [join(d, "jobs.json"), (i) => writeJobs({ logDir: d } as never, [{ id: `j${i}`, state: "running", startedAt: i } as never])],
  "the actions kept for the laptop": (d) => [join(d, "device-queue.json"), (i) => void queueAct(d, { device: "laptop", vault: d, conv: null, plugin: "p", action: `a${i}`, args: {} } as never)],
  "the plan usage": (d) => (keepPlanUsageIn(join(d, "u.json")), [join(d, "u.json"), (i) => notePlanLimit({ rateLimitType: `window${i}` })]),
  "the projects' folders": (d) => [join(d, ".vault-chat", "local", "project-folders.json"), (i) => {
    mkdirSync(join(d, `work${i}`), { recursive: true });
    expect(registerFolder(d, "p", join(d, `work${i}`))).toHaveProperty("abs");
  }],
  "the server that serves now": (d) => [join(d, "active-backend"), (i) => promote(d, 40_000 + i)],
  "Carl's notes": (d) => {
    const f = join(d, ".vault-chat", "notes.jsonl");
    mkdirSync(join(d, ".vault-chat"));
    writeFileSync(f, ["a", "b"].map((id) => JSON.stringify({ id, status: "open", title: id, user_draft: id, turns: [], anchors: [], timestamp: "2026-01-01" }) + "\n").join(""));
    return [f, (i) => writeGlobalNotes(d, [{ ...globalNotes(d)[0]!, title: `t${i}`, last_updated: `2026-01-0${i + 1}` }])];
  },
  "a chat's checkpoint": (d) => {
    const log = new ConvLog(d, null, join(d, "events"));
    return [join(d, "events", "c1.ckpt.json"), (i) => void log.emit("c1", { type: "meta", patch: { title: `t${i}`, running: null } } as never)];
  },
  "which session each chat goes on in": (d) => {
    const b = new ClaudeCodeBackend({
      install: { cli: join(d, "claude"), source: "path", argv: [join(d, "claude")] }, vault: d, feedSessionsDir: join(d, "feed"), env: () => ({}), log: () => {},
      paths: { root: d, configDir: join(d, "config"), binDir: join(d, "bin"), threadsFile: join(d, "threads.json"), sessionsDir: join(d, "sessions"), instrDir: join(d, "instr") },
    } as never);
    return [join(d, "threads.json"), (i) => b.startThread({ cwd: d, model: `m${i}`, instructions: "", tools: [], subagents: false })];
  },
  "the phones that get alerts": () => [join(root, "subs.json"), (i) => pushSubsAdd({ endpoint: `https://push.invalid/${i}` })],
  "the notes the agent has seen": (d) => [join(d, ".vault-chat", "local", "notes-to-agent.json"), (i) => void newNotesForAgent(d, [{ id: `n${i}`, status: "open", title: "agent: hello" }])],
  "the ship results already told": (d) => {
    const results = join(d, "ship-results");
    mkdirSync(results);
    for (const i of [1, 2, 3]) writeFileSync(join(results, `${i}.later`), "");
    const k = startKeepGoing({ stateDir: d, workDir: d, deliver: async () => {} })!;
    return [join(d, "keep-going.json"), (i) => (renameSync(join(results, `${i}.later`), join(results, `${i}.result`)), k.tick())];
  },
  "the version picked for each app": (d) => {
    writeFileSync(join(d, "versions.json"), JSON.stringify({ a1: "v", a2: "v", a3: "v", kept: "v" }));
    const apps = new Programs({ stateDir: d, changed: () => {} });
    return [join(d, "versions.json"), (i) => apps.forget(`a${i}`)];
  },
};
describe("the stores", () => {
  for (const [name, make] of Object.entries(stores)) it(name, () => neverPartial(...make(dir)));
});
