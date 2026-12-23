// A real ask that never answers ends by itself, says so, and takes nothing late (server/livenote/ask.ts, limitMs).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { NoteAsks } from "../livenote/ask";

test("an ask whose run hangs: a word before its time is up, then a plain end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "asklimit-")), cli = join(dir, "hangs");
  writeFileSync(cli, "#!/bin/sh\nexec sleep 60\n");
  chmodSync(cli, 0o755);
  const asks = new NoteAsks({ runner: { report: async () => null } as never, vault: dir, model: () => "none", env: () => ({ PATH: process.env.PATH }), cli, limitMs: 1500 });
  const t0 = Date.now(), id = asks.start(join(dir, "A.md"), { note: "A.md", prompt: "x", doc: { text: "one\n", from: 0, to: 0 } }).id, said: string[] = [];
  let s = (await asks.poll(id, 0, 3000))!;
  while (!s.done) { said.push(s.say); s = (await asks.poll(id, s.v, 3000))!; }
  assert.ok(Date.now() - t0 < 4000, "it ended");
  assert.match(said.at(-1)!, /thinking\. Slow: it stops at 2 seconds/);
  assert.equal(s.error, "it stopped after 2 seconds without an answer");
  assert.equal(s.edit, null);
}, 20_000);
