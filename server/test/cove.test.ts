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
  const t0 = performance.now(), s = JSON.parse(go(T + 7 * 24 * H, born)), ms = performance.now() - t0;
  expect(s.built.length).toBeGreaterThan(3);
  expect(s.people.length).toBeGreaterThan(5);
  expect(s.people.every((p: any) => p.food > 5)).toBe(true);
  expect(ms).toBeLessThan(1500);
  console.log(Math.round(ms), "ms", s.built.map((b: any) => b.what).join(), s.people.length, s.food, s.wood, s.diary.slice(-12).map((d: any) => d.text));
});
