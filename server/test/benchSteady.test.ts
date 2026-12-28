import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
// @ts-expect-error a plain script, no types
import { ASKS, openTodos, staleAsk } from "../../scripts/numbers/asks.mjs";
// @ts-expect-error a plain script, no types
import { addFixtures, FIXTURES } from "../../scripts/numbers/fixtures.mjs";
// @ts-expect-error a plain script, no types
import { patient } from "../../scripts/numbers/patient.mjs";
import { lookupAll } from "../engine/lookup";
import { vaultPages } from "../pluginCatalog";

let server: Server | null = null;
afterEach(() => { server?.closeAllConnections(); server?.close(); server = null; });
/** A server that is silent until `until`, then answers. */
const silentFor = async (ms: number) => {
  const until = Date.now() + ms;
  let posts = 0;
  server = createServer((q, r) => { if (q.method === "POST") posts++; if (Date.now() >= until) r.end('{"ok":true}'); });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, posts: () => posts };
};

it("one slow answer is waited out and counted", async () => {
  const { base } = await silentFor(500);
  const p = patient({ base, tryMs: 100, limitMs: 5000, pauseMs: 20 });
  expect(await p.get("/x")).toEqual({ ok: true });
  expect(p.slow).toHaveLength(1);
  expect(p.slow[0].ms).toBeGreaterThanOrEqual(400);
  await p.get("/x");
  expect(p.slow).toHaveLength(1);
});

it("a stuck server fails at the limit, one that exited at once, and a message is never sent twice", async () => {
  const { base, posts } = await silentFor(60_000);
  const t0 = Date.now();
  await expect(patient({ base, tryMs: 100, limitMs: 600, pauseMs: 20 }).get("/x")).rejects.toThrow(/server is stuck/);
  expect(Date.now() - t0).toBeLessThan(2000);
  await expect(patient({ base, tryMs: 50, limitMs: 60_000, exited: () => true }).get("/x")).rejects.toThrow(/exited/);
  await expect(patient({ base, limitMs: 300 }).post("/x", {})).rejects.toThrow();
  expect(posts()).toBe(1);
});

const ask = (id: string) => ASKS.find((a: { id: string }) => a.id === id);
const vaultWith = (files: Record<string, string>) => {
  const v = mkdtempSync(join(tmpdir(), "vc-bench-"));
  for (const [rel, t] of Object.entries(files)) { mkdirSync(dirname(join(v, rel)), { recursive: true }); writeFileSync(join(v, rel), t); }
  return { v, file: (rel: string) => { try { return readFileSync(join(v, rel), "utf8"); } catch { return null; } } };
};

it("the planted files are found the way his own are: the PDF by its text, the pages as plugins", async () => {
  const { v } = vaultWith({});
  addFixtures(v);
  expect(vaultPages(v).plugins.map((p) => p.name).sort()).toEqual(["Reading timer", "Unit converter"]);
  const said = await lookupAll(v, { query: "Real 320 HW2 due" });
  expect(said).toMatch(/October 9/);
  expect(Object.keys(FIXTURES)).toHaveLength(4);
});

it("an ask whose file is gone or changed says so", () => {
  const { file } = vaultWith({ "TODO.md": "### Now\n- [x] done\n" });
  expect(staleAsk(ask("notes-answer"), file)).toMatch(/stale question: .* is gone/);
  expect(staleAsk(ask("planning-read"), file)).toMatch(/no longer has/);
  expect(staleAsk(ask("theme"), file)).toBeNull();
});

it("the to-do question follows the file, and a partial list fails", async () => {
  const { file } = vaultWith({ "TODO.md": "# To do\n### Done\n- [x] old\n### Now\n- [ ] Finish reading the coding post\n- [ ] 303, Case 1\n### Later\n- [ ] Voice\n" });
  expect(openTodos(file)).toEqual({ section: "Now", items: ["Finish reading the coding post", "303, Case 1"] });
  expect(ask("planning-read").text(file)).toBe("what's on my list under Now in TODO.md?");
  const check = (reply: string) => ask("planning-read").check({ reply, was: file });
  expect(await check("Two things: finish reading the coding post, and 303 Case 1.")).toBe(true);
  expect(await check("Just one: finish reading the coding post.")).toMatch(/303/);
  expect(await check("I couldn't find that file.")).not.toBe(true);
});

it("half an answer, the wrong file or a lost note fails", async () => {
  expect(await ask("notes-answer").check({ reply: "(0.425, 0.575)" })).toBe(true);
  expect(await ask("notes-answer").check({ reply: "0.225 and 0.525" })).not.toBe(true);
  expect(await ask("plugins-list").check({ reply: "Only the unit converter." })).not.toBe(true);
  const show = (path: string) => ask("open-file").check({ tools: [], toolInputs: { mcp__vault_chat__Show: [JSON.stringify({ path })] } });
  expect(await show("IEMS 469/lectures/02-policy-iteration.md")).toBe(true);
  expect(await show("IEMS 469/lectures/01-introduction.md")).not.toBe(true);
  const edit = (now: string) => ask("file-edit").check({ file: () => now, was: () => "his notes\n\n" });
  expect(await edit("his notes\n- bench: finish review\n")).toBe(true);
  expect(await edit("- bench: finish review\n")).not.toBe(true);
});
