// Win+Alt's rules (src/dictation/chord.ts), the dictation key where Alt+Space can't be had.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Chord, type ChordKey } from "../../src/dictation/chord.ts";

/** "W+ A+ 600 A- W-": keys down and up, a number waits. */
function run(seq: string, c = new Chord(), can = true): string[] {
  const out: string[] = [];
  let at = 0;
  let alt = false;
  let meta = false;
  for (const t of seq.split(" ")) {
    if (/^\d+$/.test(t)) {
      at += Number(t);
      continue;
    }
    const down = t[1] === "+";
    if (t[0] === "A") alt = down;
    if (t[0] === "W") meta = down;
    const key = t[0] === "A" ? "Alt" : t[0] === "W" ? "Meta" : t[0]!.toLowerCase();
    const e: ChordKey = { type: down ? "down" : "up", key, code: key, alt, meta, other: false, at };
    const r = c.key(e, () => can);
    if (r.act) out.push(r.act);
    at += 10;
  }
  return out;
}

test("held: starts when both are down, ends when either comes up, in every order", () => {
  for (const s of ["W+ A+ 600 A- W-", "W+ A+ 600 W- A-", "A+ W+ 600 W- A-", "A+ W+ 600 A- W-"]) assert.deepEqual(run(s), ["start", "end"], s);
  assert.deepEqual(run("W+ A+ 200 A+ 200 A+ 200 A- W-"), ["start", "end"], "a held key's repeats");
});

test("tapped: stays on until the next tap; typing between does not end it", () => {
  const c = new Chord();
  assert.deepEqual(run("W+ A+ 80 A- W-", c), ["start", "keep"]);
  assert.deepEqual(run("2000 H+ H- I+ I- 500", c), []);
  assert.deepEqual(run("A+ W+ 80 W- A-", c), ["end"]);
  assert.deepEqual(run("500 A+ W+ 80 W- A-", c), ["start", "keep"], "and on again");
});

test("a third key was a Windows shortcut: cancelled, also when only its release arrives", () => {
  assert.deepEqual(run("W+ A+ 100 K+ K- A- W-"), ["start", "cancel"]);
  assert.deepEqual(run("W+ A+ 100 K- A- W-"), ["start", "cancel"], "Windows kept the K down");
  assert.deepEqual(run("W+ A+ 60 A- W- 80 K-"), ["start", "keep", "cancel"], "K let go last");
  assert.deepEqual(run("W+ K+ A+ 100 K- A- W-"), [], "Win+K first");
  assert.deepEqual(run("K+ W+ A+ 100 K- 400 A- W-"), ["start", "end"], "a letter still going up from typing");
  const c = new Chord();
  run("W+ A+ 80 A- W-", c);
  assert.deepEqual(run("3000 W+ A+ 100 K+ K- A- W-", c), [], "a shortcut while tapped on leaves it on");
  assert.equal(c.latched, true);
});

test("a lost release ends a hold, not a tapped-on dictation; elsewhere it is nothing", () => {
  const c = new Chord();
  run("W+ A+ 600", c);
  assert.equal(c.lost(), "end");
  run("W+ A+ 80 A- W-", c);
  assert.equal(c.lost(), null);
  assert.equal(c.latched, true);
  assert.deepEqual(run("W+ A+ 600 A- W-", new Chord(), false), []);
  assert.deepEqual(run("A+ 100 A-"), []);
});
