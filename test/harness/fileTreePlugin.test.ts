// Track 1: the left panel's file tree is a plugin (src/plugins/filetree, app/filetree). It mounts through the plugin
// host (src/mountHost.ts) under the supervisor's records like the chat list, the composer and the vault picker; it
// offers the vault, the open folders, the selection, the filter, the hide list and the rows on screen as state, and
// open / reveal / expand / collapse / select / create / rename / move / delete / hide / unhide / setFilter / refresh as
// actions, so the agent reaches it through PluginRead / PluginAct, and what an action changes is on screen at once. A
// selection in the tree is the shared context's selection. Turned off or failing, a minimal built-in tree stands in
// (src/FileTree.tsx FileTreeFallback); while the records are unknown the tree itself is drawn in the app's tree.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault, withOffers } from "./fakes.ts";
import { fsCommands } from "../../server/commands/fs.ts";

const vault = makeTempVault("vc-filetreeplugin-");
const fake = installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));
(globalThis as any).React = React;
const G = globalThis as any;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body><div id=app>the app</div></body></html>");
G.window ??= G;
G.window.addEventListener ??= () => {};
G.window.removeEventListener ??= () => {};
G.window.dispatchEvent ??= () => true;
G.CustomEvent ??= class extends Event { detail: unknown; constructor(t: string, o?: { detail?: unknown }) { super(t); this.detail = o?.detail; } };
G.document = document;
(document as any).defaultView ??= lw;
(lw as any).getComputedStyle ??= () => ({ getPropertyValue: () => "" });
G.MutationObserver ??= class { observe() {} disconnect() {} };
G.ResizeObserver ??= class { observe() {} disconnect() {} };
G.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0);

// A vault: notes with an assets folder in two places, a draft at the root.
const put = (rel: string, text = "") => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
put("Physics/hw4.md", "# HW4\n");
put("Physics/assets/fig1.png", "png");
put("Real/notes.md", "# Real\n");
put("Real/assets/fig2.png", "png");
put("draft.md", "draft\n");
// The box's own listing and file commands (server/commands, the node port of lib.rs), and the hide list on disk.
const IGNORE = path.join(vault, ".vaultchatignore");
const lines = () => (fs.existsSync(IGNORE) ? fs.readFileSync(IGNORE, "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : []);
const writeLines = (ls: string[]) => fs.writeFileSync(IGNORE, ls.length ? ls.join("\n") + "\n" : "");
for (const c of ["list_markdown_files", "read_text_file", "write_text_file", "delete_file"]) fake.setHandler(c, (a: any) => (fsCommands as any)[c](a));
// The real app reads the hide list over IPC, which takes a while: as slow here, so a read-back that races it shows.
let ignoreDelay = 0;
fake.setHandler("read_ignore_lines", async () => (ignoreDelay && (await new Promise((r) => setTimeout(r, ignoreDelay))), lines()));
fake.setHandler("add_to_ignore", ({ relativePath }: any) => (lines().includes(relativePath) ? null : writeLines([...lines(), relativePath])));
fake.setHandler("remove_from_ignore", ({ relativePaths }: any) => writeLines(lines().filter((l) => !relativePaths.includes(l))));
fake.setHandler("rename_in_ignore", () => null);
fake.setHandler("remove_prefix_from_ignore", () => null);
fake.setHandler("rename_path", ({ from, to }: any) => fs.renameSync(from, to));
fake.setHandler("create_dir", ({ path: p }: any) => fs.mkdirSync(p, { recursive: true }));
fake.setHandler("git_commit_all", () => null);

const { useStore } = await import("../../src/store.ts");
const { mountPlugin } = await import("../../src/mountHost.ts");
const { appHostBackend } = await import("../../src/hostBackend.ts");
const { listOffers, readOffers, actOffers, _resetOffers } = await import("../../src/pluginOffers.ts");
const { FILETREE_PLUGIN, FILETREE_PLUGIN_ID, appPluginNamed, APP_PLUGINS } = await import("../../src/appPlugins.ts");
const { AppPluginMount } = await import("../../src/PluginMount.tsx");
const { _appReconciler } = await import("../../src/pluginSupervisorApp.ts");
const { contextNow, _resetContext } = await import("../../src/sharedContext.ts");
const tree = await import("../../src/plugins/filetree/index.tsx");
const model = await import("../../src/plugins/filetree/model.ts");
const { FileTree, FileTreeFallback } = await import("../../src/FileTree.tsx");
const S = () => useStore.getState();
const THEME = { mode: "dark" as const, vars: {} };
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, fn: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await tick();
  }
}
const el = () => document.createElement("div") as unknown as HTMLElement;
const html = (e: HTMLElement) => (e as any).innerHTML as string;
const rowPaths = (e: HTMLElement) => [...(e as any).querySelectorAll("[data-tree-path]")].map((r: any) => r.getAttribute("data-tree-path").slice(vault.length + 1));
const ok = async (action: string, args: Record<string, unknown> = {}) => {
  const r = await actOffers("file tree", action, args);
  assert.equal(r.ok, true, `${action}: ${r.error}`);
  await tick();
  return r.result as any;
};
const read = async (name: string) => {
  const r = await readOffers("file tree", name);
  assert.equal(r.ok, true, r.error);
  return r.state![name] as any;
};

useStore.setState({ vaultPath: vault, files: await (fsCommands as any).list_markdown_files({ vault }) } as any);

test("the file tree is a registered app plugin, mounted by the left panel only through the host; the old tree is gone", () => {
  assert.equal(FILETREE_PLUGIN.id, FILETREE_PLUGIN_ID);
  assert.equal(FILETREE_PLUGIN_ID, "app/filetree");
  assert.ok(APP_PLUGINS.includes(FILETREE_PLUGIN));
  for (const w of ["file tree", "File tree", "app/filetree", "files", "left panel"]) assert.equal(appPluginNamed(w)?.id, "app/filetree", w);
  const slot = fs.readFileSync("src/FileTree.tsx", "utf8");
  assert.match(slot, /<PlaceMount place="left\.tree" fallback=/);
  assert.match(slot, /placeModule\(FILETREE_PLUGIN, \(\) => fileTreePlugin\)/);
  assert.doesNotMatch(slot, /onRowPointerDown|DragGhost|rename_path|delete_file|add_to_ignore/, "the tree's code is the plugin's, not the shell's");
  assert.match(fs.readFileSync("src/App.tsx", "utf8"), /<FileTree \/>/);
});

let handle: ReturnType<typeof mountPlugin> | null = null;
let host: HTMLElement;

test("mounted through the host, it draws the tree (folders closed) and declares its offers", async () => {
  _resetOffers();
  host = el();
  handle = mountPlugin(host, { name: "File tree", module: withOffers(tree, tree) }, { path: FILETREE_PLUGIN_ID, theme: () => THEME, host: appHostBackend });
  await handle.ready;
  await tick();
  assert.equal(handle.error, null);
  assert.match(html(host), /data-el="file-tree"/);
  assert.deepEqual(rowPaths(host), ["Physics", "Real", "draft.md"]);
  const d = listOffers().find((p) => p.id === "app/filetree")!;
  assert.ok(d, "listed while it runs");
  assert.deepEqual(d.state.map((s) => s.name), ["root", "expanded", "selected", "filter", "hidden", "laptop", "rows"]);
  assert.deepEqual(
    d.actions.map((a) => a.name),
    ["open", "reveal", "expand", "collapse", "select", "create", "rename", "move", "delete", "hide", "unhide", "setFilter", "upload", "laptopList", "laptopRead", "laptopWrite", "copyToLaptop", "refresh"],
  );
  assert.deepEqual(d.events.map((e) => e.name), ["opened", "created", "renamed", "moved", "deleted", "hidden", "unhidden", "selected", "uploaded", "laptopRead", "laptopWritten", "copiedToLaptop", "stateChanged"]);
});

test("read: the vault, the rows on screen, nothing open or selected", async () => {
  const root = await read("root");
  assert.equal(root.path, vault);
  assert.equal(root.entries, 9);
  assert.deepEqual(await read("expanded"), []);
  assert.deepEqual(await read("selected"), { paths: [], folder: null, open: null });
  const rows = await read("rows");
  assert.equal(rows.count, 3);
  assert.deepEqual(rows.rows[0], { path: "Physics", dir: true, depth: 0, open: false });
});

test("act: expand and collapse show on screen; open a file opens it in the viewer, revealed and selected; selection is the shared context's", async () => {
  _resetContext();
  await ok("expand", { paths: ["Physics"] });
  assert.deepEqual(rowPaths(host), ["Physics", "Physics/assets", "Physics/hw4.md", "Real", "draft.md"]);
  assert.match(html(host), /lucide-chevron-down/);
  await ok("collapse", { all: true });
  assert.deepEqual(rowPaths(host), ["Physics", "Real", "draft.md"]);
  const opened: unknown[] = [];
  const off = model.onTreeEvent((n, d) => n === "opened" && opened.push(d));
  assert.deepEqual(await ok("open", { path: "Real/notes.md" }), { opened: "Real/notes.md" });
  off();
  assert.equal(S().currentFile, `${vault}/Real/notes.md`);
  assert.deepEqual(opened, [{ path: "Real/notes.md" }]);
  assert.deepEqual(rowPaths(host), ["Physics", "Real", "Real/assets", "Real/notes.md", "draft.md"], "revealed: its folder opened");
  assert.match(html(host), /data-tree-path="[^"]*Real\/notes.md"[^>]*class="[^"]*bg-accent text-accent-foreground/, "the open file's row is highlighted");
  assert.deepEqual(await read("selected"), { paths: ["Real/notes.md"], folder: null, open: "Real/notes.md" });
  await tick();
  assert.deepEqual(contextNow().selection, { kind: "files", paths: [`${vault}/Real/notes.md`] });
  await ok("select", { paths: ["draft.md", "Physics"] });
  assert.match(html(host), /bg-primary\/15/, "a multi-selection shows as one");
  await tick();
  assert.deepEqual(contextNow().selection, { kind: "files", paths: [`${vault}/draft.md`, `${vault}/Physics`] });
  await ok("select", { paths: [] });
  await tick();
  assert.equal(contextNow().selection, null);
  // A bad path says what is wrong; nothing changes.
  const r = await actOffers("file tree", "open", { path: "Nope/x.md" });
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /nothing at Nope\/x\.md in the tree/);
});

test("filter and hide by name: the tree on screen follows, and the hide list holds the pattern", async () => {
  await ok("setFilter", { text: "fig" });
  assert.match(html(host), /data-el="tree-filter"/);
  assert.deepEqual(rowPaths(host), ["Physics", "Physics/assets", "Physics/assets/fig1.png", "Real", "Real/assets", "Real/assets/fig2.png"]);
  await ok("setFilter", { text: "" });
  assert.doesNotMatch(html(host), /data-el="tree-filter"/);
  await ok("expand", { paths: ["Physics", "Real"] });
  assert.ok(rowPaths(host).includes("Physics/assets"));
  assert.deepEqual(await ok("hide", { name: "assets" }), { hidden: ["**/assets"] });
  assert.deepEqual(lines(), ["**/assets"], "in the vault's hide list");
  assert.deepEqual(rowPaths(host), ["Physics", "Physics/hw4.md", "Real", "Real/notes.md", "draft.md"], "every assets folder is gone from the tree");
  assert.deepEqual(await read("hidden"), { paths: [], patterns: ["assets"] });
  await ok("setFilter", { text: "fig" });
  assert.deepEqual(rowPaths(host), [], "nothing under a hidden folder matches");
  await ok("setFilter", { text: "" });
  assert.deepEqual(await ok("unhide", { lines: ["assets"] }), { unhidden: ["**/assets"] });
  assert.deepEqual(lines(), []);
  assert.ok(rowPaths(host).includes("Real/assets"), "back");
  // A path hides with what is under it (the listing marks it).
  // The act's own read-back (no tick between): report 35, hidden.paths lagged a beat behind the rows.
  ignoreDelay = 400;
  const hid = await actOffers("file tree", "hide", { paths: ["Real"] });
  ignoreDelay = 0;
  assert.deepEqual((hid.state as any).hidden, { paths: ["Real"], patterns: [] });
  await tick();
  assert.deepEqual(lines(), ["Real"]);
  assert.ok(!rowPaths(host).some((p) => p.startsWith("Real")));
  await ok("unhide", { lines: ["Real"] });
  assert.ok(rowPaths(host).includes("Real"));
});

test("create, rename, move and delete: on disk, on screen, as events", async () => {
  const events: string[] = [];
  const off = model.onTreeEvent((n) => events.push(n));
  assert.deepEqual(await ok("create", { kind: "file", name: "idea", in: "Physics", open: false }), { created: "Physics/idea.md", kind: "file" });
  assert.ok(fs.existsSync(path.join(vault, "Physics/idea.md")));
  assert.ok(rowPaths(host).includes("Physics/idea.md"));
  assert.deepEqual(await ok("rename", { path: "Physics/idea.md", to: "11/5 idea.md" }), { renamed: "Physics/idea.md", to: "Physics/11-5 idea.md" });
  assert.ok(fs.existsSync(path.join(vault, "Physics/11-5 idea.md")), 'a "/" never makes a folder');
  assert.deepEqual(await ok("move", { paths: ["Physics/11-5 idea.md", "draft.md"], to: "Real" }), {
    moved: [
      { from: "Physics/11-5 idea.md", to: "Real/11-5 idea.md" },
      { from: "draft.md", to: "Real/draft.md" },
    ],
  });
  assert.ok(rowPaths(host).includes("Real/draft.md"));
  assert.ok(!rowPaths(host).includes("draft.md"));
  assert.deepEqual(await ok("delete", { paths: ["Real/11-5 idea.md"] }), { deleted: ["Real/11-5 idea.md"] });
  assert.ok(!fs.existsSync(path.join(vault, "Real/11-5 idea.md")));
  assert.ok(!rowPaths(host).includes("Real/11-5 idea.md"));
  off();
  assert.deepEqual(events, ["created", "renamed", "moved", "deleted"]);
});

test("laptop files: list, read, write and copy out reach only the user profile, never a secret store, never overwrite", async () => {
  // A laptop profile on disk: OneDrive with a course folder, AppData, .ssh, a key file; the shell's commands as Node.
  const home = fs.mkdtempSync(path.join(path.dirname(vault), "vc-laptop-home-"));
  const mk = (rel: string, text = "x") => (fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }), fs.writeFileSync(path.join(home, rel), text));
  mk("OneDrive - Northwestern/IEMS 303/readme.txt", "hello from OneDrive\n");
  mk("OneDrive - Northwestern/IEMS 303/big.txt", "a".repeat(20_000));
  mk("OneDrive - Northwestern/IEMS 303/tiny.bin", "\u0000\u0001\u0002");
  // A synced SharePoint library's organisation folder: no OneDrive in its name, only its desktop.ini (as on Carl's laptop).
  mk("Northwestern University/desktop.ini", "[.ShellClassInfo]\r\nIconResource=C:\\Program Files\\Microsoft OneDrive\\OneDrive.exe,6\r\n");
  mk("Northwestern University/Moses Chan - iems-303-2027SP/syllabus.txt", "syllabus");
  // A known folder's desktop.ini without OneDrive, and a folder merely named like OneDrive's temp: neither is one.
  mk("Documents/desktop.ini", "[.ShellClassInfo]\r\nLocalizedResourceName=@%SystemRoot%\\system32\\shell32.dll,-21770\r\nIconResource=%SystemRoot%\\system32\\imageres.dll,-112\r\n");
  mk("OneDriveCloudTemp/x.tmp");
  mk("AppData/Local/Google/Chrome/User Data/Default/Cookies", "secret");
  mk(".ssh/id_ed25519", "secret");
  mk("Documents/id_rsa", "secret");
  mk("Documents/server.pem", "secret");
  mk("Documents/notes.txt", "notes");
  mk("NTUSER.DAT", "hive");
  put("Deliverable/report.pdf", "%PDF-1.7 fake");
  put("Deliverable/figs/f1.png", "png");
  put(".vault-chat/secret.json", "{}");
  useStore.setState({ files: await (fsCommands as any).list_markdown_files({ vault }) } as any);
  const laptop = await import("../../src/plugins/filetree/laptop.ts");
  laptop._resetLaptop();
  fake.setHandler("plugin:path|resolve_directory", () => home);
  fake.setHandler("list_dir", (a: any) => (fsCommands as any).list_dir(a));
  fake.setHandler("read_binary_file", ({ path: p }: any) => [...fs.readFileSync(p)]);
  fake.setHandler("path_exists", ({ path: p }: any) => fs.existsSync(p));
  fake.setHandler("file_sizes", ({ root, paths: ps }: any) => ps.map((p: string) => { try { const st = fs.statSync(path.join(root, p)); return st.isFile() ? st.size : null; } catch { return null; } }));
  // lib.rs copy_into_vault: a file or folder into dstDir (made), a clash renamed " (n)".
  fake.setHandler("copy_into_vault", ({ dstDir, src }: any) => {
    fs.mkdirSync(dstDir, { recursive: true });
    const name = path.basename(src);
    const ext = fs.statSync(src).isDirectory() ? "" : path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let t = path.join(dstDir, name);
    for (let n = 1; fs.existsSync(t); n++) t = path.join(dstDir, `${stem} (${n})${ext}`);
    fs.cpSync(src, t, { recursive: true });
    return t;
  });
  const fails = async (action: string, args: Record<string, unknown>, re: RegExp) => {
    const r = await actOffers("file tree", action, args);
    assert.equal(r.ok, false, `${action} ${JSON.stringify(args)} should fail`);
    assert.match(r.error!, re);
  };
  const events: [string, any][] = [];
  const off = model.onTreeEvent((n, d) => events.push([n, d]));

  // The state names the profile and its OneDrive folders.
  assert.deepEqual(await read("laptop"), { home, oneDrive: [`${home}/Northwestern University`, `${home}/OneDrive - Northwestern`] });
  // desktop.ini is read as Windows writes it: UTF-8/ANSI or UTF-16 LE with a BOM.
  const ini = "[.ShellClassInfo]\r\nIconResource=C:\\Program Files\\Microsoft OneDrive\\OneDrive.exe,6\r\n";
  assert.equal(laptop.oneDriveIni(new Uint8Array([0xff, 0xfe, ...Buffer.from(ini, "utf16le")])), true);
  assert.equal(laptop.oneDriveIni(new TextEncoder().encode("[.ShellClassInfo]\r\nIconResource=%SystemRoot%\\system32\\imageres.dll,-112\r\n")), false);
  // The profile listed: AppData, NTUSER and dot folders left out, and it says so.
  const top = await ok("laptopList", {});
  assert.equal(top.path, home);
  assert.deepEqual(top.entries.map((e: any) => e.name), ["Documents", "Northwestern University", "OneDrive - Northwestern", "OneDriveCloudTemp"]);
  assert.match(top.withheld, /2 entries not listed/);
  const docs = await ok("laptopList", { path: "~/Documents" });
  assert.deepEqual(docs.entries, [{ name: "desktop.ini", size: 138 }, { name: "notes.txt", size: 5 }]);
  const od = await ok("laptopList", { path: `${home.replace(/\//g, "\\")}\\OneDrive - Northwestern\\IEMS 303` });
  assert.deepEqual(od.entries.map((e: any) => [e.name, e.size]), [["big.txt", 20_000], ["readme.txt", 20], ["tiny.bin", 3]]);
  // Outside the profile, or a secret store: refused, saying why.
  await fails("laptopList", { path: path.dirname(home) }, /outside Carl's user profile/);
  await fails("laptopList", { path: "~/../.." }, /outside|above the top/);
  await fails("laptopRead", { path: "~/.ssh/id_ed25519" }, /dot folder/);
  await fails("laptopRead", { path: "AppData/Local/Google/Chrome/User Data/Default/Cookies" }, /AppData/);
  await fails("laptopRead", { path: "~/Documents/id_rsa" }, /key or credential/);
  await fails("laptopRead", { path: "~/Documents/server.pem" }, /key or credential/);
  await fails("laptopRead", { path: "~/OneDrive - Northwestern/../.ssh/id_ed25519" }, /dot folder/);
  await fails("upload", { sources: ["~/.ssh/id_ed25519"] }, /dot folder/);
  // Read: text in chunks, a tiny binary as base64.
  assert.equal((await ok("laptopRead", { path: "~/OneDrive - Northwestern/IEMS 303/readme.txt" })).text, "hello from OneDrive\n");
  const big = await ok("laptopRead", { path: "~/OneDrive - Northwestern/IEMS 303/big.txt" });
  assert.deepEqual([big.text.length, big.end, big.chars], [8000, 8000, 20_000]);
  assert.match(big.more, /offset: 8000/);
  assert.equal((await ok("laptopRead", { path: "~/OneDrive - Northwestern/IEMS 303/big.txt", offset: 16_000 })).text.length, 4000);
  assert.equal((await ok("laptopRead", { path: "~/OneDrive - Northwestern/IEMS 303/tiny.bin" })).base64, "AAEC");
  await fails("laptopRead", { path: "~/OneDrive - Northwestern" }, /not a file/);
  // Nothing there: said as that, not as a folder.
  await fails("laptopRead", { path: "~/Documents/gone.zip" }, /there is nothing at .*Documents\/gone\.zip/);
  await fails("laptopList", { path: "~/Documents/gone" }, /there is nothing at .*Documents\/gone/);
  // Write: a new file only.
  const w = await ok("laptopWrite", { path: "~/OneDrive - Northwestern/IEMS 303/new/todo.txt", text: "do it" });
  assert.equal(fs.readFileSync(path.join(home, "OneDrive - Northwestern/IEMS 303/new/todo.txt"), "utf8"), "do it");
  assert.equal(w.bytes, 5);
  await fails("laptopWrite", { path: "~/OneDrive - Northwestern/IEMS 303/readme.txt", text: "gone" }, /already exists/);
  assert.equal(fs.readFileSync(path.join(home, "OneDrive - Northwestern/IEMS 303/readme.txt"), "utf8"), "hello from OneDrive\n");
  // Copy out: a folder and a file into OneDrive; again: renamed, nothing overwritten.
  const to = "~/OneDrive - Northwestern/IEMS 303/Case 2";
  const c = await ok("copyToLaptop", { paths: ["Deliverable"], to });
  assert.deepEqual(c.copies, [{ from: "Deliverable", to: `${home}/OneDrive - Northwestern/IEMS 303/Case 2/Deliverable` }]);
  assert.equal(fs.readFileSync(path.join(home, "OneDrive - Northwestern/IEMS 303/Case 2/Deliverable/report.pdf"), "utf8"), "%PDF-1.7 fake");
  assert.ok(fs.existsSync(path.join(home, "OneDrive - Northwestern/IEMS 303/Case 2/Deliverable/figs/f1.png")));
  const again = await ok("copyToLaptop", { paths: ["Deliverable/report.pdf"], to: `${to}/Deliverable` });
  assert.equal(again.copies[0].to, `${home}/OneDrive - Northwestern/IEMS 303/Case 2/Deliverable/report (1).pdf`);
  await fails("copyToLaptop", { paths: [".vault-chat/secret.json"], to }, /nothing at .vault-chat\/secret.json|dot folder/);
  await fails("copyToLaptop", { paths: ["Deliverable"], to: "~/AppData/Roaming" }, /AppData/);
  await fails("copyToLaptop", { paths: ["Deliverable"], to: "~/OneDrive - Northwestern/IEMS 303/readme.txt" }, /is a file/);
  // What it did, as events (the box's history): reads by path and size, never their contents.
  off();
  const names = events.map(([n]) => n);
  assert.ok(names.includes("laptopRead") && names.includes("laptopWritten") && names.includes("copiedToLaptop"), names.join());
  for (const [n, d] of events) if (n === "laptopRead") assert.deepEqual(Object.keys(d).sort(), ["path", "size"]);
  fs.rmSync(home, { recursive: true, force: true });
});

test("unmounted (the supervisor's stop), it offers nothing", async () => {
  handle!.unmount();
  await tick();
  assert.ok(!listOffers().some((p) => p.id === "app/filetree"));
  assert.match((await readOffers("file tree")).error!, /is mounted here now/);
});

// ---------------------------------------------------------------- the left panel's mount: supervisor and fallback

let seq = 9600;
const desire = (state: "running" | "stopped") => {
  const rec = _appReconciler();
  rec.sup.fold({ seq: ++seq, at: seq, type: "signal", signal: { type: "plugin.desired", plugin: "app/filetree", state, at: seq, by: "agent" } } as any);
  rec.changed();
};

test("FileTree: unknown, the tree itself in the app's tree; running, the plugin; turned off, the built-in tree with Turn on", () => {
  // React SSR reads Zustand's server snapshot (the initial state), not the live one.
  Object.assign(useStore.getInitialState(), { vaultPath: vault, files: S().files });
  const pending = renderToStaticMarkup(createElement(FileTree));
  assert.match(pending, /data-el="file-tree"/);
  assert.match(pending, /Add to vault/);
  assert.ok(!/data-el="file-tree-fallback"|data-el="plugin-off"/.test(pending));
  _appReconciler(true);
  assert.equal(renderToStaticMarkup(createElement(FileTree)), '<span data-el="plugin-mount" data-vc-plugin="app/filetree" style="display:contents"></span>');
  desire("stopped");
  const off = renderToStaticMarkup(createElement(FileTree));
  assert.match(off, /data-el="file-tree-fallback"/);
  assert.match(off, /data-el="plugin-off"/);
  assert.match(off, /data-el="plugin-turn-on"/);
  assert.match(off, /data-el="file-tree-fallback-row"/);
  assert.match(off, /Physics/);
  assert.ok(!/Add to vault|data-el="file-tree"/.test(off), "minimal");
  desire("running");
  assert.match(renderToStaticMarkup(createElement(FileTree)), /data-vc-plugin="app\/filetree"/);
});

test("a plugin that throws on mount: the built-in tree stands in (no error card), Reload mounts it afresh; the offers come back", async () => {
  _resetOffers();
  let fail = true;
  const flaky = {
    mount(e: HTMLElement, api: any) {
      if (fail) throw new Error("tree broke");
      return tree.mount(e, api);
    },
  };
  const container = el();
  const root = createRoot(container);
  let retry: (() => void) | null = null;
  root.render(
    createElement(AppPluginMount, {
      plugin: FILETREE_PLUGIN,
      module: flaky,
      fallback: (f: any) => {
        retry = f.retry;
        return createElement(FileTreeFallback, { info: f });
      },
    }),
  );
  await waitFor("the fallback tree", () => html(container).includes('data-el="file-tree-fallback"'));
  assert.match(html(container), /The file tree stopped/);
  assert.match(html(container), /data-el="plugin-reload"/);
  assert.ok(!html(container).includes('data-el="plugin-error"'), "the fallback, not the error card");
  fail = false;
  retry!();
  await waitFor("the plugin again", () => html(container).includes('data-el="file-tree"'));
  root.unmount();
  await tick();
});
