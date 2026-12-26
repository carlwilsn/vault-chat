// Every result of a test file reaches the runner, however slowly the runner reads (register.mjs): the file is run as
// node --test runs it, with --test-force-exit, by a reader that takes a little at a time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const register = fileURLToPath(new URL("./register.mjs", import.meta.url));

function results(file: string, tests: number): Promise<number> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", register, "--test-force-exit", file], {
      env: { ...process.env, NODE_TEST_CONTEXT: "child-v8", REPORT_TESTS: String(tests) },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.once("error", fail);
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("latin1");
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), 8);
    });
    child.once("close", () => done(out.split("test:pass").length - 1));
  });
}

test("a slow reader gets every result of a file that is made to exit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vc-report-"));
  try {
    const file = join(dir, "many.mjs");
    writeFileSync(file, `import { test } from "node:test"; for (let i = 0; i < Number(process.env.REPORT_TESTS); i++) test("t" + i, () => {});\n`);
    const counts = [100, 120, 140, 160];
    assert.deepEqual(await Promise.all(counts.map((n) => results(file, n))), counts);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
