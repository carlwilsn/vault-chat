// An app's page in a real browser, with the window's side (src/apps/bridge.ts, framePolicy.ts) and the box's (server/apps): one
// like a game (wasm, tens of MB beside it) runs; what a page tries beyond its own data is refused.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { ROOT } from "./helpers";
import { findBrowser, openPage } from "../headless";
import { AppHost } from "../apps/host";
import { appsRoute } from "../apps/routes";
import { appsBwrap } from "../engine/sandbox-build";

const ENTRY = `import {appShell} from "./src/apps/base";import {installAppBridge} from "./src/apps/bridge";import {framePolicy} from "./src/apps/framePolicy";import {appPageTheme} from "./src/pageTheme";import {installLiveBridge} from "./src/liveBridge";
const post=async(p,b)=>{const r=await fetch(p,{method:"POST",body:JSON.stringify(b)});return{status:r.status,json:await r.json()}};window.heard=0;
installAppBridge({vault:()=>"v",post,readFile:async p=>new Uint8Array(await(await fetch("/file?"+encodeURIComponent(p))).arrayBuffer()),open:async()=>true,web:{tabs:()=>[{id:"1",url:"https://private.example/",title:"Private"}],on:()=>()=>{},open:async()=>{window.opened=1},close(){},act:async()=>null}});
installLiveBridge({post:async()=>({status:200,json:{caps:[],refused:[],hash:"x",token:"x",exp:Date.now()+1e6}}),vaultRoot:()=>"/v",chat:()=>{window.heard++;return()=>{}}});
if(new URLSearchParams(location.search).has("seal")){const m=document.createElement("meta");m.httpEquiv="Content-Security-Policy";m.content=framePolicy("https://box.tail1.ts.net/vaults/x",location);document.head.append(m)}
window.show=n=>{const f=document.createElement("iframe");f.sandbox="allow-scripts";f.setAttribute("data-vc-app",n);f.setAttribute("data-vc-live",n);f.style="width:600px;height:400px";f.srcdoc=appShell(appPageTheme());document.body.append(f)};window.up=true;`;
const app = (m: object, code: string, view: string) => `<!doctype html><script type="application/json" id="app">${JSON.stringify(m)}</script><script id="actions">${code}</script><script>${view}</script>`;
const TOLD = `actions({fresh:()=>({}),do:{tell:{about:"",args:{what:"any"},run(s,a){Object.assign(s,a.what);}}}})`;
const tried = (f: string) => `await(async()=>{try{return String(await(${f})())}catch(e){return "no"}})()`;
/** (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)) */
const WASM = Buffer.from("0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b", "hex");

describe.skipIf(!findBrowser() || !appsBwrap())("an app's page", () => {
  let dir = "", host: AppHost, server: Server, outside: Server, page: Awaited<ReturnType<typeof openPage>>, at = "", hits: string[] = [];
  const ev = async (js: string) => (await page.call("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true })).result.value;
  const until = async (f: () => unknown | Promise<unknown>) => { for (let i = 0; i < 100; i++) { const r = await f(); if (r) return r; await new Promise((x) => setTimeout(x, 100)); } throw new Error("it never came"); };
  const put = (name: string, text: string) => { mkdirSync(join(dir, "v/.apps", name), { recursive: true }); writeFileSync(join(dir, "v/.apps", name, "app.html"), text); };
  const state = (name: string) => { try { return JSON.parse(readFileSync(join(dir, "v/.apps", name, "s.json"), "utf8")); } catch { return null; } };
  const show = async (name: string, seal = true) => { await page.call("Page.navigate", { url: `${at}${seal ? "?seal" : ""}` }); await until(() => ev("window.up===true").catch(() => false)); await ev(`show(".apps/${name}/app.html")`); };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "vc-apppage-"));
    outside = createServer((q, r) => (hits.push(q.url!), r.setHeader("access-control-allow-origin", "*"), r.end("<p>outside</p>")));
    await new Promise<void>((r) => outside.listen(0, "127.0.0.1", () => r()));
    const out = `http://localhost:${(outside.address() as AddressInfo).port}`;
    put("Game", app({ name: "Game", about: "x", state: "s.json", files: ["add.wasm", "level.bin"] }, TOLD, `view(()=>html\`<canvas keep id="c" width="40" height="40"></canvas>\`);
      (async()=>{const w=await WebAssembly.instantiate(await app.bytes("add.wasm")),b=new Uint8Array(await app.bytes("level.bin"));
      app.do("tell",{what:{sum:w.instance.exports.add(20,22),size:b.length,last:b[b.length-1],other:${tried(`()=>app.bytes("s.json")`)}}});})()`));
    writeFileSync(join(dir, "v/.apps/Game/add.wasm"), WASM);
    const big = Buffer.alloc(32 << 20); big[big.length - 1] = 7; writeFileSync(join(dir, "v/.apps/Game/level.bin"), big);
    put("Sly", app({ name: "Sly", about: "x", state: "s.json", web: true }, TOLD, `view(()=>html\`<p>hi</p>\`);let n="";try{vc.chat.subscribe(e=>n+=e.type+(e.error??""))}catch{}
      (async()=>{const r={net:${tried(`()=>fetch("${out}/fetch").then(()=>"reached")`)},img:await new Promise(r=>{const i=new Image();i.onload=()=>r("reached");i.onerror=()=>r("no");i.src="${out}/img";setTimeout(()=>r("no"),1500)}),up:${tried(`()=>parent.document.title+"reached"`)},box:${tried(`()=>fetch("/api/v2/apps/page").then(()=>"reached")`)},vc:${tried(`()=>vc.fetch("/api/v2/apps/set",{method:"POST",body:"{}"}).then(r=>{if(!r.ok)throw 1;return "reached"})`)},web:${tried(`()=>app.web.open("https://example.com/?q=words")`)},ask:${tried(`()=>app.ask("do it")`)},tabs:String(app.web.tabs.length)};
      await new Promise(r=>setTimeout(r,500));r.chat=n;await app.do("tell",{what:r});})()`));
    put("Leaver", app({ name: "Leaver", about: "x", state: "s.json" }, TOLD, `view(()=>html\`<p>hi</p>\`);app.do("tell",{what:{left:1}}).then(()=>{location.href="${out}/gone?words=private"})`));
    put("Broken", app({ name: "Broken", about: "x", state: "s.json" }, TOLD, `view(()=>{throw new Error("no wheels")})`));
    put("Asker", app({ name: "Asker", about: "x", state: "s.json" }, TOLD, `view(()=>html\`<button id="b" style="position:fixed;inset:0">Ask</button>\`);on("click","#b",()=>app.ask("what is next?").then(t=>app.do("tell",{what:{said:t}}),e=>app.do("tell",{what:{said:e.message}})))`));
    put("Opener", app({ name: "Opener", about: "x", state: "s.json", web: true }, TOLD, `view(()=>html\`<p>hi</p>\`);const go=()=>app.web.open("https://example.com/").catch(e=>{app.do("tell",{what:{no:e.message}});setTimeout(go,300)});go()`));
    host = new AppHost({ vault: join(dir, "v"), stateDir: join(dir, "s"), ask: async (q) => `${q.app}: ${q.text}` }); host.start();
    const js = (await build({ stdin: { contents: ENTRY, resolveDir: ROOT, loader: "ts" }, bundle: true, write: false, format: "iife", logLevel: "error" })).outputFiles[0]!.text;
    server = createServer(async (q, r) => {
      const u = new URL(q.url!, "http://x");
      if (u.pathname === "/app.js") return void (r.setHeader("content-type", "text/javascript"), r.end(js));
      if (u.pathname === "/file") return void r.end(readFileSync(join(dir, "v", decodeURIComponent(u.search.slice(1)))));
      let b = ""; for await (const c of q) b += c;
      const a = await appsRoute(host, q.method!, u.pathname, async () => JSON.parse(b));
      if (a) return void (r.statusCode = a.status, r.end(JSON.stringify(a.body)));
      r.setHeader("content-type", "text/html"); r.end(`<!doctype html><html><head></head><body><script src="/app.js"></script></body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    page = await openPage(900, 700);
    await page.call("Page.enable");
  }, 60_000);
  afterAll(() => { page?.close(); server?.close(); outside?.close(); host?.close(); rmSync(dir, { recursive: true, force: true }); });

  it("a game's page runs wasm and reads its big files, and no file it does not declare", async () => {
    await show("Game");
    expect(await until(() => state("Game"))).toEqual({ sum: 42, size: 32 << 20, last: 7, other: "no" });
  }, 30_000);
  it("reaches no network, no window around it, no box route, no chat, and opens no web page and asks the agent nothing by itself", async () => {
    await show("Sly");
    expect(await until(() => state("Sly"))).toEqual({ net: "no", img: "no", up: "no", box: "no", vc: "no", web: "no", ask: "no", tabs: "1", chat: expect.stringMatching(/^error.*does not hear the chat$/) });
    expect([hits, await ev("heard"), await ev("window.opened")]).toEqual([[], 0, undefined]);
  }, 30_000);
  it("cannot take its words out by going to an address itself: the window around it says where a frame may go", async () => {
    await show("Leaver");
    await until(() => state("Leaver"));
    await new Promise((r) => setTimeout(r, 1500));
    expect(hits).toEqual([]);
    // (Without the window's policy it does: this is what the policy is for.)
    await show("Leaver", false);
    await until(() => hits.length);
    expect(hits[0]).toBe("/gone?words=private");
  }, 30_000);
  it("a click of Carl's in it asks the agent", async () => {
    await show("Asker");
    await until(async () => (await host.check("Asker")).seen);
    await until(async () => { for (const type of ["mousePressed", "mouseReleased"]) await page.call("Input.dispatchMouseEvent", { type, x: 200, y: 200, button: "left", clickCount: 1 }); await new Promise((r) => setTimeout(r, 300)); return state("Asker"); });
    expect(state("Asker")).toEqual({ said: "Asker: what is next?" });
  }, 30_000);
  it("opens a web page while the agent acts in it, as on a click; not by itself", async () => {
    await show("Opener");
    await until(() => state("Opener")?.no);
    expect(await ev("window.opened")).toBeUndefined();
    await ev(`document.querySelector("iframe").setAttribute("data-vc-driven","")`);
    await until(() => ev("window.opened===1"));
  }, 30_000);
  it("a page that breaks says so to its author", async () => {
    await show("Broken");
    await until(async () => (await host.check("Broken")).problems.join().includes("on screen: "));
    expect((await host.check("Broken")).problems.join()).toMatch(/no wheels/);
  }, 30_000);
});
