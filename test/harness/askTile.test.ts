// Ctrl+K in one of three tiles, drawn by a real browser from the real tile area with the real code editor: the box's
// file, its text, where its edit shows and what Accept writes are all those of the tile he pressed it in (Carl 12-28: a
// key opened beside a template; Ctrl+K in the template sent the key's text under the template's name, and the edit
// showed in the key).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { openPage } from "../../server/headless.ts";
// @ts-expect-error a plain .mjs module (no types)
import { appCss } from "../../server/appCssGen.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const SRC = join(ROOT, "src");
const NOTE = "/v/case.md", TODO = "/v/case.R", KEY = "/v/case-key.R";
const TEXT: Record<string, string> = {
  [NOTE]: "# Case\n\nFind the rate.\n",
  [TODO]: "# Case 1\n\n# TODO\n\n# end of the template\n",
  [KEY]: "# Case 1 (completed)\n\nlambda <- mean(x)\n\n# end of the key\n",
};

const ENTRY = `
import { createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { TileArea } from "./TileArea";
import { useStore } from "./store";
import { openAt, SPOTS, useTiles, closeTile } from "./tiles";
import { OpenAskBoxes } from "./InlineEditPrompt";
import { openAsks } from "./openAsks";
import { askBoxes } from "./plugins/ask/view";
import { editorOf } from "./editorState";
import { docFor, resolveProposal } from "../server/engine/proposeEdit";
const TEXT = ${JSON.stringify(TEXT)}, two = ${JSON.stringify([NOTE, TODO])};
let root;
window.T = {
  asked: [], call: null,
  /** The note and the template side by side; then the key opened beside them, as box:workspace openInPane does. */
  async open() {
    root?.unmount();
    // (A tile's part goes a moment after it.)
    while (Object.keys(TEXT).some(T.ready)) await new Promise((ok) => setTimeout(ok, 5));
    for (const a of openAsks.all()) openAsks.close(a.id);
    T.asked = []; window.DISK = { ...TEXT };
    useStore.setState({ vaultPath: "/v", panes: two.map((file, i) => ({ id: "p" + i, file, content: TEXT[file], mode: "edit" })), activePaneId: "p0", currentFile: two[0], currentContent: TEXT[two[0]], editorSelection: null });
    useTiles.setState({ slots: two.map((_, i) => ({ id: "t" + i, rect: { x: i, y: 0, w: 1, h: 2 }, content: { type: "file", paneId: "p" + i } })), focused: "t0" });
    root = createRoot(document.getElementById("app"));
    root.render(createElement(Fragment, null, createElement(TileArea), createElement(OpenAskBoxes)));
  },
  third: () => openAt({ file: ${JSON.stringify(KEY)}, text: TEXT[${JSON.stringify(KEY)}] }, SPOTS["right-third"]),
  shut: (f) => void closeTile(T.tileOf(f)),
  ready: (f) => !!editorOf(f),
  caret: (f, ...at) => editorOf(f).select(...at),
  /** The app's active tile, with the keyboard left where it is. */
  activate: (f) => useStore.getState().setActivePane(useStore.getState().panes.find((p) => p.file === f).id),
  box: () => askBoxes().at(-1)?.[1].read(),
  boxes: () => askBoxes().length,
  accept: () => askBoxes().at(-1)[1].accept(),
  close: () => askBoxes().at(-1)[1].close(),
  text: (f) => useStore.getState().panes.find((p) => p.file === f).content,
  picked: () => useStore.getState().editorSelection,
  /** The tile an element of the page is in, by its file. */
  shownIn: () => { const o = document.querySelector(".vc-review"); if (!o) return null; const at = o.getBoundingClientRect(); return [...document.querySelectorAll("[data-tile]")].flatMap((t) => { const b = t.getBoundingClientRect(); return at.left >= b.left - 1 && at.right <= b.right + 1 ? [t.getAttribute("data-tile")] : []; })[0]; },
  tileOf: (f) => { const p = useStore.getState().panes.find((p) => p.file === f).id; return useTiles.getState().slots.find((s) => s.content?.paneId === p).id; },
};
/** The box's agent: T.call, as the box on the server resolves it. */
window.answer = async (req) => {
  T.asked.push(req);
  const doc = (d) => d && { ...d, rel: d.path };
  const to = docFor(doc(req.doc) ?? null, (req.open ?? []).map((d) => ({ ...doc(d), whole: true })), T.call);
  const r = to.doc ? resolveProposal(to.doc, T.call) : { ok: false, error: JSON.stringify(to) };
  if (!r.ok) return { text: "refused: " + r.error, side: "s" };
  return { text: "Done.", side: "s", proposals: [{ ...r.proposal, ...(to.doc.rel !== req.doc?.path ? { file: to.doc.rel } : {}) }] };
};`;

let server: Server;
let page: Awaited<ReturnType<typeof openPage>>;
const thrown: string[] = [];
const ev = async (js: string) => {
  const r = await page.call("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const until = async (what: string, js: string) => {
  const ok = await ev(`new Promise(ok=>{const end=performance.now()+20000,look=()=>{let v=null;try{v=${js}}catch{}v?ok(v):performance.now()>end?ok(null):setTimeout(look,10)};look()})`);
  assert.ok(ok, `never came: ${what}; the box: ${JSON.stringify(await ev("T.box()"))}${thrown.length ? `; the page threw: ${thrown.slice(0, 3).join(" | ")}` : ""}`);
  return ok;
};
const key = async (k: string, code: string, vk: number, modifiers = 0, text?: string) => {
  await page.call("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) });
  await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, modifiers });
};
const ctrlK = () => key("k", "KeyK", 75, 2);
const j = JSON.stringify;

before(async () => {
  const swap = { name: "swap", setup(b: any) {
    b.onResolve({ filter: /\?(url|raw|worker|inline)$/ }, (a: any) => ({ path: a.path, namespace: "empty" }));
    b.onLoad({ filter: /.*/, namespace: "empty" }, (a: any) => ({ contents: a.path.endsWith("worker") ? "export default class{postMessage(){}terminate(){}addEventListener(){}removeEventListener(){}}" : "export default 'none'", loader: "js" }));
    // The box on the server answers here.
    b.onLoad({ filter: /src\/complete\.ts$/ }, (a: any) => ({ contents: readFileSync(a.path, "utf8").replace(/export async function side\([^]*?\n}/, "export const side = (req) => window.answer(req);").replace(/export async function sideAhead\([^]*?\n}/, "export const sideAhead = async () => undefined;"), loader: "ts" }));
  } };
  const [js, css, p] = await Promise.all([
    build({ stdin: { contents: ENTRY, resolveDir: SRC, loader: "tsx" }, bundle: true, write: false, format: "iife", jsx: "automatic", logLevel: "silent", loader: { ".css": "empty", ".ttf": "empty" }, plugins: [swap],
      define: { "import.meta.env": '{"DEV":false,"PROD":true,"MODE":"test"}', "import.meta.url": '"http://localhost/"', "process.env.NODE_ENV": '"production"' } }).then((r) => r.outputFiles![0]!.text),
    appCss(ROOT) as Promise<string>,
    openPage(1500, 700),
  ]);
  page = p;
  page.on("Runtime.exceptionThrown", (e) => thrown.push(String(e.exceptionDetails?.exception?.description ?? e.exceptionDetails?.text).slice(0, 300)));
  await page.call("Runtime.enable");
  await page.call("Emulation.setDeviceMetricsOverride", { width: 1500, height: 700, deviceScaleFactor: 1, mobile: false });
  const shell = `window.isTauri=true;window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:"main"},currentWebview:{windowLabel:"main",label:"main"}},transformCallback:()=>1,unregisterCallback(){},convertFileSrc:s=>s,
    invoke:async(c,a)=>{if(c==="read_text_file")return DISK[a.path];if(c==="write_text_file")DISK[a.path]=a.contents??a.content;return null}};`;
  const files: Record<string, [string, string]> = {
    "/": ["text/html", `<!doctype html><html class="dark"><head><link rel="stylesheet" href="app.css"><script>${shell}</script></head><body><div id="app" style="position:absolute;inset:0"></div><script src="app.js"></script></body></html>`],
    "/app.css": ["text/css", css],
    "/app.js": ["text/javascript; charset=utf-8", js],
  };
  server = createServer((q, r) => {
    const [type, body] = files[q.url!] ?? ["text/plain", ""];
    r.setHeader("content-type", type);
    r.end(body);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  await page.call("Page.enable");
  const loaded = new Promise((ok) => page.on("Page.loadEventFired", ok));
  await page.call("Page.navigate", { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/` });
  await loaded;
});
after(async () => {
  await page?.close();
  server?.close();
});

/** Three tiles, the key opened last and by the agent. */
const three = async () => {
  await ev("T.open()");
  await until("the template's editor", `T.ready(${j(TODO)})&&T.ready(${j(NOTE)})`);
  await ev("T.third()");
  await until("the editors", `[${[NOTE, TODO, KEY].map((f) => j(f))}].every(T.ready)`);
};
const ask = async (words: string) => {
  await page.call("Input.insertText", { text: words });
  await until("his words in the box", `T.box().prompt===${j(words)}`);
  await key("Enter", "Enter", 13, 0, "\r");
};

for (const [file, line, neu] of [[TODO, "# TODO", "# TODO: the mean"], [KEY, "lambda <- mean(x)", "lambda <- mean(x) # the MLE"]] as const)
  test(`Ctrl+K in ${file}: its text, its edit, and Accept writes only there`, async () => {
    await three();
    await ev(`(T.activate(${j(file)}),T.caret(${j(file)},3,1))`);
    await ctrlK();
    await until("the box", "T.boxes()===1");
    assert.equal(await ev("T.box().file"), file.slice(3));
    await ev(`void(T.call=${j({ action: "replace", oldText: line, newText: neu, wider: "say more" })})`);
    await ask("say more");
    await until("the answer", "T.box().changes.length||T.box().answer");
    const { doc, open } = (await ev("T.asked[0]")) as { doc: { path: string; text: string }; open: { path: string; text: string }[] };
    assert.deepEqual([doc.path, doc.text], [file.slice(3), TEXT[file]]);
    for (const o of open) assert.equal(o.text, TEXT[`/v/${o.path}`]);
    assert.equal(open.length, 2, "the other two go along");
    await until("the edit in the text", "T.shownIn()");
    assert.equal(await ev("T.shownIn()"), await ev(`T.tileOf(${j(file)})`));
    await ev("T.accept()");
    await until("the box gone", "T.boxes()===0");
    // On the disk too, a moment later (the editor's autosave, which must not land in the next test).
    const now = { ...TEXT, [file]: TEXT[file]!.replace(line, neu) };
    await until("the save", `DISK[${j(file)}]!==${j(TEXT[file])}`);
    assert.deepEqual(await ev("DISK"), now);
    for (const f of [NOTE, TODO, KEY]) assert.equal(await ev(`T.text(${j(f)})`), now[f]);
  });

test("the box is on the file he pressed it in, whichever tile the app has as the active one", async () => {
  await three();
  await ev(`T.caret(${j(TODO)},3,1)`);
  await ev(`T.activate(${j(KEY)})`);
  await ctrlK();
  await until("the box", "T.boxes()===1");
  assert.equal(await ev("T.box().file"), "case.R");
  // An edit that names the other file goes there, not under this one's name.
  await ev(`void(T.call=${j({ file: "case-key.R", action: "replace", oldText: "lambda <- mean(x)", newText: "lambda <- mean(y)" })})`);
  await ask("mean of y in the key");
  await until("the edit in the key", `T.shownIn()===T.tileOf(${j(KEY)})`);
  assert.equal(await ev("T.box().file"), "case-key.R");
  await ev("T.close()");
});

test("what is selected in a code file is that file's, also while another tile is the active one", async () => {
  await three();
  await ev(`T.activate(${j(NOTE)})`);
  await ev(`T.caret(${j(TODO)},3,1,3,7)`);
  const got = (await until("the selection", "T.picked()")) as { path: string; text: string };
  assert.deepEqual([got.path, got.text], [TODO, "# TODO"]);
});

test("a tile closed: Ctrl+K still opens in the one that stays", async () => {
  await three();
  await ev(`T.shut(${j(KEY)})`);
  await until("the key gone", `!T.ready(${j(KEY)})`);
  await ev(`T.caret(${j(TODO)},3,1)`);
  await ctrlK();
  await until("the box", "T.boxes()===1");
  assert.equal(await ev("T.box().file"), "case.R");
});
