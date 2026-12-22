// A send after an edit, end to end on real repos: the editor's save, the bundle's sync cycle (src/boxSync) pushing to a
// bare repo that stands in for the box's, the box's own check (server/syncReadBarrier.ts) on a clone that is its working
// copy, and the chat against the fake box. 12-22: the laptop recorded a commit as the box's that it never pushed, and
// four messages in a row were refused.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { FakeBox } from "./fakeBox.ts";
import { syncReadBarrier } from "../../server/syncReadBarrier.ts";

const base = makeTempVault("vc-send-");
const vault = `${base}/laptop`;
const bare = `${base}/boxhost/git/v.git`;
const boxwc = `${base}/boxwc`;
const fake = installFakeTauri(vault);
const box = new FakeBox();

function run(cwd: string, args: string[], input?: string) {
  const r = spawnSync("git", args, { cwd, input, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { out: r.stdout, err: r.stderr, code: r.status ?? -1 };
}
function git(cwd: string, ...args: string[]): string {
  const r = run(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out.trim();
}
const ident = (dir: string) => (git(dir, "config", "user.name", "t"), git(dir, "config", "user.email", "t@t"));

// The shell's git bridge (one cycle at a time here: its lock has nobody to keep out).
fake.setHandler("core_status", () => ({ commands: ["git_run", "repo_hold", "git_dir_write"] }));
fake.setHandler("git_run", ({ cwd, args, input }) => run(cwd, args, input ?? undefined));
fake.setHandler("repo_hold", () => "lease");
fake.setHandler("repo_release", () => null);
fake.setHandler("file_sizes", ({ root, paths }) => paths.map((p: string) => fs.statSync(path.join(root, p), { throwIfNoEntry: false })?.size ?? null));
fake.setHandler("git_dir_write", ({ cwd, rel, contents }) => {
  fs.mkdirSync(path.dirname(path.join(cwd, ".git", rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".git", rel), contents);
});
fake.setHandler("path_exists", ({ path: p }) => fs.existsSync(p));
fake.setHandler("vault_box_config", () => ({ box: box.url, vault: "v" }));

/** The box takes the pushed branch into its working copy; a conflict leaves its files as they are. */
async function boxFlush() {
  git(boxwc, "fetch", "-q", "origin");
  if (run(boxwc, ["merge", "-q", "--no-edit", "origin/master"]).code !== 0) run(boxwc, ["merge", "--abort"]);
}
let flush: () => Promise<void> = boxFlush;
let flushes = 0;
/** Replaces the box's answer to a flush (it can't be reached, or never answers). */
let flushAnswer: (() => unknown) | null = null;
async function viaFetch(url: string, init: RequestInit, ms = 20_000) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
    return { status: r.status, body: await r.text() };
  } catch (e) {
    throw String((e as Error)?.message ?? e);
  }
}
fake.setHandler("box_get_json", ({ url, timeoutMs }) => viaFetch(url, { method: "GET" }, timeoutMs ?? undefined));
fake.setHandler("box_post_json", async ({ url, body }) => {
  if (!url.includes("/api/v1/sync/flush")) return viaFetch(url, { method: "POST", body, headers: { "content-type": "application/json" } });
  flushes++;
  if (flushAnswer) return flushAnswer();
  const r = await syncReadBarrier(boxwc, JSON.parse(body).files, flush);
  return { status: r.status, body: JSON.stringify(r.body) };
});

const { useStore } = await import("../../src/store.ts");
const bc = await import("../../src/boxChat.ts");
const chat = await import("../../src/chat-controller.ts");
const { editorWrites, sendSync } = await import("../../src/saveBeforeSend.ts");
const S = () => useStore.getState();
const file = `${vault}/a.md`;
const onDisk = () => fs.readFileSync(file, "utf8");
const boxHas = () => fs.readFileSync(`${boxwc}/a.md`, "utf8");
const type = (text: string) => editorWrites.queue({ vault, path: file, text }, onDisk(), () => {}, () => {});

/** Send `text`: whether it reached the box, with what context, and the lines the chat shows about it. */
async function send(text: string) {
  const lines = () => S().messages.filter((m) => m.boxLocal && m.role !== "user");
  const old = new Set(lines().map((m) => m.mid));
  flushes = 0;
  await chat.sendMessage(text);
  const sent = box.intents.find((i) => i.text === text);
  return { sent: !!sent, context: String(sent?.context ?? ""), lines: lines().filter((m) => !old.has(m.mid)).map((m) => m.content) };
}

before(async () => {
  await box.start();
  for (const d of [bare, vault, `${vault}/.vault-chat`]) fs.mkdirSync(d, { recursive: true });
  git(bare, "init", "-q", "--bare", "-b", "master");
  git(vault, "init", "-q", "-b", "master");
  ident(vault);
  fs.writeFileSync(`${vault}/.vault-chat/sync.json`, JSON.stringify({ box: `${base}/boxhost`, vault: "v" }));
  fs.writeFileSync(file, "zero\n");
  git(vault, "add", "-A");
  git(vault, "commit", "-q", "-m", "seed");
  git(vault, "push", "-q", bare, "master");
  git(base, "clone", "-q", bare, "boxwc");
  ident(boxwc);
  git(boxwc, "checkout", "-q", "-b", "box");
  git(boxwc, "push", "-q", "origin", "box");
  useStore.setState({ vaultPath: vault });
  await S().loadConversations();
  for (const end = Date.now() + 8000; S().boxChat?.reachable !== true; ) {
    assert.ok(Date.now() < end, "box chat online");
    await new Promise((r) => setTimeout(r, 20));
  }
  S().newConversation();
});

after(async () => {
  bc.stopBoxChat();
  await box.close();
  fs.rmSync(base, { recursive: true, force: true });
});

test("an edit goes to the box before the message, with nothing said", async () => {
  type("one\n");
  assert.deepEqual(await send("first"), { sent: true, context: "", lines: [] });
  assert.equal(boxHas(), "one\n");
  assert.equal(flushes, 1);
});

test("the laptop wrongly records a commit as the box's: the send pushes it anyway and goes, with nothing said", async () => {
  type("two\n");
  await editorWrites.flush(vault);
  git(vault, "commit", "-qam", "edit a.md");
  git(vault, "update-ref", "refs/remotes/box/master", "refs/heads/master");
  assert.deepEqual(await send("second"), { sent: true, context: "", lines: [] });
  assert.equal(boxHas(), "two\n");
  assert.equal(flushes, 2, "the ordinary push was skipped, the second one was not");
});

test("the box still shows another copy: the message goes, and he and the agent are told which file; the next send checks again", async () => {
  flush = async () => {};
  type("three\n");
  const r = await send("third");
  assert.equal(r.sent, true);
  assert.equal(flushes, 2);
  assert.equal(r.lines.length, 1);
  assert.match(r.lines[0]!, /older copy of a\.md/);
  assert.match(r.context, /older copy of a\.md/);
  assert.equal(onDisk(), "three\n");
  flush = boxFlush;
  assert.deepEqual(await send("fourth"), { sent: true, context: "", lines: [] });
  assert.equal(boxHas(), "three\n");
});

test("a box that never answers the check holds the message no longer than the wait", async () => {
  const waitMs = sendSync.waitMs;
  sendSync.waitMs = 1000;
  flushAnswer = () => new Promise(() => {});
  type("four\n");
  const t0 = Date.now();
  const r = await send("fifth");
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(r.sent, true);
  assert.match(r.lines.join(), /older copy of a\.md/);
  sendSync.waitMs = waitMs;
  flushAnswer = null;
});

test("a box out of reach: the message is not sent, the edit stays", async () => {
  flushAnswer = () => { throw "connection refused"; };
  type("five\n");
  const r = await send("sixth");
  assert.equal(r.sent, false);
  assert.match(r.lines.join(), /NOT sent/);
  assert.equal(onDisk(), "five\n");
  // A proxy answering for a server that is down is no answer from the box either.
  flushAnswer = () => ({ status: 502, body: "" });
  assert.equal((await send("seventh")).sent, false);
  flushAnswer = null;
  assert.deepEqual(await send("eighth"), { sent: true, context: "", lines: [] });
});

test("a real conflict: the message goes and names it; both versions stay as they were", async () => {
  fs.writeFileSync(`${boxwc}/a.md`, "the box's\n");
  git(boxwc, "commit", "-qam", "box edit");
  git(boxwc, "push", "-q", "origin", "box");
  type("the laptop's\n");
  const r = await send("ninth");
  assert.equal(r.sent, true);
  assert.match(r.lines.join(), /conflict in a\.md/);
  assert.match(r.context, /conflict in a\.md/);
  assert.equal(onDisk(), "the laptop's\n");
  assert.equal(boxHas(), "the box's\n");
});
