// The dictation keys (src/dictation/hold.ts): Space held, tapped and tapped twice while hold to talk is on, whatever he
// types around it, and releases that never come. The text that comes out is checked as well as the microphone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hold, type HoldAct } from "../../src/dictation/hold.ts";

/** One laptop: "s+ 90 s- h+ h-": keys down and up (s: Space, A: Alt, S: Shift), "s*" a repeat, a number waits (ms),
 *  "blur", "chord": the shell's word of Alt+Space. 5 ms from one key to the next. */
class Desk {
  hold = new Hold();
  text = "";
  acts: string[] = [];
  on = true;
  free = false;
  mic = false;
  place = true;
  now = 5000;
  private alt = false;
  private shift = false;
  private due: number | null = null;

  private run(acts: HoldAct[]): void {
    for (const a of acts) {
      if (a === "space") this.text += " ";
      else this.acts.push(a);
      if (a === "toggle") this.on = !this.on;
      if (a === "start") this.mic = true;
      if (a === "free") this.free = true;
      if (a === "end" || a === "cancel" || (a === "toggle" && !this.on)) this.mic = this.free = false;
    }
    this.due = this.hold.waits === null ? null : this.now + this.hold.waits;
  }
  pass(ms: number): void {
    const to = this.now + ms;
    while (this.due !== null && this.due <= to) {
      this.now = this.due;
      this.run(this.hold.due());
    }
    this.now = to;
  }
  do(seq: string): this {
    for (const t of seq.split(" ")) {
      if (/^\d+$/.test(t)) this.pass(Number(t));
      else if (t === "blur") this.run(this.hold.lost(this.now));
      else if (t === "chord") this.run(this.hold.chord(this.now));
      else {
        const type = t[1] === "-" ? "up" : "down";
        if (t[0] === "A") this.alt = type === "down";
        if (t[0] === "S") this.shift = type === "down";
        const code = t[0] === "s" ? "Space" : t[0] === "A" ? "AltLeft" : t[0] === "S" ? "ShiftLeft" : `Key${t[0]!.toUpperCase()}`;
        const r = this.hold.key({ type, code, alt: this.alt, other: this.shift, repeat: t[1] === "*", at: this.now }, { can: () => this.on && this.place && !this.mic, free: () => this.free });
        if (t[1] !== "*") this.run(r.acts);
        if (type === "down" && !r.ours && (t[0] === "s" || /[a-z]/.test(t[0]!))) this.text += t[0] === "s" ? " " : t[0];
        this.pass(5);
      }
    }
    return this;
  }
}
const desk = (seq: string, set: Partial<Desk> = {}) => Object.assign(new Desk(), set).do(seq);

test("held: it listens until Space comes up, and no space is left behind", () => {
  const d = desk("h+ h- s+ 190");
  assert.equal(d.mic, false);
  d.do("20 s* s* s* 900");
  assert.equal(d.mic, true);
  d.do("s- 600");
  assert.deepEqual([d.acts, d.text, d.mic], [["start", "end"], "h", false]);
});

test("one tap is one space, also a slow one, and alone after a pause; off, or outside a text, Space is Space", () => {
  for (const seq of ["h+ h- 80 s+ 90 s- i+ i-", "h+ h- 80 s+ 300 s- i+ i-", "h+ h- 3000 s+ 90 s- 800 i+ i-", "h+ h- 3000 s+ 90 s- 50 i+ i-"]) {
    const d = desk(seq);
    assert.deepEqual([d.text, d.mic], ["h i", false], seq);
  }
  assert.equal(desk("h+ h- 3000 s+ 90 s- 800").text, "h ", "typed by itself a moment later");
  for (const set of [{ on: false }, { place: false }]) {
    const d = desk("s+ 500 s* s* s- 100 s+ 50 s- 50 s+ 50 s-", set);
    assert.deepEqual([d.text, d.acts], ["     ", []]);
  }
});

test("fast typing: every overlap of Space with its neighbours keeps each character, in order, and never listens", () => {
  for (const over of [0, 20, 60, 120, 180, 190]) {
    const d = desk(`a+ 40 s+ 10 a- ${over} b+ 30 s- 20 b- 30 s+ ${over} c+ s- c- 40 s+ 30 s- d+ d-`);
    assert.deepEqual([d.text, d.acts], ["a b c d", []], `${over}`);
  }
  const late = desk("a+ a- s+ 260 b+ s- b-");
  assert.deepEqual([late.text, late.acts, late.mic], ["a b", ["start", "cancel"], false], "a slow one is taken back");
  // A seeded typist: 400 words, random dwell and overlap.
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
  let seq = "";
  let want = "";
  for (let w = 0; w < 400; w++) {
    const k = "abcdefgh"[rnd(8)]!;
    seq += rnd(2) ? `${k}+ ${rnd(70)} s+ ${rnd(30)} ${k}- ${rnd(150)} ` : `${k}+ ${rnd(70)} ${k}- ${rnd(90)} s+ ${rnd(150)} `;
    seq += rnd(2) ? `x+ ${rnd(30)} s- ${rnd(60)} x- ${rnd(60)} ` : `s- ${rnd(60)} x+ ${rnd(60)} x- ${rnd(60)} `;
    want += `${k} x`;
  }
  const d = desk(seq.trim());
  assert.equal(d.text, want);
  assert.deepEqual(d.acts, []);
});

test("tapped twice: heard from the second press, hands-free until one more tap; no space from any of them", () => {
  const d = desk("h+ h- 1200 s+ 80 s- 120 s+");
  assert.equal(d.mic, true, "from the press");
  d.do("80 s- 9000");
  assert.deepEqual([d.mic, d.free], [true, true]);
  d.do("x+ x- y+ y- 3000");
  assert.deepEqual([d.text, d.mic], ["hxy", true], "other keys type");
  d.do("s+ 80 s- 900");
  assert.deepEqual([d.mic, d.on, d.text, d.acts], [false, true, "hxy", ["start", "free", "end"]]);
  assert.equal(d.do("s+ 400 s-").acts.length, 5, "and held again");
});

test("two spaces while typing are two spaces; two slow taps too", () => {
  for (const seq of ["h+ h- 100 s+ 80 s- 100 s+ 80 s- 100 i+ i-", "h+ h- 800 s+ 80 s- 100 s+ 80 s- 100 i+ i-", "h+ h- 2000 s+ 80 s- 500 s+ 80 s- 900 i+ i-"]) {
    const d = desk(seq);
    assert.deepEqual([d.text, d.acts], ["h  i", []], seq);
  }
  const d = desk("h+ h- 2000 s+ 80 s- 90 s+ 40 i+ s- i-");
  assert.deepEqual([d.text, d.mic], ["h  i", false], "typing on from the second");
});

test("the second tap held: it ends when it is let go, as any hold", () => {
  const d = desk("s+ 80 s- 100 s+ 900 s-");
  assert.deepEqual([d.acts, d.mic, d.text], [["start", "end"], false, ""]);
});

test("Alt+Space, let go in any order, types nothing; again turns all of it off", () => {
  for (const seq of ["A+ 40 s+ 40 s- A-", "A+ 40 s+ 40 A- s* s* s-", "A+ 40 chord 40 s- A-", "A+ 40 chord 40 A- s* s* s-"]) {
    const d = desk(seq, { on: false });
    assert.deepEqual([d.on, d.text, d.mic], [true, "", false], seq);
    d.do("500 s+ 80 s- 100 s+ 80 s- 500");
    assert.equal(d.free, true);
    d.do(seq);
    assert.deepEqual([d.on, d.mic, d.text], [false, false, ""], seq);
  }
  const h = new Hold();
  h.chord(0);
  assert.equal(h.key({ type: "up", code: "AltLeft", alt: false, other: false, repeat: false, at: 50 }, { can: () => true, free: () => false }).ours, true, "Alt is kept from the menu");
  assert.equal(h.key({ type: "up", code: "AltLeft", alt: false, other: false, repeat: false, at: 90 }, { can: () => true, free: () => false }).ours, false, "once");
});

test("a release that never comes ends a hold; hands-free goes on; a tap's space is not lost", () => {
  const d = desk("s+ 900 blur");
  assert.equal(d.mic, false);
  assert.equal(d.do("s* s* 50 s-").text, "", "back in the window with it still down");
  assert.equal(desk("s+ 900 s+ 900").acts.join(), "start,end,start", "pressed again with no release between");
  assert.equal(desk("s+ 50 blur").text, " ");
  assert.equal(desk("s+ 50 s- 50 blur").text, " ");
  const f = desk("s+ 80 s- 100 s+ 80 s- 500 blur 3000");
  assert.deepEqual([f.mic, f.free], [true, true]);
});

test("ended some other way while Space is down (sent, the place gone): its release does nothing, nor do its repeats", () => {
  const d = desk("s+ 900");
  d.hold.ended();
  d.mic = false;
  assert.deepEqual([d.do("s* s* s- 500").text, d.acts], ["", ["start"]]);
});

test("Alt+Space as Windows tells it: Space's repeats after Alt are no press, and the word of it may come after the release", () => {
  for (const seq of ["chord 400 A- 40 s+ 40 s* 40 s- 500", "chord 60 s- 60 A- 500", "s- 10 chord 60 A- 500", "s- 10 A- 10 chord 500"]) {
    const d = desk("5");
    d.on = false;
    d.do(seq);
    assert.deepEqual([d.on, d.text, d.acts.join()], [true, "", "toggle"], seq);
    assert.equal(d.do("s+ 60 s- 500").text, " ", seq + ": the next tap types");
    d.do("s+ 900");
    assert.equal(d.mic, true, seq + ": the next hold is heard");
  }
});
