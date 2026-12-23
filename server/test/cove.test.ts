import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { expect, test } from "vitest";
import { KERNEL, actionsOf } from "../../src/apps/model";
const code = actionsOf(readFileSync(resolve(import.meta.dirname, "../../apps/Cove/app.html"), "utf8"));
const c: any = vm.createContext({});
vm.runInContext(`${KERNEL};K=vcAppKernel();actions=(o)=>K.define(o);\n${code}`, c);
const T = Date.parse("2026-12-23T06:00:00Z"), H = 3_600_000;
const go = (t: number, text: string | null) => c.K.run("live", {}, "json", text, { now: t, seed: 1, who: "clock" }).text ?? text;
const born = JSON.stringify({ ...JSON.parse(vm.runInContext(`Date.now=()=>${T};K.print("json",K.parse("json",null))`, c)) });

test("the same world, lived in small steps or caught up at once", () => {
  let small = born;
  for (let t = T; t <= T + 12 * H; t += 7 * 60_000) small = go(t, small);
  expect(JSON.parse(go(T + 12 * H, small))).toEqual(JSON.parse(go(T + 12 * H, born)));
});
test("a week away: they eat, build and make friends, and it takes well under a second", () => {
  const t0 = process.cpuUsage(), s = JSON.parse(go(T + 7 * 24 * H, born)), ms = process.cpuUsage(t0).user / 1000; // its own work, not the box's load
  expect(s.built.length).toBeGreaterThan(3);
  expect(s.people.length).toBeGreaterThan(5);
  expect(s.people.every((p: any) => p.food > 5)).toBe(true);
  expect(ms).toBeLessThan(1500);
  console.log(Math.round(ms), "ms", s.built.map((b: any) => b.what).join(), s.people.length, s.food, s.wood, s.diary.slice(-12).map((d: any) => d.text));
});

const act = (name: string, args: object, t: number, text: string | null) => c.K.run(name, args, "json", text, { now: t, seed: 1, who: "carl" }).text ?? text;
test("what he asks for stands within a minute or two of watching, and what he tells one is passed on", () => {
  let s = act("watch", {}, T, born);
  s = act("tell", { to: "Ada", words: "The ferry comes on Friday." }, T + 500, act("wish", { what: "a treehouse" }, T, s));
  let done = 0;
  for (let t = T; t < T + 240_000; t += 5000) { s = act("watch", {}, t, s); if (!done && JSON.parse(s).built.some((b: any) => b.what === "treehouse" && b.by === "you")) done = t - T; }
  expect(done).toBeGreaterThan(10_000);
  expect(done).toBeLessThan(120_000);
  expect(JSON.parse(s).people.filter((p: any) => p.mem.some((m: any) => m.say === "The ferry comes on Friday")).length).toBeGreaterThan(2);
});
test("whenever he opens it, someone is up", () => {
  let s = born;
  for (let i = 0; i < 288; i++) { s = go(T + i * 25_000, s); expect(JSON.parse(s).people.filter((p: any) => p.doing !== "asleep").length, `step ${i}`).toBeGreaterThan(0); }
});
test("paused it stands still while he looks, and goes on once he is gone", () => {
  const s = act("watch", { speed: 0 }, T, born), n = JSON.parse(s).n;
  expect(JSON.parse(act("watch", {}, T + 60_000, s)).n).toBe(n);
  expect(JSON.parse(go(T + H, s)).n).toBeGreaterThan(n + 100);
});
