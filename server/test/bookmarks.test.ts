// Carl's bookmarks (server/bookmarks.ts): one list in the vault, changed the same way by the menu's routes and the agent.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { bookmarkKey } from "../../src/bookmarks";
import { AppHost } from "../apps/host";
import { appsRoute } from "../apps/routes";
import { nextChange } from "../model";
import { appsNoun } from "../model/apps";
import { linkOpened, resetLinks } from "../deviceLink";
import { createWebTools, iconData } from "../engine/webTools";
import { ackShow } from "../show";
import { webFixture } from "./webFixture";

process.env.VC_STATE_DIR = mkdtempSync(join(tmpdir(), "vc-marks-state-"));
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
let dir = "", v = "", host: AppHost, looked: string[] = [], wrote: string[] = [];
const file = () => join(v, ".apps/.bookmarks.json");
const make = () => new AppHost({ vault: v, stateDir: join(dir, "s"), wrote: (p) => void wrote.push(...p), look: async (url) => { looked.push(url); if (url.includes("down")) throw new Error("no"); return { title: "Its own title", icon: iconData(PNG) }; } });
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vc-marks-")); v = join(dir, "v"); mkdirSync(v); looked = []; wrote = []; host = make(); });
afterEach(() => { host.close(); rmSync(dir, { recursive: true, force: true }); });
const act = (name: string, args: Record<string, unknown>) => appsNoun(host).actions[name]!.run(args, "agent");
const state = () => appsNoun(host).state.bookmarks!.read();
const soon = () => new Promise((r) => setTimeout(r, 20));

test("the same page: whatever #part, with or without a last slash; only http and https, never a name or password", () => {
  for (const u of ["https://a.org/x", "https://a.org/x/", "https://A.org/x#two", " https://a.org/x/#"]) expect(bookmarkKey(u)).toBe("https://a.org/x");
  expect(bookmarkKey("https://a.org")).toBe(bookmarkKey("https://a.org/"));
  expect(bookmarkKey("https://a.org/x?q=1")).not.toBe(bookmarkKey("https://a.org/x?q=2"));
  for (const u of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "https://me:pw@a.org/", "https://me@a.org/", "a.org", "", null]) expect(bookmarkKey(u)).toBe(null);
});

test("the agent saves, reads and removes; the list is a file of the vault, and a change is heard", async () => {
  const heard = nextChange(appsNoun(host), 2000);
  expect(await act("addBookmark", { url: "https://a.org/x#part", title: " A  page " })).toMatchObject({ ok: true, text: "A page is bookmarked." });
  expect(await heard).toBe(true);
  await act("addBookmark", { url: "https://b.org/" });
  await act("addBookmark", { url: "https://a.org/x/" }); // (saved already)
  await soon();
  expect(state()).toEqual([{ title: "A page", url: "https://a.org/x#part" }, { title: "Its own title", url: "https://b.org/" }]);
  expect(JSON.parse(readFileSync(file(), "utf8"))).toHaveLength(2);
  expect(wrote).toContain(".apps/.bookmarks.json");
  expect(await act("removeBookmark", { url: "https://a.org/x/" })).toMatchObject({ ok: true });
  expect(await act("removeBookmark", { url: "https://a.org/x" })).toMatchObject({ ok: false, text: "that page is not bookmarked" });
  expect(await act("addBookmark", { url: "https://me:pw@a.org/" })).toMatchObject({ ok: false });
  host.close();
  host = make();
  expect(state()).toEqual([{ title: "Its own title", url: "https://b.org/" }]);
  expect(looked.filter((u) => u.includes("b.org"))).toHaveLength(1); // (kept over a restart)
});

test("the window's routes change the same list, and its wait hears it, whoever wrote the file", async () => {
  const post = (path: string, b: object) => appsRoute(host, "POST", `/api/v2/apps/${path}`, async () => b);
  await post("bookmark", { url: "https://a.org/", title: "A" });
  await soon();
  const first = (await host.wait("w", [{ app: "box:bookmarks", after: -1 }], 0))[0]!.state!;
  expect(JSON.parse(first.text!).bookmarks).toMatchObject([{ url: "https://a.org/", title: "A", icon: expect.stringMatching(/^data:image\/png;base64,/) }]);
  const next = host.wait("w", [{ app: "box:bookmarks", after: first.v }], 3000);
  await soon();
  writeFileSync(file(), JSON.stringify([{ url: "https://synced.org/", title: "From elsewhere" }, { url: "javascript:1", title: "no" }]));
  expect(JSON.parse((await next)[0]!.state!.text!).bookmarks.map((b: { title: string }) => b.title)).toEqual(["From elsewhere"]);
  expect(await post("unbookmark", { url: "https://synced.org" })).toMatchObject({ status: 200, body: { bookmarks: [] } });
  expect(await post("bookmark", { url: "file:///x" })).toMatchObject({ status: 422 });
});

test("a list that can't be read is said and never written over; a page that can't be reached keeps the plain icon", async () => {
  await act("addBookmark", { url: "https://down.org/a/" });
  await soon();
  expect(host.bookmarks.list()).toEqual([{ url: "https://down.org/a/", title: "down.org/a", at: expect.any(Number) }]);
  writeFileSync(file(), "<<<<<<< ours");
  expect(await act("addBookmark", { url: "https://b.org/" })).toMatchObject({ ok: false, text: expect.stringMatching(/could not be read/) });
  expect(readFileSync(file(), "utf8")).toBe("<<<<<<< ours");
  expect(existsSync(`${file()}.tmp`)).toBe(false);
});

test("openBookmark says it is open only once the laptop shows it", async () => {
  await act("addBookmark", { url: "https://a.org/x", title: "A" });
  let tiles: object[] = [];
  const emit = (ev: Record<string, unknown>) => void queueMicrotask(() => ackShow(String(ev.id), { ok: true, data: { results: [], layout: { tiles } } }));
  const open = async (then: object[]) => { void host.wait("w", [], 2000).then((c) => { if (c[0]?.open === "https://a.org/x") tiles = then; }); return appsNoun(host, { vault: v, emit }).actions.openBookmark!.run({ url: "https://a.org/x/" }, "agent"); };
  resetLinks();
  const leave = linkOpened(v, "laptop");
  try {
    expect(await open([{ spot: "right", file: "https://a.org/x/" }])).toMatchObject({ ok: true, text: "A is open on his screen (right)." });
    tiles = [];
    expect(await open([{ spot: "right", file: "https://www.a.org/en/x", focused: true }])).toMatchObject({ ok: true }); // (sent on by its site)
    tiles = [];
    expect(await open([1, 2, 3, 4].map(() => ({ chat: "c" })))).toMatchObject({ ok: false, text: expect.stringMatching(/four tiles/) });
  } finally { leave(); }
  expect(await act("openBookmark", { url: "https://never.org/" })).toMatchObject({ ok: false });
}, 20_000);

test("an icon is a picture by its bytes and its size, whatever the site calls it", () => {
  expect(iconData(PNG)).toMatch(/^data:image\/png;base64,/);
  expect(iconData(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'))).toMatch(/^data:image\/svg\+xml;base64,/);
  for (const b of ["<html><svg></svg></html>", "", "not a picture"]) expect(iconData(Buffer.from(b))).toBe(null);
  expect(iconData(Buffer.concat([PNG, Buffer.alloc(101 * 1024)]))).toBe(null);
});

test("looking a page up: its title, and nothing from a private address", async () => {
  const f = await webFixture(), look = createWebTools(f.client).look;
  expect(await look("http://research-fixture.example.org/primary")).toEqual({ title: "Owned local primary fixture", icon: null });
  expect(f.paths).toEqual(["/primary", "/favicon.ico"]);
  await expect(look("http://127.0.0.1/")).rejects.toThrow();
  await expect(look("http://research-fixture.example.org/redirect-private")).rejects.toThrow();
  expect(f.paths).not.toContain("/private");
});
