// Ctrl+K see the pictures Carl asks about: the box (src/plugins/ask) sends, as images, what his pane shows (a
// note's images, an open image file, a PDF page), the image on the line he selected (the editor shows that line as
// source, so it is not on screen) and an image he @mentioned; a question with none of these sends what it always did.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-askimages-");
const fake = installFakeTauri(vault);
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body><div id=screen></div></body></html>");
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

const ready: any[] = [];
/** What the box was sent on /api/v1/side. */
const asked: any[] = [];
const box = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    const url = req.url ?? "";
    if (req.method === "POST" && url.startsWith("/api/v1/side")) {
      const b = JSON.parse(raw);
      // The box opening: it gets ready for the question, nothing asked yet.
      if (b.warm) return ready.push(b), res.end('{"ok":true}');
      return asked.push(b), res.end('{"ok":true,"id":"s1","v":1}');
    }
    if (url.startsWith("/api/v1/side/")) return res.end('{"id":"s1","text":"answered","v":2,"done":true,"error":null}');
    res.end('{"ok":true,"image":null}');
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
/** The files the box read by path, in order. */
const reads: string[] = [];
fake.setHandler("read_binary_file", ({ path: p }) => {
  reads.push(p);
  return [...fs.readFileSync(p)];
});

const { useStore } = await import("../../src/store.ts");
const { AskPrompt } = await import("../../src/plugins/ask/Prompt.tsx");
const { askBoxes } = await import("../../src/plugins/ask/view.ts");
const { setLookDrawForTests } = await import("../../src/screenLook.ts");
const { imagesOnLines, inVault } = await import("../../src/plugins/ask/images.ts");

const url = (what: string) => `data:image/png;base64,${Buffer.from(what).toString("base64")}`;
/** No canvas here: a drawn picture is the name of what was drawn (a file read by path: its bytes). */
const blobs = new Map<string, string>();
URL.createObjectURL = ((b: Blob) => {
  const u = `blob:${blobs.size}`;
  blobs.set(u, u);
  void b.text().then((t) => blobs.set(u, t));
  return u;
}) as never;
before(async () => {
  await new Promise<void>((r) => box.listen(0, "127.0.0.1", () => r()));
  boxUrl = `http://127.0.0.1:${(box.address() as any).port}`;
  setLookDrawForTests(async (el) => {
    await new Promise((r) => setTimeout(r, 5));
    const src = el.getAttribute("src") ?? "";
    return url(blobs.get(src) ?? el.getAttribute("data-page") ?? el.getAttribute("data-src") ?? src);
  });
  fs.mkdirSync(path.join(vault, "assets"), { recursive: true });
  fs.writeFileSync(path.join(vault, "assets/list.png"), "LIST");
});
after(async () => {
  setLookDrawForTests(null);
  await new Promise<void>((r) => box.close(() => r()));
  fs.rmSync(vault, { recursive: true, force: true });
});

/** A pane on screen showing `inner`; an element's place is its data-at="left,top,right,bottom". */
function show(file: string, inner: string): void {
  const screen = document.querySelector("#screen") as any;
  screen.innerHTML = `<div data-look-pane="main" data-active="true" data-file="${file}" data-at="0,0,800,600">${inner}</div>`;
  for (const e of screen.querySelectorAll("[data-at]")) {
    const [left, top, right, bottom] = e.getAttribute("data-at").split(",").map(Number);
    e.getBoundingClientRect = () => ({ left, top, right, bottom });
  }
  useStore.setState({ vaultPath: vault, currentFile: file } as any);
}

/** An editor holding `text`, with nothing to draw on. */
const surfaceOf = (text: string) => ({ file: useStore.getState().currentFile, prose: true, text: () => text, anchor: () => null, bounds: () => ({ left: 0, top: 0, right: 1000, bottom: 1000 }), show() {}, reveal() {}, at: () => null, accept() {}, clear() {}, open: () => () => {} });

/** Ask in a new box, then any follow-ups in it: what each sent to the box. */
async function ask(request: Record<string, unknown>, ...prompts: string[]): Promise<any[]> {
  asked.length = 0;
  reads.length = 0;
  const host = document.createElement("div") as any;
  const root = createRoot(host);
  root.render(createElement(AskPrompt, { request: { anchor: { left: 1, top: 1, bottom: 2 }, selection: "", before: "", after: "", language: "md", ...request } as any, file: useStore.getState().currentFile, ...(request.doc ? { surface: surfaceOf((request.doc as any).text) } : {}), onCancel: () => {} }));
  const wait = async (what: string, ok: () => boolean) => {
    for (let i = 0; !ok(); i++) {
      if (i > 300) throw new Error(`timed out: ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  await wait("the box", () => askBoxes().length === 1);
  for (const [i, p] of prompts.entries()) {
    void askBoxes()[0]![1].submit(p);
    await wait(`question ${i + 1}`, () => asked.length === i + 1 && !(askBoxes()[0]![1].read() as any).streaming);
  }
  root.unmount();
  await wait("the box gone", () => askBoxes().length === 0);
  return asked.slice();
}

test("a note's images on screen go with the question, named; one out of view, and an icon, do not", async () => {
  show(`${vault}/note.md`, `<img data-src="assets/a%20b.png" data-at="10,10,300,200"><img data-src="far.png" data-at="10,900,300,1100"><img data-src="icon.png" data-at="0,0,16,16">`);
  const [q] = await ask({}, "what does the figure say?");
  assert.deepEqual(q.images, [url("assets/a%20b.png")]);
  assert.match(q.text, /Image 1: a b\.png, on screen now in note\.md/);
});

test("an open image file, and the PDF page in view", async () => {
  show(`${vault}/plot.png`, `<img data-src="${vault}/plot.png" data-at="10,10,700,500">`);
  assert.deepEqual((await ask({ language: "png" }, "what is this?"))[0].images, [url(`${vault}/plot.png`)]);
  show(`${vault}/hw/scan.pdf`, `<canvas data-page="4" data-at="10,-300,700,500"></canvas><canvas data-page="6" data-at="10,1400,700,2200"></canvas>`);
  const [q] = await ask({ language: "pdf" }, "what is question 2?");
  assert.deepEqual(q.images, [url("4")]);
  assert.match(q.text, /Image 1: page 4, on screen now in hw\/scan\.pdf/);
});

test("the image on the selected line goes, read from the vault; a follow-up does not send it again", async () => {
  const text = "# Left\n![pasted](assets/list.png)\n![out](/etc/shadow.png)\nmore\n";
  show(`${vault}/note.md`, "");
  const from = text.indexOf("![pasted]");
  const doc = { text, from, to: text.indexOf("\nmore") };
  const [first, next] = await ask({ doc, selection: text.slice(from, doc.to) }, "put the real items here", "shorter");
  assert.deepEqual(first.images, [url("LIST")]);
  assert.match(first.text, /Image 1: assets\/list\.png \(on the selected line\(s\)\)/);
  assert.deepEqual(reads, [`${vault}/assets/list.png`], "nothing outside the vault is read");
  assert.equal(next.images, undefined);
});

test("an @mentioned image goes", async () => {
  show(`${vault}/note.md`, "");
  useStore.setState({ files: [{ path: `${vault}/assets/list.png`, name: "list.png", is_dir: false, hidden: false }] } as any);
  const [q] = await ask({}, "read @list.png please");
  assert.equal(q.images?.length, 1);
  assert.match(q.text, /assets\/list\.png \(mentioned with @\)/);
});

test("a region he marked stays the only picture", async () => {
  show(`${vault}/scan.pdf`, `<canvas data-page="4" data-at="10,0,700,500"></canvas>`);
  assert.deepEqual((await ask({ language: "pdf", imageDataUrl: url("REGION") }, "what is this?"))[0].images, [url("REGION")]);
});

test("no picture: the request is exactly the one it was", async () => {
  const { buildInlineRequest } = await import("../../src/plugins/ask/request.ts");
  const doc = { text: "# A\n\nplain words\n", from: 5, to: 10 };
  show(`${vault}/note.md`, "<p>plain words</p>");
  const [q] = await ask({ doc, selection: "plain", before: "# A\n\n", after: " words\n" }, "shorter");
  const was = buildInlineRequest({ prompt: "shorter", selection: "plain", before: "# A\n\n", after: " words\n", language: "md", doc, file: "note.md", editable: true, screen: "- file tree: open; chat panel: closed", convId: useStore.getState().activeConversationId });
  assert.deepEqual(q, JSON.parse(JSON.stringify(was)));
  assert.deepEqual(reads, []);
});

test("which files a line names, and what counts as in the vault", () => {
  const text = 'a ![x](<my pic.png> "t") ![[sub/y.jpg|300]] ![w](https://e.com/z.png) ![p](page.html)\n![n](next.png)';
  assert.deepEqual(imagesOnLines({ text, from: 3, to: 3 }, "/v/n/a.md"), ["/v/n/my pic.png", "/v/n/sub/y.jpg"]);
  assert.equal(inVault("/v", "/v/n/a.png"), "n/a.png");
  for (const p of ["/v2/a.png", "/v/../a.png", "/v/.git/a.png", "/v/.vault-chat/local/a.png"]) assert.equal(inVault("/v", p), null, p);
  assert.equal(inVault("/v", "/v/.vault-chat/captures/a.png"), ".vault-chat/captures/a.png");
  assert.equal(inVault("C:\\Users\\c\\v", "c:/Users/c/v/a.png"), "a.png");
});

test("Capture in the box, in an editor too: called off it comes back with nothing, each region goes with the next question once, and a follow-up takes its own", async () => {
  const { cropsRegions } = await import("../../src/regionCapture.ts");
  const file = `${vault}/fit.md`;
  show(file, `<p id="p">words</p>`);
  const doc = document as any;
  doc.elementFromPoint = () => doc.querySelector("#p");
  let n = 0;
  const off = cropsRegions(() => doc.querySelector("[data-look-pane]"), (r) => ({ imageDataUrl: url(`region ${++n} ${r.left},${r.top}-${r.right},${r.bottom}`), sourcePath: file, sourceAnchor: null }));
  const until = async (what: string, ok: () => unknown) => {
    for (let i = 0; !ok(); i++) {
      if (i > 300) throw new Error(`timed out: ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const root = createRoot(doc.createElement("div"));
  const text = "a line\n";
  root.render(createElement(AskPrompt, { request: { anchor: { left: 1, top: 1, bottom: 2 }, selection: "a line", before: "", after: "", language: "md", doc: { text, from: 0, to: 6 } } as any, file: useStore.getState().currentFile, surface: surfaceOf(text), onCancel: () => {} }));
  await until("the box", () => askBoxes().length === 1);
  const box = askBoxes()[0]![1] as any;
  const cover = () => doc.querySelector("[data-el=region-capture]");
  const at = (type: string, clientX: number, clientY: number) => cover().dispatchEvent(Object.assign(new lw.Event(type, { cancelable: true }), { button: 0, clientX, clientY }));
  const capture = async (to: number) => {
    box.more.capture();
    await until("the cover", cover);
    assert.equal(box.read().capturing, true);
    at("pointerdown", 100, 100);
    at("pointermove", to, 200);
    at("pointerup", to, 200);
    await until("the box back", () => !box.read().capturing);
  };
  asked.length = 0;
  try {
    // Another capture (the chat's) takes over: the box is back, with no picture.
    box.more.capture();
    await until("the cover", cover);
    useStore.getState().setEditPromptCapturePending(false);
    await until("the box back", () => !box.read().capturing);
    assert.equal(cover(), null);
    assert.equal(box.read().images, 0);

    await capture(300);
    await capture(400);
    assert.equal(box.read().images, 2);
    void box.submit("make it say this");
    await until("asked", () => asked.length === 1 && !box.read().streaming);
    assert.equal(asked[0].editable, true);
    assert.deepEqual(asked[0].images, [url("region 1 100,100-300,200"), url("region 2 100,100-400,200")]);
    assert.match(asked[0].text, /Image 1: Captured region from fit\.md\nImage 2: Captured region from fit\.md/);
    assert.equal(box.read().images, 0);

    await capture(500);
    void box.submit("and this one");
    await until("the follow-up", () => asked.length === 2 && !box.read().streaming);
    assert.equal(asked[1].side, "s1");
    assert.deepEqual(asked[1].images, [url("region 3 100,100-500,200")]);
  } finally {
    off();
    root.unmount();
  }
});
