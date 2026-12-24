import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { AppHost } from "../apps/host";
import { appsNoun } from "../model/apps";
// A small app of the test's own.
const LIST = `<!doctype html>
<script type="application/json" id="app">{"name":"To do","about":"a list","icon":"M4 6h16","state":"todo.json"}</script>
<script id="actions">
actions({
  fresh: () => ({ items: [] }),
  do: { add: { about: "Put something on the list", args: { text: "string" }, run(s, a) { s.items.push({ text: a.text }); } } },
  read: { glance: { about: "What is next", args: {}, run: (s) => s.items.length + " left. Next: " + s.items[0]?.text } },
});
</script>`;
let dir = "", host: AppHost;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vc-appnoun-")); mkdirSync(join(dir, "v/.apps/To do"), { recursive: true }); writeFileSync(join(dir, "v/.apps/To do/app.html"), LIST); writeFileSync(join(dir, "v/.apps/To do/todo.json"), '{"items":[]}'); host = new AppHost({ vault: join(dir, "v"), stateDir: join(dir, "s") }); });
afterEach(() => { host.close(); rmSync(dir, { recursive: true, force: true }); });
const act = (name: string, args: Record<string, unknown>) => appsNoun(host).actions[name]!.run(args, "agent");
test("the agent does what the page does, takes it back, and reads what an app says", async () => {
  expect((await act("do", { app: "To do", action: "add", args: { text: "Milk" } })).ok).toBe(true);
  expect((await act("do", { app: "To do", action: "glance" })).text).toBe("1 left. Next: Milk");
  expect((await act("undo", { app: "To do" })).text).toBe("add was taken back");
  expect(JSON.parse(readFileSync(join(dir, "v/.apps/To do/todo.json"), "utf8")).items).toEqual([]);
  expect(await act("do", { app: "To do", action: "fly" })).toMatchObject({ ok: false });
});
test("the guide's own example is a sound app; a broken one is said to be", async () => {
  const src = /```html\n([\s\S]*?)```/.exec((await act("guide", {})).text)![1]!;
  await act("make", { name: "Water", about: "Glasses" });
  writeFileSync(join(dir, "v/.apps/Water/app.html"), src);
  expect((await act("check", { app: "Water" })).text).toMatch(/^Sound\. Actions: drink, glance/);
  await act("do", { app: "Water", action: "drink", args: {} });
  expect((await act("do", { app: "Water", action: "glance" })).text).toBe("1 glasses today");
  writeFileSync(join(dir, "v/.apps/Water/app.html"), src.replace("run(s, a, c) {", "run(s, a, c) {{"));
  expect(await act("check", { app: "Water" })).toMatchObject({ ok: false });
});
