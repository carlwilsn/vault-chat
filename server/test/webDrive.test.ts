// The agent's steps in a dev server's page (src/webDrive.ts, put in the page by server/devProxy.ts), in a real browser:
// the page is a frame of another origin, as in Carl's app, and his mouse and keys are real input. It acts on fields and
// rich editors without taking his keyboard focus; his own click or key in the page ends its run; a password, key or
// token never leaves the page; only the app's window is answered. The runner (steps in order, stop at the first
// failure) is test/harness/layout.test.ts. Skipped where there is no browser.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { ROOT } from "./helpers";
import { proxyServer } from "../devProxy";
import { findBrowser, openPage } from "../headless";
import { PAGE_SNAP_BRIDGE } from "../../src/pageSnap";

const PAGE = `<!doctype html><html><head><title>Bench</title><style>.row{cursor:pointer}.tip{display:none}#h:hover .tip{display:inline}</style></head><body>
<form onsubmit="event.preventDefault();out.textContent='Sent '+em.value"><label>Email <input id="em"></label><label>Password <input id="pw" type="password" value="hunter2-pw"></label>
<label>OpenAI API key <input id="k1" value="plain-9911"></label><input aria-label="Notes" value="sk-ant-CANARY1234567890"><textarea name="access_token">tok-5522</textarea><button>Send</button></form>
<textarea id="ta" aria-label="Memo">one</textarea><select id="sel" aria-label="Color"><option>Red</option><option>Blue</option></select>
<div id="ce" contenteditable role="textbox" aria-label="Rich">Rich</div><div id="cm"></div><p id="ran">Ran 0</p>
<div class="row" onclick="this.textContent='Row open'"><span>Row one</span></div><button ondblclick="this.textContent='Doubled'">Double me</button>
<span id="h">Hover <b class="tip">TIP</b></span><span id="dg" draggable="true" ondragstart="event.dataTransfer.setData('text','card')">Card</span>
<span id="dz" ondragover="event.preventDefault()" ondrop="this.textContent='Got '+event.dataTransfer.getData('text')">Zone</span><p id="out"></p><script src="/cm.js"></script></body></html>`;
const EDITOR = `import {EditorView,keymap} from "@codemirror/view";import {defaultKeymap,history,historyKeymap} from "@codemirror/commands";import {closeBrackets} from "@codemirror/autocomplete";
let n=0;new EditorView({parent:document.getElementById("cm"),doc:"let a = 1;",extensions:[history(),closeBrackets(),keymap.of([{key:"Ctrl-Enter",run(){document.getElementById("ran").textContent="Ran "+(++n);return true}},...defaultKeymap,...historyKeymap])]});`;

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!findBrowser())("the agent's steps in a dev server's page", () => {
  const servers: Server[] = [];
  let page: Awaited<ReturnType<typeof openPage>>;
  let app = "";
  const ev = async (js: string) => {
    const r = await page.call("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const step = async (op: Record<string, unknown>): Promise<any> => JSON.parse(await ev(`ask(${JSON.stringify(op)})`));
  const write = async (s: string, hold?: string) => {
    for (const c of s) expect(await step({ op: "write", char: c, hold })).toEqual({ did: "wrote" });
  };
  const click = async (x: number, y: number) => {
    for (const type of ["mousePressed", "mouseReleased"]) await page.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const key = async (k: string) => {
    await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: k, text: k });
    await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: k });
  };
  const open = async (at = app) => {
    await page.call("Page.navigate", { url: at });
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      if (await ev("window.up===true").catch(() => false)) break;
    }
    // Carl is typing in the chat.
    await click(50, 20);
    expect(await ev("document.activeElement.id")).toBe("chat");
  };

  beforeAll(async () => {
    const cm = (await build({ stdin: { contents: EDITOR, resolveDir: ROOT }, bundle: true, write: false, format: "iife" })).outputFiles[0]!.text;
    const dev = createServer((q, s) => (q.url === "/cm.js" ? (s.setHeader("content-type", "text/javascript"), s.end(cm)) : (s.setHeader("content-type", "text/html"), s.end(PAGE))));
    const devPort = await listen(dev);
    let frame = "";
    const host = createServer((_q, s) => {
      s.setHeader("content-type", "text/html");
      s.end(`<!doctype html><textarea id="chat" style="position:fixed;left:0;top:0;width:200px;height:40px"></textarea><iframe id="f" src="${frame}" style="position:fixed;left:0;top:60px;width:900px;height:700px;border:0"></iframe>
<script>var n=0,wait={};onmessage=function(e){var m=e.data;if(m.vcFrame==="drive"){wait[m.id]&&wait[m.id](m.answer);delete wait[m.id]}if(m.__vc_snap_result)window.snap=m.__vc_snap_result};
f.onload=function(){setTimeout(function(){window.up=true},100)};
function ask(op){return new Promise(function(r){var id=String(++n);wait[id]=r;setTimeout(function(){r('{"none":true}')},1500);f.contentWindow.postMessage({vcDrive:{id:id,op:op}},"*")})}</script>`);
    });
    const hostPort = await listen(host);
    app = `http://localhost:${hostPort}/`;
    const proxy = proxyServer({ host: "127.0.0.1", port: devPort }, () => true, [app.slice(0, -1)]);
    frame = `http://127.0.0.1:${await listen(proxy)}/`;
    servers.push(dev, host, proxy);
    page = await openPage(900, 800);
    await page.call("Page.enable");
  });
  afterAll(async () => {
    await page?.close();
    for (const s of servers) s.close();
  });

  it("reads what can be used, a clickable row too; a password, key or token only as filled", async () => {
    await open();
    const r = await step({ op: "read" });
    const els = r.elements.join("\n");
    expect(els).toMatch(/textbox "Email"/);
    expect(els).toMatch(/div "Row one"/);
    expect(els).toMatch(/password "Password" \(filled\)/);
    expect(els).toMatch(/"OpenAI API key" \(filled\)/);
    expect(els).toMatch(/"Notes" \(filled\)/);
    const ref = /(e\d+) textbox "OpenAI API key"/.exec(els)![1];
    const all = JSON.stringify([r, await step({ op: "describe", ref }), await step({ op: "describe", text: "Send" }), await step({ op: "click", text: "OpenAI API key" }), await step({ op: "write", char: "z" }), await step({ op: "read" })]);
    for (const s of ["hunter2", "plain-9911", "sk-ant", "tok-5522"]) expect(all, s).not.toContain(s);
  });

  it("types, writes, presses, double-clicks, hovers, drags and selects, and Carl's focus stays in the chat", async () => {
    await open();
    const hold = "r1";
    await step({ op: "type", text: "Email", value: "a@b.c", enter: true, hold });
    await step({ op: "click", text: "Memo", hold });
    await step({ op: "caretEnd", hold });
    await write("\ntwo", hold);
    await step({ op: "click", text: "Rich", hold });
    await step({ op: "caretEnd", hold });
    await write(" text", hold);
    const cm = (await step({ op: "read" })).elements.find((e: string) => e.includes("let a"));
    await step({ op: "click", ref: cm.split(" ")[0], hold });
    await step({ op: "key", key: "Control+End", hold });
    await write("\nf(x", hold);
    await step({ op: "key", key: "Control+Enter", hold });
    await step({ op: "click", text: "Double me", count: 2, hold });
    await step({ op: "click", text: "Row one", hold });
    await step({ op: "type", text: "Color", value: "Blue", hold });
    const from = await step({ op: "where", text: "Card" });
    const to = await step({ op: "where", text: "Zone" });
    await step({ op: "down", x: from.x, y: from.y, hold });
    for (const k of [0.3, 0.7, 1]) await step({ op: "drag", x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, hold });
    await step({ op: "up", x: to.x, y: to.y, hold });
    await step({ op: "over", text: "Hover", hold });
    const r = await step({ op: "read" });
    // The closing bracket is the editor's own (closeBrackets): it took the keys as typed.
    for (const s of ["Sent a@b.c", "Rich text", "f(x)", "Ran 1", "Doubled", "Row open", "Got card", "TIP"]) expect(r.text).toContain(s);
    expect(r.elements.join("\n")).toMatch(/"Memo" = "one two"[\s\S]*"Color" = "Blue"/);
    expect(await ev("document.activeElement.id+document.hasFocus()")).toBe("chattrue");
    // He types there while it types here.
    await step({ op: "click", text: "Memo", hold });
    for (const c of "hey") {
      await key(c);
      await step({ op: "write", char: c.toUpperCase(), hold });
    }
    expect(await ev("chat.value")).toBe("hey");
    expect((await step({ op: "read" })).elements.join("\n")).toMatch(/"Memo" = "[^"]*H[^"]*E[^"]*Y/);
  });

  it("a key does what the browser's own would: caret, erase, select all, Tab, Space, Enter, scrolling", async () => {
    await open();
    const keys = async (...ks: string[]) => { for (const key of ks) expect((await step({ op: "key", key, hold: "k" })).error).toBeUndefined(); };
    const memo = async () => /"Memo"(?: = "([^"]*)")?/.exec((await step({ op: "read" })).elements.join("\n"))![1];
    await step({ op: "type", text: "Memo", value: "ab cd", hold: "k" });
    await step({ op: "caretEnd", hold: "k" });
    await keys("ArrowLeft", "X", "Home", "Y", "End", "Backspace", " ", "z");
    expect(await memo()).toBe("Yab cX z");
    await keys("Home", "Delete", "Shift+End", "Q", "Enter", "R", "ArrowUp", "S");
    expect(await memo()).toBe("QS R");
    await keys("Control+a", "Delete");
    expect(await memo()).toBeUndefined();
    // Tab moves on, Shift+Tab back (to the form's button), Space presses it.
    await step({ op: "type", text: "Email", value: "k@k", hold: "k" });
    await step({ op: "click", text: "Memo", hold: "k" });
    await keys("Tab", "Shift+Tab", "Shift+Tab", " ");
    expect((await step({ op: "read" })).text).toContain("Sent k@k");
    await step({ op: "click", text: "Rich", hold: "k" });
    await step({ op: "caretEnd", hold: "k" });
    await keys("!", "Enter", " ", "u", "Backspace", "v");
    expect((await step({ op: "read" })).text).toMatch(/Rich!\n\s*v/);
    expect(await ev("document.activeElement.id")).toBe("chat");
  });

  it("Carl's own click or key in the page ends that run at once, and only that run", async () => {
    await open();
    expect(await step({ op: "keep", hold: "a" })).toEqual({ ok: true });
    await click(600, 640);
    expect(await step({ op: "click", text: "Row one", hold: "a" })).toMatchObject({ took: true });
    expect((await step({ op: "read" })).text).toContain("Row one");
    expect(await step({ op: "keep", hold: "b" })).toEqual({ ok: true });
    await key("q");
    expect(await step({ op: "write", char: "x", hold: "b" })).toMatchObject({ took: true });
    expect(await step({ op: "click", text: "Row one", hold: "c" })).toMatchObject({ did: expect.stringContaining("clicked") });
  });

  it("answers the app's window only: not the page itself, nor an app it is not framed by", async () => {
    await open();
    // From another origin than the app's, the script is not even told who asks: no answer.
    await page.call("Page.navigate", { url: app.replace("localhost", "127.0.0.1") });
    await sleep(1200);
    expect(await step({ op: "read" })).toEqual({ none: true });
  });

  it("its picture shows the page, with a key's value as dots", async () => {
    await open();
    await ev(`f.contentWindow.postMessage({__vc_snap:"s1"},"*")`);
    for (let i = 0; i < 40 && !(await ev("!!window.snap")); i++) await sleep(100);
    const r = await ev("({url:(window.snap.dataUrl||'').slice(0,22),w:window.snap.width,err:window.snap.error})");
    expect(r).toEqual({ url: "data:image/png;base64,", w: 900 });
    expect(PAGE_SNAP_BRIDGE).toMatch(/secret\(n\) \? dots\(n\.value\) : n\.value/);
  });
});
