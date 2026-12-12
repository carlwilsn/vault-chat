// 2026-12-12: a deck was blank on Carl's laptop and fine in the agent's headless check of the file. Its go() called
// history.replaceState(null, "", "#3"), which throws in the app's page frame (a sandboxed srcdoc document with no
// address of its own); the first call threw at load and nothing after it ran. Two things here:
//   src/pageCompat.ts: those calls are harmless in every page frame (history with a URL, localStorage, cookie);
//   src/pageReport.ts: a page reports what it threw (with the line in its own file) and what it drew as its `_page`
//   state, so the agent reads "error at line X, these elements are empty" instead of doubting a screenshot.
// The real frame is checked in a browser by server/test/recordUI.test.ts (a vault page in the viewer's frame).
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

const { PAGE_COMPAT, PAGE_COMPAT_JS } = await import("../../src/pageCompat.ts");
const { PAGE_REPORT_KEY, pageReportJs, pageLineMark } = await import("../../src/pageReport.ts");
const { injectHeadScripts } = await import("../../src/pageHead.ts");
const { inlineHtmlDocument } = await import("../../src/inlineHtml.ts");
const { liveScript } = await import("../../src/liveBridge.ts");
const { pageThemeFor } = await import("../../src/pageTheme.ts");

function securityError(): Error {
  const e = new Error("A history state object with URL 'vcpage://0/x/#3' cannot be created in a document with origin 'null'");
  e.name = "SecurityError";
  return e;
}

test("in a page frame history.replaceState / pushState with a URL do not throw: the fragment moves, the state is kept, no hashchange", () => {
  const calls: unknown[][] = [];
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const location = { hash: "" };
  const history: any = {
    state: null,
    replaceState(state: unknown, _t: string, url?: string) {
      calls.push(["replace", state, url]);
      if (url != null) throw securityError();
      history.state = state;
    },
    pushState(state: unknown, _t: string, url?: string) {
      calls.push(["push", state, url]);
      if (url != null) throw securityError();
      history.state = state;
    },
  };
  const win: any = { history, location, document: { cookie: "" }, localStorage: {}, sessionStorage: {}, addEventListener: (t: string, f: (e: any) => void) => (listeners[t] ??= []).push(f) };
  win.window = win;
  vm.runInNewContext(PAGE_COMPAT_JS, win);
  assert.doesNotThrow(() => history.replaceState(null, "", "#3"));
  assert.equal(location.hash, "#3", "location.hash reads back what the page set");
  history.pushState({ a: 1 }, "", "#4");
  assert.equal(location.hash, "#4");
  assert.deepEqual(history.state, { a: 1 }, "the state is kept (the call again, without the URL)");
  // The frame's own fragment moved twice: those two hashchange events are not the page's (the real calls fire none).
  let stopped = 0;
  const ev = () => ({ stopImmediatePropagation: () => void stopped++ });
  listeners.hashchange![0]!(ev());
  listeners.hashchange![0]!(ev());
  listeners.hashchange![0]!(ev());
  assert.equal(stopped, 2, "a later hashchange (Carl's own, a link) reaches the page");
  // Another page's URL cannot be shown in the frame: refused quietly, state kept.
  assert.doesNotThrow(() => history.pushState({ b: 2 }, "", "/other/page"));
  assert.equal(location.hash, "#4");
  assert.deepEqual(history.state, { b: 2 });
  // A call that works is left alone, and an error that is not the sandbox's is the page's to see.
  history.replaceState({ c: 3 }, "");
  assert.deepEqual(history.state, { c: 3 });
  history.replaceState = undefined;
});

test("in a page frame localStorage, sessionStorage and document.cookie work in memory where the sandbox refuses them", () => {
  const document: any = {};
  Object.defineProperty(document, "cookie", { configurable: true, get: () => { throw securityError(); } });
  const win: any = { history: {}, location: { hash: "" }, document, addEventListener() {} };
  for (const n of ["localStorage", "sessionStorage"]) Object.defineProperty(win, n, { configurable: true, get: () => { throw securityError(); } });
  win.window = win;
  vm.runInNewContext(PAGE_COMPAT_JS, win);
  win.localStorage.setItem("k", 5);
  assert.equal(win.localStorage.getItem("k"), "5");
  assert.equal(win.localStorage.getItem("none"), null);
  assert.equal(win.localStorage.length, 1);
  assert.equal(win.localStorage.key(0), "k");
  win.localStorage.removeItem("k");
  assert.equal(win.localStorage.length, 0);
  assert.notEqual(win.sessionStorage, win.localStorage);
  document.cookie = "a=1; path=/";
  document.cookie = "b=2";
  assert.equal(document.cookie, "a=1; b=2");
  // A frame where they work keeps its own.
  const real = { getItem: () => "real" };
  const ok: any = { history: {}, location: { hash: "" }, document: { cookie: "" }, localStorage: real, sessionStorage: real, addEventListener() {} };
  ok.window = ok;
  vm.runInNewContext(PAGE_COMPAT_JS, ok);
  assert.equal(ok.localStorage, real);
});

test("every page gets the shims first, on every surface, and the mark that turns an error's line into the page's own", () => {
  const page = "<!doctype html>\n<html>\n<head>\n<title>x</title></head><body>x</body></html>";
  const viewer = injectHeadScripts(page, pageThemeFor("light"), 0, true);
  const inline = inlineHtmlDocument(page, { css: "", live: true });
  for (const [name, doc] of [["viewer", viewer], ["inline / phone / link", inline]] as const) {
    assert.ok(doc.includes(PAGE_COMPAT), `${name}: the shims`);
    assert.ok(doc.indexOf(PAGE_COMPAT) < doc.indexOf("data-vc-live-script"), `${name}: before the page script`);
    const mark = doc.indexOf("<script data-vc-line>");
    assert.ok(mark > doc.indexOf("data-vc-live-script") && doc.slice(mark).includes("</script>\n<title>x</title>"), `${name}: the line mark is the last thing added, on the line the page goes on from`);
    assert.ok(doc.includes("m[1]-3:0"), `${name}: the page's <head> is on its line 3`);
  }
  assert.ok(injectHeadScripts("<p>no head</p>", pageThemeFor("dark")).includes("m[1]-1:0"));
  assert.ok(inlineHtmlDocument("<p>no head</p>", { css: "" }).includes("m[1]-1:0"));
  // The mark, run where the head added 40 lines above the page's own: the shift is those 40.
  const w: any = {};
  w.window = w;
  const body = /<script data-vc-line>([\s\S]*)<\/script>/.exec(pageLineMark("a\nb\n"))![1]!;
  vm.runInNewContext(body.replace("new Error().stack", '"Error\\n    at about:srcdoc:43:20"'), w);
  assert.equal(w.__vcLineShift, 40);
  assert.ok(liveScript().includes(JSON.stringify(PAGE_REPORT_KEY)), "the page script saves the report");
});

test("a page reports what it threw and what it drew as its _page state: the error's line in its own file, what is empty, where it ran", async () => {
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const el = (tag: string, id: string, o: { w?: number; h?: number; shown?: boolean; child?: boolean } = {}) => ({
    tagName: tag, id, nodeType: 1, firstChild: o.child ? {} : null,
    getBoundingClientRect: () => ({ width: o.w ?? 0, height: o.h ?? 0, top: 10, left: 10, bottom: 10 + (o.h ?? 0), right: 10 + (o.w ?? 0) }),
    getClientRects: () => (o.shown === false ? [] : [{}]),
  });
  const els = [el("NAV", "top", { w: 800, h: 50, child: true }), el("BUTTON", "", { w: 80, h: 30, child: true }), el("H1", "res-h"), el("svg", "chart", { w: 800, h: 400 }), el("P", "hidden-one", { shown: false }), el("SCRIPT", "")];
  const saved: any[] = [];
  let live = false;
  const win: any = {
    innerWidth: 1091, innerHeight: 1164, __vcLineShift: 800,
    navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0" },
    document: { readyState: "loading", body: { innerText: "1 Idea  2 Runs\n3 Result", querySelectorAll: () => els } },
    addEventListener: (t: string, f: (e: any) => void) => (listeners[t] ??= []).push(f),
    setTimeout: (f: () => void) => (setTimeout(f, 0), 1), clearTimeout() {}, JSON, Date, String,
    save: (r: any) => saved.push(r), isLive: () => live,
  };
  win.window = win;
  const rep = vm.runInNewContext(pageReportJs("save", "isLive"), win);
  const fire = (t: string, e: any) => listeners[t]!.forEach((f) => f(e));
  fire("error", { target: win, message: "Uncaught SecurityError: Failed to execute 'replaceState' on 'History'", lineno: 884, colno: 11 });
  fire("unhandledrejection", { reason: { name: "TypeError", message: "x is not a function" } });
  fire("error", { target: { nodeType: 1, tagName: "IMG", getAttribute: (n: string) => (n === "src" ? "lesson-assets/brain.png" : null) } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saved.length, 0, "nothing is saved before the host answers");
  live = true;
  rep.flush();
  assert.equal(saved.length, 1);
  const r = JSON.parse(JSON.stringify(saved[0]));
  assert.deepEqual(r.errors.map(({ at: _at, ...e }: any) => e), [
    { what: "error", message: "Uncaught SecurityError: Failed to execute 'replaceState' on 'History'", line: 84, col: 11 },
    { what: "unhandled rejection", message: "TypeError: x is not a function" },
    { what: "did not load", el: "img", src: "lesson-assets/brain.png" },
  ]);
  assert.equal(r.errorCount, 3);
  assert.equal(r.text, "1 Idea 2 Runs 3 Result".length);
  assert.equal(r.elements, 3, "what is drawn on screen now");
  assert.deepEqual(r.empty, ["res-h", "chart"], "shown, with an id, and nothing in them: where a script was to put content");
  assert.deepEqual(r.viewport, [1091, 1164]);
  assert.equal(r.runtime, "WebView2 / Edge 131 on Windows");
  assert.ok(!Number.isNaN(Date.parse(r.at)));
  // Carl clicks to another screen: measured again, saved only when it changed.
  fire("click", { isTrusted: true });
  await new Promise((r2) => setTimeout(r2, 20));
  assert.equal(saved.length, 1, "nothing changed: nothing saved");
  els[2] = el("H1", "res-h", { w: 600, h: 40, child: true });
  fire("click", { isTrusted: true });
  await new Promise((r2) => setTimeout(r2, 20));
  assert.equal(saved.length, 2);
  assert.deepEqual([...saved[1].empty], ["chart"]);
  assert.equal(saved[1].elements, 4);
});

test("a page that throws on every frame is reported at once, then ever more rarely: never a save per error", async () => {
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const delays: number[] = [];
  const saved: any[] = [];
  const win: any = {
    innerWidth: 800, innerHeight: 600, navigator: { userAgent: "" }, document: { readyState: "loading", body: null },
    addEventListener: (t: string, f: (e: any) => void) => (listeners[t] ??= []).push(f),
    setTimeout: (f: () => void, ms: number) => (delays.push(ms), setTimeout(f, 0), delays.length), clearTimeout() {}, JSON, Date, String, Math,
    save: (r: any) => saved.push(r), isLive: () => true,
  };
  win.window = win;
  vm.runInNewContext(pageReportJs("save", "isLive"), win);
  for (let i = 0; i < 12; i++) {
    listeners.error!.forEach((f) => f({ target: win, message: "boom " + i, lineno: 5 }));
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.deepEqual(delays.slice(0, 9), [300, 600, 1200, 2400, 4800, 9600, 19200, 38400, 38400]);
  assert.equal(saved[saved.length - 1].errors.length, 8, "the first error and the latest are kept");
  assert.equal(saved[saved.length - 1].errors[0].message, "boom 0");
  assert.equal(saved[saved.length - 1].errorCount, 12);
});
