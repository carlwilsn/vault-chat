// The agent's clicks in a public page, by the app's own runner (src/webPane.ts webPageAct) and page script, in a real
// browser. The page here does at a press what a page built on React does: its handlers change its state, and the state
// is applied once the event is over (a microtask), never between two events made in one script run. So a press and its
// release in one run lost what the press began (2026-12-25: no text could be typed in Excalidraw).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findBrowser, openPage } from "../headless";

const PAGE = `<!doctype html><body style="margin:0"><canvas id="c" width="400" height="300" style="display:block"></canvas>
<button id="b">Save</button><div id="k"><button id="r">Old</button></div><div style="position:relative"><button id="u">Under</button><div id="lid" style="position:absolute;inset:0"></div></div><p id="log"></p>
<script>var state={},next={},tool="",L=[],trail=[];
function set(x){next=Object.assign({},next,x);queueMicrotask(function(){state=next;if(state.editing&&!document.querySelector("textarea")){var t=document.createElement("textarea");document.body.appendChild(t);t.focus()}})}
document.onkeydown=function(e){if(e.target.tagName!=="TEXTAREA")set({tool:e.key})};
c.onpointerdown=function(e){trail=[e.clientX];set({made:state.tool==="t"?"text":"shape"});addEventListener("pointerup",function up(e){removeEventListener("pointerup",up);if(state.made==="text")set({editing:true});else L.push("shape "+trail[0]+".."+e.clientX)})};
c.onpointermove=function(e){trail.push(e.clientX)};c.ondblclick=function(){L.push("dbl");set({editing:true})};
b.onclick=function(e){L.push("save "+e.detail)};u.onclick=function(){L.push("under")};lid.onclick=function(){L.push("lid")};
r.onpointerdown=function(){queueMicrotask(function(){k.innerHTML="<button id=r2>New</button>"})};k.onclick=function(e){L.push("row "+e.target.id)};
function said(){var t=document.querySelector("textarea");return {log:L.join(","),text:t&&t.value}}</script></body>`;

describe.skipIf(!findBrowser())("the agent's clicks in a public page", () => {
  let page: Awaited<ReturnType<typeof openPage>>;
  let run: (...steps: Record<string, unknown>[]) => Promise<{ ok: boolean; note?: string; error?: string }>;
  const ev = async (js: string) => {
    const r = await page.call("Runtime.evaluate", { expression: js, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const open = async () => {
    const { frameTree } = await page.call("Page.getFrameTree");
    await page.call("Page.setDocumentContent", { frameId: frameTree.frame.id, html: PAGE });
    await ev("delete window.__vcDrive");
  };

  beforeAll(async () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", storage);
    const { registerWebPane, webPageAct } = await import("../../src/webPane");
    const { answerOf, driveScript } = await import("../../src/webDrive");
    const { useStore } = await import("../../src/store");
    useStore.setState({ currentFile: "https://example.com/" });
    page = await openPage(412, 700);
    registerWebPane("main", { live: true, act: async () => {}, drive: async (op) => answerOf(await ev(driveScript(op)))!, read: async () => {} });
    run = (...steps) => webPageAct("steps", undefined, undefined, { steps });
  });
  afterAll(async () => {
    await page?.close();
    vi.unstubAllGlobals();
  });

  it("a click and a double-click open what the page opens for a hand, and the text goes there", async () => {
    await open();
    let r = await run({ do: "press", key: "t" }, { do: "click", x: 130, y: 230 }, { do: "write", value: "home", speed: 200 });
    expect(r.error).toBeUndefined();
    expect(r.note).toContain("clicked at 130, 230");
    expect(await ev("said()")).toEqual({ log: "", text: "home" });
    await open();
    r = await run({ do: "press", key: "v" }, { do: "doubleClick", x: 200, y: 100 }, { do: "write", value: "two", speed: 200 });
    expect(r.error).toBeUndefined();
    expect(r.note).toContain("double-clicked at 200, 100");
    expect(await ev("said()")).toEqual({ log: "shape 200..200,shape 200..200,dbl", text: "two" });
  });

  it("drags, plain clicks, a covered element named by its text, and one the page draws again at the press", async () => {
    await open();
    const r = await run({ do: "press", key: "v" }, { do: "drag", x: 50, y: 50, to: { x: 250, y: 150 } }, { do: "click", text: "Save" }, { do: "doubleClick", text: "Save" }, { do: "click", text: "Under" }, { do: "click", text: "Old" });
    expect(r.error).toBeUndefined();
    expect(r.note).toMatch(/clicked e\d+ button "Save"; .*double-clicked e\d+ button "Save"/);
    // (Pressed on a button that is gone at the release: the click is the row's, as with a mouse.)
    expect((await ev("said()")).log).toBe("shape 50..250,save 1,save 1,save 2,under,row k");
  });
});
