// The daily backup runs from a timer in the live server, where nothing catches what it throws: a failure there would end
// the server and every chat with it. Whatever goes wrong, the timer lives on, says what failed, and the next hour tries again.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the disk answers from now on: the error for an operation on a path, or nothing. */
const disk = vi.hoisted(() => ({ fault: null as null | ((op: string, path: string) => string | null) }));
vi.mock("node:fs", async (orig) => {
  const m = await orig<Record<string, any>>();
  const out: Record<string, any> = { ...m };
  for (const op of ["openSync", "linkSync", "mkdirSync", "readdirSync", "renameSync", "rmSync", "statSync"]) {
    out[op] = (...a: any[]) => {
      const code = disk.fault?.(op, String(a[0]));
      if (code) throw Object.assign(new Error(`${code}: made up, ${op} '${a[0]}'`), { code });
      return m[op](...a);
    };
  }
  return { ...out, default: out };
});
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { runDailyBackup, startDailyBackup } from "../dailyBackup";

const HOUR = 3600_000;
let home: string, state: string, days: string, src: string, said: string[], stop: () => void;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vc-backup-timer-"));
  [state, src] = [join(home, "state"), join(home, "events")];
  days = join(state, "backups", "daily");
  mkdirSync(src);
  for (const n of ["a.jsonl", "b.jsonl", "c.jsonl"]) writeFileSync(join(src, n), `${n}\n`);
  said = [];
  stop = () => {};
  vi.useFakeTimers({ now: Date.parse("2026-11-21T12:00:00Z") });
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  disk.fault = null;
  rmSync(home, { recursive: true, force: true });
});
const start = (sources = () => [{ label: "v", dir: src }]) => (stop = startDailyBackup(state, sources, (s) => said.push(s), (root, list, now) => ({ done: Promise.resolve(runDailyBackup(root, list, now)), stop() {} })));
/** Everything the timers do in `ms`; an error a timer lets out (it would end the server) comes out here. */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const today = () => readdirSync(join(days, "2026-11-21", "v")).sort();

for (const op of ["mkdirSync", "readdirSync", "openSync", "renameSync"]) {
  it(`a full disk at ${op}: the server lives, it is said, and the next hour makes the backup`, async () => {
    start();
    disk.fault = (o, p) => (o === op && (p.startsWith(state) || p.startsWith(src)) ? "ENOSPC" : null);
    await pass(HOUR + 1);
    expect(said.length, "every try says it").toBeGreaterThanOrEqual(2);
    for (const line of said) expect(line).toContain("ENOSPC");
    expect(existsSync(join(days, "2026-11-21")), "a failed backup never counts as the day's").toBe(false);
    disk.fault = null;
    said = [];
    await pass(HOUR);
    expect(said.join()).toMatch(/3 files, 3 copied/);
    expect(said.join()).not.toMatch(/error/);
    expect(today()).toEqual(["a.jsonl", "b.jsonl", "c.jsonl"]);
  });
}

it("the list of what to back up can't be made: the server lives, it is said, and the next hour makes the backup", async () => {
  let broken = true;
  start(() => {
    if (broken) throw new Error("no vaults folder");
    return [{ label: "v", dir: src }];
  });
  await pass(HOUR + 1);
  expect(said.join()).toContain("no vaults folder");
  broken = false;
  await pass(HOUR);
  expect(today()).toHaveLength(3);
});

it("one file that can't be read: the rest is backed up, and that one is said", async () => {
  start();
  disk.fault = (o, p) => (o === "openSync" && p === join(src, "b.jsonl") ? "EACCES" : null);
  await pass(HOUR);
  expect(today()).toEqual(["a.jsonl", "c.jsonl"]);
  expect(readFileSync(join(days, "2026-11-21", "v", "a.jsonl"), "utf8")).toBe("a.jsonl\n");
  expect(said.join()).toMatch(/EACCES.*b\.jsonl/);
});

it("a file gone before its copy is no failure", async () => {
  start();
  disk.fault = (o, p) => (o === "openSync" && p === join(src, "b.jsonl") ? "ENOENT" : null);
  await pass(HOUR);
  expect(today()).toEqual(["a.jsonl", "c.jsonl"]);
  expect(said.join()).not.toMatch(/error/);
});
