// Another program's window in a tile (src/windows): which window a tile means, the stream taken apart, and that
// nothing is left running however the tile, the window or the app goes.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-window-");
const fake = installFakeTauri(vault);
const g = globalThis as any;

type Win = { id: string; program: string; name: string; title: string; minimized: boolean; w: number; h: number; view: number[] | null };
const studio = (o: Partial<Win> = {}): Win => ({ id: "101.7", program: "Studio", name: "Game Studio", title: "Dawn/1 - 50%", minimized: false, w: 1600, h: 1114, view: [4, 196, 1001, 625], ...o });
let wins: Win[] = [];
let ffmpeg = true;
type Run = { id: string; program: string; args: string[]; out: string[]; running: boolean; wake: () => void; asked: boolean };
let runs: Run[] = [];
const b64 = (s: string | Uint8Array) => Buffer.from(s as any).toString("base64");
const line = () => b64(JSON.stringify({ windows: wins, icons: { Studio: "aWNvbg==" } }) + "\n");
const running = (p = "ffmpeg") => runs.filter((r) => r.running && r.program === p && !r.args.includes("mjpeg"));
fake.setHandler("laptop_start", ({ id, program, args }: any) => {
  if (program === "ffmpeg" && !ffmpeg) throw "ffmpeg could not start: program not found";
  runs.push({ id, program, args, out: program === "ffmpeg" ? [] : [line()], running: true, wake: () => {}, asked: false });
});
fake.setHandler("laptop_poll", async ({ id }: any) => {
  const r = runs.find((x) => x.id === id)!;
  if (!r.out.length && r.running) await new Promise<void>((ok) => (r.wake = ok));
  if (!r.running) r.asked = true;
  return { out: r.out.splice(0).join(""), err: "", running: r.running, code: 0 };
});
const kill = (r: Run) => ((r.running = false), r.wake());
fake.setHandler("laptop_stop", ({ id }: any) => runs.filter((r) => r.id === id).forEach(kill));
fake.setHandler("core_status", () => ({ commands: ["laptop_start"] }));

const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
g.document ??= doc;
if (g.document !== doc) Object.defineProperty(g, "document", { value: doc, configurable: true });
const page = new EventTarget();
g.addEventListener = page.addEventListener.bind(page);
g.VideoDecoder = class { state = "unconfigured"; decodeQueueSize = 0; configure() { this.state = "configured"; } decode() {} close() { this.state = "closed"; } };
const canvas: any = { width: 0, height: 0, getContext: () => ({ drawImage() {} }) };

const { useStore } = await import("../../src/store.ts");
const { windowTile, windowOf, findWindow, namedWindow } = await import("../../src/windows/address.ts");
const { flvReader, captureArgs } = await import("../../src/windows/feed.ts");
const { followWindow } = await import("../../src/windows/live.ts");
const { openNamedWindow } = await import("../../src/windows/open.ts");
const { useTiles } = await import("../../src/tiles.ts");

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 6_000) => { for (const t = Date.now(); !ok(); await tick(10)) assert.ok(Date.now() - t < ms, "it never came: " + ok); };
const now = (list: Win[]) => { wins = list; for (const r of runs) if (r.running && r.program !== "ffmpeg") (r.out.push(line()), r.wake()); };
let says: string | null = null;
let off: (() => void) | null = null;
const show = (w = studio()) => (off = followWindow(canvas, windowOf(windowTile(w as any))!, (s) => (says = s.line)));

beforeEach(() => { wins = [studio()]; runs = []; ffmpeg = true; says = null; doc.visibilityState = "visible"; useStore.setState({ boxChat: { on: true, reachable: true, reason: "" } } as any); });
afterEach(async () => { off?.(); off = null; await until(() => !runs.some((r) => r.running), 3_000); });

test("a tile's address keeps the window, whatever its title has in it", () => {
  const w = studio({ title: "a/b\\c 100%25 - é" });
  assert.deepEqual(windowOf(windowTile(w as any, true)), { program: "Studio", id: "101.7", whole: true, title: w.title });
  assert.equal(windowOf("C:/notes/window.md"), null);
});

test("a tile never moves to a window nobody picked", () => {
  const ref = windowOf(windowTile(studio() as any))!;
  const find = (list: Win[]) => findWindow(list as any, ref)?.id ?? null;
  assert.equal(find([studio({ title: "renamed" }), studio({ id: "9.9" })]), "101.7", "the same window, whatever its title");
  assert.equal(find([studio({ id: "9.9" })]), "9.9", "opened again: the same program and title");
  assert.equal(find([studio({ id: "9.9", title: "other" })]), null);
  assert.equal(find([studio({ id: "9.9" }), studio({ id: "8.8" })]), null, "two alike: neither");
  assert.equal(find([studio({ program: "Other" })]), null, "a handle used again by another program");
});

test("the agent's name for a window: title, program, a part, #handle; more than one is none", () => {
  const list = [studio(), studio({ id: "102.7", title: "Night" }), studio({ id: "5.5", program: "notepad", name: "Notepad", title: "a.txt" })] as any;
  assert.deepEqual(["night", "NOTEPAD", "dawn", "#102", "Studio", "zz", " "].map((n) => namedWindow(list, n)?.id ?? null), ["102.7", "5.5", "101.7", "102.7", null, null, null]);
});

test("the view alone is captured, at an even size, or the whole window; never the desktop", () => {
  const src = (whole: boolean, w = studio()) => captureArgs(w as any, whole).find((a) => a.startsWith("gfxcapture"))!;
  assert.match(src(false), /hwnd=101:.*crop_left=4:crop_top=196:crop_right=596:crop_bottom=294$/);
  assert.match(src(true), /crop_left=0:crop_top=0:crop_right=0:crop_bottom=0$/);
  assert.match(src(false, studio({ view: null })), /crop_left=0:crop_top=0:crop_right=0:crop_bottom=0$/);
});

test("the stream is taken apart the same in pieces of any size", () => {
  const tag = (kind: number, at: number, body: number[]) => [kind, 0, 0, body.length, (at >> 16) & 255, (at >> 8) & 255, at & 255, (at >> 24) & 255, 0, 0, 0, ...body, 0, 0, 0, 11 + body.length];
  const file = Uint8Array.from([..."FLV"].map((c) => c.charCodeAt(0)).concat([1, 1, 0, 0, 0, 9, 0, 0, 0, 0], tag(18, 0, [1, 2]), tag(9, 0, [0x17, 0, 0, 0, 0, 1, 0x64, 0, 0x28]), tag(9, 70_000, [0x17, 1, 0, 0, 0, 7, 8]), tag(9, 70_033, [0x27, 1, 0, 0, 0, 9])));
  for (const size of [1, 5, 13, 1000]) {
    const got: unknown[] = [];
    const read = flvReader({ setup: (c) => got.push([...c]), frame: (f) => got.push([f.key, f.at, ...f.data]) });
    for (let i = 0; i < file.length; i += size) read(file.slice(i, i + size));
    assert.deepEqual(got, [[1, 0x64, 0, 0x28], [true, 70_000, 7, 8], [false, 70_033, 9]], `pieces of ${size}`);
  }
});

test("closing the tile ends ffmpeg and, a moment later, the window list", async () => {
  show();
  await until(() => running().length === 1);
  off!();
  await until(() => running().length === 0 && running("powershell.exe").length === 0);
  await until(() => runs.every((r) => r.asked), 1_000);
});

test("closed before ffmpeg has started: it is ended as soon as it has", async () => {
  show();
  await until(() => runs.some((r) => r.program === "ffmpeg"));
  off!();
  await until(() => running().length === 0);
});

test("the app out of sight, or the box gone: nothing runs; back, it goes on", async () => {
  show();
  await until(() => running().length === 1);
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  await until(() => !runs.some((r) => r.running));
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  await until(() => running().length === 1);
  useStore.setState({ boxChat: { on: true, reachable: false, reason: "" } } as any);
  await until(() => !runs.some((r) => r.running));
  assert.equal(says, "Offline.");
  useStore.setState({ boxChat: { on: true, reachable: true, reason: "" } } as any);
  await until(() => running().length === 1 && says === null);
});

test("the page going (a reload, a new version) stops everything at once", async () => {
  show();
  await until(() => running().length === 1);
  page.dispatchEvent(new Event("pagehide"));
  await tick();
  assert.equal(runs.filter((r) => r.running).length, 0);
});

test("minimized and closed are said in a line, with nothing capturing, and it picks up by itself", async () => {
  show();
  await until(() => running().length === 1);
  now([studio({ minimized: true, w: 0, h: 0, view: null })]);
  await until(() => says === "Game Studio is minimized." && running().length === 0);
  now([studio()]);
  await until(() => says === null && running().length === 1);
  now([]);
  await until(() => says !== null && running().length === 0);
  assert.equal(says, "Game Studio is closed.");
  now([studio({ id: "200.9" })]);
  await until(() => says === null && running().length === 1);
  assert.ok(running()[0]!.args.some((a) => a.includes("hwnd=200:")));
});

test("another size or place of its view: one new capture, once it settled", async () => {
  show();
  await until(() => running().length === 1);
  for (const w of [1500, 1400, 1300]) now([studio({ w, view: [4, 196, w - 600, 625] })]), await tick(50);
  await until(() => running().length === 1 && running()[0]!.args.some((a) => a.includes("crop_right=596:") && runs.filter((r) => r.program === "ffmpeg" && !r.args.includes("mjpeg")).length === 2));
});

test("no ffmpeg: one plain line, tried again by itself", async () => {
  ffmpeg = false;
  show();
  await until(() => says === "Showing a window needs ffmpeg on this laptop.");
  ffmpeg = true;
  await until(() => running().length === 1);
});

test("ffmpeg ending by itself is started again; twice without a picture is said", async () => {
  show();
  await until(() => running().length === 1);
  kill(running()[0]!);
  await until(() => running().length === 1);
  assert.equal(says, null);
  kill(running()[0]!);
  await until(() => says === "Game Studio can’t be shown.");
});

test("the agent opens one by name, beside what is there; a name that fits none says which are open", async () => {
  useStore.setState({ vaultPath: vault, currentFile: `${vault}/a.md`, currentContent: "" } as any);
  const { ensureTilesStarted } = await import("../../src/tiles.ts");
  ensureTilesStarted();
  await tick();
  await assert.rejects(openNamedWindow("excel", {}), /not the name of one open window.*Dawn\/1 - 50%" \(Game Studio, #101\)/);
  assert.equal(await openNamedWindow("studio", {}), "Dawn/1 - 50%");
  const files = () => useStore.getState().panes.map((p) => p.file);
  assert.deepEqual(files(), [`${vault}/a.md`, windowTile(studio() as any)]);
  await openNamedWindow("studio", { whole: true });
  assert.deepEqual(files(), [`${vault}/a.md`, windowTile(studio() as any, true)], "one tile a window");
  assert.equal(useTiles.getState().slots.length, 2);
});
