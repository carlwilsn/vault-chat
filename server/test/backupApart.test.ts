// The daily backup beside a working server (server/dailyBackup.ts): made in its own process while the logs grow, whole at
// one moment of each file, never a cut-short one taken for a day, and put back it opens as the log it was.
import { afterAll, beforeAll, expect, it } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { backupApart, restoreBackup } from "../dailyBackup";
import { _resetConvLogs, convLog } from "../convlog/log";

const home = mkdtempSync(join(tmpdir(), "vc-backup-apart-"));
const D = Date.parse("2026-11-21T12:00:00Z");
let cmd: string[];
beforeAll(async () => {
  const out = join(home, "b.mjs");
  await build({ stdin: { contents: `import { dailyBackupMain } from "./server/dailyBackup.ts"; process.exitCode = dailyBackupMain(process.argv[2]);`, resolveDir: resolve(__dirname, "../.."), loader: "ts" }, outfile: out, bundle: true, platform: "node", format: "esm", logLevel: "error" });
  cmd = [process.execPath, out];
});
afterAll(() => (_resetConvLogs(), rmSync(home, { recursive: true, force: true })));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("while everything changes under it: logs whole to a line, other files one version, nothing pointing past what is there; the server goes on", async () => {
  const src = join(home, "live");
  mkdirSync(src);
  const line = (n: number) => `${JSON.stringify({ n, pad: "x".repeat(2000) })}\n`;
  let n = 0;
  while (n < 12_000) appendFileSync(join(src, "c.jsonl"), Array.from({ length: 1000 }, () => line(++n)).join(""));
  const whole = (f: string, t: string) => (writeFileSync(join(src, `${f}.tmp`), t), renameSync(join(src, `${f}.tmp`), join(src, f)));
  const mark = () => (writeFileSync(join(src, "c.ckpt.json.tmp"), JSON.stringify({ n, all: "y".repeat(200_000), again: n })), renameSync(join(src, "c.ckpt.json.tmp"), join(src, "c.ckpt.json")));
  mark();
  writeFileSync(join(src, "_seq"), String(n));
  let silent = 0;
  let last = performance.now();
  // Half a line, then its rest, so a copy can meet a torn one; the checkpoint and the seq follow.
  const busy = setInterval(() => {
    const now = performance.now();
    silent = Math.max(silent, now - last);
    last = now;
    const l = line(n + 1);
    appendFileSync(join(src, "c.jsonl"), l.slice(0, 900));
    setImmediate(() => (appendFileSync(join(src, "c.jsonl"), l.slice(900)), n++, whole("_seq", String(n)), mark()));
  }, 3);
  const before = n;
  const r = await backupApart(join(home, "days"), [{ label: "v", dir: src }], D, cmd).done;
  clearInterval(busy);
  expect(r).toMatchObject({ files: 3, copied: 3 });
  expect(r.error).toBeUndefined();
  expect(n, "it changed meanwhile").toBeGreaterThan(before);
  const at = join(home, "days", "2026-11-21", "v");
  const got = readFileSync(join(at, "c.jsonl"), "utf8");
  expect(got.endsWith("\n")).toBe(true);
  const ns = got.trimEnd().split("\n").map((l) => JSON.parse(l).n);
  expect(ns).toEqual(ns.map((_, i) => i + 1));
  const ck = JSON.parse(readFileSync(join(at, "c.ckpt.json"), "utf8"));
  expect(ck.again).toBe(ck.n);
  expect(ck.n).toBeLessThanOrEqual(ns.length);
  expect(Number(readFileSync(join(at, "_seq"), "utf8"))).toBeGreaterThanOrEqual(ns.length);
  expect(silent, "the longest this process was held").toBeLessThan(1000);
}, 60_000);

it("killed part way: no day, the last good one untouched, and the next try makes it", async () => {
  const src = join(home, "big");
  const days = join(home, "days2");
  mkdirSync(src);
  writeFileSync(join(src, "a.json"), "1");
  expect((await backupApart(days, [{ label: "v", dir: src }], D, cmd).done).copied).toBe(1);
  for (let i = 0; i < 40; i++) writeFileSync(join(src, `${i}.jsonl`), `${"z".repeat(4 << 20)}\n`);
  const run = backupApart(days, [{ label: "v", dir: src }], D + 86_400_000, cmd);
  const part = join(days, ".2026-11-22.partial", "v");
  while (!existsSync(part) || readdirSync(part).length < 4) await sleep(5);
  run.stop();
  expect((await run.done).error).toMatch(/cut short/);
  expect(existsSync(join(days, "2026-11-22"))).toBe(false);
  expect(readFileSync(join(days, "2026-11-21", "v", "a.json"), "utf8")).toBe("1");
  expect(await backupApart(days, [{ label: "v", dir: src }], D + 86_400_000, cmd).done).toMatchObject({ copied: 40, linked: 1 });
  expect(readdirSync(days).sort()).toEqual(["2026-11-21", "2026-11-22"]);
}, 60_000);

it("put back, a vault's log opens as it was, checkpoint and all; never into a folder with something in it", async () => {
  const vault = join(home, "v");
  mkdirSync(join(vault, ".vault-chat"), { recursive: true });
  _resetConvLogs();
  const log = convLog(vault);
  for (let i = 0; i < 900; i++) log.emit("c1", { type: "meta", patch: { title: `t${i}` } });
  const want = JSON.stringify(log.picture("c1"));
  expect(existsSync(join(log.dir, "c1.ckpt.json"))).toBe(true);
  await backupApart(join(home, "days3"), [{ label: "v", dir: log.dir }], D, cmd).done;
  const back = join(home, "back");
  mkdirSync(join(back, ".vault-chat"), { recursive: true });
  expect(restoreBackup(join(home, "days3", "2026-11-21", "v"), join(back, ".vault-chat", "events")).checkpoints).toBe(1);
  _resetConvLogs();
  const again = convLog(back);
  expect(JSON.stringify(again.picture("c1"))).toBe(want);
  expect(again.latest()).toBe(log.latest());
  expect(() => restoreBackup(join(home, "days3", "2026-11-21", "v"), join(back, ".vault-chat", "events"))).toThrow(/not empty/);
});
