// The pictures the app draws of itself (src/screenCapture.ts) and a page of itself (src/pageSnap.ts), beside the
// browser's own of the same moment, with things scrolled: what is sticky, fixed, absolute or anchored in scrolled content
// is where the browser has it (2026-12-25: an app anchored to its place in a note was drawn over the text below it).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { ROOT } from "./helpers";
import { findBrowser, openPage } from "../headless";
import { PAGE_SNAP_BRIDGE } from "../../src/pageSnap";

const rows = (n: number, w = "auto") => Array.from({ length: n }, (_, i) => `<div style="height:30px;width:${w};background:hsl(${i * 37} 70% 70%)"></div>`).join("");
const box = (color: string, more: string) => `<div style="width:40px;height:20px;background:${color};${more}"></div>`;
const PAGE = `<!doctype html><head><style>body{margin:0;background:#fff}.s{position:absolute;width:180px;height:150px;overflow:auto;background:#ddd}
::-webkit-scrollbar{display:none}.s>:last-child{outline:3px solid #000;outline-offset:-3px}#quoted::before{content:"";display:block;height:12px;background:#f0f}</style></head><body>
<div id="plain" class="s" style="left:10px;top:10px;position:relative;padding:7px">${rows(3)}<div style="anchor-name:--seat;height:40px"></div>${box("#00f", "position:absolute;position-anchor:--seat;top:anchor(top);left:20px")}
<div><p style="margin:0">${box("#0a0", "position:absolute;top:130px;left:90px")}</p></div>${box("#f80", "position:sticky;top:5px")}${rows(12)}</div>
<div style="position:absolute;left:210px;top:10px;width:180px;height:150px"><div id="still" class="s" style="position:static;padding:9px">${rows(4)}${box("#000", "position:absolute;top:60px;left:70px")}${box("#808", "position:fixed;top:120px;left:330px")}${rows(12)}</div></div>
<div id="quoted" class="s" style="left:10px;top:180px">${box("#f80", "position:sticky;top:0;left:0")}${rows(12, "400px")}</div>
<div id="flex" class="s" style="left:210px;top:180px;display:flex;gap:10px">${Array.from({ length: 8 }, (_, i) => `<div style="flex:none;width:60px;background:hsl(${i * 50} 60% 60%)"></div>`).join("")}<div style="flex:none;width:60px;position:sticky;left:4px;background:#111"></div></div>
<div id="outer" class="s" style="left:10px;top:350px;position:absolute">${rows(3)}<div id="inner" style="height:90px;overflow:auto;background:#fff">${box("#c00", "position:sticky;top:0")}${rows(9)}</div>${rows(9)}</div>
${box("#0aa", "position:fixed;right:20px;bottom:10px")}${box("#a0a", "position:absolute;left:220px;top:640px")}<div style="height:1400px"></div></body>`;

describe.skipIf(!findBrowser())("a picture of what is scrolled", () => {
  let page: Awaited<ReturnType<typeof openPage>>;
  const ev = async (js: string) => {
    const r = await page.call("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  /** How many pixels of a picture are not the browser's own. */
  const off = async (draw: string) => {
    const real = (await page.call("Page.captureScreenshot", { format: "png" })).data;
    return ev(`(async()=>{const W=420*devicePixelRatio,H=560*devicePixelRatio,px=async u=>{const i=new Image();i.src=u;await i.decode();const c=document.createElement("canvas");c.width=W;c.height=H;const g=c.getContext("2d");g.drawImage(i,0,0,W,H);return g.getImageData(0,0,W,H).data};
const a=await px("data:image/png;base64,${real}"),b=await px(await ${draw});let n=0;for(let i=0;i<a.length;i+=4)if(Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2])>40)n++;return n})()`);
  };
  const PAGES_OWN = `new Promise(ok=>{const on=e=>{const r=e.data&&e.data.__vc_snap_result;if(r){removeEventListener("message",on);ok(r.dataUrl)}};addEventListener("message",on);postMessage({__vc_snap:"x"},"*")})`;
  const APPS_OWN = `cap().then(c=>"data:image/png;base64,"+c.data)`;

  beforeAll(async () => {
    const js = (await build({ stdin: { contents: `import {captureWindow} from "./src/screenCapture";window.cap=()=>captureWindow("window");`, resolveDir: ROOT, loader: "ts" }, bundle: true, write: false, format: "iife", external: ["./webPane"], logLevel: "error" })).outputFiles[0]!.text;
    page = await openPage(420, 560);
    await page.call("Emulation.setDeviceMetricsOverride", { width: 420, height: 560, deviceScaleFactor: 1, mobile: false });
    const { frameTree } = await page.call("Page.getFrameTree");
    await page.call("Page.setDocumentContent", { frameId: frameTree.frame.id, html: PAGE });
    await ev(js + ";1");
    await ev(PAGE_SNAP_BRIDGE.replace(/^<script>/, "").replace(/<\/script>$/, "") + ";1");
  });
  afterAll(async () => page?.close());

  const at = (y: number, x = 0) => `for(const e of [plain,still,quoted,flex,outer,inner]){e.scrollTop=${y};e.scrollLeft=${x}}`;
  for (const [y, x] of [[0, 0], [1, 0], [47, 30], [120, 90], [9999, 9999]] as const)
    it(`boxes scrolled to ${y}, ${x}`, async () => {
      await ev(at(y, x) + "scrollTo(0,0)");
      expect({ app: await off(APPS_OWN), page: await off(PAGES_OWN) }).toEqual({ app: 0, page: 0 });
    });
  it("on a screen of twice the pixels, where the app's picture is laid out zoomed", async () => {
    await page.call("Emulation.setDeviceMetricsOverride", { width: 420, height: 560, deviceScaleFactor: 2, mobile: false });
    await ev(at(47, 30) + "scrollTo(0,0)");
    expect(await off(APPS_OWN)).toBe(0);
    await page.call("Emulation.setDeviceMetricsOverride", { width: 420, height: 560, deviceScaleFactor: 1, mobile: false });
  });
  it("a box keeps its scrollbar, with its thumb where it was", async () => {
    // (The test browser hides a page's own bars, not a picture's: looked for in the picture alone.)
    await ev(`document.head.insertAdjacentHTML("beforeend","<style id=bars>#plain::-webkit-scrollbar{display:block;width:8px}#plain::-webkit-scrollbar-thumb{background:#345}</style>")`);
    const thumb = (draw: string) => ev(`(async()=>{const i=new Image();i.src=await ${draw};await i.decode();const c=document.createElement("canvas");c.width=420;c.height=560;const g=c.getContext("2d");g.drawImage(i,0,0,420,560);const d=g.getImageData(200,10,1,164).data,y=[];for(let k=0;k<164;k++)if(d[k*4]===0x33&&d[k*4+2]===0x55)y.push(k);return [y[0],y[y.length-1]]})()`);
    const spots = [];
    for (const y of [0, 9999]) {
      await ev(`plain.scrollTop=${y}`);
      const [a, b] = [await thumb(APPS_OWN), await thumb(PAGES_OWN)];
      expect(a).toEqual(b);
      spots.push(a);
    }
    await ev("bars.remove()");
    expect(spots[0][0]).toBe(0);
    expect(spots[1][1]).toBe(163);
    expect(spots[1][0]).toBeGreaterThan(60);
  });
  it("the page itself scrolled, with a box in it", async () => {
    for (const y of [60, 333]) {
      await ev(at(47) + `scrollTo(0,${y})`);
      expect(await off(PAGES_OWN)).toBe(0);
    }
  });
});
