// The picture of a public page (src/viewPicture.ts): what the desktop shell's view gives, scaled so its pixels say where
// to click, with a key in plain text covered; and when the shell gives none, or hangs, the page's own drawing. In a real
// browser: the "native view" here is a frame of the test page, run the way the shell runs a script in one (a value back,
// no promise), and the shell's picture of it is made by the test. The app's own picture shows the same in its place.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { ROOT } from "./helpers";
import { findBrowser, openPage } from "../headless";

const ENTRY = `import {lookAtView,viewPicture} from "./src/viewPicture";import {captureWindow} from "./src/screenCapture";import {nativePictures} from "./src/pageSnap";
Object.assign(window,{lookAtView,viewPicture,captureWindow,nativePictures,up:true});`;
// A top window of its own, as a native view is: the frame's script must not see the app as its parent.
const SITE = `<!doctype html><body style="margin:0;background:#fff"><canvas id="c" width="400" height="100" style="display:block"></canvas><input name="api_key" value="sk-plain-text" style="display:block;box-sizing:border-box;border:0;margin:0;width:200px;height:40px;background:#0f0"><input type="password" value="pw" style="display:block;border:0;margin:0;width:200px;height:40px;background:#00f"><script>var g=c.getContext("2d");g.fillStyle="#f00";g.fillRect(0,0,400,100)</script></body>`;
const APP = `<!doctype html><body style="margin:0;background:#fff"><div style="position:relative;width:400px;height:300px" data-native-view="v1">Loading</div><script>
var shell="png",calls=[];window.__TAURI_INTERNALS__={invoke:function(cmd,a){calls.push(cmd);var view=window.site;
if(cmd==="web_embed_eval"){try{return Promise.resolve(JSON.stringify(view.eval(a.js)))}catch(e){return Promise.resolve("null")}}
if(cmd==="web_embed_picture"){if(shell==="hang")return new Promise(function(){});if(shell!=="png")return Promise.reject("Command web_embed_picture not found");
var k=document.createElement("canvas");k.width=1200;k.height=900;var g=k.getContext("2d");g.fillStyle="#f0f";g.fillRect(0,0,1200,900);return Promise.resolve(k.toDataURL().split(",")[1])}
return Promise.resolve(null)}}</script><script src="/app.js"></script></body>`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!findBrowser())("a picture of a public page", () => {
  let server: Server;
  let page: Awaited<ReturnType<typeof openPage>>;
  const ev = async (js: string) => {
    const r = await page.call("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  /** A picture's size and its colour at some points. */
  const px = (what: string, ...at: [number, number][]) =>
    ev(`(async()=>{const p=await ${what};if(typeof p==="string")return p;const i=new Image();i.src=p.url||"data:image/png;base64,"+p.data;await i.decode();const c=document.createElement("canvas");c.width=i.width;c.height=i.height;const g=c.getContext("2d");g.drawImage(i,0,0);
return {w:i.width,h:i.height,scale:p.scale,own:p.own,note:p.note,px:${JSON.stringify(at)}.map(a=>[...g.getImageData(a[0],a[1],1,1).data].slice(0,3).map(v=>Math.round(v/17).toString(16)).join(""))}})()`);

  beforeAll(async () => {
    const js = (await build({ stdin: { contents: ENTRY, resolveDir: ROOT, loader: "ts" }, bundle: true, write: false, format: "iife", external: ["./webPane"], logLevel: "error" })).outputFiles[0]!.text;
    server = createServer((q, s) => (s.setHeader("content-type", q.url === "/app.js" ? "text/javascript" : "text/html"), s.end(q.url === "/app.js" ? js : q.url === "/site" ? SITE : APP)));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    page = await openPage(420, 560);
    await page.call("Page.enable");
    await page.call("Page.navigate", { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
    for (let i = 0; i < 100 && !(await ev("window.up===true").catch(() => false)); i++) await sleep(100);
    await ev(`new Promise(ok=>{window.site=window.open("/site","_blank","width=400,height=300");site.onload=ok})`);
    await sleep(300);
  });
  beforeEach(async () => ev(`calls.length=0;shell="png"`));
  afterAll(async () => {
    await page?.close();
    server?.close();
  });

  it("is the view's own, no wider than the page's view, its pixels times scale the page's; a key is covered", async () => {
    const view = await ev("[site.innerWidth,site.innerHeight]");
    const r = await px(`lookAtView("v1")`, [10, 10], [100, 120], [300, 120], [100, 160]);
    // (Covered: the key's field. Not the password's, whose own dots are all there is to see.)
    expect(r.px).toEqual(["f0f", "888", "f0f", "f0f"]);
    expect(r.w).toBe(Math.min(640, view[0]));
    expect(r.scale).toBeCloseTo(view[0] / r.w, 2);
    expect(r.note).toBeUndefined();
  });

  it("with an app from before the command, or a view that never answers, the page draws itself and the answer says so", async () => {
    for (const how of ["none", "hang"]) {
      await ev(`shell=${JSON.stringify(how)}`);
      const t = Date.now();
      const r = await px(`lookAtView("v1")`, [10, 10], [100, 120], [100, 160]);
      expect(r.px).toEqual(["f00", "888", "00f"]);
      expect(r.note).toMatch(/drawn by the page itself/);
      expect(Date.now() - t).toBeLessThan(9000);
    }
  });

  it("the window's picture shows it in its place, and says when it can't", async () => {
    await ev(`nativePictures.set("v1",()=>viewPicture("v1"))`);
    let r = await px(`captureWindow("window")`, [200, 20], [200, 290], [200, 350]);
    expect(r.px).toEqual(["f0f", "f0f", "fff"]);
    expect(r.note).toBeUndefined();
    await ev(`shell="none"`);
    r = await px(`captureWindow("window")`, [200, 20]);
    expect(r.px).toEqual(["f00"]);
    expect(r.note).toMatch(/1 public page drawn by the page itself/);
    await ev(`nativePictures.set("v1",async()=>"its view is hidden")`);
    r = await px(`captureWindow("window")`, [200, 290]);
    expect(r.px).toEqual(["fff"]);
    expect(r.note).toMatch(/1 public page not in the picture/);
  });
});
