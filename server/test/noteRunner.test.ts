// The runner of notes (server/livenote/runner.ts) with the box's real Python in its real sandbox. No package is
// installed here (the ship box may be offline): the standard library is enough for every rule but uv's.
import { afterAll, describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { publicAddress, NoteRunner } from "../livenote/runner";
import { pythonRoute } from "../livenote/routes";
import { findBwrap } from "../engine/sandbox-build";

const has = (c: string) => { try { execFileSync(c, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };
const can = !!findBwrap() && has("python3") && has("uv");
const V = mkdtempSync(join(tmpdir(), "vc-run-")), N = join(V, "T.md"), F = join(V, "T.files");
mkdirSync(join(V, ".git"));
writeFileSync(join(V, ".git", "config"), "secret");
writeFileSync(join(V, "d.txt"), "hello");
const W = mkdtempSync(join(tmpdir(), "vc-other-")); // another vault of this box
const wrote: string[] = [];
const runner = new NoteRunner({ here: resolve(__dirname, "../livenote"), stateDir: mkdtempSync(join(tmpdir(), "vc-state-")), wrote: (_v, p) => wrote.push(...p), vaults: () => [V, W] });
afterAll(() => runner.closeAll());
const note = (...codes: string[]) => writeFileSync(N, codes.map((c) => `words\n\n\`\`\`python run\n${c}\n\`\`\`\n`).join("\n"));
const go = async (which: number[] | "all" = "all") => { await runner.run(V, N, null, which); return ((await runner.report(V, N)) as { blocks: any[] }).blocks; };

describe.skipIf(!can)("a note's code", () => {
  it("runs in the folder the note is in, saves results beside the note, says what is out of date", async () => {
    note("a = open('d.txt').read()\nprint(a)", "print(a * 2)", "print('alone')");
    expect((await go()).map((b) => [b.state, b.out])).toEqual([["ok", ["hello\n"]], ["ok", ["hellohello\n"]], ["ok", ["alone\n"]]]);
    expect(readFileSync(join(F, "results.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
    expect(wrote).toContain("T.files/results.jsonl");
    note("a = 'bye'\nprint(a)", "print(a * 2)", "print('alone')");
    expect(((await runner.report(V, N)) as any).blocks.map((b: any) => b.state)).toEqual(["out of date", "out of date", "ok"]);
    expect((await go([0])).map((b) => b.state), "nothing below runs by itself").toEqual(["ok", "out of date", "ok"]);
  });
  it("an error names its line and stops the rest", async () => {
    note("x = 1\nprint(1 / 0)", "print('after')");
    const b = await go();
    expect(b[0].out.at(-1)).toMatchObject({ error: "ZeroDivisionError: division by zero", lines: [{ line: 2 }] });
    expect(b[1].state).not.toBe("ok");
  });
  it("sees the vault but not its git, the home or the box's own network", async () => {
    note("import os, socket\nprint(os.path.exists('.git/config'), os.path.exists(os.path.expanduser('~/.ssh')), [d for d in ('/home', '/root') if os.path.exists(d) and os.listdir(d)])\ntry:\n    socket.create_connection(('127.0.0.1', 22), 1); print('in')\nexcept OSError:\n    print('no way in')");
    const text = (await go())[0].out[0] as string;
    expect(text).toMatch(/^False False/);
    expect(text).toContain("no way in");
  });
  it("stop interrupts and keeps the variables; restart forgets them; a crash is said", async () => {
    note("k = 7", "import time\ntime.sleep(60)", "print(k)");
    await go([0]);
    const t = Date.now();
    setTimeout(() => runner.session(V, N).interrupt(), 500);
    await go([1]);
    expect(Date.now() - t).toBeLessThan(5000);
    expect((await go([2]))[2].out).toEqual(["7\n"]);
    runner.session(V, N).stop();
    expect((await go([2]))[2].out[0].error).toMatch(/NameError/);
    note("import os\nos._exit(3)", "print('up again')");
    expect((await go([0]))[0].state).toBe("failed");
    expect((await go([1]))[1].out).toEqual(["up again\n"]);
  });
  it("a flood of output is cut", async () => {
    note("for i in range(300000): print('spam', i)");
    await go();
    expect(readFileSync(join(F, "results.jsonl"), "utf8").length).toBeLessThan(260_000);
  });
  it("a note moved, copied or renamed by anything finds its results again; its Python goes on under a new name", async () => {
    const note1 = join(V, "M.md"), words = "```python run\nm = 41\nprint('kept')\n```\n\n```python run\nprint(m + 1)\n```\n";
    writeFileSync(note1, words);
    await runner.run(V, note1, null, [0]);
    await runner.report(V, note1);
    mkdirSync(join(V, "sub"));
    const codes = ["m = 41\nprint('kept')", "print(m + 1)"];
    // renamed: the same process, its variables with it
    renameSync(note1, join(V, "M2.md"));
    expect(await runner.find(V, join(V, "M2.md"), codes)).toBe(true);
    expect(existsSync(join(V, "M.files"))).toBe(false);
    await runner.run(V, join(V, "M2.md"), null, [1]);
    expect(((await runner.report(V, join(V, "M2.md"))) as any).blocks[1].out).toEqual(["42\n"]);
    // moved to a folder
    renameSync(join(V, "M2.md"), join(V, "sub", "M2.md"));
    expect(await runner.find(V, join(V, "sub", "M2.md"), codes)).toBe(true);
    expect(existsSync(join(V, "sub", "M2.files", "results.jsonl"))).toBe(true);
    // copied: both have them
    cpSync(join(V, "sub", "M2.md"), join(V, "Copy.md"));
    expect(await runner.find(V, join(V, "Copy.md"), codes)).toBe(true);
    expect(existsSync(join(V, "sub", "M2.files", "results.jsonl"))).toBe(true);
    // moved to another vault: the results are brought there, the first vault keeps its own
    renameSync(join(V, "Copy.md"), join(W, "Copy.md"));
    expect(await runner.find(W, join(W, "Copy.md"), codes)).toBe(true);
    expect(existsSync(join(W, "Copy.files", "results.jsonl"))).toBe(true);
    // a note whose code nobody ran takes nothing
    writeFileSync(join(V, "New.md"), "```python run\nother()\n```\n");
    expect(await runner.find(V, join(V, "New.md"), ["other()"])).toBe(false);
  });
  it("the routes take only a note inside the vault", async () => {
    const r = (n: string) => pythonRoute(runner, V, "POST", new URL("http://x/api/v1/python/run"), async () => ({ note: n, which: [] }));
    expect((await r("../x.md"))!.status).toBe(404);
    expect((await r("d.txt"))!.status).toBe(404);
    expect(await pythonRoute(runner, V, "GET", new URL("http://x/other"), async () => ({}))).toBeNull();
  });
});

it("the way out reaches public addresses only", () => {
  expect(["127.0.0.1", "10.1.1.1", "192.168.1.1", "172.20.0.1", "100.100.1.1", "169.254.169.254", "0.0.0.0", "::1", "224.0.0.1"].filter(publicAddress)).toEqual([]);
  expect(["1.1.1.1", "93.184.215.14", "100.63.0.1"].every(publicAddress)).toBe(true);
});
