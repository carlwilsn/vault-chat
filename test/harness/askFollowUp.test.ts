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
/** What was moved to the chat. */
const lines: any[] = [];
let answers: { text?: string; proposals?: any[]; error?: string; done?: boolean }[] = [];
const threads = new Map<string, any>();
let made = 0;
const box = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const send = (o: unknown, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(o)));
    const url = req.url ?? "";
    if (url.startsWith("/api/v2/intent")) return lines.push(JSON.parse(raw)), send({ ok: true, convId: "main" });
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
    file,
    prose: true, text: () => e.text, anchor: () => null, bounds: () => ({ left: 0, top: 0, right: 1000, bottom: 1000 }),
    show: (c: any[]) => void (e.drawn = c), reveal() {}, at: () => null, clear: () => void (e.drawn = []), idle: () => null,
    accept: () => void ((e.text = [...e.drawn].reverse().reduce((t, c) => t.slice(0, c.from) + shownText(c) + t.slice(c.to), e.text)), (e.drawn = [])),
    open: (on: any) => ((e.on = on), () => {}),
  };
  const open = async (from: number, to = from) => {
    const root = createRoot(document.createElement("div") as any);
    root.render(createElement(AskPrompt, { request: { anchor: { left: 1, top: 1, bottom: 2 }, selection: e.text.slice(from, to), before: "", after: "", language: "md", doc: { text: e.text, from, to } } as any, file, surface: surface as any, onCancel: () => setTimeout(() => root.unmount(), 0) }));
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
  return { e, open, surface };
}
/** The text as the editor draws it. */
const shownDraft = (e: { text: string; drawn: any[] }) => [...e.drawn].reverse().reduce((t, c) => t.slice(0, c.from) + shownText(c) + t.slice(c.to), e.text);
const TEXT = "# T\n\nThe cat sat on the the mat.\n\nAnother line.\n";
const AT = TEXT.indexOf("The cat");
const END = TEXT.indexOf(".\n") + 1;
const edit = (text: string, was: string, now: string, more = {}) => ({ from: text.indexOf(was), to: text.indexOf(was) + was.length, newText: now, removed: was, ...more });

test("a question about an edit that shows is answered over it, and the edit is still there to accept", async () => {
  const { e, open } = editor(TEXT);
  const b = await open(AT, END);
  await b.ask("fix this", { proposals: [edit(TEXT, "the the", "the")] });
  assert.equal(b.read().changes.length, 1);
  const why = await b.ask("why?", { text: "It was said twice." });
  assert.match(why.text, /^FILE as it is now, your edits so far in it[\s\S]*\| The cat sat on the mat\.\n/);
  assert.equal(b.read().answer, "It was said twice.");
  assert.equal(b.read().changes.length, 1);
  assert.equal(e.drawn.length, 1);
  // The next edit is made to the draft.
  const D = TEXT.replace("the the", "the");
  const q = await b.ask("dog, not cat", { proposals: [edit(D, "cat", "dog")] });
  assert.equal(q.doc.text, D);
  assert.equal(b.read().changes.length, 1);
  assert.match(b.read().changes[0].after, /dog sat on the mat/);
  await b.accept();
  assert.equal(e.text, TEXT.replace("The cat sat on the the mat.", "The dog sat on the mat."));
});

test("an editor of another file under the box: Accept says so and writes nothing", async () => {
  const { e, open, surface } = editor(TEXT);
  const b = await open(AT, END);
  await b.ask("fix this", { proposals: [edit(TEXT, "the the", "the")] });
  surface.file = `${vault}/another.md`;
  askBoxes()[0]![1].accept();
  await until("it says so", () => b.read().error);
  assert.match(b.read().error, /Nothing was written/);
  assert.equal(e.text, TEXT);
  await b.close();
});

test("one draft: asks add to it, rework it and take parts out; a question leaves it alone; Accept takes it all, one step", async () => {
  const { e, open } = editor("Mine.\n\n");
  const b = await open(7);
  const doc = () => asked[asked.length - 1].doc;
  await b.ask("draw obama", { proposals: [{ from: 7, to: 7, newText: "![Obama](o.svg)\n", removed: "" }] });
  let D = "Mine.\n\n![Obama](o.svg)\n";
  await b.ask("make the smile bigger", { proposals: [edit(D, "![Obama](o.svg)\n", "![Obama](o-2.svg)\n")] });
  assert.equal(doc().text, D);
  assert.deepEqual(doc().mine, [{ from: 7, to: D.length }]);
  D = D.replace("o.svg", "o-2.svg");
  // (Right under the draft, with none of his words given: it is the draft's.)
  await b.ask("write a poem under it", { proposals: [{ from: D.length, to: D.length, newText: "\nA poem.\n", removed: "" }] });
  assert.equal(doc().text, D);
  const both = D + "\nA poem.\n";
  assert.equal(shownDraft(e), both);
  await b.ask("why that style?", { text: "It is simple." });
  assert.equal(doc().text, both);
  assert.equal(b.read().answer, "It is simple.");
  assert.equal(shownDraft(e), both);
  await b.ask("take the poem out", { proposals: [edit(both, "\nA poem.\n", "")] });
  assert.equal(shownDraft(e), D);
  assert.equal(e.text, "Mine.\n\n");
  await b.accept();
  assert.equal(e.text, D);
});

test("the draft emptied by asking: nothing left to accept; X drops it; a failed ask leaves it as it was", async () => {
  const { e, open } = editor(TEXT);
  let b = await open(AT, END);
  await b.ask("fix this", { proposals: [edit(TEXT, "the the", "the")] });
  const D = TEXT.replace("the the", "the");
  await b.send("and shorter", { done: false });
  threads.set(`s${made}`, { done: false, proposals: [edit(D, "The cat sat on the mat.", "The cat sat.")] });
  await until("shown", () => /sat\.$/.test(b.read().changes[0].after));
  threads.set(`s${made}`, { error: "no connection" });
  await until("failed", () => !b.read().streaming);
  assert.match(b.read().changes[0].after, /cat sat on the mat/);
  assert.equal(b.read().prompt, "and shorter");
  b.type("");
  await b.ask("no, as it was", { proposals: [edit(D, "on the mat", "on the the mat")] });
  assert.equal(b.read().changes.length, 0);
  await b.ask("fix it", { proposals: [edit(TEXT, "the the", "the")] });
  assert.equal(b.read().changes.length, 1);
  await b.close();
  assert.equal(e.text, TEXT);
});

test("he writes elsewhere in the note with a draft up: both stay, and the next ask gets both", async () => {
  const { e, open } = editor(TEXT);
  const b = await open(AT, END);
  await b.ask("fix this", { proposals: [edit(TEXT, "the the", "the")] });
  e.text = `Added above.\n\n${TEXT}`;
  e.on.changed();
  const D = e.text.replace("the the", "the");
  const q = await b.ask("dog, not cat", { proposals: [edit(D, "cat", "dog")] });
  assert.equal(q.doc.text, D);
  await b.accept();
  assert.equal(e.text, D.replace("cat", "dog"));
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
  assert.match(q.text, /^He accepted your draft; it is in the file\.\n\nFILE as it is now/);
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

test("accepted in two places with nothing selected: the next box goes on, and nothing between them is its selection", async () => {
  const { e, open } = editor("# T\n\nThe cat satt.\n\nNobody touched this.\n\nThe dog rann.\n");
  const T = e.text;
  let b = await open(T.length);
  await b.ask("fix the typos", { proposals: [edit(T, "satt", "sat", { wider: "the typos" }), edit(T, "rann", "ran", { wider: "the typos" })] });
  const side = `s${made}`;
  await b.accept();
  b = await open(e.text.indexOf("ran.") + 4);
  assert.equal(b.read().selection, "");
  // The same thread, and what it changed is still its own to change, in both places.
  const q = await b.ask("shorter", { proposals: [edit(e.text, "The cat sat.", "Cat sat.")] });
  assert.equal(q.side, side);
  assert.equal(q.doc.mine.length, 2);
  assert.equal(b.read().changes.length, 1);
  await b.close();
});

test("after Accept, a cursor further down the same list is somewhere else", async () => {
  const { e, open } = editor("- one is slow\n- two\n- three\n");
  let b = await open(2, 13);
  await b.ask("shorten", { proposals: [edit(e.text, "one is slow", "one")] });
  await b.accept();
  b = await open(e.text.indexOf("three"));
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
  assert.match(q.text, /FILE as it is now.*\n\n[\s\S]*1\| Added above\.[\s\S]*INSTRUCTION:\nfix it$/);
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
  const q = await b.ask("now shorter", { proposals: [edit(TEXT.replace("the the", "the"), "The cat sat on the mat.", "The cat sat.")] });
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

test("Before is only a look: it turns the whole draft, and Accept takes all of it either way", async () => {
  const { e, open } = editor(TEXT);
  const b = await open(0, TEXT.length);
  await b.ask("fix both", { proposals: [edit(TEXT, "The cat sat on the the mat.", "The cat sat."), edit(TEXT, "Another line.", "One more line.")] });
  assert.equal(b.read().changes.length, 2);
  (askBoxes()[0]![1] as any).flip();
  assert.deepEqual(b.read().changes.map((c: any) => c.showing), ["before", "before"]);
  assert.equal(shownDraft(e), TEXT);
  await b.accept();
  assert.equal(e.text, TEXT.replace("The cat sat on the the mat.", "The cat sat.").replace("Another line.", "One more line."));
});

test("Continue in chat with a draft open: the thread, the selection and the draft go, the draft stays; again, only what is new", async () => {
  const { e, open } = editor(TEXT);
  void (await import("../../src/boxChat.ts")).startBoxChat(vault);
  await until("the chat", () => useStore.getState().boxChat?.on);
  const b = await open(AT, END);
  await b.ask("fix this", { text: "Done.", proposals: [edit(TEXT, "the the mat", "the mat")] });
  await b.ask("why?", { text: "It said the twice." });
  const box1 = askBoxes()[0]![1] as any;
  await box1.sendToChat();
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].lines.filter((l: any) => !l.hidden).map((l: any) => l.text.split("\n").at(-1)), ["fix this", "Done.", "why?", "It said the twice."]);
  const hidden = lines[0].lines.find((l: any) => l.hidden).text;
  for (const x of ["Selection at that location", "still open", "do not write it", "the mat"]) assert.ok(hidden.includes(x), x);
  await until("moved", () => b.read().moved === 2);
  assert.equal(b.read().changes.length, 1);
  assert.throws(() => box1.sendToChat(), /nothing new/);
  await b.ask("shorter", { text: "Done." });
  await box1.sendToChat();
  assert.deepEqual(lines[1].lines.filter((l: any) => !l.hidden).map((l: any) => l.text.split("\n").at(-1)), ["shorter", "Done."]);
  await b.accept();
  assert.equal(e.text, TEXT.replace("the the mat", "the mat"));
  (await import("../../src/boxChat.ts"))._boxChatSession()?.stop();
});

// ---- pictures pasted in the box
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const PNG2 = "data:image/png;base64,iVBORw0KGgoAAAA=";
G.FileReader ??= class {
  result: string | null = null;
  onload?: () => void;
  readAsDataURL(b: Blob) {
    void b.arrayBuffer().then((a) => setTimeout(() => ((this.result = `data:${b.type};base64,${Buffer.from(a).toString("base64")}`), this.onload?.()), 20));
  }
};
const picture = (url: string) => new File([Buffer.from(url.split(",")[1]!, "base64")], "image.png", { type: "image/png" });
/** A paste in the box's field, as the browser fires it. True: the text box does its own (plain text goes in). */
const paste = (c: { files?: File[]; text?: string; html?: string }) => {
  const items = [
    ...(c.text != null ? [{ kind: "string", type: "text/plain", getAsFile: () => null }] : []),
    ...(c.files ?? []).map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
  ];
  const ev = new (lw as any).Event("paste", { bubbles: true, cancelable: true });
  ev.clipboardData = { items, getData: (t: string) => (t === "text/html" ? (c.html ?? "") : t === "text/plain" ? (c.text ?? "") : "") };
  (document as any).querySelector("[data-el=ask-box] textarea").dispatchEvent(ev);
  return !ev.defaultPrevented;
};
const thumbs = () => [...(document as any).querySelectorAll("[data-el=ask-box] img")].map((i: any) => i.getAttribute("src"));

test("a pasted picture shows in the box, goes with the question sent right after it, and once", async () => {
  const { open } = editor(TEXT);
  const b = await open(AT, END);
  assert.equal(paste({ files: [picture(PNG)] }), false);
  // (Enter before the picture is read.)
  const q = await b.ask("what is this?");
  assert.deepEqual(q.images, [PNG]);
  assert.match(q.text, /Image 1: a picture he pasted/);
  await until("the thumbnail gone", () => thumbs().length === 0);
  assert.equal((await b.ask("and now?")).images, undefined);
  // A follow-up in the same box, two at once.
  paste({ files: [picture(PNG), picture(PNG2)] });
  await until("both", () => thumbs().length === 2);
  assert.deepEqual((await b.ask("these?")).images, [PNG, PNG2]);
  await b.close();
});

test("the x takes a pasted picture off; the agent sees it and can do the same, and attach one", async () => {
  const { open } = editor(TEXT);
  const b = await open(AT, END);
  paste({ files: [picture(PNG)] });
  paste({ files: [picture(PNG2)] });
  await until("both", () => thumbs().length === 2);
  assert.equal(b.read().images, 2);
  assert.deepEqual(b.read().captured, [{ source: null, anchor: null }, { source: null, anchor: null }]);
  (document as any).querySelector('[data-offer="app/ask.removeImage"]').dispatchEvent(new (lw as any).Event("click", { bubbles: true }));
  await until("one", () => thumbs().length === 1);
  assert.deepEqual(thumbs(), [PNG2]);
  const { askOffers } = await import("../../src/plugins/ask/index.tsx");
  const { setLookDrawForTests } = await import("../../src/screenLook.ts");
  const act = askOffers().actions! as any;
  await act.removeImage.run({ index: 0 });
  await until("none", () => thumbs().length === 0);
  fs.writeFileSync(`${vault}/fig.png`, "x");
  fake.setHandler("read_binary_file", () => [1]);
  setLookDrawForTests(async () => PNG);
  await act.attach.run({ path: "fig.png" });
  setLookDrawForTests(null);
  assert.deepEqual(b.read().captured, [{ source: "fig.png", anchor: null }]);
  await assert.rejects(async () => act.attach.run({ path: "../out.png" }), /not an image in the vault/);
  await assert.rejects(async () => act.attach.run({ path: "n.md" }), /not an image in the vault/);
  assert.deepEqual((await b.ask("this?")).images, [PNG]);
  await b.close();
});

test("text pastes as text; a picture beside text is the picture, as in the composer; a copied web picture comes inline", async () => {
  const { open } = editor(TEXT);
  const b = await open(AT, END);
  assert.equal(paste({ text: "plain words" }), true);
  assert.equal(paste({ text: "bold", html: "<b>bold</b><img src='https://example.test/a.png'>" }), true);
  assert.deepEqual(thumbs(), []);
  assert.equal(paste({ text: "a cell", files: [picture(PNG)] }), false);
  await until("the picture", () => thumbs().length === 1);
  assert.equal(b.read().prompt, "");
  assert.equal(paste({ html: `<img src="${PNG2}">` }), false);
  await until("the inline one", () => thumbs().length === 2);
  assert.deepEqual(thumbs(), [PNG, PNG2]);
  await b.close();
});

test("a picture pasted while it answers waits for the next question", async () => {
  const { open } = editor(TEXT);
  const b = await open(AT, END);
  await b.send("first", { done: false });
  const first = `s${made}`;
  paste({ files: [picture(PNG)] });
  await until("shown", () => thumbs().length === 1);
  threads.set(first, { text: "ok" });
  await until("answered", () => !b.read().streaming);
  assert.deepEqual(thumbs(), [PNG]);
  assert.deepEqual((await b.ask("and this?")).images, [PNG]);
  await b.close();
});
