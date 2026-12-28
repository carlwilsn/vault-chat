// Following up in the Ctrl+K box (src/plugins/ask, ./carry.ts): an edit he has not taken stays while he asks about it, the
// thread goes on after the file changes, after Accept and after a close on the same spot, and starts over told what was
// said when the box no longer has it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-askfollow-");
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
let answers: { text?: string; proposals?: any[]; error?: string; done?: boolean }[] = [];
const threads = new Map<string, any>();
let made = 0;
const box = http.createServer((req, res) => {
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
  await new Promise<void>((r) => box.listen(0, "127.0.0.1", () => r()));
  boxUrl = `http://127.0.0.1:${(box.address() as any).port}`;
});
after(async () => {
  await new Promise<void>((r) => box.close(() => r()));
  fs.rmSync(vault, { recursive: true, force: true });
});

const until = async (what: string, ok: () => unknown) => {
  for (let i = 0; !ok(); i++) {
    if (i > 300) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** An editor holding a text, and the boxes opened in it. */
function editor(text: string, file = `${vault}/n${Math.random()}.md`) {
  useStore.setState({ vaultPath: vault, currentFile: file } as any);
  asked.length = 0;
  answers = [];
  const e = { text, drawn: [] as any[], on: null as any };
  const surface = {
    prose: true, text: () => e.text, anchor: () => null, bounds: () => ({ left: 0, top: 0, right: 1000, bottom: 1000 }),
    show: (c: any[]) => void (e.drawn = c), reveal() {}, at: () => null, clear: () => void (e.drawn = []), idle: () => null,
    accept: () => void ((e.text = [...e.drawn].reverse().reduce((t, c) => t.slice(0, c.from) + shownText(c) + t.slice(c.to), e.text)), (e.drawn = [])),
    open: (on: any) => ((e.on = on), () => {}),
  };
  const open = async (from: number, to = from) => {
    const root = createRoot(document.createElement("div") as any);
    root.render(createElement(AskPrompt, { request: { anchor: { left: 1, top: 1, bottom: 2 }, selection: e.text.slice(from, to), before: "", after: "", language: "md", doc: { text: e.text, from, to } } as any, surface: surface as any, onCancel: () => setTimeout(() => root.unmount(), 0) }));
    await until("the box", () => askBoxes().length === 1);
    const b = askBoxes()[0]![1] as any;
    return {
      read: () => b.read(),
      type: (t: string) => b.type(t),
      /** Sent, and on its way. */
      async send(q: string, a: (typeof answers)[number]) {
        answers.push(a);
        const n = asked.length;
        void b.submit(q);
        await until(`"${q}" sent`, () => asked.length > n);
      },
      async ask(q: string, a: (typeof answers)[number] = { text: "ok" }) {
        answers.push(a);
        const n = asked.length;
        void b.submit(q);
        await until(`"${q}" answered`, () => asked.length > n && !b.read().streaming);
        return asked[asked.length - 1];
      },
      async accept() {
        assert.equal(b.accept(), true);
        await until("the box gone", () => askBoxes().length === 0);
      },
      async close() {
        b.close();
        await until("the box gone", () => askBoxes().length === 0);
      },
    };
  };
  return { e, open };
}
const TEXT = "# T\n\nThe cat sat on the the mat.\n\nAnother line.\n";
const AT = TEXT.indexOf("The cat");
const END = TEXT.indexOf(".\n") + 1;
const edit = (text: string, was: string, now: string, more = {}) => ({ from: text.indexOf(was), to: text.indexOf(was) + was.length, newText: now, removed: was, ...more });

test("a question about an edit that shows is answered over it, and the edit is still there to accept", async () => {
  const { e, open } = editor(TEXT);
  const b = await open(AT, END);
  await b.ask("fix this", { proposals: [edit(TEXT, "the the", "the")] });
  assert.equal(b.read().changes.length, 1);
  await b.ask("why?", { text: "It was said twice." });
  assert.equal(b.read().answer, "It was said twice.");
  assert.equal(b.read().changes.length, 1);
  assert.equal(e.drawn.length, 1);
  // Another edit takes its place.
  await b.ask("dog, not cat", { proposals: [edit(TEXT, "The cat sat on the the mat.", "The dog sat on the mat.")] });
  assert.match(b.read().changes[0].after, /dog/);
  await b.accept();
  assert.equal(e.text, TEXT.replace("The cat sat on the the mat.", "The dog sat on the mat."));
});

test("a change he put back to Before is said with the follow-up", async () => {
  const { open } = editor(TEXT);
  const b = await open(AT, END);
  await b.ask("fix this", { proposals: [edit(TEXT, "the the", "the")] });
  (askBoxes()[0]![1] as any).flip();
  assert.match((await b.ask("now shorter")).text, /he has put this change back to how it was: .*\n\nnow shorter$/);
  await b.close();
});

test("right after Accept a new box goes on: the same thread, about the text he just took; anywhere else it starts afresh", async () => {
  const { e, open } = editor(TEXT);
  let b = await open(AT, END);
  await b.ask("shorten this", { proposals: [edit(TEXT, "The cat sat on the the mat.", "The cat sat.")] });
  const side = asked[0].side ?? `s${made}`;
  await b.accept();
  const cursor = e.text.indexOf("The cat sat.") + "The cat sat.".length;
  b = await open(cursor);
  assert.equal(b.read().selection, "The cat sat.");
  const q = await b.ask("even shorter", { proposals: [edit(e.text, "The cat sat.", "Cat sat.")] });
  assert.equal(q.side, side);
  assert.match(q.text, /^He accepted your edit; it is in the file\.\n\nThe file has changed/);
  assert.match(q.text, /\| The cat sat\.\n/);
  assert.equal(q.doc.ask, "shorten this\neven shorter");
  assert.equal(b.read().changes.length, 1);
  await b.accept();
  assert.match(e.text, /\nCat sat\.\n/);
  // Somewhere else in the note.
  b = await open(e.text.indexOf("Another"));
  assert.equal(b.read().selection, "");
  assert.equal((await b.ask("what is this?")).side, undefined);
  await b.close();
});

test("closed and opened again on the same words: \"ok fix it\" still has the answer; he wrote meanwhile: a new thread", async () => {
  const { e, open } = editor(TEXT);
  let b = await open(AT, END);
  await b.ask("is this right?", { text: "No: 'the the'." });
  const side = `s${made}`;
  await b.close();
  b = await open(AT, END);
  const q = await b.ask("ok fix it");
  assert.equal(q.side, side);
  assert.equal(q.text, "ok fix it");
  await b.close();
  e.text = `New first line.\n${e.text}`;
  b = await open(AT, END);
  assert.equal((await b.ask("ok fix it")).side, undefined);
  await b.close();
});

test("the file changes under an open box: the thread goes on and gets the file as it is", async () => {
  const { e, open } = editor(TEXT);
  const b = await open(AT, END);
  await b.ask("is this right?");
  e.text = `Added above.\n\n${TEXT}`;
  const q = await b.ask("fix it");
  assert.equal(q.side, `s${made}`);
  assert.match(q.text, /The file has changed.*\n\n[\s\S]*1\| Added above\.[\s\S]*INSTRUCTION:\nfix it$/);
  assert.equal(e.text.slice(q.doc.from, q.doc.to), "The cat sat on the the mat.");
  assert.equal((await b.ask("thanks")).text, "thanks");
  await b.close();
});

test("the box no longer has the thread: a new one, told what was said", async () => {
  const { open } = editor(TEXT);
  const b = await open(AT, END);
  await b.ask("is this right?", { text: "No, 'the' is there twice." });
  threads.clear();
  const q = await b.ask("fix it", { text: "ok" });
  assert.equal(q.side, undefined);
  assert.match(q.text, /EARLIER IN THIS BOX[^\n]*\nCarl: is this right\?\nYou: No, 'the' is there twice\.\n/);
  assert.equal(b.read().error, null);
  assert.equal(b.read().answer, "ok");
  await b.close();
});

test("sending clears the field: with the edit there it is empty for the next one, which goes on in the same thread", async () => {
  const { e, open } = editor(TEXT);
  const b = await open(AT, END);
  await b.send("fix this", { done: false });
  assert.equal(b.read().prompt, "");
  assert.equal(b.read().asked, "fix this");
  // Typed while the answer is on its way: his, not cleared.
  b.type("now sho");
  threads.set(`s${made}`, { proposals: [edit(TEXT, "the the", "the")] });
  await until("answered", () => !b.read().streaming);
  assert.equal(b.read().prompt, "now sho");
  assert.equal(b.read().changes.length, 1);
  const q = await b.ask("now shorter", { proposals: [edit(TEXT, "The cat sat on the the mat.", "The cat sat.")] });
  assert.equal(q.side, `s${made}`);
  assert.equal(b.read().prompt, "");
  await b.accept();
  assert.equal(e.text, TEXT.replace("The cat sat on the the mat.", "The cat sat."));
});

test("a request that fails gives its words back, before what he typed since; sent again they go", async () => {
  const { open } = editor(TEXT);
  const b = await open(AT, END);
  await b.ask("fix this", { error: "no connection" });
  assert.match(b.read().error, /no connection/);
  assert.equal(b.read().prompt, "fix this");
  await b.send("fix this", { done: false });
  b.type("and shorter");
  threads.set(`s${made}`, { error: "no connection" });
  await until("failed", () => !b.read().streaming);
  assert.equal(b.read().prompt, "fix this\nand shorter");
  // Over with nothing said: as a failure, not a box that does nothing.
  await b.ask("fix this", { text: "" });
  assert.match(b.read().error, /No answer came back/);
  assert.equal(b.read().prompt, "fix this");
  await b.ask("fix this");
  assert.equal(b.read().prompt, "");
  assert.equal(b.read().error, null);
  await b.close();
});

test("stopped mid-answer: opened again there, the box has his words back, once, and the thread's story", async () => {
  const { open } = editor(TEXT);
  let b = await open(AT, END);
  await b.ask("is this right?", { text: "No: 'the the'." });
  await b.send("ok fix it", { done: false });
  await b.close();
  b = await open(AT, END);
  assert.equal(b.read().prompt, "ok fix it");
  const q = await b.ask("ok fix it");
  assert.equal(q.side, undefined);
  assert.match(q.text, /EARLIER IN THIS BOX[^\n]*\nCarl: is this right\?\nYou: No: 'the the'\.\n/);
  await b.close();
  b = await open(AT, END);
  assert.equal(b.read().prompt, "");
  await b.close();
});

test("sent while an answer is on its way: the field clears, the words show as sent, typing on does not call them off, and they go when it is there", async () => {
  const { e, open } = editor(TEXT);
  const b = await open(AT, END);
  await b.send("fix this", { done: false });
  const box = askBoxes()[0]![1] as any;
  b.type("why");
  box.submit();
  await until("queued", () => b.read().waiting === "why");
  assert.equal(b.read().prompt, "");
  b.type("and how");
  box.submit();
  await until("both queued", () => b.read().waiting === "why\nand how");
  b.type("still typ");
  assert.equal(asked.length, 1);
  answers.push({ text: "It was said twice." });
  threads.set(`s${made}`, { proposals: [edit(TEXT, "the the", "the")] });
  await until("the next one answered", () => asked.length === 2 && !b.read().streaming);
  assert.equal(asked[1].side, `s${made}`);
  assert.match(asked[1].text, /why\nand how$/);
  assert.equal(b.read().waiting, "");
  assert.equal(b.read().prompt, "still typ");
  assert.equal(b.read().answer, "It was said twice.");
  // The edit the first one brought is still there to take.
  assert.equal(b.read().changes.length, 1);
  await b.accept();
  assert.equal(e.text, TEXT.replace("the the", "the"));
});

test("the answer fails with words waiting: nothing is sent, all of them are in the field, in order", async () => {
  const { open } = editor(TEXT);
  const b = await open(AT, END);
  await b.send("fix this", { done: false });
  b.type("then shorten it");
  (askBoxes()[0]![1] as any).submit();
  await until("queued", () => b.read().waiting);
  b.type("fix");
  threads.set(`s${made}`, { error: "no connection" });
  await until("failed", () => !b.read().streaming);
  assert.equal(b.read().prompt, "fix this\nthen shorten it\nfix");
  assert.equal(b.read().waiting, "");
  assert.equal(asked.length, 1);
  await b.close();
});

test("closed with words waiting: the next box in the file has them all, wherever it opens, once", async () => {
  const { open } = editor(TEXT);
  let b = await open(AT, END);
  await b.send("fix this", { done: false });
  b.type("then shorten it");
  (askBoxes()[0]![1] as any).submit();
  await until("queued", () => b.read().waiting);
  await b.close();
  b = await open(TEXT.indexOf("Another"));
  assert.equal(b.read().prompt, "fix this\nthen shorten it");
  await b.close();
  b = await open(AT, END);
  assert.equal(b.read().prompt, "");
  assert.equal(asked.length, 1);
  await b.close();
});

test("Accept with Before showing: a single change goes in; of several, those that show", async () => {
  let { e, open } = editor(TEXT);
  let b = await open(AT, END);
  await b.ask("fix this", { proposals: [edit(TEXT, "the the", "the")] });
  (askBoxes()[0]![1] as any).flip();
  assert.equal(b.read().changes[0].showing, "before");
  await b.accept();
  assert.equal(e.text, TEXT.replace("the the", "the"));
  ({ e, open } = editor(TEXT));
  b = await open(0, TEXT.length);
  await b.ask("fix both", { proposals: [edit(TEXT, "The cat sat on the the mat.", "The cat sat."), edit(TEXT, "Another line.", "One more line.")] });
  assert.equal(b.read().changes.length, 2);
  (askBoxes()[0]![1] as any).flip();
  const off = b.read().changes.findIndex((c: any) => c.showing === "before");
  await b.accept();
  assert.equal(e.text, off === 0 ? TEXT.replace("Another line.", "One more line.") : TEXT.replace("The cat sat on the the mat.", "The cat sat."));
});
