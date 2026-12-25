// Later (and X) on the "Install & restart" prompt: that version stays quiet for a day, through rechecks and page
// reloads; a newer one shows at once. The real banner, drawn, on a fake clock and a fake updater.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createElement, act } from "react";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const tauri = installFakeTauri(makeTempVault("vc-later-"));
const { window: dom } = parseHTML("<html><body></body></html>");
const g = globalThis as any;
g.document = dom.document;
g.HTMLElement = dom.HTMLElement;
g.HTMLIFrameElement = dom.HTMLIFrameElement ?? class {};
g.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const { UpdateBanner } = await import("../../src/UpdateBanner.tsx");
const { updateNow } = await import("../../src/updateState.ts");
const { titlebarOffers } = await import("../../src/plugins/titlebar/index.tsx");

const MIN = 60_000;
const HOUR = 60 * MIN;
let offered = "1.0.0";
let checks = 0;
let installs = 0;
tauri.setHandler("selftest_config", () => null);
tauri.setHandler("plugin:updater|check", () => (checks++, { rid: 1, version: offered, currentVersion: "0.9.0", body: "", rawJson: {} }));
tauri.setHandler("plugin:updater|download_and_install", () => (installs++, null));
tauri.setHandler("plugin:process|restart", () => null);

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); });
/** A page load: a fresh banner over the same localStorage. */
async function load() {
  const el = dom.document.createElement("div");
  dom.document.body.appendChild(el);
  const root = createRoot(el as any);
  await act(async () => root.render(createElement(UpdateBanner)));
  await settle();
  return { shown: () => /Install & restart/.test(el.textContent ?? ""), el, close: () => act(async () => root.unmount()) };
}
/** Time passes, one 5-minute recheck at a time. */
async function pass(ms: number) {
  for (let t = 0; t < ms; t += 5 * MIN) {
    mock.timers.tick(5 * MIN);
    await settle();
  }
}
const actions = titlebarOffers({ host: {} as never }).actions as any;
const press = (name: string) => act(async () => void (await actions[name].run({})));
/** The control's own click handler, as React holds it. */
const click = async (el: any, find: (b: any) => boolean) => {
  const b = [...el.querySelectorAll("button")].find(find);
  assert.ok(b, "the button is there");
  await act(async () => void b[Object.keys(b).find((k) => k.startsWith("__reactProps$"))!].onClick());
};

function scene(name: string, fn: () => Promise<void>) {
  test(name, async () => {
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse("2026-12-22T09:00:00Z") });
    g.localStorage.clear();
    offered = "1.0.0";
    installs = 0;
    try {
      await fn();
    } finally {
      mock.timers.reset();
    }
  });
}

scene("Later holds through the rechecks", async () => {
  const p = await load();
  assert.equal(p.shown(), true);
  await click(p.el, (b) => /Later/.test(b.textContent));
  assert.equal(p.shown(), false);
  const before = checks;
  await pass(30 * MIN);
  assert.equal(checks - before, 6, "it did recheck");
  assert.equal(p.shown(), false);
  await p.close();
});

scene("Later holds through a page reload", async () => {
  const a = await load();
  await click(a.el, (b) => /Later/.test(b.textContent));
  await a.close();
  const b = await load();
  assert.equal(b.shown(), false);
  await b.close();
});

scene("X silences it too; after 24 hours it shows again", async () => {
  const p = await load();
  await click(p.el, (b) => b.getAttribute("title") === "Dismiss");
  await pass(24 * HOUR - 5 * MIN);
  assert.equal(p.shown(), false);
  await pass(5 * MIN);
  assert.equal(p.shown(), true);
  await p.close();
});

scene("a newer version shows at the next check", async () => {
  const p = await load();
  await press("dismissUpdate");
  offered = "1.0.1";
  await pass(5 * MIN);
  assert.equal(p.shown(), true);
  assert.equal(updateNow().version, "1.0.1");
  await p.close();
});

scene("silenced: the agent sees the update waiting and can still install it", async () => {
  const a = await load();
  await press("dismissUpdate");
  await a.close();
  const b = await load();
  assert.deepEqual(updateNow(), { state: "available", version: "1.0.0", silenced: true });
  await press("installUpdate");
  await settle();
  assert.equal(installs, 1);
  await b.close();
});

/** Settings' "Check for update" (app/titlebar showReady is the same call), and what it answers. */
const checkNow = async () => {
  let r: any;
  await act(async () => void (r = await actions.showReady.run({})));
  await settle();
  return r;
};

scene("Check for update brings the prompt back after Later, and installs nothing", async () => {
  const p = await load();
  await click(p.el, (b) => /Later/.test(b.textContent));
  assert.equal(p.shown(), false);
  const before = checks;
  const r = await checkNow();
  assert.equal(p.shown(), true);
  assert.equal(checks - before, 1, "the updater was asked now");
  assert.equal(g.localStorage.getItem("vc.updateSilenced"), null, "the silence is cleared");
  assert.deepEqual(r.update, { state: "available", version: "1.0.0" });
  assert.deepEqual(updateNow(), r.update);
  assert.match(r.note, /^the install prompt is up: v1\.0\.0/);
  assert.doesNotMatch(r.note, /up to date/);
  await pass(10 * MIN);
  assert.equal(p.shown(), true, "it stays up through the rechecks");
  assert.equal(installs, 0);
  await p.close();
});

scene("Check for update with the updater out of reach: a prompt put off is back; with none waiting it says so", async () => {
  const check = () => (checks++, { rid: 1, version: offered, currentVersion: "0.9.0", body: "", rawJson: {} });
  const quiet = mock.method(console, "warn", () => {});
  const down = () => { throw "offline"; };
  try {
    const p = await load();
    await press("dismissUpdate");
    tauri.setHandler("plugin:updater|check", down);
    assert.match((await checkNow()).note, /the install prompt is up: v1\.0\.0/);
    assert.equal(p.shown(), true);
    await p.close();
    const q = await load();
    const r = await checkNow();
    assert.equal(q.shown(), false);
    assert.match(r.note, /could not check for an app update: offline/);
    assert.equal(installs, 0);
    await q.close();
  } finally {
    tauri.setHandler("plugin:updater|check", check);
    quiet.mock.restore();
  }
});

scene("Check for update during a download leaves it alone", async () => {
  let done!: () => void;
  tauri.setHandler("plugin:updater|download_and_install", () => (installs++, new Promise<null>((ok) => (done = () => ok(null)))));
  try {
    const p = await load();
    await click(p.el, (b) => /Install/.test(b.textContent));
    const before = checks;
    const r = await checkNow();
    assert.equal(checks, before);
    assert.equal(r.update.state, "downloading");
    assert.match(r.note, /an app update is installing now/);
    assert.equal(installs, 1, "only the press on Install");
    done();
    await settle();
    await p.close();
  } finally {
    tauri.setHandler("plugin:updater|download_and_install", () => (installs++, null));
  }
});

scene("a background install that failed raises no prompt for a silenced version", async () => {
  const a = await load();
  await press("dismissUpdate");
  await a.close();
  g.localStorage.setItem("vault_chat_run_in_background", "true");
  tauri.setHandler("plugin:updater|download_and_install", () => { throw "no self-replace"; });
  const quiet = mock.method(console, "error", () => {});
  const b = await load();
  assert.equal(quiet.mock.callCount(), 1, "the install was tried and failed");
  assert.equal(b.shown(), false);
  await b.close();
  quiet.mock.restore();
  tauri.setHandler("plugin:updater|download_and_install", () => (installs++, null));
});

scene("broken storage: a garbled record shows the prompt; one that refuses writes still honours Later in this page", async () => {
  for (const bad of ["{", "null", "7", '{"version":"1.0.0"}']) {
    g.localStorage.setItem("vc.updateSilenced", bad);
    const p = await load();
    assert.equal(p.shown(), true, bad);
    await p.close();
  }
  const real = g.localStorage;
  g.localStorage = { ...real, getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } };
  try {
    const p = await load();
    assert.equal(p.shown(), true);
    await press("dismissUpdate");
    await pass(10 * MIN);
    assert.equal(p.shown(), false);
    await p.close();
  } finally {
    g.localStorage = real;
  }
});
