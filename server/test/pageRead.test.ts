// Reading a page aloud, the page's side (src/pageRead.ts), in a real browser: its sentences once each in order, also of a
// book's pages that are not shown yet; the voice's sentence turns the book's own page; a mark is drawn, the page unchanged.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { findBrowser, openPage } from "../headless";
import { driverJs } from "../../src/webDrive";

const BOOK = `<!doctype html><title>Tides</title><style>.page{display:none}.page.on{display:block}.tip{display:none}</style><nav><a href="#x">Contents</a></nav>
<section class="page on"><h1>Tides</h1><p>The sea <b>rises</b> twice a day. Dr. Moon asked why, e.g. at noon.</p><p class="tip">A hidden tip.</p></section>
<section class="page"><p>Page two begins. It says "so." Then it ends</p><ul><li>One</li><li>Two items</li></ul></section>
<section class="page"><p>The last page. ${"Far down. ".repeat(3)}</p></section>
<button id="b">Back</button><button id="n">Next</button><a href="ch2.html">Next chapter</a><script>let k=0;const p=[...document.querySelectorAll(".page")];const go=(d)=>{p[k].classList.remove("on");k=Math.max(0,Math.min(p.length-1,k+d));p[k].classList.add("on")};n.onclick=()=>go(1);b.onclick=()=>go(-1)</script>`;

describe.skipIf(!findBrowser())("a page read aloud", () => {
  let server: Server;
  let page: Awaited<ReturnType<typeof openPage>>;
  const ev = async (expression: string) => (await page.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
  const step = async (op: unknown) => JSON.parse(await ev(`Promise.resolve((${driverJs()})(${JSON.stringify(op)}))`));
  beforeAll(async () => {
    server = createServer((_q, r) => r.writeHead(200, { "content-type": "text/html" }).end(BOOK));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    page = await openPage(900, 600);
    await page.call("Page.navigate", { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
    while (!(await ev("!!document.querySelector(\"#n\")"))) await new Promise((r) => setTimeout(r, 50));
  }, 60_000);
  afterAll(async () => (await page?.close(), server?.close()));

  it("every sentence once, in order; nothing of its controls or tips", async () => {
    const r = await step({ op: "lines" });
    expect(r.lines).toEqual(["Tides", "The sea rises twice a day.", "Dr. Moon asked why, e.g. at noon.", "Page two begins.", 'It says "so."', "Then it ends", "One", "Two items", "The last page.", "Far down.", "Far down.", "Far down."]);
    expect([r.title, r.next]).toEqual(["Tides", "ch2.html"]);
  });
  it("the voice's sentence is marked, its page turned to; a mark by what it says", async () => {
    const html = await ev("document.body.innerHTML.length");
    expect(await step({ op: "reading", i: 1, text: "The sea rises twice a day." })).toEqual({ ok: true, turned: 0, shown: true });
    expect(await ev('[...CSS.highlights.get("vc-read")][0].toString()')).toBe("The sea rises twice a day.");
    expect(await ev("document.body.innerHTML.length")).toBe(html);
    expect(await step({ op: "reading", i: 8, text: "The last page." })).toEqual({ ok: true, turned: 2, shown: true });
    expect(await ev('document.querySelector(".page.on").textContent.includes("last page")')).toBe(true);
    expect(await step({ op: "mark", text: "twice a day" })).toEqual({ marked: "The sea rises twice a day.", shown: false });
    expect(await ev('[...CSS.highlights.get("vc-mark")][0].toString()')).toBe("The sea rises twice a day.");
    expect((await step({ op: "mark", text: "not there" })).error).toBeTruthy();
  });
});
