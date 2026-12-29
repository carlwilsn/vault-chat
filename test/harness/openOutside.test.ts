// Opening a file outside the app (src/opener.ts openOutside: the agent's action, the viewer's buttons, the tree's menu)
// when it is not on the laptop: Windows would answer with its own "cannot find" dialog and the caller would hear
// "done" (12-29). So nothing is launched for a missing file; one the sync is still bringing is waited for.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const vault = makeTempVault("vc-openoutside-");
const fake = installFakeTauri(vault);
after(() => fs.rmSync(vault, { recursive: true, force: true }));

const box: { files: Record<string, number>; asked: string[] } = { files: {}, asked: [] };
fake.setHandler("vault_box_config", () => ({ box: "http://box", vault: "v" }));
fake.setHandler("box_get_json", ({ url }: any) => {
  const rel = new URL(url).searchParams.get("path")!;
  box.asked.push(rel);
  const status = box.files[rel] ?? 404;
  return { status, body: JSON.stringify(status === 200 ? { base64: Buffer.from("x").toString("base64") } : { error: "no" }) };
});
fake.setHandler("path_exists", ({ path: p }: any) => fs.existsSync(p));
const launched: string[] = [];
fake.setHandler("tracked_open", ({ target }: any) => (launched.push(target), { id: `open-${launched.length}` }));
fake.setHandler("plugin:opener|open_path", ({ path: p }: any) => void launched.push(p));
fake.setHandler("plugin:opener|reveal_item_in_dir", (a: any) => void launched.push(a.path ?? a.paths?.[0]));

const { useStore } = await import("../../src/store.ts");
const { openOutside, outsideOpened } = await import("../../src/opener.ts");
const { awaitFromBox } = await import("../../src/boxFiles.ts");
useStore.setState({ vaultPath: vault } as any);
const at = (rel: string) => `${vault}/${rel}`;
beforeEach(() => {
  box.files = {};
  box.asked = [];
  launched.length = 0;
});

test("a file that is there opens at once, and the box is not asked", async () => {
  fs.writeFileSync(at("here.docx"), "x");
  await openOutside(at("here.docx"), "default");
  assert.deepEqual([launched, box.asked], [[at("here.docx")], []]);
});

test("a file neither the laptop nor the box has: a plain error, nothing launched, nothing recorded", async () => {
  const before = outsideOpened().length;
  for (const how of ["default", "explorer", "video"] as const)
    await assert.rejects(openOutside(at("gone.cmd"), how), /gone\.cmd is not on this laptop\. Nothing was opened/);
  await assert.rejects(openOutside(path.join(path.dirname(vault), "elsewhere-gone.txt"), "default"), /is not on this laptop/);
  // The box keeps these to itself: no wait for a sync that never brings them.
  await assert.rejects(openOutside(at(".vault-chat/local/page.html"), "default"), /is not on this laptop\. Nothing/);
  assert.deepEqual([launched, outsideOpened().length], [[], before]);
});

test("a file the sync is still bringing is waited for, then opened once", async () => {
  box.files["late.cmd"] = 200;
  const t = setTimeout(() => fs.writeFileSync(at("late.cmd"), "x"), 1_200);
  const p = openOutside(at("late.cmd"), "default");
  await new Promise((r) => setTimeout(r, 700));
  assert.deepEqual(launched, [], "nothing is launched before the file is there");
  await p;
  clearTimeout(t);
  assert.deepEqual(launched, [at("late.cmd")]);
});

test("the wait ends: a file that never arrives is said to be late (one too big for the box's route too)", async () => {
  box.files["never.cmd"] = 200;
  box.files["huge.mp4"] = 413;
  assert.deepEqual(await Promise.all([awaitFromBox(at("never.cmd"), 900), awaitFromBox(at("huge.mp4"), 900)]), ["late", "late"]);
});
