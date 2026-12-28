// Carl's typing going out to the box and coming back while he types on (2026-12-28, "these just get deleted … and then I
// have to Ctrl+Z"): a save reaches the box's disk up to 25 s later (Work.md's commits that day: 3 to 25 s), the box
// announces the changed file (server/openFileWatch.ts), and the open note took the box's copy for news: every bullet
// written since that save was gone. Here: his folder, the hub and the box's folder are real git repos, the route's answer
// is the server's own (server/fileNews.ts), and the note is typed key by key with the app's autosave.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { installFakeTauri, makeTempVault } from "./fakes.ts";
import { isNews } from "../../server/fileNews.ts";

const root = makeTempVault("vc-sync-echo-");
const laptop = path.join(root, "laptop"), hub = path.join(root, "hub.git"), box = path.join(root, "box");
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const REL = "Work.md", NOTE = `${laptop}/${REL}`, ON_BOX = path.join(box, REL);
const HEAD = "## Policy\n- Note down the critical kernels\n\n\nWhat does it mean that the case is done\n\n", TAIL = "\n\n\n## Updates from the meeting\n\n- [ ] Learn MCMC\n";

fs.mkdirSync(laptop);
fs.writeFileSync(NOTE, HEAD + TAIL);
git(root, "init", "-q", "--bare", "-b", "master", hub);
git(laptop, "init", "-q", "-b", "master");
git(laptop, "add", "."), git(laptop, "commit", "-qm", "0"), git(laptop, "push", "-q", hub, "master");
git(root, "clone", "-q", "-o", "hub", hub, box), git(box, "checkout", "-q", "-b", "box");
after(() => fs.rmSync(root, { recursive: true, force: true }));

const fake = installFakeTauri(laptop);
fake.setHandler("box_get_json", async ({ url }) => {
  const u = new URL(String(url)), rel = u.searchParams.get("path") ?? "", bytes = fs.readFileSync(path.join(box, rel)), have = u.searchParams.get("have");
  const news = have ? await isNews(box, rel, bytes, have) : undefined;
  return { status: 200, body: JSON.stringify({ path: rel, base64: bytes.toString("base64"), ...(news === undefined ? {} : { news }) }) };
});

const { useStore } = await import("../../src/store.ts");
const live = await import("../../src/liveReload.ts");
const bc = await import("../../src/boxChat.ts");
const { EditorWrites } = await import("../../src/editorWrites.ts");
const S = () => useStore.getState();
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LINK = { url: "http://127.0.0.1:9", token: "t", vault: "v" } as never;

/** Step 1 of a sync: what is on his disk now is committed. Step 2, later: it is on the box's disk, and announced. */
const commit = () => (git(laptop, "add", "."), git(laptop, "commit", "-qm", "sync"), git(laptop, "rev-parse", "HEAD").trim());
const arrives = (rev: string) => { git(laptop, "push", "-q", hub, `${rev}:master`); git(box, "fetch", "-q", "hub"); git(box, "merge", "-q", "--ff-only", "hub/master"); };
const announced = async () => { live.boxFileChanged({ vault: laptop, rel: REL, delayMs: 1, fetch: (rel, have) => bc.fetchBoxNews(LINK, rel, have) }); await tick(250); };

/** The pane on the note (src/plugins/viewer/Pane.tsx): each key is in the buffer at once, the autosave 300 ms after the last. */
function pane() {
  const text = fs.readFileSync(NOTE, "utf8");
  useStore.setState({ vaultPath: laptop });
  S().setCurrentFile(NOTE, text);
  const writes = new EditorWrites({ read: async (p) => fs.readFileSync(p, "utf8"), write: async (p, t) => (live.noteOwnWrite(p, t), fs.writeFileSync(p, t)), isOwn: live.isOwnWrite });
  let saved = text, user = text;
  const un = live.registerDirty(NOTE, () => user !== saved, { base: () => saved, buffer: () => user, adopt: (m, disk) => { saved = disk; user = m; S().reloadCurrent(NOTE, m); if (m !== disk) save(m, true); } });
  const save = (t: string, rebase = false) => writes.queue({ vault: laptop, path: NOTE, text: t }, saved, () => (saved = t), () => {}, rebase);
  const off = useStore.subscribe((s) => { if (s.currentContent !== user) (user = saved = s.currentContent), void writes.discard(NOTE); });
  return {
    /** Words at the end of the list, a pause after each, as a sentence being thought out is written. */
    async type(words: string[]) {
      for (const w of words) {
        for (const ch of w) { user = user.slice(0, user.length - TAIL.length) + ch + TAIL; S().reloadCurrent(NOTE, user); save(user); }
        await tick(330);
      }
    },
    close: () => (off(), un(), writes.discard(NOTE)),
  };
}
const note = () => S().currentContent;

const SENTENCE = [" document", "\n- I", " personally", " need", " to", " complete", " the", " cases,", " multi-week", " work"];
/** The sync's next cycle on the laptop: the box's commits merged into his folder, and sent. */
const merges = async () => {
  if (git(laptop, "status", "--porcelain")) commit();
  git(laptop, "fetch", "-q", box, "box"), git(laptop, "merge", "-q", "-m", "merge", "FETCH_HEAD"), arrives("HEAD");
  await live.refreshOpenFiles({ vault: laptop, paths: [REL] });
};
const onBox = (from: string, to: string) => {
  const t = fs.readFileSync(ON_BOX, "utf8");
  assert.ok(t.includes(from));
  fs.writeFileSync(ON_BOX, t.replace(from, to)), git(box, "commit", "-qam", "agent");
};

test("a save that comes back from the box seconds later deletes nothing he typed since", async () => {
  const p = pane();
  await p.type(["- A high quality", " knowledge kernel"]);
  const sent = commit();
  await p.type(SENTENCE);
  const typed = note();
  arrives(sent);
  await announced();
  assert.equal(note(), typed, "the second bullet is still there");
  await tick(400);
  assert.equal(fs.readFileSync(NOTE, "utf8"), typed);
  await p.close();
});

test("the same after the app's frontend was swapped: it does not know its own earlier saves any more", async () => {
  const p = pane();
  await p.type(["\n- Third"]);
  const sent = commit();
  await p.type([" bullet", "\n- Fourth"]);
  const typed = note(), now = Date.now;
  arrives(sent);
  Date.now = () => now() + 10 * 60_000; // (its record of them has run out)
  try {
    await announced();
  } finally {
    Date.now = now;
  }
  assert.equal(note(), typed);
  await p.close();
});

test("the agent's edit of an older text waits for the merge, which has both; with nothing of his on the way it shows at once", async () => {
  const p = pane();
  arrives(commit());
  await p.type([" and more", "\n- Fifth", " one"]);
  const typed = note();
  onBox("- [ ] Learn MCMC", "- [x] Learn MCMC");
  await announced();
  assert.equal(note(), typed, "his bullets stay");
  await merges();
  const both = typed.replace("- [ ] Learn MCMC", "- [x] Learn MCMC");
  assert.equal(note(), both);
  // Nothing on the way: shown before any sync, one edit after the other, the first of them merged in between.
  onBox("Note down", "Write down");
  await announced();
  assert.equal(note(), both.replace("Note down", "Write down"));
  assert.equal(fs.readFileSync(NOTE, "utf8"), both, "the disk waits for the merge");
  git(laptop, "fetch", "-q", box, "box"), git(laptop, "merge", "-q", "FETCH_HEAD"); // (merged here, not sent back yet)
  onBox("the critical", "all critical");
  await announced();
  assert.equal(note(), both.replace("Note down the critical", "Write down all critical"));
  await p.close();
});

test("the look at the disk after each sync, answered late: what he typed and saved meanwhile stays", async () => {
  fs.writeFileSync(NOTE, `${HEAD}- As it was when he came back to it${TAIL}`); // (no save of this editor's own)
  const p = pane(), read = async (a: any) => fs.readFileSync(a.path, "utf8");
  let late = true;
  fake.setHandler("read_text_file", async (a: any) => {
    const text = await read(a);
    if (late) (late = false), await tick(700);
    return text;
  });
  try {
    const look = live.refreshOpenFiles({ vault: laptop });
    await p.type([" first", " words"]);
    const typed = note();
    assert.equal(fs.readFileSync(NOTE, "utf8"), typed, "saved before the look was answered");
    await look;
    assert.equal(note(), typed);
  } finally {
    fake.setHandler("read_text_file", read);
    await p.close();
  }
});
