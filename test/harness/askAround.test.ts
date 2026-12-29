// The Ctrl+K box and what else is on screen (src/plugins/ask/around.ts, Prompt.tsx): an edit goes to any open file and the
// box with it, a move is one draft in two notes and Accept takes both or neither, a note that is not open is only said to
// be so, a full viewer waits for his pick, and after something done in the app the box goes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-askaround-");
const fake = installFakeTauri(vault);
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.dispatchEvent ??= () => true;
G.window.innerWidth ??= 1400;
G.window.innerHeight ??= 900;
G.document = document;
(document as any).defaultView ??= lw;
G.getComputedStyle ??= () => ({ getPropertyValue: () => "" });
G.MutationObserver ??= class { observe() {} disconnect() {} };
G.ResizeObserver ??= class { observe() {} disconnect() {} };
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
(Object.getPrototypeOf(document.createElement("textarea")) as any).select ??= () => {};

/** What the box was sent on /api/v1/side, and what it answers next. */
const asked: any[] = [];
let answers: { text?: string; proposals?: any[]; error?: string; done?: boolean; acted?: string; closed?: string }[] = [];
const threads = new Map<string, any>();
let made = 0;
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const send = (o: unknown, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(o)));
    const url = req.url ?? "";
    const id = /\/side\/([^/?]+)/.exec(url)?.[1];
    if (id && url.includes("/stop")) return threads.set(id, { text: "" }), send({ ok: true });
    if (req.method === "POST" && url.startsWith("/api/v1/side")) {
      const b = JSON.parse(raw);
      if (b.warm) return send({ ok: true });
      asked.push(b);
      if (b.side && !threads.has(b.side)) return send({ error: "that side thread is gone" }, 502);
      const now = b.side ?? `s${++made}`;
      threads.set(now, answers.shift() ?? { text: "answered" });
      return send({ ok: true, id: now, v: 1 });
    }
    if (id) return void setTimeout(send, threads.get(id)?.done === false ? 20 : 0, { id, text: "", v: 2, done: true, error: null, ...threads.get(id) });
    send({ ok: true, image: null });
  });
});
let boxUrl = "";
fake.setHandler("vault_box_config", () => ({ box: boxUrl, vault: "v" }));
fake.setHandler("box_post_json", async ({ url, body }) => {
  const r = await fetch(url, { method: "POST", body, headers: { "content-type": "application/json" } });
  return { status: r.status, body: await r.text() };
});
fake.setHandler("box_get_json", async ({ url }) => {
  const r = await fetch(url);
  return { status: r.status, body: await r.text() };
});

const { useStore } = await import("../../src/store.ts");
const { AskPrompt } = await import("../../src/plugins/ask/Prompt.tsx");
const { askBoxes } = await import("../../src/plugins/ask/view.ts");
const { shownText } = await import("../../src/plugins/ask/review.ts");

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  boxUrl = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(vault, { recursive: true, force: true });
});

const until = async (what: string, ok: () => unknown) => {
  for (let i = 0; !ok(); i++) {
    if (i > 300) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

const { openAsks } = await import("../../src/openAsks.ts");
const { useTiles, SPOTS } = await import("../../src/tiles.ts");
const { filesNamed, wayNamed } = await import("../../src/plugins/ask/around.ts");
const { noRoom } = await import("../../src/plugins/ask/room.ts");

type Ed = { file: string; text: string; drawn: any[]; surface: any; off(): void };
/** Files open side by side, each in an editor. */
function screen(files: Record<string, string>, focused = 0) {
  asked.length = 0;
  answers = [];
  const names = Object.keys(files);
  const spots = names.length === 1 ? [{ x: 0, y: 0, w: 2, h: 2 }] : names.length === 2 ? [SPOTS.left, SPOTS.right] : [SPOTS["top-left"], SPOTS["top-right"], SPOTS["bottom-left"], SPOTS["bottom-right"]];
  const panes = names.map((n, i) => ({ id: `p${i}`, file: `${vault}/${n}`, content: files[n]!, mode: "edit" as const }));
  for (const n of names) fs.writeFileSync(`${vault}/${n}`, files[n]!);
  useStore.setState({ vaultPath: vault, panes: names.length > 1 ? panes : [], activePaneId: names.length > 1 ? `p${focused}` : null, currentFile: panes[focused]!.file, currentContent: panes[focused]!.content, mode: "edit", files: [] } as any);
  useTiles.setState({ slots: names.map((_, i) => ({ id: `t${i}`, rect: spots[i]!, content: { type: "file", paneId: names.length > 1 ? `p${i}` : null } })), focused: `t${focused}` } as any);
  const eds = panes.map((p): Ed => {
    const e: any = { file: p.file, text: p.content, drawn: [] };
    e.surface = {
      file: p.file,
      prose: true, text: () => e.text, anchor: () => null, bounds: () => ({ left: 0, top: 0, right: 1000, bottom: 1000 }),
      show: (c: any[]) => void (e.drawn = c), reveal() {}, at: () => null, clear: () => void (e.drawn = []), idle: () => null, focus() {},
      accept: () => void ((e.text = [...e.drawn].reverse().reduce((t: string, c: any) => t.slice(0, c.from) + shownText(c) + t.slice(c.to), e.text)), (e.drawn = [])),
      open: (on: any) => ((e.on = on), () => {}), leave() { e.drawn = []; },
    };
    e.off = openAsks.sit(p.file, () => e.surface);
    e.type = (t: string) => ((e.text = t), e.on?.changed());
    return e;
  });
  return eds as (Ed & { type(t: string): void })[];
}
async function box(o: { on?: Ed; from?: number; to?: number; anywhere?: boolean }) {
  const { on: e, from = 0, to = from } = o;
  const root = createRoot(document.createElement("div") as any);
  let gone = false;
  const request = { anchor: { left: 1, top: 1, bottom: 2 }, selection: e ? e.text.slice(from, to) : "", before: "", after: "", language: "md", ...(o.anywhere ? { anywhere: true } : {}), ...(e ? { doc: { text: e.text, from, to } } : {}) } as any;
  root.render(createElement(AskPrompt, { request, file: o.anywhere ? null : useStore.getState().currentFile, surface: e?.surface, onCancel: () => ((gone = true), queueMicrotask(() => root.unmount())) }));
  await until("the box", () => askBoxes().length === 1);
  const b = askBoxes()[0]![1] as any;
  return {
    b,
    read: () => b.read(),
    gone: () => gone,
    async ask(q: string, a: (typeof answers)[number]) {
      answers.push(a);
      const n = asked.length;
      void b.submit(q);
      await until(`"${q}" answered`, () => asked.length > n && !b.read().streaming);
      return asked[asked.length - 1];
    },
    async close() {
      if (!gone) b.close();
      await until("the box gone", () => askBoxes().length === 0);
    },
  };
}
const insert = (text: string, newText: string, file?: string) => ({ ...(file ? { file } : {}), from: text.length, to: text.length, newText, removed: "", kind: "insert" });
const A = "# Todo\n\n- milk\n- the now idea\n";
const B = "# Thoughts\n\nOne.\n";
const cut = { from: A.indexOf("- the now"), to: A.length, newText: "", removed: "- the now idea\n", kind: "delete", wider: "move" };

test("an edit in the other open note: the box goes there, Accept writes only that one", async () => {
  const [a, b] = screen({ "Todo.md": A, "Thoughts.md": B });
  const x = await box({ on: a, from: 3 });
  const q = await x.ask("add two to thoughts", { proposals: [insert(B, "Two.\n", "Thoughts.md")] });
  assert.deepEqual(q.open.map((f: any) => f.path), ["Thoughts.md"]);
  assert.match(q.text, /OPEN FILES[\s\S]*Thoughts\.md \(3 lines\):\n1\| # Thoughts/);
  assert.match(q.about, /He was in Todo\.md \(cursor at line 1\)/);
  assert.equal(x.read().file, "Thoughts.md");
  assert.equal(b!.drawn.length, 1);
  assert.equal(a!.drawn.length, 0);
  // A follow-up is about it.
  const D = `${B}Two.\n`;
  const again = await x.ask("three, not two", { proposals: [{ from: D.indexOf("Two"), to: D.indexOf("Two") + 3, newText: "Three", removed: "Two" }] });
  assert.equal(again.doc.path, "Thoughts.md");
  assert.equal(again.doc.text, D);
  assert.equal(x.b.accept(), true);
  assert.equal(b!.text, `${B}Three.\n`);
  assert.equal(a!.text, A);
  await x.close();
});

test("a move is one draft in two notes, and one Accept takes both", async () => {
  const [a, b] = screen({ "Todo.md": A, "Thoughts.md": B });
  const x = await box({ on: a, from: 3 });
  await x.ask("move the now idea to thoughts", { proposals: [cut, insert(B, "- the now idea\n", "Thoughts.md")] });
  assert.equal(x.read().file, "Todo.md");
  assert.equal(x.read().also[0].file, "Thoughts.md");
  assert.equal(a!.drawn.length, 1);
  assert.equal(b!.drawn.length, 1);
  x.b.flip();
  assert.equal(b!.drawn[0].off, true, "Before shows both as they were");
  assert.equal(x.b.accept(), true);
  assert.equal(a!.text, "# Todo\n\n- milk\n");
  assert.equal(b!.text, `${B}- the now idea\n`);
  await x.close();
});

test("he changes what the draft is on, in either note: nothing is written in either", async () => {
  for (const which of [0, 1]) {
    const eds = screen({ "Todo.md": A, "Thoughts.md": B });
    const x = await box({ on: eds[0], from: 3 });
    await x.ask("move it", { proposals: [cut, { file: "Thoughts.md", from: B.indexOf("One"), to: B.indexOf("One") + 4, newText: "One, now.", removed: "One.", kind: "replace" }] });
    eds[which]!.type(which ? "# Thoughts\n\nOther.\n" : "# Todo\n\n- milk\n- the later idea\n");
    await until("the draft gone", () => !x.read().changes.length);
    await until("said", () => /changed/.test(x.read().error ?? ""));
    assert.equal(x.b.accept(), false);
    assert.equal(eds[0]!.drawn.length + eds[1]!.drawn.length, 0);
    await x.close();
  }
});

test("another box's draft is in that note: said, and left alone", async () => {
  const [a, b] = screen({ "Todo.md": A, "Thoughts.md": B });
  openAsks.open(b!.file, {} as any, b!.surface);
  const x = await box({ on: a, from: 3 });
  await x.ask("add two to thoughts", { proposals: [insert(B, "Two.\n", "Thoughts.md")] });
  assert.match(x.read().error, /^Thoughts has another draft open/);
  assert.equal(b!.drawn.length, 0);
  await x.close();
  openAsks.drop(b!.file);
});

test("asked from no file: the draft shows in the open note", async () => {
  const [a] = screen({ "Todo.md": A });
  const x = await box({ anywhere: true });
  assert.equal(x.read().file, null);
  const q = await x.ask("add eggs to my todo", { proposals: [insert(A, "- eggs\n", "Todo.md")] });
  assert.equal(q.doc, undefined);
  assert.equal(x.read().file, "Todo.md");
  assert.equal(x.b.accept(), true);
  assert.equal(a!.text, `${A}- eggs\n`);
  await x.close();
});

test("a note that is not open: said; no leaves everything; yes opens it in a free spot and goes on by itself", async () => {
  screen({ "Todo.md": A });
  fs.writeFileSync(`${vault}/Thoughts.md`, B);
  let x = await box({ anywhere: true });
  await x.ask("add two to thoughts", { text: "Thoughts isn't open.", closed: "Thoughts.md" });
  assert.equal(x.read().notOpen, "Thoughts");
  assert.equal(useTiles.getState().slots.length, 1);
  void x.b.submit("no");
  await until("gone", x.gone);
  await x.close();
  assert.equal(asked.length, 1);
  assert.equal(useTiles.getState().slots.length, 1);

  x = await box({ anywhere: true });
  await x.ask("add two to thoughts", { text: "Thoughts isn't open.", closed: "Thoughts.md" });
  const n = asked.length;
  answers.push({ proposals: [insert(B, "Two.\n", "Thoughts.md")] });
  void x.b.submit("yes");
  await until("asked again", () => asked.length > n);
  assert.match(asked.at(-1).text, /Thoughts is open now[\s\S]*add two to thoughts$/);
  assert.deepEqual(asked.at(-1).open.map((f: any) => f.path).sort(), ["Thoughts.md", "Todo.md"]);
  assert.equal(useTiles.getState().slots.filter((s: any) => s.content).length, 2, "beside, nothing gone");
  await x.close();
});

test("a full viewer: he picks which makes way, only that one goes, and what he asked goes on", async () => {
  const eds = screen({ "One.md": "1\n", "Two.md": "2\n", "Calc notes.md": "3\n", "Four.md": "4\n" });
  fs.writeFileSync(`${vault}/Thoughts.md`, B);
  const x = await box({ on: eds[0], from: 2 });
  await x.ask("a line here", { proposals: [insert("1\n", "more\n")] });
  await x.ask("add two to thoughts", { text: "Thoughts isn't open.", closed: "Thoughts.md" });
  await x.b.more.openIt();
  await until("the list", () => x.read().makeWay);
  assert.deepEqual(x.read().makeWay.map((w: any) => [w.name, w.mark]), [["One", "draft"], ["Two", undefined], ["Calc notes", undefined], ["Four", undefined]]);
  const files = () => useTiles.getState().slots.map((s: any) => useStore.getState().panes.find((p: any) => p.id === s.content.paneId)?.file.split("/").pop());
  assert.deepEqual(files(), ["One.md", "Two.md", "Calc notes.md", "Four.md"], "nothing goes before he picks");
  const n = asked.length;
  answers.push({ text: "ok" });
  void x.b.submit("the calc one");
  await until("asked again", () => asked.length > n);
  assert.deepEqual(files().sort(), ["Four.md", "One.md", "Thoughts.md", "Two.md"]);
  await x.close();
});

test("a file he asks to open with the viewer full: his pick, then the box goes", async () => {
  screen({ "One.md": "1\n", "Two.md": "2\n", "Three.md": "3\n", "Four.md": "4\n" });
  const x = await box({ anywhere: true });
  answers.push({ text: "The viewer is full.", acted: "full", done: false });
  void x.b.submit("open thoughts");
  await until("sent", () => asked.length);
  assert.equal(noRoom({ file: `${vault}/Thoughts.md`, text: B }), true);
  for (const t of threads.values()) t.done = true;
  await until("the list", () => !x.read().streaming && x.read().makeWay);
  x.b.more.makeWay({ tile: "t1" });
  assert.equal(useStore.getState().panes.some((p: any) => p.file.endsWith("Two.md")), false);
  assert.equal(useStore.getState().panes.some((p: any) => p.file.endsWith("Thoughts.md")), true);
  await until("gone", x.gone);
  assert.equal(noRoom({ file: "x", text: "" }), false, "no box, nobody to ask");
  await x.close();
});

test("something done in the app: one line, then the box goes; a question back, or his next words, keep it", async () => {
  screen({ "Todo.md": A });
  let x = await box({ anywhere: true });
  await x.ask("close the tree", { text: "Closed the file tree.", acted: "app" });
  assert.equal(x.gone(), false, "he can read it");
  await until("gone", x.gone);
  await x.close();
  x = await box({ anywhere: true });
  await x.ask("open the notes", { text: "Calc or physics?", acted: "app" });
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(x.gone(), false);
  await x.ask("the tree too", { text: "Handed to a new chat.", acted: "chat" });
  x.b.type("and");
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(x.gone(), false);
  await x.close();
});

test("the files his words may name, and the tile his answer names", () => {
  const f = (p: string) => ({ path: `/v/${p}`, name: p.split("/").pop()! });
  const files = ["Math/Calculus notes.md", "Math/Calculus slides.pdf", "Physics notes.md", "Thoughts.md", "Calendar.md"].map(f);
  assert.equal(filesNamed("open my calc notes at limits", files)[0]!.name, "Calculus notes.md");
  assert.equal(filesNamed("put the calculus pdf next to it", files)[0]!.name, "Calculus slides.pdf");
  assert.equal(filesNamed("put this in thoughts", files)[0]!.name, "Thoughts.md");
  assert.deepEqual(filesNamed("close the file tree", files), []);
  // A folder's name too, under the vault only.
  const deep = ["Math/Calculus notes.md", "Math/Calculus slides.pdf", "Math/Study notes.md", "Todo.md"].map((p) => ({ path: `/home/math/${p}`, name: p.split("/").pop()! }));
  assert.deepEqual(filesNamed("open my math notes", deep, "/home/math").slice(0, 2).map((f) => f.name), ["Study notes.md", "Calculus notes.md"]);
  assert.ok(!filesNamed("open my math notes", deep, "/home/math").some((f) => f.name === "Todo.md"));
  assert.equal(filesNamed("open my math calculus notes", deep, "/home/math")[0]!.name, "Calculus notes.md");
  const ways = [{ tile: "a", spot: "left", name: "Calc notes" }, { tile: "b", spot: "top-right", name: "Main" }];
  assert.equal(wayNamed("calc", ways)?.tile, "a");
  assert.equal(wayNamed("top right", ways)?.tile, "b");
  assert.equal(wayNamed("the left one", ways)?.tile, "a");
  assert.equal(wayNamed("why?", ways), null);
});
