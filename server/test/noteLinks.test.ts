// Notes that stand on each other, code an ask brings, a service with a key: with the box's real Python in its sandbox.
import { afterAll, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NoteRunner } from "../livenote/runner";
import { findBwrap } from "../engine/sandbox-build";

const has = (c: string) => { try { execFileSync(c, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };
const V = mkdtempSync(join(tmpdir(), "vc-links-"));
const runner = new NoteRunner({ here: resolve(__dirname, "../livenote"), stateDir: mkdtempSync(join(tmpdir(), "vc-state-")) });
afterAll(() => runner.closeAll());
const at = (n: string) => join(V, `${n}.md`), put = (n: string, ...codes: string[]) => writeFileSync(at(n), codes.map((c) => `\`\`\`python run\n${c}\n\`\`\`\n`).join("\n"));
const report = async (n: string) => ((await runner.report(V, at(n))) as { blocks: any[] }).blocks;
const go = async (n: string, which: number[] | "all" = "all", above = false) => { await runner.run(V, at(n), null, which, above); return report(n); };

describe.skipIf(!findBwrap() || !has("python3") || !has("uv"))("notes that stand on each other", () => {
  it("a change in one marks what stands on it, through another, and one update puts them right, in order", async () => {
    put("Rent", "share(rent=1400)");
    put("Half", "h = use('Rent').rent / 2\nshare(half=h)\nprint(h)");
    put("Year", "print(use('Half').half * 12)");
    for (const n of ["Rent", "Half", "Year"]) await go(n);
    put("Rent", "share(rent=2000)");
    await go("Rent");
    expect((await runner.network(V, at("Rent"))).usedBy).toEqual([{ note: "Half.md", stale: true }, { note: "Year.md", stale: true }]);
    expect(await runner.update(V, at("Rent"))).toMatchObject({ ran: ["Half.md", "Year.md"], failed: [] });
    expect((await report("Year"))[0].out).toEqual(["12000.0\n"]);
    expect((await runner.network(V, at("Rent"))).usedBy.map((x) => x.stale)).toEqual([false, false]);
  });
  it("one that breaks is named, and what stands on it does not run", async () => {
    put("Rent", "share(rent='a lot')");
    await go("Rent");
    const r = await runner.update(V, at("Rent"));
    expect(r.ran).not.toContain("Year.md");
    expect(JSON.stringify(r.failed)).toContain("Half");
  });
  it("a value arrives as it was sent", async () => {
    put("From", "share(a=2.0, b=12345678901234567891, c=float('nan'), d=[1, 2.0], e='\u00e9\\n')");
    put("To", "s = use('From')\nprint(repr((s.a, s.b, s.c, s.d, s.e)))");
    await go("From");
    expect((await go("To"))[0].out).toEqual(["(2.0, 12345678901234567891, nan, [1, 2.0], '\u00e9\\n')\n"]);
  });
  it("only plain values cross: nothing that runs when it is read", async () => {
    put("Bad", "share(f=lambda: 1)");
    expect((await go("Bad"))[0].state).toBe("failed");
    expect(existsSync(join(V, "Bad.files", "shared.json"))).toBe(false);
  });
  it("code an ask brings runs what it stands on first, and nothing else", async () => {
    put("Ask", "a = 1", "other = open('side.txt', 'a').write('x')", "b = a + 1", "print(b * 10)");
    expect((await go("Ask", [3], true)).map((b) => b.state)).toEqual(["ok", "never run", "ok", "ok"]);
    expect((await report("Ask"))[3].out).toEqual(["20\n"]);
    put("Ask", "a = 5", "other = open('side.txt', 'a').write('x')", "b = a + 1", "print(b * 10)");
    expect((await go("Ask", [3], true))[3].out).toEqual(["60\n"]);
    expect(existsSync(join(V, "side.txt"))).toBe(false);
  });
  it("a file a block read is something it stands on; what it writes itself is not", async () => {
    writeFileSync(join(V, "d.csv"), "1\n2\n");
    put("Reads", "n = sum(map(int, open('d.csv')))\nopen('out.txt', 'w').write(str(n))\nopen('out.txt').read()");
    await go("Reads");
    const uses = async () => (await runner.network(V, at("Reads"))).uses;
    expect(await uses()).toEqual([{ note: "d.csv", stale: false }]);
    writeFileSync(join(V, "d.csv"), "1\n2\n3\n");
    expect(await uses()).toEqual([{ note: "d.csv", stale: true }]);
    await go("Reads");
    expect(await uses()).toEqual([{ note: "d.csv", stale: false }]);
  });
  it("code tried beside a note sees its variables, saves nothing and cannot write", async () => {
    put("Try", "k = 6");
    const r = JSON.stringify(await runner.try(V, at("Try"), ["k = 6"], "print(k * 7)\ntry:\n    open('new.txt', 'w'); print('wrote')\nexcept OSError:\n    print('refused')"));
    expect(r).toContain("42");
    expect(r).toContain("refused");
    expect([existsSync(join(V, "new.txt")), existsSync(join(V, "Try.files"))]).toEqual([false, false]);
  });
  it("a number the results no longer say is remembered, until one says it again", async () => {
    const was = async () => readFileSync(join(V, "Was.files", "results.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).was ?? []);
    put("Was", "print('rate', 8.3333)");
    await go("Was");
    put("Was", "print('rate', 8.9123)");
    await go("Was");
    expect(await was()).toEqual([["8.3333"]]);
    put("Was", "print('rate', 8.3333)");
    await go("Was");
    expect(await was()).toEqual([["8.9123"]]);
  });
  it("a name a note stops sharing is gone for the notes that used it, and they say so", async () => {
    put("Src", "share(rent=1400, people=2)", "share(food=300)");
    put("Dep", "print(use('Src').people)");
    await go("Src"), await go("Dep");
    put("Src", "share(rent=1400)", "share(food=300)");
    await go("Src", [0]);
    expect(Object.keys(JSON.parse(readFileSync(join(V, "Src.files", "shared.json"), "utf8")))).toEqual(["food", "rent"]);
    expect((await runner.network(V, at("Src"))).usedBy).toEqual([{ note: "Dep.md", stale: true }]);
    await go("Dep");
    expect(JSON.stringify(await report("Dep"))).toContain("that note shares food, rent, not people");
  });
  it("a run that fills the disk, or that nobody looks at, is stopped and says why; a quiet long one is not", async () => {
    const r2 = new NoteRunner({ here: resolve(__dirname, "../livenote"), stateDir: mkdtempSync(join(tmpdir(), "vc-state-")), diskBytes: 30e6, awayMs: 2500, guardMs: 200 });
    const run = async (n: string, code: string, look: boolean) => {
      put(n, code);
      await r2.run(V, at(n), null, "all");
      const s = r2.session(V, at(n));
      for (;;) { if (look) await s.wait(s.v, 200); else await new Promise((r) => setTimeout(r, 200)); if (!Object.keys(s.live).length) break; }
      return JSON.stringify(((await r2.report(V, at(n))) as { blocks: any[] }).blocks[0]);
    };
    expect(await run("Fill", "import os, time\nf = open('big.bin', 'wb')\nfor i in range(400):\n    f.write(os.urandom(1_000_000)); f.flush(); os.fsync(f.fileno()); time.sleep(0.02)", true)).toContain("in one run, so it was stopped before it filled the disk");
    expect(await run("Loop", "while True: pass", false)).toContain("nobody looking");
    expect(await run("Slow", "import time\ntime.sleep(4)\nprint('done')", true)).toContain("done");
    r2.closeAll();
  }, 60_000);
});
