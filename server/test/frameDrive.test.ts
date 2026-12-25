// The agent's steps inside frames of the app's window, at any depth (src/webDrive.ts ROUTE_JS): a page in a sandboxed
// frame of an opaque origin, as an app's or a note's page is, with a frame that page writes itself inside it, and one of
// another site beside them. In a real browser, Carl's mouse and keys real input.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { ROOT } from "./helpers";
import { findBrowser, openPage } from "../headless";
import { PAGE_DRIVE_BRIDGE } from "../../src/webDrive";
import { PAGE_SNAP_BRIDGE } from "../../src/pageSnap";

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">`;
const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const INNER = `<!doctype html><title>Inner</title><body style="margin:0;background:#0a0"><button onclick="this.textContent='Deep '+(event.isTrusted?'Carl':'agent')">Deep button</button><input aria-label="Deep field"></body>`;
const GAME = `<!doctype html><html><head>${CSP}${PAGE_SNAP_BRIDGE}${PAGE_DRIVE_BRIDGE}</head><body style="margin:0"><canvas id="c" width="200" height="100" tabindex="0" style="display:block;width:200px;height:100px"></canvas>
<iframe id="in" sandbox="allow-scripts" title="Nested" style="border:0;display:block;width:200px;height:80px" srcdoc="${attr(INNER)}"></iframe><input type="checkbox" role="switch" aria-label="A switch"><p id="log"></p>
<script>var L=[],down={},x=0,c=document.getElementById("c"),g=c.getContext("2d");c.onkeydown=function(e){if(e.repeat)return;down[e.key]=performance.now();L.push("+"+e.key+(e.shiftKey?"^":""))};c.onkeyup=function(e){L.push("-"+e.key+":"+Math.round((performance.now()-down[e.key])/100));delete down[e.key]};c.onclick=function(e){L.push("click "+Math.round(e.offsetX)+","+Math.round(e.offsetY))};
var target=150;function draw(){if(down.ArrowRight)x+=2;if(down.ArrowLeft)x-=2;g.fillStyle="#fff";g.fillRect(0,0,200,100);g.fillStyle="#f00";g.fillRect(target,0,4,100);g.fillStyle="#00f";g.fillRect(x,50,4,4);log.textContent=L.join(" ");requestAnimationFrame(draw)}draw();
window.vcReadings={x:function(){return x},aim:function(t){target=t}};</script></body></html>`;
const ENTRY = `import {appHandle,takeAppSeen} from "./src/appDrive";import {captureWindow} from "./src/screenCapture";import {lookAt} from "./src/pageSnap";window.lookAt=lookAt;window.cap=()=>captureWindow("window");window.ask=op=>appHandle.drive(op);window.look=async()=>{await appHandle.read();return takeAppSeen()};window.up=true;`;
// Two tiles, a page of ours in the right one and another site's in the left, and a divider between them (4 px at 400) as
// pages write them: followed on the window, or by capture. What is dragged onto a drop zone goes with the browser's own.
const LIST = `<!doctype html><body style="margin:0">${PAGE_DRIVE_BRIDGE}<div id="k" style="width:40px;height:40px;background:#00f"></div><div id="m" draggable="true" style="position:absolute;left:100px;top:0;width:40px;height:40px">Mine</div><div id="z" style="position:absolute;top:200px;width:200px;height:100px">zone</div><p id="log" style="position:absolute;top:320px"></p>
<script>var L=[],on=0;k.onpointerdown=function(){on=1};onpointermove=function(e){if(on)L.push(e.clientX)};onpointerup=function(e){if(on)log.textContent="knob "+L[0]+".."+L[L.length-1]+" up "+e.clientX;on=0};z.ondragover=function(e){e.preventDefault()};z.ondrop=function(){log.textContent="dropped inside"}</script></body>`;
const SPLIT = `<!doctype html><body style="margin:0"><iframe id="far" sandbox="allow-scripts" style="position:absolute;left:0;top:0;width:400px;height:440px;border:0" srcdoc="<p>Not ours</p>"></iframe>
<iframe id="near" sandbox="allow-scripts" style="position:absolute;left:404px;top:0;width:496px;height:440px;border:0" srcdoc="${attr(LIST)}"></iframe><div id="bar" style="position:absolute;left:400px;top:0;width:4px;height:440px;background:#888"></div>
<div id="card" draggable="true" style="position:absolute;left:600px;top:450px;width:80px;height:40px">Card</div><div id="zone" style="position:absolute;left:300px;top:450px;width:200px;height:100px">Zone</div>
<script>var seen=[],drops=[],how="window",drag=0;function put(x){bar.style.left=x+"px";far.style.width=x+"px";near.style.left=x+4+"px";near.style.width=896-x+"px"}
bar.onpointerdown=function(e){drag=1;seen=[];if(how==="capture")bar.setPointerCapture(e.pointerId)};function mv(e){if(drag){seen.push(e.clientX);put(e.clientX-2)}}function lift(e){if(drag)seen.push("up "+e.clientX);drag=0}
onpointermove=function(e){if(how==="window")mv(e)};onpointerup=function(e){if(how==="window")lift(e)};bar.onpointermove=function(e){if(how==="capture")mv(e)};bar.onpointerup=function(e){if(how==="capture")lift(e)};
zone.ondragover=function(e){e.preventDefault()};ondrop=function(e){drops.push(e.target.id)};card.ondragend=function(){drops.push("end")}</script><script src="/app.js"></script></body>`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!findBrowser())("the agent's steps inside frames", () => {
  let server: Server;
  let page: Awaited<ReturnType<typeof openPage>>;
  let at = "";
  const ev = async (js: string) => {
    const r = await page.call("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const step = (op: Record<string, unknown>): Promise<any> => ev(`ask(${JSON.stringify({ hold: "r", ...op })})`);
  const ok = async (op: Record<string, unknown>) => {
    const a = await step(op);
    expect(a.error, JSON.stringify(op)).toBeUndefined();
    return a;
  };
  const click = async (x: number, y: number) => {
    for (const type of ["mousePressed", "mouseReleased"]) await page.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const look = async (): Promise<{ text: string; elements: string[]; routine?: any }> => ev("look()");
  const refOf = async (what: RegExp) => (await look()).elements.find((e) => what.test(e))!.split(" ")[0]!;
  const open = async (path = "") => {
    await page.call("Page.navigate", { url: at + path });
    for (let i = 0; i < 100 && !(await ev("window.up===true").catch(() => false)); i++) await sleep(100);
    await click(50, 15);
  };

  beforeAll(async () => {
    const js = (await build({ stdin: { contents: ENTRY, resolveDir: ROOT, loader: "ts" }, bundle: true, write: false, format: "iife", external: ["./webPane"], logLevel: "error" })).outputFiles[0]!.text;
    // The game's frame is drawn at half size and off the corner: points are translated.
    const PAGE = `<!doctype html><html><body style="margin:0"><textarea id="chat" style="display:block;width:200px;height:40px"></textarea>
<iframe id="game" title="Game" data-vc-page sandbox="allow-scripts" style="position:absolute;left:300px;top:100px;width:400px;height:400px;border:0;transform:scale(.5);transform-origin:0 0" srcdoc="${attr(GAME)}"></iframe>
<iframe id="other" title="Elsewhere" sandbox="allow-scripts" style="position:absolute;left:20px;top:300px;width:200px;height:60px" srcdoc="<button>Not ours</button>"></iframe><script src="/app.js"></script></body></html>`;
    server = createServer((q, s) => (s.setHeader("content-type", q.url === "/app.js" ? "text/javascript" : "text/html"), s.end(q.url === "/app.js" ? js : q.url === "/split" ? SPLIT : PAGE)));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    page = await openPage(900, 700);
    await page.call("Page.enable");
  });
  afterAll(async () => {
    page?.close();
    server?.close();
  });

  it("reads them with refs that say where, a frame in a frame too, and says which one it can't reach", async () => {
    await open();
    const r = await look();
    const els = r.elements.join("\n");
    expect(els).toMatch(/switch "A switch" \[ \]/);
    expect(els).toMatch(/^e\d+ frame "Game" \(view 400 x 400\)$/m);
    expect(els).toMatch(/^e\d+\.e\d+ frame "Nested"/m);
    expect(els).toMatch(/^e\d+\.e\d+\.e\d+ button "Deep button"$/m);
    expect(els).toMatch(/^e\d+ frame "Elsewhere" \(its page is not reached\)$/m);
    expect(els).not.toContain("Not ours");
  });

  it("clicks at a point, by ref and by text, and types, at any depth; Carl's focus stays", async () => {
    await open();
    await ok({ op: "point", x: 350, y: 125 });
    await ok({ op: "click", x: 350, y: 125 });
    await sleep(60);
    expect((await look()).text).toContain("click 100,50");
    const deep = await refOf(/Deep field/);
    const p = await ok({ op: "point", ref: deep });
    // (Its place comes back in the window's own pixels.)
    expect(p.x).toBeGreaterThan(300);
    expect(p.x).toBeLessThan(500);
    await ok({ op: "click", ref: deep });
    await ok({ op: "write", char: "h" });
    await ok({ op: "write", char: "i" });
    await ok({ op: "click", text: "Deep button" });
    const els = (await look()).elements.join("\n");
    expect(els).toContain('"Deep field" = "hi"');
    expect(els).toContain('"Deep agent"');
    expect(await ev("document.activeElement.id")).toBe("chat");
    expect((await step({ op: "click", x: 60, y: 330 })).error).toMatch(/does not answer/);
  });

  it("holds keys together for a time, and lifts them when the run ends", async () => {
    await open();
    await ok({ op: "click", x: 350, y: 125 });
    await ok({ op: "keys", keys: ["Shift", "ArrowUp"], ms: 500 });
    await ok({ op: "keys", keys: ["f"], ms: 100 });
    await sleep(700);
    expect((await look()).text).toMatch(/\+Shift\^ \+ArrowUp\^ \+F\^ -F:1 (-Shift:5 -ArrowUp:5|-ArrowUp:5 -Shift:5)/);
    await ok({ op: "keys", keys: ["ArrowUp"], ms: 9000 });
    await ok({ op: "release" });
    await sleep(60);
    expect((await look()).text).toMatch(/\+ArrowUp -ArrowUp:0$/m);
  });

  it("a routine acts between the agent's words, by pixels and readings, and stops when it is not steered", async () => {
    await open();
    await ok({ op: "click", x: 350, y: 125 });
    expect((await step({ op: "routine", code: "return 1 +", ms: 5000 })).error).toMatch(/not a program/);
    expect((await step({ op: "routine", code: "io.done()", ms: 5000 })).error).toMatch(/returns the function/);
    // It finds the red bar by its pixels and keeps the dot on it.
    const code = `return function(){var p=io.pixels("#c").data,t=-1;for(var i=0;i<200;i++)if(p[i*4]===255&&p[i*4+1]===0){t=i;break}var d=t-io.readings.x();io.say({t:t,x:io.readings.x(),goal:io.goal});io.hold(Math.abs(d)<3?"":d>0?"ArrowRight":"ArrowLeft")}`;
    await ok({ op: "routine", code, ms: 3000, goal: "a" });
    expect(await ok({ op: "release" })).toMatchObject({ still: true });
    expect(await ev("game.hasAttribute('data-vc-driven')")).toBe(true);
    await sleep(1800);
    let r = (await look()).routine;
    expect(r).toMatchObject({ on: true, said: { t: 150, goal: "a" } });
    expect(Math.abs(r.said.x - 150)).toBeLessThan(6);
    // Another in its place: still the agent's, all the way.
    await ok({ op: "routine", code, ms: 3000, goal: "a" });
    await ok({ op: "release" });
    await sleep(300);
    expect(await ev("game.hasAttribute('data-vc-driven')")).toBe(true);
    await ok({ op: "tell", goal: "b" });
    await sleep(100);
    expect((await look()).routine.said.goal).toBe("b");
    await sleep(3200);
    r = (await look()).routine;
    expect(r).toMatchObject({ on: false, ended: "no word from the agent for 3 s" });
    expect(await ev("game.hasAttribute('data-vc-driven')")).toBe(false);
    // Never in the app's own window.
    expect((await step({ op: "click", x: 700, y: 20 })).error).toBeUndefined();
    expect((await step({ op: "routine", code, ms: 3000 })).error).toMatch(/not here/);
  }, 20_000);

  it("a press lasts as long as a finger's, so a game that looks once a frame sees it", async () => {
    await open();
    await ok({ op: "click", x: 350, y: 125 });
    await ok({ op: "key", key: "Escape" });
    await sleep(150);
    expect(await ev("game.hasAttribute('data-vc-driven')")).toBe(true);
    expect(JSON.stringify((await look()).text)).toContain("+Escape -Escape:1");
  });

  it("Carl's own click or key in any of them ends the run, its keys and its routine", async () => {
    await open();
    await ok({ op: "click", x: 350, y: 125 });
    await ok({ op: "routine", code: "return function(){io.hold('ArrowRight')}", ms: 60000 });
    await ok({ op: "release" });
    await sleep(200);
    expect((await look()).routine).toMatchObject({ on: true });
    // In the frame inside the frame: heard there, and passed up.
    await click(380, 180);
    await sleep(200);
    expect((await look()).routine).toMatchObject({ on: false, ended: expect.stringContaining("Carl took over") });
    expect((await look()).text).toMatch(/-ArrowRight:\d+$/m);
    await open();
    await ok({ op: "click", x: 350, y: 125 });
    await ok({ op: "keys", keys: ["ArrowRight"], ms: 9000 });
    // He is in the frame, and presses a key there: the whole run is his.
    await click(320, 120);
    expect(await step({ op: "click", x: 60, y: 200 })).toMatchObject({ took: true });
    expect((await look()).text).toMatch(/-ArrowRight:\d+/);
  });

  it("holds keys in a frame inside the frame, and Carl's own key there lifts them and ends the run", async () => {
    await open();
    const deep = await refOf(/Deep field/);
    await ok({ op: "click", ref: deep });
    await ok({ op: "keys", keys: ["Shift", "a"], ms: 200 });
    await sleep(350);
    expect((await look()).elements.join("\n")).toContain('"Deep field" = "A"');
    await ok({ op: "keys", keys: ["b"], ms: 9000 });
    await click(380, 180);
    await sleep(100);
    const had = (await look()).elements.find((e) => e.includes("Deep field"));
    expect(had).toContain('= "Ab');
    // (Its repeat starts at 400 ms: no more letters, and no further step of that run.)
    await sleep(700);
    expect((await look()).elements.find((e) => e.includes("Deep field"))).toBe(had);
    expect(await step({ op: "keys", keys: ["c"], ms: 100 })).toMatchObject({ took: true });
  });

  it("a frame keeps the mark of a routine for good, whatever its code says (src/liveBridge.ts: it speaks no more for Carl)", async () => {
    await open();
    await ok({ op: "click", x: 350, y: 125 });
    expect(await ev("game.hasAttribute('data-vc-ran')")).toBe(false);
    await ok({ op: "routine", code: "parent.postMessage({vcOver:1},'*');return function(){io.done()}", ms: 5000 });
    await ok({ op: "release" });
    await sleep(1300);
    expect(await ev("game.hasAttribute('data-vc-driven')")).toBe(false);
    expect(await ev("game.hasAttribute('data-vc-ran')")).toBe(true);
  });

  it("a page that is a window of its own, as a public one is, runs no routine and is not clicked through a frame; a hold works", async () => {
    await open();
    const { driveScript } = await import("../../src/webDrive");
    const top = async (op: Record<string, unknown>) => JSON.parse(await ev(driveScript({ hold: "p", ...op } as any)));
    expect((await top({ op: "routine", code: "window.ran=1;return function(){}", ms: 5000 })).error).toMatch(/not here/);
    expect(await ev("window.ran")).toBeUndefined();
    expect((await top({ op: "click", x: 60, y: 330 })).error).toMatch(/can't be reached/);
    await ev("onkeyup=function(e){window.lifted=e.key};0");
    expect(await top({ op: "keys", keys: ["ArrowUp"], ms: 100 })).toEqual({ did: "held" });
    await sleep(250);
    expect(await ev("window.lifted")).toBe("ArrowUp");
  });

  it("a step's own picture is the page alone, small, with the frame inside it", async () => {
    await open();
    const r = await ev(`(async()=>{const p=await lookAt(game),i=new Image();i.src="data:image/png;base64,"+p.data;await i.decode();const c=document.createElement("canvas");c.width=i.width;c.height=i.height;const g=c.getContext("2d");g.drawImage(i,0,0);const at=(x,y)=>[...g.getImageData(x,y,1,1).data].slice(0,3).join();return [i.width,p.scale,at(152,20),at(180,170)]})()`);
    expect(r).toEqual([400, 1, "255,0,0", "0,170,0"]);
    const small = await ev(`(async()=>{game.style.width="1600px";await new Promise(r=>setTimeout(r,100));const p=await lookAt(game),i=new Image();i.src="data:image/png;base64,"+p.data;await i.decode();const c=document.createElement("canvas");c.width=i.width;c.height=i.height;const g=c.getContext("2d");g.drawImage(i,0,0);return [i.width,p.scale,[...g.getImageData(60.8,8,1,1).data].slice(0,3).join()]})()`);
    expect(small.slice(0, 2)).toEqual([640, 2.5]);
    expect(small[2].split(",").map(Number)[0]).toBeGreaterThan(200);
  });

  // As the runner sends a drag (src/webPane.ts).
  const drag = async (x: number, y: number, tx: number, ty: number) => {
    await ok({ op: "over", x, y });
    await ok({ op: "down", x, y });
    const to = await ok({ op: "where", x: tx, y: ty });
    for (let i = 1; i <= 8; i++) await ok({ op: "drag", x: x + ((to.x - x) * i) / 8, y: y + ((to.y - y) * i) / 8 });
    await ok({ op: "up", x: to.x, y: to.y });
  };

  it("a drag begun beside a frame stays the page's own over it, both ways, in its own pixels", async () => {
    for (const how of ["window", "capture"]) {
      await open("split");
      await ev(`how="${how}";0`);
      await drag(402, 250, 602, 250);
      expect(await ev("seen"), how).toEqual([427, 452, 477, 502, 527, 552, 577, 602, "up 602"]);
      expect(await ev("bar.offsetLeft")).toBe(600);
      // Back over the other frame, one whose page never answers.
      await drag(602, 250, 202, 250);
      expect(await ev("seen"), how).toEqual([552, 502, 452, 402, 352, 302, 252, 202, "up 202"]);
      expect(await ev("bar.offsetLeft")).toBe(200);
      // The press is over: the frame has the pointer again.
      await ok({ op: "click", x: 210, y: 220 });
    }
  });

  it("a drag inside a frame stays in it; a card dropped on the page's own zone drops there, on a frame nowhere", async () => {
    await open("split");
    await drag(424, 20, 624, 220);
    expect((await look()).text).toContain("knob 45..220 up 220");
    await drag(524, 20, 500, 250);
    expect((await look()).text).toContain("dropped inside");
    await open("split");
    await drag(640, 470, 400, 500);
    expect(await ev("drops")).toEqual(["zone", "end"]);
    await ev("ondragover=function(e){e.preventDefault()};drops=[];0");
    await drag(640, 470, 500, 250);
    expect(await ev("drops")).toEqual(["end"]);
    expect((await look()).text).not.toContain("dropped inside");
  });

  it("its picture shows the frame and the one inside it", async () => {
    await open();
    const [a, b] = await ev(`(async()=>{const s=await cap(),i=new Image();i.src=s.data.startsWith("data:")?s.data:"data:image/png;base64,"+s.data;await i.decode();const c=document.createElement("canvas");c.width=i.width;c.height=i.height;const g=c.getContext("2d");g.drawImage(i,0,0);const k=i.width/900,at=(x,y)=>[...g.getImageData(x*k,y*k,1,1).data].slice(0,3).join();return [at(376,110),at(390,185)]})()`);
    expect(a).toBe("255,0,0");
    expect(b).toBe("0,170,0");
  });
});
