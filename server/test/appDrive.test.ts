// The agent acting in the app's own window (src/appDrive.ts), in a real browser: the page is the app here, one document
// with Carl's composer in it, and his mouse and keys are real input. It acts on fields, an editor and menus while he
// types, takes nothing of his focus, stops at his own click or key (in the window or in a frame of it), and what is his
// alone is refused however it is reached. The runner and the routing are test/harness/layout.test.ts. Skipped where there is no browser.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { ROOT } from "./helpers";
import { findBrowser, openPage } from "../headless";
import { CARLS_OFFERS } from "../../src/appDrive";
import { PAGE_DRIVE_BRIDGE } from "../../src/webDrive";

const PAGE = `<!doctype html><html><head><title>App</title></head><body style="margin:0">
<div data-el="composer" style="height:40px"><textarea id="chat" data-perf-target="composer" style="width:300px;height:30px"></textarea><button id="snd" data-offer="app/composer.send" onclick="said('sent')">Send</button></div>
<div id="row" oncontextmenu="event.preventDefault();menu()">notes.md</div><div id="plain">Plain</div><div id="m"></div><div id="ec" role="textbox" aria-label="Code" tabindex="0" style="height:20px"></div>
<input id="fnd" aria-label="Find" onfocus="said('find focus')" onblur="said('find blur')"><input id="key" type="password" aria-label="Key" value="sk-hidden-77">
<div id="cm" style="height:80px"></div><button onclick="fnd.focus()">Go find</button><button onclick="setTimeout(function(){fnd.focus()},60)">Later find</button>
<button data-offer="app/titlebar.acceptReady" onclick="said('ready')">OK</button><button data-offer="app/titlebar.installUpdate" onclick="said('install')">Install &amp; restart</button>
<div data-carl-only><button onclick="said('answer')"><b id="ans">Yes, do it</b></button></div><label for="snd" id="lab">Label of send</label>
<form onsubmit="event.preventDefault();said('submitted')"><input aria-label="Ask"><button data-offer="app/ask.submit">Go</button></form>
<iframe id="fr" style="width:300px;height:80px" sandbox="allow-scripts" srcdoc='${PAGE_DRIVE_BRIDGE.replace(/'/g, "&#39;")}<button onclick="textContent=&#39;In frame clicked&#39;">In frame</button><input aria-label="Inner">'></iframe><p id="out"></p>
<script>ec.editContext=new EditContext();ec.editContext.addEventListener("textupdate",function(e){ec.dataset.last=e.updateRangeStart+"-"+e.updateRangeEnd+"-"+e.text});var log=[];function said(x){log.push(x);out.textContent=log.join(", ")}
function menu(){m.innerHTML='<div role="menu"><button role="menuitem" onclick="said(\\'renamed\\');m.innerHTML=\\'\\'">Rename</button></div>';m.querySelector("button").focus();said(document.activeElement.textContent)}
addEventListener("focusin",function(e){if(e.isTrusted)said("real focus "+(e.target.id||e.target.className))});addEventListener("keydown",function(e){if(e.ctrlKey&&e.key==="d")said("voice")})</script><script src="/app.js"></script></body></html>`;
const ENTRY = `import {appHandle,takeAppSeen} from "./src/appDrive";import {EditorView,keymap} from "@codemirror/view";import {defaultKeymap,history,historyKeymap} from "@codemirror/commands";
window.ed=new EditorView({parent:document.getElementById("cm"),doc:"let a = 1;",extensions:[history(),keymap.of([...defaultKeymap,...historyKeymap])]});
window.ask=op=>appHandle.drive(op);window.look=async()=>{await appHandle.read();return takeAppSeen()};window.up=true;`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!findBrowser())("the agent in the app's own window", () => {
  let server: Server;
  let page: Awaited<ReturnType<typeof openPage>>;
  let at = "";
  const ev = async (js: string) => {
    const r = await page.call("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const step = (op: Record<string, unknown>): Promise<any> => ev(`ask(${JSON.stringify(op)})`);
  const ok = async (op: Record<string, unknown>) => {
    const a = await step({ hold: "r", ...op });
    expect(a.error, JSON.stringify(op)).toBeUndefined();
    return a;
  };
  const click = async (x: number, y: number) => {
    for (const type of ["mousePressed", "mouseReleased"]) await page.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const key = async (k: string) => {
    await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: k, text: k });
    await page.call("Input.dispatchKeyEvent", { type: "keyUp", key: k });
  };
  const mid = (sel: string) => ev(`(()=>{const r=${sel}.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`);
  /** Carl is in the composer, his caret inside what he wrote. */
  const open = async () => {
    await page.call("Page.navigate", { url: at });
    for (let i = 0; i < 100 && !(await ev("window.up===true").catch(() => false)); i++) await sleep(100);
    await click(50, 15);
    await ev(`chat.value="hello world";chat.setSelectionRange(2,5);log.length=0;0`);
  };
  const his = () => ev("JSON.stringify([document.activeElement.id,chat.selectionStart,chat.selectionEnd,chat.value])");
  const HIS = JSON.stringify(["chat", 2, 5, "hello world"]);

  beforeAll(async () => {
    const js = (await build({ stdin: { contents: ENTRY, resolveDir: ROOT, loader: "ts" }, bundle: true, write: false, format: "iife" })).outputFiles[0]!.text;
    server = createServer((q, s) => (s.setHeader("content-type", q.url === "/app.js" ? "text/javascript" : "text/html"), s.end(q.url === "/app.js" ? js : PAGE)));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    page = await openPage(900, 700);
    await page.call("Page.enable");
  });
  afterAll(async () => {
    await page?.close();
    server?.close();
  });

  it("works a field, a menu and the editor with Carl's focus, caret and draft where they were, and no focus event of its own", async () => {
    await open();
    await ok({ op: "type", text: "Find", value: "abc" });
    expect(await his()).toBe(HIS);
    await ok({ op: "write", char: "d" });
    expect((await ok({ op: "click", text: "notes.md", button: 2 })).did).toBe('right-clicked e2 div "notes.md"'.replace("e2 ", /e\d+ /.exec((await step({ op: "where", text: "notes.md" })).on)![0]));
    expect(await his()).toBe(HIS);
    await ok({ op: "key", key: "Enter" });
    expect((await ok({ op: "click", text: "Plain", button: 2 })).did).toContain("nothing there has a menu");
    await ok({ op: "click", x: (await mid("cm.querySelector('.cm-line')"))[0], y: (await mid("cm.querySelector('.cm-line')"))[1] });
    await ok({ op: "key", key: "Control+End" });
    for (const c of "\nlet b") await ok({ op: "write", char: c });
    await ok({ op: "key", key: "Backspace" });
    await ok({ op: "write", char: "c" });
    // (The editor's caret moved by a key alone: the letter goes there, never where the real caret is, his draft.)
    await ok({ op: "key", key: "Control+Home" });
    await ok({ op: "write", char: "/" });
    expect(await ev("ed.state.doc.toString()")).toBe("/let a = 1;\nlet c");
    // An editor on EditContext, as Monaco is.
    await ok({ op: "click", ref: (await step({ op: "read" })).elements.find((e: string) => e.includes('"Code"')).split(" ")[0] });
    for (const c of "ab") await ok({ op: "write", char: c });
    await ok({ op: "key", key: "Backspace" });
    await ok({ op: "write", char: "é" });
    expect(await ev("ec.editContext.text+'|'+ec.dataset.last")).toBe("aé|1-1-é");
    expect(await ev("fnd.value")).toBe("abcd");
    expect(await his()).toBe(HIS);
    // (The menu item was told it has the focus, inside the step that opened the menu.)
    expect(await ev("log.join()")).toBe("find focus,find blur,Rename,renamed");
  });

  it("he types on in the editor or a page's frame of his own, and a popup's late focus takes nothing", async () => {
    await open();
    await ok({ op: "click", text: "Later find" });
    await sleep(150);
    expect(await his()).toBe(HIS);
    await ok({ op: "write", char: "x" });
    expect(await ev("fnd.value")).toBe("x");
    // Carl in the editor, the agent in a field.
    await step({ op: "release" });
    await ev("ed.focus();ed.dispatch({selection:{anchor:3}});0");
    await click(...((await mid("cm.querySelector('.cm-line')")) as [number, number]));
    const caret = await ev("ed.state.selection.main.head");
    await ok({ op: "type", text: "Find", value: "q" });
    expect(await ev("ed.hasFocus&&ed.state.selection.main.head")).toBe(caret);
  });

  it("his click or key anywhere in the window, or in a frame of it, ends the run, and his key lands where he is", async () => {
    await open();
    await ok({ op: "click", text: "Find" });
    await key("Z");
    expect(await step({ op: "write", char: "n", hold: "r" })).toMatchObject({ took: true });
    expect(await ev("chat.value+'|'+fnd.value")).toBe("heZ world|");
    await ok({ op: "keep", hold: "r2" });
    await click(...((await mid("plain")) as [number, number]));
    expect(await step({ op: "keep", hold: "r2" })).toMatchObject({ took: true });
    await ok({ op: "keep", hold: "r3" });
    const [x, y] = await ev("(()=>{const r=fr.getBoundingClientRect();return [r.left+130,r.top+20]})()");
    await click(x, y);
    await sleep(150);
    expect(await step({ op: "keep", hold: "r3" })).toMatchObject({ took: true });
    // Already in that frame: the frame says so.
    await ok({ op: "keep", hold: "r4" });
    await sleep(320);
    await key("w");
    await sleep(150);
    expect(await step({ op: "keep", hold: "r4" })).toMatchObject({ took: true });
    // Real focus works again after a run.
    await ev("fnd.focus();0");
    expect(await ev("document.activeElement.id")).toBe("fnd");
  });

  it("refuses what is Carl's alone, by click, point, key, drag, label or form", async () => {
    await open();
    const no = async (op: Record<string, unknown>, why: RegExp) => expect((await step({ hold: "r", ...op })).error, JSON.stringify(op)).toMatch(why);
    const [cx, cy] = await mid("chat");
    for (const op of [{ op: "click", x: cx, y: cy }, { op: "type", text: "hello world", value: "no" }, { op: "point", text: "Send" }, { op: "click", text: "Send" }, { op: "click", text: "Send", button: 2 }]) await no(op, /composer is Carl's|only Carl presses|nothing on the page reads/);
    for (const text of ["OK", "Install & restart", "Yes, do it", "Go"]) await no({ op: "click", text }, /only Carl presses/);
    await no({ op: "click", text: "Label of send" }, /only Carl presses/);
    await no({ op: "key", key: "Control+d" }, /voice\.toggle/);
    // The app itself put the agent's focus on his button or his draft: its keys do nothing there.
    await ev("snd.focus();0");
    for (const k of ["Enter", " "]) await no({ op: "key", key: k }, /only Carl presses/);
    await ev("chat.focus();0");
    await no({ op: "write", char: "x" }, /composer is Carl's/);
    // Held, a key repeats: not onto his button when the focus moves there meanwhile, nor a shortcut of his.
    await ok({ op: "click", text: "Plain" });
    await ok({ op: "keys", keys: ["Enter"], ms: 1500 });
    await ev(`document.querySelector('[data-offer="app/titlebar.acceptReady"]').focus();0`);
    await sleep(700);
    expect(await ev("log.join()")).toBe("");
    await ok({ op: "click", text: "Plain" });
    await no({ op: "keys", keys: ["Control", "d"], ms: 100 }, /voice\.toggle/);
    await no({ op: "routine", code: "return function(){}", ms: 5000 }, /not here/);
    await step({ op: "release" });
    // Enter in a field whose form's button is his.
    await ok({ op: "click", text: "Ask" });
    await no({ op: "key", key: "Enter" }, /only Carl presses/);
    // A drop on his composer.
    await ok({ op: "down", text: "notes.md" });
    await ok({ op: "drag", x: cx, y: cy });
    await no({ op: "up", x: cx, y: cy }, /composer is Carl's/);
    expect(await ev("log.join()")).toBe("");
    expect(await his()).toBe(HIS);
  });

  it("reads what is on top, marks what is Carl's, and never a key's value", async () => {
    await open();
    const r = await ev("look()");
    const els = r.elements.join("\n");
    expect(els).toMatch(/button "OK" \(Carl's own, not yours\)/);
    expect(els).toMatch(/password "Key" \(filled\)/);
    expect(JSON.stringify(r)).not.toContain("sk-hidden");
    await ev(`(()=>{const v=document.createElement("div");v.style.cssText="position:fixed;inset:0;background:#fff";v.innerHTML="<button>Close dialog</button>";document.body.append(v)})()`);
    const over = await ev("look()");
    expect(over.elements[0]).toContain("Close dialog");
    expect(over.text).toBe("Close dialog");
  });

  it("a vault page's own bridge takes a step from its parent, and asks for the script it has not got", async () => {
    await open();
    const post = (op: Record<string, unknown>, js = "") => ev(`new Promise(r=>{onmessage=e=>{if(e.data.vcDriven)r(e.data)};fr.contentWindow.postMessage({vcDrive:{id:"1",op:${JSON.stringify(op)}${js}}},"*")})`);
    expect(await post({ op: "read" })).toMatchObject({ need: true, answer: null });
    const { framedJs } = await import("../../src/webDrive");
    const a = await post({ op: "click", text: "In frame", hold: "p" }, `,js:${JSON.stringify(framedJs())}`);
    expect(JSON.parse(a.answer).did).toContain("clicked");
    expect(JSON.parse((await post({ op: "read" })).answer).text).toContain("In frame clicked");
    expect(await his()).toBe(HIS);
  });
});

describe("what is Carl's alone is marked at its source", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : /\.tsx?$/.test(d.name) ? [join(dir, d.name)] : []));
  const src = files(join(ROOT, "src")).filter((f) => !f.endsWith("agencyCoverage.ts")).map((f) => [f, readFileSync(f, "utf8")] as const);
  it("every offer that answers, approves, installs or speaks for him is refused", () => {
    const offers = new Set(src.flatMap(([, s]) => [...s.matchAll(/data-offer=\{?"((?:app|box)[^"]+)"/g)].map((m) => m[1]!)));
    const his = [...offers].filter((o) => /\.(send|submit|say|accept|install|grant|steer|retry|discuss|later|dismissUpdate|approve|answer|attach|detach|\w*Queued)|voice\.(start|move)$/i.test(o));
    expect(his.filter((o) => !CARLS_OFFERS.includes(o))).toEqual([]);
    expect(his.length).toBeGreaterThan(12);
    // And the list names nothing that is gone.
    const anywhere = src.map(([, s]) => s).join("\n");
    expect(CARLS_OFFERS.filter((o) => !anywhere.includes(`data-offer="${o}"`))).toEqual([]);
  });
  it("an AskUser answer, a key and the sign-in carry data-carl-only", () => {
    const bare = src.flatMap(([f, s]) => [...s.matchAll(/(.{0,16})data-offer-exempt="(?:an AskUser|Keys:|the Claude sign-in|pushes this laptop's keys)/g)].filter((m) => !m[1]!.endsWith("data-carl-only ")).map(() => f));
    expect(bare).toEqual([]);
    expect(readFileSync(join(ROOT, "src/liveBridge.ts"), "utf8")).toMatch(/"live-grant-deny"\);\s*b\.setAttribute\("data-carl-only", ""\)/);
  });
});
