// The frames inside a public page, in the real app's own view (windows-app.mjs, on a Windows runner): the app's own code
// (src/webFrames.ts, bundled here) through the shell's commands (src-tauri/src/web_embed.rs) into WebView2. The page is
// one site's, its dialog another's (so a process of its own), with a frame of the first in it. The sites are this
// machine under public names (the runner's hosts file), since the app opens no local address.
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const A = "vc-frames.example.com", B = "vc-frames.example.org", PORT = 18080;
const at = (host, path) => `http://${host}:${PORT}${path}`;
const button = (n) => `<button onclick="this.textContent='${n} clicked'">${n} button</button><input aria-label="${n} field">`;
const PAGES = {
  "/": `<button id="open" onclick="dlg.style.display='block';dlg.src='${at(B, "/dialog")}';dlg.focus()">Open share</button><iframe id="dlg" title="Share" style="display:none;position:absolute;left:60px;top:80px;width:400px;height:260px;border:5px solid #888"></iframe>`,
  "/dialog": `${button("Share")}<input id="who" aria-label="Add people"><iframe title="Inner" src="${at(A, "/deep")}" style="display:block;border:0;width:300px;height:80px"></iframe><input type="password" aria-label="Secret" value="hunter2"><script>who.focus()</script>`,
  "/deep": button("Deep"),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function webFrameChecks(page, row, root) {
  const js = (await build({ stdin: { contents: `import {shellReach,viewDrive} from "./src/webFrames";import {invoke} from "@tauri-apps/api/core";window.__vcFrames=(id)=>viewDrive(shellReach(id,(js)=>invoke("web_embed_eval",{id,js})));`, resolveDir: root, loader: "ts" }, bundle: true, write: false, format: "iife", logLevel: "error" })).outputFiles[0].text;
  appendFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "drivers", "etc", "hosts"), `\r\n127.0.0.1 ${A}\r\n127.0.0.1 ${B}\r\n`);
  const server = createServer((q, s) => (s.setHeader("content-type", "text/html"), s.end(PAGES[q.url] ? `<!doctype html><title>${q.url}</title><body style="margin:0">${PAGES[q.url]}</body>` : "")));
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  const id = "wframes";
  const call = (cmd, a) => page.evaluate(([c, x]) => window.__TAURI_INTERNALS__.invoke(c, x), [cmd, a]);
  const step = (op) => page.evaluate((o) => window.__vcDriveF(o), { hold: "ci", ...op });
  const did = async (op) => {
    const a = await step(op);
    if (a.error) throw new Error(`${JSON.stringify(op)}: ${a.error}`);
    return a;
  };
  const click = async (spot) => {
    const a = await did({ op: "click", ...spot, count: 1, press: 1 });
    await sleep(30);
    await did({ op: "up", x: a.x, y: a.y, count: 1 });
  };
  const read = async () => (await did({ op: "read" })).elements.join("\n");
  const until = async (what) => {
    let r = "";
    for (let i = 0; i < 50; i++) {
      r = await read().catch((e) => String(e.message));
      if (what.test(r)) return r;
      await sleep(200);
    }
    throw new Error(`never read ${what}: ${r}`);
  };
  const check = async (name, f) => {
    try {
      row("frames", name, true, String((await f()) ?? "").replace(/\n/g, "; ").slice(0, 400));
    } catch (e) {
      row("frames", name, false, String(e?.message ?? e).replace(/\n/g, "; ").slice(0, 600));
    }
  };
  try {
    await page.evaluate(js);
    await call("web_embed_open", { id, url: at(A, "/"), x: 20, y: 60, width: 640, height: 480, visible: true });
    await page.evaluate((i) => void (window.__vcDriveF = window.__vcFrames(i)), id);
    await until(/Open share/);
    let r = "";
    await check("another site's dialog is read, a frame inside it too, a password only as filled", async () => {
      await click({ text: "Open share" });
      r = await until(/"Deep button"/);
      if (!/^e\d+ frame "Share" \(view 400 x 260\)$/m.test(r) || !/^e\d+\.e\d+\.e\d+ button "Deep button"$/m.test(r) || !/password "Secret" \(filled\)/.test(r) || r.includes("hunter2")) throw new Error(r);
      return `${r}; processes of their own: ${Object.keys(await call("web_embed_frames", { id })).length}`;
    });
    await check("keys go into the dialog that took the focus", async () => {
      await did({ op: "key", key: "j" });
      return await until(/"Add people" = "j"/);
    });
    await check("click by ref, text and point; type and write; nested", async () => {
      const ref = r.split("\n").find((l) => l.includes('"Deep button"')).split(" ")[0];
      await click({ ref });
      await until(/"Deep clicked"/);
      await click({ x: 60 + 5 + 20, y: 80 + 5 + 10 });
      await until(/"Share clicked"/);
      await did({ op: "type", text: "Add people", value: "a@b.c" });
      await click({ text: "Deep field" });
      for (const c of "deep") await did({ op: "write", char: c });
      return await until(/"Add people" = "a@b\.c"[^]*"Deep field" = "deep"/);
    });
    await check("the shell lets nothing else of the protocol through", async () => {
      for (const method of ["Network.getAllCookies", "Page.navigate", "Target.setAutoAttach"]) if (!/not let through/.test(await call("web_embed_devtools", { id, session: null, method, params: "{}" }).then(String, String))) throw new Error(method);
    });
    await did({ op: "release" });
    await check("in a tile zoomed to 0.75: a point in the dialog, by the page's own pixels", async () => {
      await call("web_embed_go", { id, action: "reload" });
      await call("web_embed_zoom", { id, factor: 0.75 });
      await sleep(1500);
      await until(/Open share/);
      await click({ text: "Open share" });
      const z = await until(/"Deep button"/);
      const view = JSON.parse(await call("web_embed_eval", { id, js: "innerWidth" }));
      if (Math.abs(view - 640 / 0.75) > 3) throw new Error(`the view is ${view} wide, not zoomed`);
      await click({ x: 60 + 5 + 20, y: 80 + 5 + 10 });
      await until(/"Share clicked"/);
      const p = await did({ op: "point", ref: z.split("\n").find((l) => l.includes('"Deep button"')).split(" ")[0] });
      await click({ x: p.x, y: p.y });
      return `${await until(/"Deep clicked"/)}; view ${view} wide`;
    });
  } catch (e) {
    row("frames", "checks", false, String(e?.message ?? e).slice(0, 600));
  } finally {
    await call("web_embed_close", { id }).catch(() => {});
    server.close();
  }
}
