// What a web page in a tile looks like with the app's own things over it, drawn by a real browser from the real tile area
// and the app's real stylesheet. No class names or colours are looked at, so a new look changes nothing here.
//  1. A bar over a page is solid: the bar's pixels are the same whatever the page under it shows (Carl 12-23: a web
//     tile's bar was see-through, App.css having won over the row's own background).
//  2. A public page is a window of its own above the whole app, so it is hidden while a menu lies over it, however
//     small the menu and wherever over the page it is (src/webView.ts measure). That every menu says it is one:
//     menuOverWeb.test.ts.
//  3. The same for the app's small boxes that are not menus and hold something to press or type in (data-over-web).
//  4. A public page that lays itself out by script fills its tile, zoomed or not (Carl 12-26: a tile at 75 % had a Google
//     Doc in three quarters of it).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { openPage } from "../../server/headless.ts";
// @ts-expect-error a plain .mjs module (no types)
import { appCss } from "../../server/appCssGen.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
// (join(ROOT, "src"): how the gate knows a test that looks at all of the interface, its stylesheet too.)
const SRC = join(ROOT, "src");
const DEV = "https://box.tail1234.ts.net:5173/", PUBLIC = "https://example.com/", APP = "/v/.apps/Sample/app.html";

const ENTRY = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { TileArea } from "./TileArea";
import { ContextMenu } from "./ui";
import { useStore } from "./store";
import { useTiles, zoomTile } from "./tiles";
import { Notices } from "./UpdateBanner";
import { publishReady } from "./coreReady";
import { AskFallback } from "./InlineEditPrompt";
import { AskPrompt } from "./plugins/ask/Prompt";
import { hostTheme, mountPlugin } from "./mountHost";
import { VoiceTextPanel } from "./plugins/voice/TextPanel";
const ask = (y) => ({ request: { anchor: { left: 300, top: y - 20, bottom: y }, selection: "", before: "", after: "" }, file: null, onAccept() {}, onCancel() {} });
const roots = [];
const draw = (el) => { const at = document.body.appendChild(document.createElement("div")); at.style.cssText = roots.length ? "" : "position:absolute;inset:0"; const r = createRoot(at); r.render(el); roots.push([r, at]); };
window.T = {
  /** These pages side by side, one tile each. */
  tiles(files, zoom) {
    for (const [r, at] of roots.splice(0)) (r.unmount(), at.remove());
    useStore.setState({ vaultPath: "/v", panes: files.map((file, i) => ({ id: "p" + i, file, content: "", mode: "view" })), activePaneId: "p0" });
    useTiles.setState({ slots: files.map((_, i) => ({ id: "t" + i, rect: files.length > 1 ? { x: i, y: 0, w: 1, h: 2 } : { x: 0, y: 0, w: 2, h: 2 }, content: { type: "file", paneId: "p" + i }, zoom })), focused: "t0" });
    draw(createElement(TileArea));
  },
  zoom: (z) => zoomTile("t0", z),
  menu: (x, y) => draw(createElement(ContextMenu, { at: { x, y }, onClose() {}, children: createElement("button", { role: "menuitem" }, "Go") })),
  /** One of the app's small boxes, at a height where it can be put at one. */
  box: {
    "the Ready card": () => (publishReady({ shown: true, version: "1", commit: null, what: ["A change"], phase: "ready" }), draw(createElement(Notices))),
    "the Ctrl+K box": (y) => draw(createElement(AskPrompt, ask(y))),
    "the Ctrl+K box's fallback": (y) => draw(createElement(AskFallback, { info: { error: "x", retry() {} }, props: ask(y) })),
    "the card of a part that stopped": () => {
      const at = document.body.appendChild(document.createElement("div"));
      const part = mountPlugin(at, { name: "Part", module: { mount() { throw "it broke"; } } }, { path: "app/part", theme: () => hostTheme() });
      roots.push([part, at]);
      return part.ready;
    },
    "the voice text panel": async (y) => {
      useStore.setState({ voiceMode: true, voiceTextPanelOpen: true });
      draw(createElement(VoiceTextPanel));
      let grip; while (!(grip = document.querySelector('[title="Drag to reposition"]'))) await new Promise((ok) => setTimeout(ok, 5));
      const { left, top } = grip.getBoundingClientRect(), at = (to, type, clientY) => to.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: left, clientY }));
      at(grip, "mousedown", top); at(window, "mousemove", y); at(window, "mouseup", y);
    },
  },
  noMenu() { const [r, at] = roots.pop(); r.unmount(); at.remove(); },
};`;

let server: Server;
let page: Awaited<ReturnType<typeof openPage>>;
const thrown: string[] = [];
const ev = async (js: string) => {
  const r = await page.call("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
/** Until the page says so (looked at on each of its frames), else what it was waiting for and what the page threw. */
const until = async (what: string, js: string) => {
  const ok = await ev(`new Promise(ok=>{const end=performance.now()+20000,look=()=>{let v=null;try{v=${js}}catch{}v?ok(v):performance.now()>end?ok(null):setTimeout(look,10)};look()})`);
  assert.ok(ok, `never came: ${what}${thrown.length ? `; the page threw: ${thrown.slice(0, 3).join(" | ")}` : ""}`);
  return ok;
};
const shot = async (x: number, y: number, width: number, height: number) => (await page.call("Page.captureScreenshot", { format: "png", clip: { x, y, width, height, scale: 1 } })).data as string;
/** In the page: a picture's pixels. */
const PX = `const px=async d=>{const i=new Image();i.src="data:image/png;base64,"+d;await i.decode();const c=document.createElement("canvas");c.width=i.width;c.height=i.height;const g=c.getContext("2d");g.drawImage(i,0,0);return g.getImageData(0,0,c.width,c.height).data};`;
/** How far apart two pictures of one size are where they differ most, 0 to 255. */
const apart = (a: string, b: string): Promise<number> => ev(`(async()=>{${PX}const a=await px("${a}"),b=await px("${b}");let m=0;for(let i=0;i<a.length;i++)m=Math.max(m,Math.abs(a[i]-b[i]));return m})()`);
const mouse = (x: number, y: number) => page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });

before(async () => {
  // Empty: assets with a query (?url, ?raw, ?worker), and the code editor's library (over half of all the code; no tile
  // here shows a file).
  const empty = { name: "empty", setup(b: any) {
    b.onResolve({ filter: /\?(url|raw|worker|inline)$|^monaco-editor(\/|$)/ }, (a: any) => ({ path: a.path, namespace: "empty" }));
    b.onLoad({ filter: /.*/, namespace: "empty" }, (a: any) => ({ contents: a.path.includes("?") ? "export default 'none'" : "module.exports = {}", loader: "js" }));
  } };
  const [js, css, p] = await Promise.all([
    build({ stdin: { contents: ENTRY, resolveDir: SRC, loader: "tsx" }, bundle: true, write: false, format: "iife", jsx: "automatic", logLevel: "silent", loader: { ".css": "empty" }, plugins: [empty],
      define: { "import.meta.env": '{"DEV":false,"PROD":true,"MODE":"test"}', "import.meta.url": '"http://localhost/"', "process.env.NODE_ENV": '"production"' } }).then((r) => r.outputFiles![0]!.text),
    appCss(ROOT) as Promise<string>,
    openPage(1000, 600),
  ]);
  page = p;
  page.on("Runtime.exceptionThrown", (e) => thrown.push(String(e.exceptionDetails?.exception?.description ?? e.exceptionDetails?.text).slice(0, 300)));
  await page.call("Runtime.enable");
  await page.call("Emulation.setDeviceMetricsOverride", { width: 1000, height: 600, deviceScaleFactor: 1, mobile: false });
  // The desktop shell, as far as a web page's view needs it: what it was last told of the view.
  const shell = `window.isTauri=true;window.shell={place:null,opened:0,heard:[],on:{}};window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
    window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:"main"},currentWebview:{windowLabel:"main",label:"main"}},transformCallback:f=>shell.heard.push(f),unregisterCallback(){},convertFileSrc:s=>s,
    invoke:async(c,a)=>{if(c==="web_embed_open"){shell.opened++;shell.place=a}if(c==="web_embed_place")shell.place=a;if(c==="plugin:event|listen"){shell.on[a.event]=shell.heard[a.handler-1];return 1}if(shell.page&&c.startsWith("web_embed_"))return shell.page(c,a);if(c==="plugin:window|scale_factor")return 1;if(c==="vault_box_config")return{box:"https://box.tail1234.ts.net",vault:"v"};return null}};`;
  // From an address of its own: a page made in place has no localStorage. Nothing moves, so a picture is of the end.
  const files: Record<string, [string, string]> = {
    "/": ["text/html", `<!doctype html><html class="dark"><head><link rel="stylesheet" href="app.css"><style>*,::before,::after{transition:none!important;animation:none!important}</style><script>${shell}</script></head><body><script src="app.js"></script></body></html>`],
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
  assert.deepEqual(thrown, []);
});
after(async () => {
  await page?.close();
  server?.close();
});

test("a bar that comes in over a page is solid: nothing of the page shows through, dark or light", async () => {
  await ev(`T.tiles(${JSON.stringify([DEV, APP])})`);
  await until("both pages' frames", `document.querySelectorAll("[data-tile] iframe").length===2`);
  const theme = (name: string) => ev(`document.documentElement.dataset.theme="${name}";document.documentElement.classList.toggle("dark",${name === "dark"})`);
  /** Every page all of one colour, and on screen: the picture says (a load event can be the page's before it). A
   *  frame's own first load can land after the colour and replace it: set again when it is not there in a second. */
  const pages = async (r: number, g: number) => {
    const set = `document.querySelectorAll("[data-tile] iframe").forEach(f=>{f.srcdoc='<body style="background:rgb(${r},${g},0)">'})`;
    for (const end = Date.now() + 30_000; Date.now() < end; ) {
      await ev(set);
      for (const again = Date.now() + 1000; Date.now() < again; ) {
        const row = await shot(0, 300, 1000, 1);
        if (await ev(`(async()=>{${PX}const p=await px("${row}");return [200,700].every(x=>p[x*4]===${r}&&p[x*4+1]===${g}&&p[x*4+2]===0)})()`)) return;
      }
    }
    assert.fail("the pages were never drawn");
  };
  for (const [tile, x] of [["t0", 200], ["t1", 700]] as const) {
    await pages(255, 0);
    await mouse(x, 300);
    await mouse(x, 2);
    const [l, t, w, h] = await until(`${tile}'s bar`, `(()=>{const h=document.querySelector('[data-tile="${tile}"] [data-tile-head]'),b=h?.getBoundingClientRect();return b?.height?[Math.ceil(b.left)+1,Math.ceil(b.top),Math.floor(b.width)-2,Math.floor(b.height)]:null})()`);
    assert.ok(await ev(`!!document.elementFromPoint(${x},${t + h / 2})?.closest("[data-tile-head]")`), `${tile}: the bar is over the page`);
    const look = async () => {
      const out = { light: "", dark: "" };
      for (const name of ["light", "dark"] as const) (await theme(name), (out[name] = await shot(l, t, w, h)));
      return out;
    };
    const red = await look();
    await pages(0, 255);
    const green = await look();
    assert.ok((await apart(red.light, red.dark)) > 20, `${tile}: the bar is drawn in both themes`);
    // (Two pictures of the same thing can be one level apart at a rounded corner, as the browser draws it in one layer
    // or two: seen on a busy machine. Red against green, 3 is a bar 99 % solid.)
    for (const name of ["dark", "light"] as const) {
      const through = await apart(red[name], green[name]);
      assert.ok(through <= 3, `${tile}: the page shows through its bar (${name}: ${through} of 255)`);
    }
  }
  assert.deepEqual(thrown, []);
});

test("a public page's view is hidden while a menu lies over it, however small, and back after", async () => {
  await ev(`T.tiles(${JSON.stringify([PUBLIC])})`);
  await until("the page's view, on screen", `shell.place?.visible===true`);
  const { x, y, width, height } = await ev("shell.place");
  // A few places over the page, off the grid of points measure() looks at.
  for (const [fx, fy] of [[0.07, 0.11], [0.43, 0.38], [0.81, 0.69]] as const) {
    await ev(`T.menu(${Math.round(x + width * fx)},${Math.round(y + height * fy)})`);
    await until("the view hidden under the menu", `document.querySelector('[role="menuitem"]')&&shell.place.visible===false`);
    await ev("T.noMenu()");
    await until("the view back", `shell.place.visible===true`);
  }
  assert.equal(await ev("shell.opened"), 1, "the page was never loaded again");
});

for (const [name, el] of [["the Ready card", '[data-offer="app/titlebar.acceptReady"]'], ["the Ctrl+K box", "textarea"], ["the Ctrl+K box's fallback", '[data-el="ask-fallback"]'], ["the voice text panel", '[title="Drag to reposition"]'], ["the card of a part that stopped", '[data-el="plugin-reload"]']] as const)
  test(`a public page's view is hidden while ${name} lies over it, wherever that is, and back after`, async () => {
    await ev(`T.tiles(${JSON.stringify([PUBLIC])})`);
    await until("the page's view, on screen", `shell.place?.visible===true`);
    // Heights less than a box apart, over more than one gap between the points measure() looks at. (Two are always in
    // one place: the window's height moves those points under them.)
    for (const y of [200, 235, 270, 305, 340]) {
      await page.call("Emulation.setDeviceMetricsOverride", { width: 1000, height: name === "the Ready card" ? 300 + y : name === "the card of a part that stopped" ? 600 + y : 600, deviceScaleFactor: 1, mobile: false });
      await ev(`T.box[${JSON.stringify(name)}](${y})`);
      await until(`the view hidden under ${name} at ${y}`, `document.querySelector(${JSON.stringify(el)})&&shell.place.visible===false`);
      await ev("T.noMenu()");
      await until("the view back", `shell.place.visible===true`);
    }
    assert.deepEqual(thrown, []);
  });

test("a public page that lays itself out by script fills its tile: opened zoomed, zoomed in and out, resized, hidden and back", async () => {
  // The browser's view: a frame at the bounds the shell was told. Its own zoom is a browser's: a viewport of the bounds
  // over the factor, drawn at the factor. The page is red where it laid itself out, by the size it reads.
  await ev(`(()=>{let f=null,z=1;
    const fit=()=>{const b=shell.place;f.style.cssText="position:fixed;border:0;pointer-events:none;background:#fff;transform-origin:0 0;z-index:9;left:"+b.x+"px;top:"+b.y+"px;width:"+b.width/z+"px;height:"+b.height/z+"px;transform:scale("+z+");visibility:"+(b.visible?"visible":"hidden")};
    shell.page=async(c,a)=>{
      if(c==="web_embed_open"){f?.remove();z=1;f=document.body.appendChild(document.createElement("iframe"));fit();
        f.onload=()=>shell.on["web-embed"]({event:"web-embed",id:1,payload:{id:a.id,kind:"load",loading:false}});
        f.srcdoc='<body style="margin:0;overflow:hidden"><div id="laid" style="background:rgb(255,0,0)"></div><script>const lay=()=>{laid.style.width=innerWidth+"px";laid.style.height=innerHeight+"px"};addEventListener("resize",lay);lay()</'+'script>'}
      if(c==="web_embed_place")fit();
      if(c==="web_embed_zoom"){z=a.factor;fit()}
      if(c==="web_embed_eval")return JSON.stringify(f.contentWindow.eval(a.js)??null);
      if(c==="web_embed_url")return ${JSON.stringify(PUBLIC)};
      return null};})()`);
  /** Red to within 3 px of the view's far corner, for a while (nothing takes it back); else how far it came. */
  const fills = async (when: string) => {
    let red = [0, 0], good = 0;
    for (const end = Date.now() + 5000; Date.now() < end && good < 4; ) {
      const { x, y, width, height, visible } = await ev("shell.place");
      const line = await shot(x, y + height - 3, width, 1), side = await shot(x + width - 3, y, 1, height);
      red = await ev(`(async()=>{${PX}const n=async d=>{const p=await px(d);let k=0;for(let i=0;i<p.length;i+=4)if(p[i]===255&&p[i+1]===0)k++;return k/(p.length/4)};return [await n("${line}"),await n("${side}")]})()`);
      good = visible && red.every((r) => r > 0.98) ? good + 1 : 0;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    assert.ok(good >= 4, `${when}: the page fills its tile (its last row ${Math.round(red[0]! * 100)} %, its last column ${Math.round(red[1]! * 100)} %)`);
  };
  const size = (width: number, height: number) => page.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await size(1000, 600);
  await ev(`T.tiles(${JSON.stringify([PUBLIC])},0.75)`);
  await until("the page's view, on screen", `shell.place?.visible===true&&shell.on["web-embed"]`);
  await fills("opened at 75 %");
  for (const z of [1, 0.75, 1.5, 0.5]) (await ev(`T.zoom(${z})`), await fills(`zoomed to ${z}`));
  await size(820, 700);
  await fills("the window resized");
  await ev("T.menu(300,300)");
  await until("the view hidden", "shell.place.visible===false");
  await size(1100, 640);
  await ev("T.noMenu()");
  await fills("resized while hidden, then shown");
  assert.equal(await ev("document.querySelectorAll('body>iframe').length"), 1, "the page was never loaded again");
  assert.deepEqual(thrown, []);
});
