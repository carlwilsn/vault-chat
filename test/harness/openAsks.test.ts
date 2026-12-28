// The editors' Ctrl+K boxes (src/openAsks.ts): each belongs to its file. It waits while its file is off screen, the
// editor that shows its file again takes it back, and the same file in between never gets another's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenAsks } from "../../src/openAsks.ts";
import type { AskSurface } from "../../src/plugins/ask/surface.ts";

const surface = (log: string[], name: string) => ({ leave: () => void log.push(`leave ${name}`), focus: () => void log.push(`focus ${name}`) }) as unknown as AskSurface;
const ask = {} as never;

test("switching file keeps the box, out of the editor, until its file is back", () => {
  const log: string[] = [];
  const asks = new OpenAsks();
  asks.open("a", ask, surface(log, "a1"));
  const { id } = asks.all()[0]!;
  asks.leave(asks.all()[0]!.surface!);
  asks.sit("b", () => surface(log, "b1"));
  assert.deepEqual(log, ["leave a1"]);
  assert.equal(asks.all().length, 1);
  assert.equal(asks.all()[0]!.surface, undefined);
  asks.sit("a", () => surface(log, "a2"));
  assert.equal(asks.all()[0]!.id, id, "the same box");
  assert.ok(asks.all()[0]!.surface);
  asks.close(id);
  assert.deepEqual(log, ["leave a1", "leave a2", "focus a2"]);
  assert.equal(asks.all().length, 0);
});

test("one box per file: a new Ctrl+K takes the place of its file's box only", () => {
  const log: string[] = [];
  const asks = new OpenAsks();
  asks.open("a", ask, surface(log, "a1"));
  asks.leave(asks.all()[0]!.surface!);
  asks.open("b", ask, surface(log, "b1"));
  asks.open("b", ask, surface(log, "b2"));
  assert.deepEqual(log, ["leave a1", "leave b1"]);
  assert.deepEqual(asks.all().map((a) => a.file), ["a", "b"]);
});

test("the file closed: nothing is kept", () => {
  const asks = new OpenAsks();
  asks.open("a", ask, surface([], "a1"));
  asks.leave(asks.all()[0]!.surface!);
  asks.drop("b");
  assert.equal(asks.all().length, 1);
  asks.drop("a");
  asks.sit("a", () => assert.fail("there is no box to take back"));
  assert.equal(asks.all().length, 0);
});

test("a new editor on the file takes the box; the old one going then leaves it there", () => {
  const log: string[] = [];
  const asks = new OpenAsks();
  const old = surface(log, "a1");
  asks.open("a", ask, old);
  asks.sit("a", () => surface(log, "a2"));
  asks.leave(old);
  assert.deepEqual(log, ["leave a1"]);
  assert.ok(asks.all()[0]!.surface);
});

test("a file he opened from the box has the keyboard once the box goes", () => {
  const log: string[] = [];
  const asks = new OpenAsks();
  asks.sit("b", () => surface(log, "b1"));
  asks.open("a", ask, surface(log, "a1"));
  asks.goTo("b");
  asks.close(asks.all()[0]!.id);
  assert.deepEqual(log, ["leave a1", "focus b1", "leave b1"]);
  asks.open("a", ask, surface(log, "a2"));
  asks.close(asks.all()[0]!.id);
  assert.equal(log.at(-1), "focus a2", "once only");
});
