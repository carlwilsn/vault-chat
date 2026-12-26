// 2026-12-26: on a busy box a browser that took over 15 s to start was ended for it, and the next had only 15 s too:
// recordings and ships failed with "the headless browser did not start" (server/headless.ts startBrowser).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startBrowser } from "../headless";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A stand-in browser: notes its pid, then does `then` with $n the start it is (1, 2) and $p its profile. */
function fake(then: string) {
  const dir = mkdtempSync(join(tmpdir(), "vc-start-")), bin = join(dir, "browser");
  dirs.push(dir);
  writeFileSync(bin, `#!/bin/sh
for a in "$@"; do case $a in --user-data-dir=*) p=\${a#*=};; esac; done
echo $$ >> ${dir}/pids; n=$(wc -l < ${dir}/pids); mkdir -p "$p"
up() { printf '41%s\\n/x' $n > "$p/DevToolsActivePort"; exec sleep 60; }
${then}
`, { mode: 0o755 });
  const pids = () => readFileSync(join(dir, "pids"), "utf8").trim().split("\n").map(Number);
  return { dir, bin, pids, start: (ms: number, second: number) => startBrowser(bin, dir, 100, 100, Date.now() + ms, second) };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (ok: () => boolean) => { for (const end = Date.now() + 10_000; !ok() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20)); return ok(); };

describe.skipIf(process.platform === "win32")("the start of a headless browser", () => {
  it("a slow first one is used when it opens, though a second was started meanwhile; the second is ended", async () => {
    const b = fake(`if [ $n = 1 ]; then while [ ! -e ${"${0%/*}"}/go ]; do sleep 0.05; done; up; else touch ${"${0%/*}"}/go; exec sleep 60; fi`);
    const got = await b.start(30_000, 200);
    expect(got.port).toBe(411);
    expect(got.proc.pid).toBe(b.pids()[0]);
    expect(await until(() => !alive(b.pids()[1]!))).toBe(true);
    expect(alive(b.pids()[0]!)).toBe(true);
    got.proc.kill("SIGKILL");
  });

  it("a first one that never opens: the second is used and the first ended; none opens: said, and none left running", async () => {
    const b = fake("[ $n = 2 ] && up; exec sleep 60");
    const got = await b.start(30_000, 200);
    expect(got.port).toBe(412);
    expect(await until(() => !alive(b.pids()[0]!))).toBe(true);
    got.proc.kill("SIGKILL");
    const none = fake("exec sleep 60");
    await expect(none.start(1_500, 200)).rejects.toThrow("the headless browser did not start");
    expect(none.pids()).toHaveLength(2);
    expect(await until(() => !none.pids().some(alive))).toBe(true);
  });

  it("no room for one (its launcher waited for it): said at once", async () => {
    const b = fake("exit 75");
    await expect(b.start(30_000, 20_000)).rejects.toThrow(/as many test browsers open as it allows/);
    expect(b.pids()).toHaveLength(1);
  });
});
