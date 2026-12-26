import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { AppHost } from "../apps/host";
import { appCalled, appsNoun, appsSection } from "../model/apps";
import { boxOffers } from "../boxOffers";
import { linkOpened, resetLinks } from "../deviceLink";
import { keepLaptopLayout } from "../layoutTool";
import { pluginOfferToolSpecs } from "../pluginOffersTool";
import { ackShow } from "../show";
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
process.env.VC_STATE_DIR = mkdtempSync(join(tmpdir(), "vc-appnoun-state-")); // (the kept layouts' file)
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
// What a chat is told of the apps, and opening one (12-26: "open the mock-up" searched files; nothing named the apps).
const MOCK = '<!doctype html>\n<script type="application/json" id="app">{"name":"Mockup","about":"the next one","icon":"M4 6h16","url":"https://mock.example/"}</script>';
const mockup = () => { mkdirSync(join(dir, "v/.apps/Mockup"), { recursive: true }); writeFileSync(join(dir, "v/.apps/Mockup/app.html"), MOCK); };
test("a turn names the vault's apps, and says nothing when there are none", () => {
  mockup();
  expect(appsSection(host)).toMatch(/To do/);
  expect(appsSection(host)).toMatch(/Mockup[\s\S]*box:apps[\s\S]*open/);
  expect(appsSection(host)).not.toMatch(/https?:|app\.html/); // (never its address)
  expect(appsSection(undefined)).toBe("");
  rmSync(join(dir, "v/.apps"), { recursive: true });
  expect(appsSection(host)).toBe("");
});
test("an app is found by the way he says it", () => {
  mockup();
  for (const w of ["mock-up", "Mock up", "the mockup app", "app:Mockup", "MOCKUP"]) expect(host.find(appCalled(host, w)).m!.name).toBe("Mockup");
  expect(host.find(appCalled(host, "todo")).m!.name).toBe("To do");
  expect(() => host.find(appCalled(host, "app"))).toThrow(/There is: .*Mockup/);
});
test("every part of the box's state is named in the tools' own text", () => {
  const text = pluginOfferToolSpecs.map((t) => t.description).join(" ");
  const ids = boxOffers({ vault: join(dir, "v"), apps: host, jobs: {} as never, chats: {} as never }).map((o) => o.id);
  expect(ids).toContain("box:apps");
  expect(ids.filter((id) => !text.includes(id) && !JSON.stringify(pluginOfferToolSpecs).includes(id))).toEqual([]);
});
test("open says it is open only once the laptop's screen shows its tile", async () => {
  mockup();
  const v = join(dir, "v"), id = ".apps/Mockup/app.html";
  let tiles: Record<string, unknown>[] = [], onOpen = () => {};
  const emit = (ev: Record<string, unknown>) => void queueMicrotask(() => ackShow(String(ev.id), { ok: true, data: { results: [], layout: { tiles } } }));
  const open = (app: string, up = true) => { if (up) void host.wait("w", [{ app: "box:apps", after: -1 }], 2000).then(async () => (await host.wait("w", [], 2000)).some((c) => c.open) && onOpen()); return appsNoun(host, { vault: v, emit }).actions.open!.run({ app }, "agent"); };
  resetLinks();
  const leave = linkOpened(v, "laptop");
  try {
    onOpen = () => void (tiles = [{ tile: "t1", spot: "left", chat: "main" }, { tile: "t2", spot: "right", file: "https://mock.example/x", app: id }]);
    expect(await open("mock-up")).toMatchObject({ ok: true, text: "Mockup is open on his screen (right)." });
    onOpen = () => {};
    tiles = ["top-left", "top-right", "bottom-left", "bottom-right"].map((spot) => ({ spot, chat: "c" }));
    expect(await open("Mockup")).toMatchObject({ ok: false, text: expect.stringMatching(/did not open: four tiles/) });
    // A New window took it: its tiles say so.
    keepLaptopLayout({ tiles }, v);
    onOpen = () => keepLaptopLayout({ tiles: [{ tile: "t9", spot: "full", file: "https://mock.example/", app: id }] }, v, undefined, 2);
    expect(await open("Mockup")).toMatchObject({ ok: true });
  } finally { leave(); }
  resetLinks();
  expect(await open("Mockup", false)).toMatchObject({ ok: false });
}, 20_000);
