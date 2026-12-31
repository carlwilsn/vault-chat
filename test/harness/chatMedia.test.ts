// A video or a sound in a reply (rows.tsx ChatImage) and in the viewer plays from an address that streams it, whatever its
// size, and what can't be shown says why. 2026-12-31: a 32 MB film came as base64 JSON, was refused at 25 MB, and the
// chat said "image not found".
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React, { createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-chatmedia-");
const fake = installFakeTauri(vault);
const G = globalThis as any;
G.React = React;
const { window: lw, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
G.window = G;
const et = new EventTarget();
for (const k of ["addEventListener", "removeEventListener", "dispatchEvent"] as const) G[k] = (et as any)[k].bind(et);
G.document = document;
(document as any).defaultView ??= lw;
G.__TAURI_INTERNALS__.convertFileSrc ??= (p: string) => `asset://localhost/${encodeURIComponent(p)}`;

const asked: URL[] = [];
const answers: Record<string, { status: number; body: unknown }> = {
  "film.mp4": { status: 200, body: { path: "film.mp4", size: 200 * 1048576, mtimeMs: 7 } },
  "talk.mp3": { status: 200, body: { path: "talk.mp3", size: 5, mtimeMs: 8 } },
  "secret.mp4": { status: 403, body: { error: "File access denied." } },
  "huge.png": { status: 413, body: { error: "Too large to show: 32 MB, and the most is 25 MB." } },
};
fake.setHandler("vault_box_config", () => ({ box: "https://box.example", vault: "v" }));
fake.setHandler("box_get_json", ({ url }: any) => {
  const u = new URL(url);
  asked.push(u);
  const a = answers[u.searchParams.get("path")!] ?? { status: 404, body: { error: "File not found." } };
  return { status: a.status, body: JSON.stringify(a.body) };
});
fake.setHandler("path_exists", ({ path }: any) => fs.existsSync(path));

const { useStore } = await import("../../src/store.ts");
const { ChatScope } = await import("../../src/chatScope.ts");
const { ChatImage } = await import("../../src/plugins/chat-rows/rows.tsx");
const { mediaUrlAt, readForPane, chatFilePath } = await import("../../src/boxFiles.ts");
useStore.setState({ vaultPath: vault } as any);
after(() => fs.rmSync(vault, { recursive: true, force: true }));

async function shown(src: string, ready: (el: any) => unknown) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as any);
  root.render(createElement(ChatScope.Provider, { value: "chat-1" }, createElement(ChatImage, { src, alt: "" })));
  for (const end = Date.now() + 5_000; !ready(host); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) assert.fail(`never ready: ${host.innerHTML}`);
  const html = host.innerHTML;
  root.unmount();
  return html;
}

test("a film plays from the box's streaming address, of the chat that names it; its bytes are never asked for", async () => {
  asked.length = 0;
  const html = await shown("film.mp4", (el) => el.querySelector("video"));
  const src = new URL(/<video[^>]* src="([^"]+)"/.exec(html)![1]!.replace(/&amp;/g, "&"));
  assert.equal(src.origin + src.pathname, "https://box.example/file");
  assert.deepEqual(["path", "convId", "vault", "v"].map((k) => src.searchParams.get(k)), ["film.mp4", "chat-1", "v", "7-209715200"]);
  assert.ok(asked.length && asked.every((u) => u.searchParams.get("stat") === "1"));
});

test("a sound plays in the same player, without a picture or full screen", async () => {
  const html = await shown("talk.mp3", (el) => el.querySelector("video"));
  assert.match(html, /data-el="video-play"/);
  assert.doesNotMatch(html, /data-el="video-full"/);
});

test("what can't be shown says why: missing, denied, too large", async () => {
  const said = (src: string) => shown(src, (el) => /not found|too large|denied/i.test(el.textContent) && !(src === "huge.png" && /not found/.test(el.textContent)));
  assert.match(await said("none.mp4"), /video not found: .*none\.mp4/);
  assert.match(await said("secret.mp4"), /can't show .*secret\.mp4: access denied/);
  assert.match(await said("huge.png"), /can't show .*huge\.png: Too large to show: 32 MB, and the most is 25 MB\./);
});

test("the viewer streams too: this disk's file, else the box's; a chat's file through its chat; a missing one refuses", async () => {
  fs.writeFileSync(`${vault}/here.mp4`, "x");
  asked.length = 0;
  assert.match(await mediaUrlAt(`${vault}/here.mp4`), /here\.mp4$/);
  assert.equal(asked.length, 0);
  assert.match(await mediaUrlAt(`${vault}/film.mp4`), /^https:\/\/box\.example\/file\?path=film\.mp4&v=/);
  assert.match(await mediaUrlAt(chatFilePath("chat-2", "film.mp4")), /convId=chat-2/);
  assert.equal(await readForPane(`${vault}/film.mp4`), "");
  await assert.rejects(readForPane(`${vault}/none.mp4`), /404/);
  assert.ok(asked.every((u) => u.searchParams.get("stat") === "1"));
});
