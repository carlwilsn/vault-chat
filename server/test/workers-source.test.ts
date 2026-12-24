import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Workers } from "../apps/workers";
import { madeUp } from "./workersFixture";
let dir = "", f: ReturnType<typeof madeUp>;
const now = Date.parse("2026-12-23T06:00:00Z");
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vc-workers-")); f = madeUp(dir, now); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const look = (at = now) => Object.fromEntries(new Workers({ ...f, now: () => at }).read().workers.map((w) => [w.id, w]));

test("each state comes from what the files say", () => {
  const w = look();
  expect(Object.fromEntries(Object.entries(w).map(([k, v]) => [k, v.state]))).toEqual({ a01: "working", a02: "waiting", a03: "stuck", a04: "checks", a05: "shipped", a06: "done", a07: "cutoff" });
  expect(w.a01!.doing).toBe("Draw the north loop and check the labels");
  expect(w.a03!.says).toContain("19 min");
  expect([w.a01!.place, w.a07!.place]).toEqual(["Ski club", "Cookbook"]);
});
test("a refused ship is not called shipped", () => {
  f.ship("dark", 40, "exit=1\nbranch=agent/dark\n");
  expect(look().a05!.state).toBe("done");
  expect(look().a05!.says).toContain("sent its work back");
});
test("a worker that printed another's request does not get its ship", () => {
  f.put("a08", "Looks at the log", [f.start(20), f.use(15, "t1", "Bash", { description: "Read the log" }), f.back(15, "t1", f.asked("dark")), f.says(10, "Read it.")]);
  f.told("a08", 10, "completed", "Agent \"Looks\" completed");
  f.write();
  expect(look().a08!.state).toBe("done");
});
test("failed and stopped are said as such, and a worker woken after its report is at work again", () => {
  f.told("a02", 1, "failed", "Agent failed"); f.told("a03", 1, "killed", "Agent was stopped");
  f.put("a06", "Tidy the photo names", [f.start(35), f.says(12, "Done."), f.use(0.5, "t9", "Bash", { description: "Go on" })]);
  f.write();
  const w = look();
  expect([w.a02!.state, w.a03!.state, w.a06!.state]).toEqual(["failed", "stopped", "working"]);
});
