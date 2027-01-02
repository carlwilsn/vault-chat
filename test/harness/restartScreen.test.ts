// "Install & restart" keeps the window and the screen (src/restartScreen.ts): kept on the disk after the download and
// before the installer, which ends the process; the next launch puts the window back before it shows, then the screen.
// The real install path in a real window is preview/tools/windows-app.mjs "restart".
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement, act } from "react";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-restart-");
const tauri = installFakeTauri(vault);
const G = globalThis as any;
const { window: dom, document } = parseHTML(`<!doctype html><html><body></body></html>`);
G.document = document;
G.HTMLElement = (dom as any).HTMLElement;
G.HTMLIFrameElement = (dom as any).HTMLIFrameElement ?? class {};
G.IS_REACT_ACT_ENVIRONMENT = true;
(G.__TAURI_INTERNALS__ ?? G.window.__TAURI_INTERNALS__).metadata = { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } };
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);

// The one store this needs of IndexedDB: what is put is there for the next launch.
const disk = new Map<string, unknown>();
const durable: unknown[] = [];
G.indexedDB = {
  open: () => {
    const open: any = {};
    const later = (f: () => void) => setTimeout(f, 0);
    open.result = {
      createObjectStore() {},
      close() {},
      transaction: (_s: string, _m: string, o: any) => {
        durable.push(o?.durability);
        const tx: any = { objectStore: () => ({ put: (v: unknown, k: string) => (disk.set(k, structuredClone(v)), {}), get: (k: string) => ({ result: disk.get(k) }), delete: (k: string) => (disk.delete(k), {}) }) };
        later(() => tx.oncomplete());
        return tx;
      },
    };
    later(() => open.onsuccess());
    return open;
  },
};

// The window the shell has, and what was asked of it.
let win = { maximized: false, x: 260, y: 90, width: 1400, height: 900 };
const calls: string[] = [];
const MON = [{ name: "1", position: { x: 0, y: 0 }, size: { width: 1920, height: 1200 }, scaleFactor: 1.25 }, { name: "2", position: { x: 1920, y: 0 }, size: { width: 1920, height: 1080 }, scaleFactor: 1 }];
const mon = (m: any) => ({ ...m, workArea: { position: m.position, size: m.size } });
const on = (cmd: string, f: (a: any) => unknown) => tauri.setHandler(`plugin:window|${cmd}`, f);
on("is_maximized", () => win.maximized);
on("is_minimized", () => false);
on("outer_position", () => ({ x: win.x, y: win.y }));
on("inner_size", () => ({ width: win.width, height: win.height }));
on("available_monitors", () => MON.map(mon));
on("current_monitor", () => mon(win.x >= 1900 ? MON[1] : MON[0]));
on("maximize", () => void (calls.push("maximize"), (win.maximized = true)));
on("set_position", (a) => { const v = JSON.parse(JSON.stringify(a.value)).Physical; calls.push(`position ${v.x},${v.y}`); win = { ...win, x: v.x, y: v.y }; });
on("set_size", (a) => { const v = JSON.parse(JSON.stringify(a.value)).Physical; calls.push(`size ${v.width}x${v.height}`); win = { ...win, width: v.width, height: v.height }; });

const { useStore } = await import("../../src/store.ts");
const R = await import("../../src/restartScreen.ts");
// (Loaded as the app has them by then: compiling them here takes longer than keeping may.)
await Promise.all([import("../../src/coreSwap.ts"), import("../../src/saveBeforeSend.ts"), import("../../src/unsentChats.ts"), import("../../src/plugins/composer/draft.ts"), import("@tauri-apps/api/window")]);
const { writeFileSync } = await import("node:fs");
writeFileSync(`${vault}/TODO.md`, "- [ ] on the disk\n");

const was = () => useStore.setState({ vaultPath: vault, files: [{ path: `${vault}/TODO.md`, name: "TODO.md", is_dir: false }], panes: [], currentFile: `${vault}/TODO.md`, currentContent: "- [ ] on the disk\n", mode: "edit", leftCollapsed: true, chatFullscreen: false } as any);
/** A launch's own start: the window and the panels at their defaults. */
const fresh = () => {
  win = { maximized: false, x: 260, y: 90, width: 1400, height: 900 };
  calls.length = 0;
  useStore.setState({ panes: [], currentFile: null, currentContent: "", mode: "view", leftCollapsed: false } as any);
};

test("a maximized window, a closed file list and a file in edit come back; once", async () => {
  was();
  win = { maximized: true, x: -8, y: -8, width: 1920, height: 1160 };
  assert.equal(await R.keepForRestart(), true);
  assert.ok(durable.every((d) => d === "strict"), "on the disk before the installer ends the process");
  fresh();
  const r = R.takeRestart();
  await r.placed;
  assert.deepEqual(calls, ["maximize"]);
  await r.restored;
  const s = useStore.getState();
  assert.deepEqual([s.leftCollapsed, s.currentFile, s.mode, s.currentContent], [true, `${vault}/TODO.md`, "edit", "- [ ] on the disk\n"]);
  fresh();
  const again = R.takeRestart();
  await again.restored;
  assert.deepEqual([calls.length, useStore.getState().leftCollapsed], [0, false], "a later launch starts as always");
});

test("a window of its own size comes back at its place; one on the second screen maximizes there; a screen that is gone is left", async () => {
  was();
  win = { maximized: false, x: 100, y: 50, width: 900, height: 700 };
  await R.keepForRestart();
  fresh();
  await R.takeRestart().restored;
  assert.deepEqual(calls, ["size 900x700", "position 100,50"]);
  win = { maximized: true, x: 1912, y: -8, width: 1936, height: 1056 };
  await R.keepForRestart();
  fresh();
  await R.takeRestart().restored;
  assert.deepEqual(calls, ["position 1980,60", "maximize"]);
  win = { maximized: false, x: 5000, y: 50, width: 900, height: 700 };
  await R.keepForRestart();
  fresh();
  await R.takeRestart().restored;
  assert.deepEqual(calls, []);
});

test("a record from long ago, and a store that fails, are an ordinary launch", async () => {
  was();
  await R.keepForRestart();
  (disk.get("restart") as any).at -= R.RESTART_MAX_MS + 1;
  fresh();
  await R.takeRestart().restored;
  assert.deepEqual([calls.length, useStore.getState().leftCollapsed, disk.size], [0, false, 0]);
  const idb = G.indexedDB;
  G.indexedDB = undefined;
  try {
    await R.takeRestart().restored;
    const quiet = console.warn;
    console.warn = () => {};
    assert.equal(await R.keepForRestart(), false, "and the install goes on");
    console.warn = quiet;
  } finally {
    G.indexedDB = idb;
  }
});

test("Install & restart: the screen is kept after the download, before the installer", async () => {
  was();
  disk.clear();
  const order: string[] = [];
  tauri.setHandler("selftest_config", () => null);
  tauri.setHandler("plugin:updater|check", () => ({ rid: 1, version: "1.0.0", currentVersion: "0.9.0", body: "", rawJson: {} }));
  tauri.setHandler("plugin:updater|download", () => (order.push(`download ${disk.size}`), 2));
  tauri.setHandler("plugin:updater|install", () => (order.push(`install ${disk.size}`), null));
  tauri.setHandler("plugin:process|restart", () => null);
  const { createRoot } = await import("react-dom/client");
  const { UpdateBanner } = await import("../../src/UpdateBanner.tsx");
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el as any);
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 150))));
  await act(async () => root.render(createElement(UpdateBanner)));
  await settle();
  const b = [...(el as any).querySelectorAll("button")].find((x: any) => /Install/.test(x.textContent));
  await act(async () => void b[Object.keys(b).find((k) => k.startsWith("__reactProps$"))!].onClick());
  await settle();
  await settle();
  assert.deepEqual(order, ["download 0", "install 1"]);
  await act(async () => root.unmount());
});
