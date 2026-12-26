// The agent's steps in the frames of a public page (src/webFrames.ts), by the app's own runner (src/webPane.ts), in a real
// browser: a page with a dialog of another site in it (a process of its own, as Google's share dialog has), a frame of a
// third origin inside that dialog, and one of another origin that shares the page's process. The shell's part
// (web_embed.rs: the sessions of the frames, a few calls of the debugging protocol) is played by the test over the same
// protocol. Carl's own mouse is real input.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { findBrowser, openPage } from "../headless";
import type { ViewReach } from "../../src/webFrames";
import type { WebPageSeen } from "../../src/layoutTypes";

const FIELDS = (name: string) => `<button onclick="this.textContent='${name} '+(event.isTrusted?'Carl':'agent')">${name} button</button><input aria-label="${name} field">`;
const pages: Record<string, (deep: string, near: string) => string> = {
  "/deep": () => `<title>Deep</title><body style="margin:0">${FIELDS("Deep")}<div contenteditable role="textbox" aria-label="Deep note">old</div></body>`,
  "/near": () => `<title>Near</title><body style="margin:0">${FIELDS("Near")}<input type="password" aria-label="Near secret" value="hunter2"></body>`,
  // (Ready once its field has kept the focus: a frame just opened may lose it again as the browser moves the focus in.)
  "/dialog": (deep) => `<title>Dialog</title><body style="margin:0;height:900px"><div id="hov" onmouseover="this.textContent='hovered'" style="width:80px;height:20px">hover me</div>${FIELDS("Share")}
<input id="who" aria-label="Add people" value="someone"><iframe title="Inner" src="${deep}" style="display:block;border:0;width:300px;height:90px"></iframe><p id="log"></p>
<script>var L=[];onkeydown=function(e){L.push(e.key);log.textContent="keys "+L.join(" ")};var w=document.getElementById("who"),n=0,t=setInterval(function(){if(document.activeElement!==w){n=0;w.focus({preventScroll:true})}else if(++n===5){clearInterval(t);log.textContent="ready"}},20)</script></body>`,
};
const MAIN = (dialog: string, near: string) => `<!doctype html><title>Main</title><body style="margin:0"><button id="open" onclick="dlg.style.display='block';dlg.src=dlg.dataset.src;dlg.focus()">Open share</button><input aria-label="Main field" value="Untitled document">
<iframe id="near" title="Near" src="${near}" style="position:absolute;left:10px;top:60px;width:350px;height:60px;border:0"></iframe>
<iframe id="dlg" title="Share" data-src="${dialog}" style="display:none;position:absolute;left:100px;top:150px;width:400px;height:300px;border:5px solid #888"></iframe>
<p id="keys" style="position:absolute;top:480px"></p><script>var K=[];onkeydown=function(e){K.push(e.key);keys.textContent="main keys "+K.join(" ")}</script></body>`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!findBrowser())("the agent in the frames of a public page", () => {
  let servers: Server[] = [];
  let page: Awaited<ReturnType<typeof openPage>>;
  let at = "";
  let seen: WebPageSeen;
  let reach: ViewReach;
  let mod: typeof import("../../src/webFrames");
  let pane: typeof import("../../src/webPane");
  let act: (what: any, args?: Record<string, unknown>) => Promise<{ ok: boolean; note?: string; error?: string }>;
  let off = () => {};
  let drive: ReturnType<typeof import("../../src/webFrames").viewDrive>;
  const ev = async (js: string) => {
    const r = await page.call("Runtime.evaluate", { expression: js, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const steps = (...s: Record<string, unknown>[]) => act("steps", { steps: s });
  const ok = async (p: Promise<{ ok: boolean; note?: string; error?: string }>) => {
    const r = await p;
    expect(r.error).toBeUndefined();
    return r.note!;
  };
  const open = () => ok(steps({ do: "click", text: "Open share" }, { do: "wait", text: "ready" }, { do: "wait", text: "Deep button" }));
  const els = () => seen.elements!.join("\n");
  const refOf = (what: RegExp) => seen.elements!.find((e) => what.test(e))!.split(" ")[0]!;
  const use = async (r: ViewReach, allowed?: (url: string) => boolean) => {
    const { seenOf } = await import("../../src/webDrive");
    drive = mod.viewDrive(r, allowed);
    off();
    off = pane.registerWebPane("main", { live: true, act: async () => {}, drive, read: async () => {
      const a = await drive({ op: "read" });
      if (a.error) throw new Error(String(a.error));
      seen = seenOf(a);
    } });
  };

  beforeAll(async () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", storage);
    mod = await import("../../src/webFrames");
    pane = await import("../../src/webPane");
    const { useStore } = await import("../../src/store");
    useStore.setState({ currentFile: "https://example.com/" });
    act = (what, args = {}) => pane.webPageAct(what, undefined, undefined, args);
    const ports: number[] = [];
    const url = (host: string, n: number, path: string) => `http://${host}:${ports[n]}${path}`;
    for (let n = 0; n < 2; n++) {
      const s = createServer((q, r) => {
        r.setHeader("content-type", "text/html");
        // Another site (localhost) for the dialog; the page's own host on another port for the frame inside it and beside it.
        const deep = url("127.0.0.1", 1, "/deep"), near = url("127.0.0.1", 1, "/near");
        r.end(q.url === "/" ? MAIN(url("localhost", 1, "/dialog"), near) : `<!doctype html>${pages[q.url!]?.(deep, near) ?? ""}`);
      });
      await new Promise<void>((done) => s.listen(0, () => done()));
      ports.push((s.address() as AddressInfo).port);
      servers.push(s);
    }
    at = url("127.0.0.1", 0, "/");
    page = await openPage(700, 600);
    await page.call("Page.enable");
    // As web_embed.rs: frames with a process of their own get a session, their own frames are asked for on it.
    const sessions = new Map<string, string>();
    const attach = (s?: string) => page.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe" }] }, 5000, s);
    const hear = (s?: string) => {
      page.on("Target.attachedToTarget", (p) => {
        sessions.set(p.targetInfo.targetId, p.sessionId);
        hear(p.sessionId);
        void attach(p.sessionId).catch(() => {});
      }, s);
      page.on("Target.detachedFromTarget", (p) => sessions.forEach((v, k) => v === p.sessionId && sessions.delete(k)), s);
    };
    hear();
    reach = {
      top: async (js) => {
        const r = await page.call("Runtime.evaluate", { expression: js, returnByValue: true });
        return r.exceptionDetails ? null : r.result.value;
      },
      frames: async () => (await attach(), Object.fromEntries(sessions)),
      call: (s, m, p) => page.call(m, p, 10_000, s ?? undefined),
    };
  });
  beforeEach(async () => {
    await page.call("Page.navigate", { url: at });
    for (let i = 0; i < 50 && !(await ev(`document.readyState==="complete"&&location.href===${JSON.stringify(at)}`).catch(() => false)); i++) await sleep(50);
    await use(reach, () => true);
  });
  afterAll(async () => {
    off();
    await page?.close();
    servers.forEach((s) => s.close());
    vi.unstubAllGlobals();
  });

  it("reads them, nested ones too, with refs that say where; a password only as filled", async () => {
    await open();
    await ok(act("read"));
    expect(els()).toMatch(/^e\d+ frame "Share" \(view 400 x 300\)$/m);
    expect(els()).toMatch(/^e\d+\.e\d+ textbox "Add people" = "someone"$/m);
    expect(els()).toMatch(/^e\d+\.e\d+ frame "Inner"/m);
    expect(els()).toMatch(/^e\d+\.e\d+\.e\d+ button "Deep button"$/m);
    expect(els()).toMatch(/^e\d+\.e\d+ password "Near secret" \(filled\)$/m);
    expect(seen.text).toMatch(/\[in e\d+ frame "Share"\]\nhover me/);
    expect(JSON.stringify(seen)).not.toContain("hunter2");
    // (The dialog has a process of its own, the frame beside it has not.)
    expect(Object.keys(await reach.frames()).length).toBe(2);
  });

  it("clicks by point, ref and text, types, writes, presses, hovers and scrolls in them", async () => {
    await open();
    // By the picture's pixels: the frame's corner is at 105, 155 inside its border.
    const box = await (async () => {
      await ok(act("read"));
      return ev(`JSON.stringify(dlg.getBoundingClientRect())`).then(JSON.parse);
    })();
    expect(await ok(act("hover", { x: box.left + 5 + 20, y: box.top + 5 + 10 }))).toMatch(/^over e\d+\.e\d+ div "(hover me|hovered)"/);
    expect(seen.text).toContain("hovered");
    await ok(act("click", { x: box.left + 5 + 20, y: box.top + 5 + 30 }));
    expect(els()).toMatch(/^e\d+\.e\d+ button "Share agent"$/m);
    await ok(act("click", { ref: refOf(/"Deep button"/) }));
    expect(els()).toMatch(/^e\d+\.e\d+\.e\d+ button "Deep agent"$/m);
    await ok(act("click", { text: "Near button" }));
    expect(els()).toMatch(/^e\d+\.e\d+ button "Near agent"$/m);
    await ok(act("type", { ref: refOf(/"Add people"/), value: "a@b.c" }));
    await ok(steps({ do: "write", ref: refOf(/"Deep field"/), value: "deep", speed: 200 }, { do: "press", key: "Backspace" }));
    await ok(act("type", { ref: refOf(/"Deep note"/), value: "new" }));
    expect(els()).toMatch(/"Add people" = "a@b.c"/);
    expect(els()).toMatch(/"Deep field" = "dee"/);
    expect(els()).toMatch(/"Deep note" = "new"/);
    const share = refOf(/frame "Share"/);
    await ok(act("scroll", { ref: share, by: "top" }));
    expect(await ok(act("scroll", { ref: share, by: 120 }))).toContain("scrolled to 120");
    expect(await ok(act("wait", { text: "Dialog nothing", ms: 100 }).then((r) => ({ ok: !r.ok, note: r.error })))).toMatch(/did not show/);
    await ok(act("wait", { text: "hovered", ms: 500 }));
  });

  // Native: the shell's web_embed_zoom gives the page a viewport of its view's size over the factor. Root: what an app from
  // before that command does. A real mouse at the same point is the judge.
  it.each(["native", "root"])("in a tile zoomed to 75 % (%s) a point is where the mouse finds it, both ways", async (how) => {
    const mouse = async (x: number, y: number) => {
      for (const type of ["mousePressed", "mouseReleased"]) await page.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      await sleep(100);
    };
    try {
      if (how === "native") await page.call("Emulation.setDeviceMetricsOverride", { width: Math.round(700 / 0.75), height: Math.round(600 / 0.75), deviceScaleFactor: 0.75, mobile: false });
      else await ev(`document.documentElement.style.zoom="0.75"`);
      await open();
      for (const name of ["Share", "Deep", "Near"]) {
        await ok(act("read"));
        const p = await drive({ op: "point", ref: refOf(new RegExp(`"${name} button"`)) });
        expect(p.error).toBeUndefined();
        await mouse(Number(p.x), Number(p.y));
        await ok(act("read"));
        expect(els(), `${name}, the mouse where the agent's pointer went`).toContain(`"${name} Carl"`);
        await ok(act("click", { x: p.x, y: p.y }));
        expect(els(), `${name}, the agent's click there`).toContain(`"${name} agent"`);
      }
    } finally {
      await page.call("Emulation.clearDeviceMetricsOverride");
    }
  });

  it("keys go where the page's focus is: into the dialog that took it, not lost on its frame", async () => {
    await ok(steps({ do: "click", text: "Open share" }, { do: "wait", text: "ready" }, { do: "press", key: "j" }));
    expect(els()).toMatch(/"Add people" = "(j|someonej|jsomeone)"/);
    expect(seen.text).toContain("keys j");
    expect(seen.text).not.toContain("main keys");
    // The agent's click back in the page takes them back.
    await ok(steps({ do: "click", text: "Main field" }, { do: "press", key: "k" }));
    expect(seen.text).toContain("main keys k");
    // A dialog that has closed keeps none.
    await ok(act("click", { ref: refOf(/"Share field"/) }));
    await ev(`dlg.style.display="none";document.getElementById("open").focus()`);
    await ok(act("press", { key: "q" }));
    expect(seen.text).toContain("main keys k q");
  });

  it("text selected in a field is typed over, though write names the field", async () => {
    await ok(steps({ do: "click", text: "Main field" }, { do: "press", key: "Control+A" }, { do: "write", text: "Main field", value: "Itinerary", speed: 200 }));
    expect(els()).toContain('"Main field" = "Itinerary"');
    await ok(act("write", { text: "Main field", value: " 2", speed: 200 }));
    expect(els()).toContain('"Main field" = "Itinerary 2"');
  });

  it("Carl's own click in the frame the run is in, or in the page around it, ends the run", async () => {
    await open();
    for (const where of [{ x: 300, y: 420 }, { x: 600, y: 550 }]) {
      const run = steps({ do: "click", text: "Share field" }, { do: "wait", ms: 1500 }, { do: "write", value: "never" });
      await sleep(900);
      for (const type of ["mousePressed", "mouseReleased"]) await page.call("Input.dispatchMouseEvent", { type, ...where, button: "left", clickCount: 1 });
      expect((await run).error).toMatch(/Carl took over/);
      expect(els()).not.toContain("never");
    }
  });

  it("what can't be reached is named with why, and no step for it says done", async () => {
    await open();
    // An app from before the shell's commands.
    const old = () => Promise.reject(new Error("this version of the app can't look into frames: it needs its update"));
    await use({ ...reach, frames: old, call: old });
    await ok(act("read"));
    expect(els()).toMatch(/^e\d+ frame "Share" \(its page is not reached: this version of the app .* update\)$/m);
    for (const s of [{ do: "press", key: "j" }, { do: "write", value: "x" }, { do: "click", x: 200, y: 200 }, { do: "hold", keys: ["a"], ms: 20 }, { do: "click", text: "Share button" }]) {
      const r = await steps(s);
      expect(r.ok, JSON.stringify(s)).toBe(false);
      expect(r.error).toMatch(/the frame "Share" can't be reached: this version of the app/);
    }
    // A private address framed by a public page (these are: 127.0.0.1, localhost), by the app's own rule.
    await use(reach);
    await ok(act("read"));
    expect(els()).toMatch(/frame "Share" \(its page is not reached: its address is not a public site's\)/);
    expect((await act("press", { key: "j" })).error).toMatch(/not a public site's/);
    expect(await ev("keys.textContent")).toBe("");
    expect(mod.frameAllowed("https://docs.google.com/x") && mod.frameAllowed("about:blank")).toBe(true);
    expect(["http://localhost:1/", "http://100.101.1.2/", "https://box.tail1.ts.net/", "chrome-error://chromewebdata/", "file:///x"].some(mod.frameAllowed)).toBe(false);
    // No program of the agent's runs in a public page, in no frame of it either.
    await use(reach, () => true);
    await ok(act("read"));
    expect((await act("routine", { ref: refOf(/frame "Share"/), code: "return function(){}" })).error).toMatch(/not here/);
  });

  it("a frame that went to another page: its old refs fail, the new page is read", async () => {
    await open();
    await ok(act("read"));
    const old = refOf(/"Add people"/);
    await ev(`new Promise(function(r){dlg.onload=r;dlg.src=dlg.src.replace("/dialog","/near")})`);
    expect((await act("click", { ref: old })).ok).toBe(false);
    await ok(act("read"));
    expect(els()).not.toContain("Add people");
    expect(els().match(/"Near button"/g)?.length).toBe(2);
  });
});

describe("a long page", () => {
  it("leaves room for what its frames show", async () => {
    const { seenOf, ELEMENTS_MAX, TEXT_MAX } = await import("../../src/webDrive");
    const own = Array.from({ length: ELEMENTS_MAX }, (_, i) => `e${i} button "B${i}"`);
    const s = seenOf({ text: "x".repeat(TEXT_MAX) + '\n[in e900 frame "Share"]\nAdd people', elements: [...own, 'e900 frame "Share"', 'e900.e1 textbox "Add people"'], elementCount: 122 });
    expect(s.elements).toHaveLength(ELEMENTS_MAX);
    expect(s.elements!.slice(-2)).toEqual(['e900 frame "Share"', 'e900.e1 textbox "Add people"']);
    expect(s.text.endsWith("Add people")).toBe(true);
    expect(s.text).toHaveLength(TEXT_MAX);
  });
});
