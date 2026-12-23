// The vault's apps (src/apps.ts, src/AppsFoot.tsx): a folder .apps/<Name>/ with app.json is an app of that vault. The
// button at the foot of the left panel and the agent (app/filetree openApp) open it the same way, in a tile beside
// what is open; one on a dev server of the box goes through the box, which refuses what is not a running job's. A
// vault with no apps shows nothing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { fsCommands } from "../../server/commands/fs.ts";

const vault = makeTempVault("vc-apps-"), bare = makeTempVault("vc-noapps-");
const fake = installFakeTauri(vault);
after(() => [vault, bare].forEach((v) => fs.rmSync(v, { recursive: true, force: true })));
const G = globalThis as any;
G.React = React;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body><div id=app></div></body></html>");
G.window ??= G;
for (const f of ["addEventListener", "removeEventListener"]) G.window[f] ??= () => {};
G.window.innerHeight ??= 960;
G.document = document;
(document as any).defaultView ??= lw;
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);
(lw as any).Element.prototype.getBoundingClientRect = () => ({ left: 8, top: 920, right: 36, bottom: 948, width: 28, height: 28, x: 8, y: 920 });

for (const c of ["list_dir", "read_text_file"]) fake.setHandler(c, (a: any) => (fsCommands as any)[c](a));
fake.setHandler("vault_box_config", () => ({ box: "https://box.tail1234.ts.net", vault: "v" }));
/** What the box answers for a port (server/http.ts /api/v2/dev-url). */
let box: Record<string, unknown> = {};
const asked: { url: string; body: any }[] = [];
fake.setHandler("box_post_json", ({ url, body }: any) => (asked.push({ url, body: JSON.parse(body) }), { status: 200, body: JSON.stringify(box) }));

const { useStore } = await import("../../src/store.ts");
const { useTiles } = await import("../../src/tiles.ts");
const { appFrom, followApps, loadApps, openApp, useApps } = await import("../../src/apps.ts");
const { AppsFoot } = await import("../../src/AppsFoot.tsx");
const { fileTreeOffers } = await import("../../src/plugins/filetree/index.tsx");
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const put = (rel: string, text: string) => (fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true }), fs.writeFileSync(path.join(vault, rel), text));
const ours = (name: string) => fs.readFileSync(`apps/${name}/app.json`, "utf8");
const shown = () => useTiles.getState().slots.map((s) => (s.content?.type === "file" ? (s.content.paneId ? useStore.getState().panes.find((p) => p.id === (s.content as any).paneId)?.file : useStore.getState().currentFile) : null)).filter(Boolean);
const q = (sel: string) => document.querySelector(sel) as any;
const click = async (sel: string) => { q(sel).dispatchEvent(new (lw as any).Event("click", { bubbles: true })); await tick(80); };

test("a vault with no apps has no button and an empty list; putting the two folders in brings both", async () => {
  useStore.setState({ vaultPath: vault } as any);
  const stop = followApps();
  after(stop);
  createRoot(q("#app")).render(createElement(AppsFoot));
  await tick(60);
  assert.deepEqual(useApps.getState().apps, []);
  assert.equal(q("#app").innerHTML, "", "nothing at all under the tree");

  for (const n of ["Browser", "Mockup"]) put(`.apps/${n}/app.json`, ours(n));
  put(".apps/Notes to self/readme.txt", "no app.json: no app");
  await loadApps();
  await tick(60);
  assert.deepEqual(useApps.getState().apps.map((a) => a.name), ["Browser", "Mockup"]);
  assert.ok(useApps.getState().apps.every((a) => !a.error && a.icon && a.about), "the two that ship are sound");
  assert.ok(q('[data-el="apps-button"]'));
  assert.equal(q('[data-el="apps-menu"]'), null, "closed until clicked");

  // Another vault: its own apps, never these.
  useStore.setState({ vaultPath: bare } as any);
  assert.deepEqual(useApps.getState().apps, []);
  await tick(60);
  assert.equal(q("#app").innerHTML, "");
  useStore.setState({ vaultPath: vault } as any);
  await tick(60);
  assert.equal(useApps.getState().apps.length, 2);

  // The panel shut with the menu open: neither is left, and the menu does not come back with the panel.
  await click('[data-el="apps-button"]');
  assert.ok(q('[data-el="apps-menu"]'));
  useStore.setState({ leftCollapsed: true } as any);
  await tick(60);
  assert.equal(q("#app").innerHTML, "");
  useStore.setState({ leftCollapsed: false } as any);
  await tick(60);
  assert.ok(q('[data-el="apps-button"]'));
  assert.equal(q('[data-el="apps-menu"]'), null);
});

test("the menu opens Browser as a web tile and closes; open already, the same tile", async () => {
  await click('[data-el="apps-button"]');
  assert.deepEqual([...document.querySelectorAll("[data-app]")].map((e: any) => e.getAttribute("data-app")), ["Browser", "Mockup"]);
  await click('[data-app="Browser"]');
  assert.deepEqual(shown(), ["https://duckduckgo.com/"]);
  assert.equal(q('[data-el="apps-menu"]'), null);
  assert.equal(asked.length, 0, "a public page asks the box nothing");
  await openApp("browser");
  assert.equal(shown().length, 1);
});

test("Mockup with nothing running says so in the menu and opens nothing; running, it opens beside through the box", async () => {
  box = { error: "nothing that StartJob started listens on port 18941", down: true };
  await click('[data-el="apps-button"]');
  await click('[data-app="Mockup"]');
  assert.match(q('[data-el="apps-note"]').textContent, /^Mockup is not running: nothing answers on port 18941 of the box/);
  assert.equal(shown().length, 1);

  // Refused for another reason (another vault's job, no tailscale): the box's own words.
  box = { error: "port 18941 belongs to job x, which is not this vault's" };
  await assert.rejects(openApp("Mockup"), /can't open: port 18941 belongs to job x/);
  assert.equal(shown().length, 1);

  box = { url: "https://box.tail1234.ts.net:18941/after/?scenario=disk" };
  await click('[data-app="Mockup"]');
  assert.match(asked.at(-1)!.url, /\/api\/v2\/dev-url\?vault=v$/);
  assert.match(asked.at(-1)!.body.url, /^http:\/\/localhost:18941\/after\//);
  assert.deepEqual(shown(), ["https://duckduckgo.com/", "https://box.tail1234.ts.net:18941/after/?scenario=disk"], "Browser stays");
});

test("the agent reads the apps and opens one by the same action", async () => {
  const o = fileTreeOffers();
  assert.deepEqual(((await o.state!.apps!.read()) as any[]).map((a) => a.name), ["Browser", "Mockup"]);
  let woke = 0;
  const off = o.watch!(() => void woke++);
  put(".apps/Wiki/app.json", '{"url":"https://en.wikipedia.org/","about":"Wikipedia"}');
  await loadApps();
  assert.ok(woke > 0, "a watch sees an app arrive");
  off();
  assert.deepEqual(await o.actions!.openApp!.run({ name: "Wiki" }), { opened: "Wiki", url: "https://en.wikipedia.org/" });
  assert.equal(shown().length, 3);
  await assert.rejects(async () => o.actions!.openApp!.run({ name: "Doom" }), /no app "Doom" in this vault \(it has Browser, Mockup, Wiki\)/);
});

test("no room: it says so and closes nothing", async () => {
  for (const n of ["A", "B", "C"]) put(`.apps/${n}/app.json`, `{"url":"https://${n.toLowerCase()}.example.com/"}`);
  await loadApps();
  await openApp("A");
  const before = shown();
  await assert.rejects(async () => { await openApp("B"); await openApp("C"); }, /No room for [BC]: close a tile first/);
  assert.ok(before.every((f) => shown().includes(f)));
});

test("an app is an http(s) address and nothing else", async () => {
  for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "/etc/passwd", "https://", 5, null]) assert.match(appFrom("X", JSON.stringify({ url })).error ?? "", /no http\(s\) address/, String(url));
  for (const text of ["{", ""]) assert.match(appFrom("X", text).error ?? "", /not valid JSON/);
  assert.match(appFrom("X", "null").error ?? "", /no http/);
  assert.equal(appFrom("X", '{"url":"https://a.com","icon":"\\"><script>"}').icon, undefined, "an icon is a path's numbers only");
  put(".apps/Broken/app.json", '{"url":"javascript:alert(1)"}');
  await loadApps();
  const n = shown().length;
  await assert.rejects(openApp("Broken"), /Broken can't open: its app.json has no http/);
  assert.equal(shown().length, n);
});
