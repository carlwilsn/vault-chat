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
  const asks = new NoteAsks({ runner: { try: async (_v: string, _r: string, _c: string[], code: string) => (/boom/.test(code) ? { ok: false, out: ["NameError"] } : { out: "4" }), report: async () => null } as never, vault: dir, model: () => "", env: () => ({}), by: askMail(dir, o) });
  const run = (who: string, args: string[], input = "") => new Promise<string>((ok) => { const p = execFile("node", [cli, dir, who, ...args], (_e, out, err) => ok(out + err)); p.stdin!.end(input); });
  const send = (prompt: string) => asks.start(join(dir, "A.md"), { note: "A.md", prompt, doc: { text: "one\ntwo\n", from: 3, to: 3 } }).id;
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
  const { run, send, end } = setup({ lease: 3000 }), id = send("x"); // (longer than a busy box takes to start the next command)
  assert.equal(idOf(await run("dead", ["wait", "2"])), id);
  assert.equal(idOf(await run("next", ["wait", "15"])), id);
  assert.match(await run("dead", ["insert", id, "1"], "late"), /no longer yours/);
  assert.match(await run("next", ["insert", id, "1"], "in time"), /in the note/);
  assert.match((await end(id)).edit!.newText, /in time/);
});
test("a bad edit is told and can be put right; Python answers; stop and nobody end an ask", async () => {
  const { dir, asks, run, send, end } = setup({ unclaimed: 1500 }), id = send("x");
  await run("a", ["wait", "2"]);
  assert.match(await run("a", ["python", id], "2+2"), /4/);
  assert.match(await run("a", ["replace", id, "40", "50"], "no"), /NOT DONE/);
  assert.match(await run("a", ["replace", id, "1", "1"], "one, yes"), /in the note/);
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
test("trust is the app's: a made-up link or a dropped guess is refused, the record says who opened what, the next ask is told", async () => {
  const { dir, asks, run } = setup(), doc = 'Motel [$127](guess "one room").\n';
  const send = (prompt: string) => asks.start(join(dir, "A.md"), { note: "A.md", prompt, doc: { text: doc, from: 0, to: 0 } }).id, a = send("one");
  await run("a", ["wait", "2"]);
  assert.match(await run("a", ["replace", a, "1", "1"], "Motel $127, food [$40](https://made.up/x)."), /neither opened/);
  await run("a", ["looking", a, "evanston median rent two bedroom"]);
  await run("a", ["found", a, "https://made.up/x", "food is 40"]);
  assert.match(await run("a", ["replace", a, "1", "1"], "Motel $127, food is cheap."), /guesses as if they were known/);
  const b = send("two");
  const told = await run("b", ["wait", "2"]);
  assert.match(told, /in a search result, not opened: https:\/\/made\.up\/x\. It said: food is 40/);
  assert.match(told, /being looked up right now by another ask: evanston median rent/);
  assert.match(await run("b", ["looking", b, "median rent evanston two bedroom apartment"]), /Another ask here is on this/);
  assert.match(await run("a", ["replace", a, "1", "1"], 'Motel [$127](guess), food [$40](https://made.up/x).'), /in the note/);
  await run("b", ["opened", b, "https://made.up/x/", "still 40"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "A.files/sources.json"), "utf8")), { "https://made.up/x": '{"value":"opened"}' });
  await run("b", ["nothing", b]);
  const s = (await asks.poll(b, 1e9, 5000))!;
  assert.deepEqual([s.done, s.none, s.error, s.edit], [true, true, null, null]);
});
test("code that fails does not land; a lookup that answers a guess is asked once to put it in", async () => {
  const { dir, asks, run } = setup(), text = "Trip.\n\n```python run\ncar = 180  # guess: small, whole weekend\n```\n";
  const id = asks.start(join(dir, "B.md"), { note: "B.md", prompt: "car price", doc: { text, from: 0, to: 0 } }).id;
  await run("a", ["wait", "2"]);
  assert.match(await run("a", ["insert", id, "1"], "```python run\nboom\n```"), /its code fails.*NameError/);
  await run("a", ["opened", id, "https://k.com/x", "43 a day"]);
  const price = "A small car is [$43 a day](https://k.com/x), $129 for three.";
  assert.match(await run("a", ["insert", id, "1"], price), /still guesses: car = 180/);
  assert.match(await run("a", ["insert", id, "1"], price), /in the note/);
});
test("a line past the end is the last line; a page opened and left out is asked about once", async () => {
  const { dir, asks, run } = setup(), id = asks.start(join(dir, "C.md"), { note: "C.md", prompt: "x", doc: { text: "one\ntwo\n", from: 8, to: 8 } }).id;
  assert.match(await run("a", ["wait", "2"]), /CARET: line 2/);
  await run("a", ["opened", id, "https://k.com/used", "89"]);
  await run("a", ["opened", id, "https://m.com/other", "55 a day"]);
  const says = "A car is [$89](https://k.com/used).";
  assert.match(await run("a", ["insert", id, "3"], says), /you opened https:\/\/m\.com\/other \(it said: 55 a day\)/);
  await run("a", ["unused", id, "https://m.com/other", "an average over all companies"]);
  assert.match(await run("a", ["insert", id, "3"], says), /in the note/);
});
test("a line the person typed is not taken away by an answer, unless they asked", async () => {
  const { dir, asks, run } = setup(), text = "# Car?\n\nI have a car, she doesn't.\n", ask = (prompt: string, t = text) => asks.start(join(dir, "D.md"), { note: "D.md", prompt, doc: { text: t, from: t.length, to: t.length } }).id;
  let id = ask("pull this together");
  await run("a", ["wait", "2"]);
  assert.match(await run("a", ["replace", id, "3", "3"], "Take the train."), /they typed this themselves.*I have a car, she doesn't/);
  assert.match(await run("a", ["replace", id, "3", "3"], "Take the train."), /they typed this themselves/); // not the second time either
  assert.match(await run("a", ["replace", id, "3", "3"], "Take the train.\n\nI have a car, she doesn't."), /in the note/);
  id = ask("shorter", "# Car?\n\nTake the train.\n\nI have a car, she doesn't.\n");
  await run("a", ["wait", "2"]);
  assert.match(await run("a", ["replace", id, "3", "3"], "Train."), /in the note/); // an answer's own line may go
  id = ask("delete the line about the car");
  await run("a", ["wait", "2"]);
  assert.match(await run("a", ["delete", id, "3", "3"]), /in the note/);
});
test("on a page answers worked on before, a line nobody can place is asked about once", async () => {
  const { dir, asks, run } = setup(), text = "| L | {{days}} days | no figure given |\n", id = asks.start(join(dir, "E.md"), { note: "E.md", prompt: "did you look?", doc: { text, from: 0, to: 0 } }).id;
  await run("a", ["wait", "2"]);
  assert.match(await run("a", ["replace", id, "1", "1"], "| L | 75% |"), /nobody knows who wrote this/);
  assert.match(await run("a", ["replace", id, "1", "1"], "| L | 75% |"), /in the note/);
  const next = asks.start(join(dir, "E.md"), { note: "E.md", prompt: "again", doc: { text: "| L | 75% |\n", from: 0, to: 0 } }).id;
  await run("a", ["wait", "2"]);
  assert.match(await run("a", ["replace", next, "1", "1"], "| L | 80% |"), /in the note/); // an answer's own row, corrected
});
