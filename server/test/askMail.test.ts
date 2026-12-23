import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { askMail } from "../../preview/askMail";
import { NoteAsks } from "../livenote/ask";

const cli = join(import.meta.dirname, "../../preview/ask-mail.mjs");
const setup = (o = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "askmail-"));
  const asks = new NoteAsks({ runner: { try: async () => ({ out: "4" }), report: async () => null } as never, vault: dir, model: () => "", env: () => ({}), by: askMail(dir, o) });
  const run = (who: string, args: string[], input = "") => new Promise<string>((ok) => { const p = execFile("node", [cli, dir, who, ...args], (_e, out, err) => ok(out + err)); p.stdin!.end(input); });
  const send = (prompt: string) => asks.start("A.md", { note: "A.md", prompt, doc: { text: "one\ntwo\n", from: 3, to: 3 } }).id;
  const end = async (id: string) => { for (;;) { const s = (await asks.poll(id, 1e9, 5000))!; if (s.done) return s; } };
  return { dir, asks, run, send, end };
};
const idOf = (s: string) => /^ID (\S+)/m.exec(s)?.[1] ?? "";

test("four answerers at once: every ask is taken once and its own answer comes back", async () => {
  const { run, send, end } = setup(), ids = Array.from({ length: 12 }, (_, i) => send(`ask number ${i}`)), took: string[] = [];
  await Promise.all(["a", "b", "c", "d"].map(async (w) => {
    for (;;) {
      const s = await run(w, ["wait", "1"]), id = idOf(s);
      if (!id) return;
      took.push(id);
      assert.match(await run(w, ["insert", id, "1"], `re: ${/THE ASK: (.*)/.exec(s)![1]}`), /in the note/);
    }
  }));
  assert.deepEqual([...took].sort(), [...ids].sort());
  for (const [i, id] of ids.entries()) assert.match((await end(id)).edit!.newText, new RegExp(`re: ask number ${i}\\b`));
});
test("a silent answerer loses the ask, the next one gets it, the late answer is refused", async () => {
  const { run, send, end } = setup({ lease: 700 }), id = send("x");
  assert.equal(idOf(await run("dead", ["wait", "2"])), id);
  assert.equal(idOf(await run("next", ["wait", "5"])), id);
  assert.match(await run("dead", ["insert", id, "1"], "late"), /no longer yours/);
  await run("next", ["insert", id, "1"], "in time");
  assert.match((await end(id)).edit!.newText, /in time/);
});
test("a bad edit is told and can be put right; Python answers; stop and nobody end an ask", async () => {
  const { dir, asks, run, send, end } = setup({ unclaimed: 1500 }), id = send("x");
  await run("a", ["wait", "2"]);
  assert.match(await run("a", ["python", id], "2+2"), /4/);
  assert.match(await run("a", ["replace", id, "40", "50"], "no"), /NOT DONE/);
  assert.match(await run("a", ["replace", id, "1", "1"], "yes"), /in the note/);
  assert.equal((await end(id)).error, null);
  const s = send("stop me");
  await run("a", ["wait", "2"]);
  asks.stop(s);
  assert.equal((await end(s)).error, "stopped");
  assert.match(await run("a", ["insert", s, "1"], "late"), /no longer yours/);
  assert.match((await end(send("alone"))).error!, /nobody/);
  writeFileSync(join(dir, "closed"), "");
  assert.match(await run("a", ["wait", "2"]), /CLOSED/);
  assert.match(readFileSync(join(dir, "events.jsonl"), "utf8"), /"ev":"claimed"/);
});
