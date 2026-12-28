// Address apps (src/apps/model.ts `url`): Browser is one web tile with its address bar shown and the cursor asked for;
// Mockup one with the bar hidden. Clicked again, that tile is focused, wherever its page has gone; through a restore too.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-addr-");
const fake = installFakeTauri(vault);
fake.setHandler("read_text_file", ({ path }) => fs.readFileSync(path, "utf8"));
fs.writeFileSync(`${vault}/TODO.md`, "# To do\n");
const { useStore } = await import("../../src/store.ts");
const T = await import("../../src/tiles.ts");
const { setApps } = await import("../../src/apps/client.ts");
const { openAppTile } = await import("../../src/apps/open.ts");
const { openTyped, navigateWebPane } = await import("../../src/webPane.ts");
const { appOf } = await import("../../src/apps/model.ts");

const row = (name: string) => {
  const m = appOf(fs.readFileSync(new URL(`../../apps/${name}/app.html`, import.meta.url), "utf8"))!;
  return { id: `.apps/${name}/app.html`, name, about: m.about, file: null, on: false, open: 0, process: null, background: { clock: [], follow: [] }, last: null, ...(m.url ? { url: m.url } : {}), ...(m.bar ? { bar: true } : {}) };
};
const HOME = row("Browser").url!, MOCK = row("Mockup").url!;
const shown = () => (T.tilesForLayout((p) => p.replace(`${vault}/`, "")) as any[]).map((t) => ({ file: t.file, bar: t.barHidden === false, app: t.app, focused: !!t.focused }));
const paneOf = (file: string) => useStore.getState().panes.find((p) => p.file === file)?.id ?? null;

beforeEach(() => {
  useStore.setState({ vaultPath: vault, panes: [], currentFile: null, currentContent: "", activePaneId: null, splitDirection: null });
  T.useTiles.setState({ slots: [], focused: null });
  T.useAddressAsk.setState({ tile: null });
  T.ensureTilesStarted();
  setApps([row("Browser"), row("Mockup")]);
  T.openFree({ file: `${vault}/TODO.md`, text: "# To do\n" });
});

test("the shipped Browser is an address with its bar, Mockup the running mockup without one; neither has a page or a program", () => {
  for (const [n, bar] of [["Browser", true], ["Mockup", undefined]] as const) {
    const m = appOf(fs.readFileSync(new URL(`../../apps/${n}/app.html`, import.meta.url), "utf8"))!;
    assert.deepEqual([m.name, m.bar, m.process, m.state, m.web], [n, bar, undefined, undefined, undefined]);
  }
  assert.equal(MOCK, "https://thinkbox.tailbb647d.ts.net:18961/after/?scenario=disk&base=disk&tree=1&file=Home.md&mode=edit&look=soft&theme=graphite");
});

test("Browser opens one web tile, its bar shown and the cursor asked for; an address typed goes there in it; clicked again, that tile", async () => {
  assert.equal(await openAppTile({ app: "Browser" }), true);
  assert.deepEqual(shown(), [{ file: "TODO.md", bar: false, app: undefined, focused: false }, { file: HOME, bar: true, app: ".apps/Browser/app.html", focused: true }]);
  const tile = T.useTiles.getState().focused;
  assert.equal(T.useAddressAsk.getState().tile, tile);
  T.useAddressAsk.setState({ tile: null });
  openTyped("example.org/a", paneOf(HOME));
  navigateWebPane(paneOf("https://example.org/a"), "https://other.example/b"); // (a link in the page)
  T.focusTile(T.useTiles.getState().slots.find((s) => s.id !== tile)!.id);
  assert.equal(await openAppTile({ app: "Browser" }), true);
  assert.deepEqual(shown().map((t) => [t.file, t.bar, t.focused]), [["TODO.md", false, false], ["https://other.example/b", true, true]]);
  assert.deepEqual([T.useTiles.getState().focused, T.useAddressAsk.getState().tile], [tile, tile]);
  // He hid the bar: it stays hidden, and nothing asks for a cursor in it.
  T.useAddressAsk.setState({ tile: null });
  T.setWebBar(tile, true);
  await openAppTile({ app: "Browser" });
  assert.deepEqual([shown()[1]!.bar, T.useAddressAsk.getState().tile], [false, null]);
});

test("a web tile opened any other way keeps its bar hidden, and is not the Browser's", async () => {
  T.openFree({ file: "https://example.com/x", text: "" });
  await openAppTile({ app: "Browser" });
  assert.deepEqual(shown().filter((t) => t.file!.startsWith("http")).map((t) => [t.file, t.bar]).sort(), [[HOME, true], ["https://example.com/x", false]].sort());
});

test("Mockup focuses the tile that shows it, whatever file it is on; its bar stays hidden; another site typed there is not it", async () => {
  const at = MOCK.replace("Home.md", "Game.md");
  T.openFree({ file: at, text: "" });
  T.focusTile(T.useTiles.getState().slots[0]!.id);
  await openAppTile({ app: "Mockup" });
  assert.deepEqual(shown().map((t) => [t.file, t.bar, t.focused]), [["TODO.md", false, false], [at, false, true]]);
  assert.equal(T.useAddressAsk.getState().tile, null);
  navigateWebPane(paneOf(at), "https://example.com/");
  await openAppTile({ app: "Mockup" });
  assert.deepEqual(shown().map((t) => t.file).sort(), ["TODO.md", "https://example.com/", MOCK].sort());
});

test("the tile is still the app's after a start from the kept layout; closed, its spot is nobody's", async () => {
  await openAppTile({ app: "Browser" });
  openTyped("example.org", paneOf(HOME));
  const kept = structuredClone(T.tilesForLayout((p) => p.replace(`${vault}/`, ""))) as any[];
  for (const tiles of [kept, T.snapshotTiles((p) => p.replace(`${vault}/`, "")).tiles]) {
    assert.equal(await T.restoreTiles({ tiles }, { vault, read: async () => "", how: "box" }), true);
    await openAppTile({ app: "Browser" });
    assert.deepEqual(shown().map((t) => [t.file, t.bar]), [["TODO.md", false], ["https://example.org", true]]);
  }
  T.closeTile(T.useTiles.getState().focused!);
  assert.deepEqual(shown(), [{ file: "TODO.md", bar: false, app: undefined, focused: true }]);
});

test("no room: nothing opens, nothing closes", async () => {
  for (const u of ["https://a.example/", "https://b.example/", "https://c.example/"]) T.openFree({ file: u, text: "" });
  const was = shown();
  if (was.length === 4) assert.equal(await openAppTile({ app: "Browser" }), false), assert.deepEqual(shown(), was);
  else assert.fail(`expected four tiles, got ${was.length}`);
});

test("openInPane with no place named: what he has stays, it takes a free place; none left, nothing opens and nothing closes", async () => {
  const { applyLayoutOps } = await import("../../src/layoutOps.ts");
  const open = (chat: string) => applyLayoutOps([{ op: "openInPane", chat } as any], { openInPane: async () => ({ ok: false }) });
  const ids = () => T.useTiles.getState().slots.filter((s: any) => s.content).map((s: any) => s.id);
  await open("main"); // a chat beside the note, neither closed
  const two = ids();
  assert.equal(two.length, 2);
  for (const u of ["https://a.example/", "https://b.example/", "https://c.example/"]) T.openFree({ file: u, text: "" });
  T.focusTile(two[1]!);
  const was = ids();
  T.placeKeeping({ file: "https://d.example/", text: "" });
  for (const id of was) assert.ok(ids().includes(id));
});

test("the agent's openInPane never closes a chat for its spot, unless he asked for it", async () => {
  const { layoutOnLaptop } = await import("../../src/layoutOnLaptop.ts");
  T.openFree({ chat: "main" });
  const chat = T.useTiles.getState().slots.find((s: any) => s.content?.type === "chat")!;
  const was = T.useTiles.getState().slots.map((s: any) => s.id);
  const no = await layoutOnLaptop({ type: "layout", id: "x", ops: [{ op: "openInPane", url: "https://e.example/", spot: "full" }] });
  assert.ok(chat, "a chat tile");
  assert.match(no.error ?? JSON.stringify(no), /a chat of his is there/);
  assert.deepEqual(T.useTiles.getState().slots.map((s: any) => s.id), was);
  const yes = await layoutOnLaptop({ type: "layout", id: "y", ops: [{ op: "openInPane", url: "https://e.example/", spot: "full", replace: true }] });
  assert.equal(yes.ok, true);
  assert.ok(!T.useTiles.getState().slots.some((s: any) => s.id === chat.id));
});
