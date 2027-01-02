// Sync exists only with a box. Every open vault is autosaved locally for
// history (no setting); a vault without a box never pushes or pulls, whatever
// an old config.json says; a box vault runs the box cycle as before; when the
// box is unreachable because Tailscale isn't connected, the chip says so.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const plain = makeTempVault("vc-sync-plain-");
const boxed = makeTempVault("vc-sync-box-");
const offline = makeTempVault("vc-sync-ts-");
const fake = installFakeTauri(plain);

// An old vault that had the plain git-remote auto-sync switched on.
fs.writeFileSync(
  path.join(plain, ".vault-chat", "config.json"),
  JSON.stringify({ sync: { enabled: true, pullIntervalSec: 5, pushDebounceSec: 1 } }),
);

const BOX = "https://thinkbox.t.ts.net";
const boxOf: Record<string, unknown> = {
  [boxed]: { box: BOX, vault: "boxed" },
  [offline]: { box: BOX, vault: "offline" },
};
fake.setHandler("vault_box_config", ({ vault }) => boxOf[vault] ?? null);
fake.setHandler("vault_commit_local", () => ({ ok: true, message: "committed locally (0 sub-repos)", error: false }));
fake.setHandler("vault_sync_status", () => ({ has_repo: true, remote: "git@github.com:me/old.git", has_changes: false, ahead: 2, nested_repos: [] }));
fake.setHandler("list_markdown_files", () => []);
fake.setHandler("append_sync_log", () => null);
fake.setHandler("machine_host", () => "laptop");

const okReport = {
  configured: true,
  ok: true,
  message: "synced",
  committed: true,
  merged: false,
  conflict: null,
  error: null,
  error_kind: null,
  changes_waiting: 0,
  big_files: [],
  github_warning: null,
  github_pushed_at: null,
};
const unreachable = {
  ...okReport,
  ok: false,
  message: "sync failed",
  error: "git fetch box failed (exit 128):\nfatal: unable to access 'https://thinkbox.t.ts.net/git/offline.git/': Could not resolve host: thinkbox.t.ts.net",
  error_kind: "unreachable",
  changes_waiting: 2,
};
fake.setHandler("vault_box_sync", ({ vault }) => (vault === offline ? unreachable : okReport));
let tailscale = { installed: true, connected: false, state: "Stopped", canOpen: true };
fake.setHandler("tailscale_check", () => tailscale);

const { useStore } = await import("../../src/store.ts");
const vs = await import("../../src/vaultSync.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, fn: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
const callsFor = (vault: string) => fake.calls.filter((c) => c.args?.vault === vault).map((c) => c.cmd);
const REMOTE_CMDS = ["vault_sync_pull", "vault_sync_push", "vault_sync_commit_local", "vault_sync_set_remote", "vault_sync_gh_create_repo"];

afterEach(() => vs.stopVaultSyncLoop());

test("a vault without a box: autosaved locally, never pushed or pulled (an old enabled config is ignored)", async () => {
  assert.equal((await vs.readVaultSyncConfig(plain)).enabled, false, "old sync.enabled no longer means anything");
  useStore.setState({ vaultPath: plain });
  await vs.ensureVaultSyncLoop(plain);
  await waitFor("a local commit", () => callsFor(plain).includes("vault_commit_local"));
  await sleep(300);
  const cmds = callsFor(plain);
  assert.deepEqual(cmds.filter((c) => REMOTE_CMDS.includes(c)), [], `no remote operation: ${cmds.join(", ")}`);
  assert.ok(!cmds.includes("vault_box_sync"));
  assert.deepEqual(vs.activeSyncVaults(), [plain]);
  // Its own cadence: the next pass comes on the autosave interval, not a remote poll.
  assert.equal(vs.AUTOSAVE_INTERVAL_MS, 12_000);
  // The config file is left as it was (old fields harmless, not rewritten).
  assert.match(fs.readFileSync(path.join(plain, ".vault-chat", "config.json"), "utf8"), /"enabled":true/);
});

test("a box vault: the box cycle runs as before (it commits locally itself); no plain autosave or remote loop", async () => {
  assert.equal((await vs.readVaultSyncConfig(boxed)).enabled, true);
  useStore.setState({ vaultPath: boxed });
  let st: any = null;
  const un = vs.subscribeBoxSync((s) => (st = s));
  await vs.ensureVaultSyncLoop(boxed);
  await waitFor("a box cycle", () => st?.report?.ok === true);
  un();
  const cmds = callsFor(boxed);
  assert.ok(cmds.includes("vault_box_sync"));
  assert.deepEqual(cmds.filter((c) => c === "vault_commit_local" || REMOTE_CMDS.includes(c)), []);
  assert.equal(st.attention, null);
  assert.ok(!fake.calls.some((c) => c.cmd === "tailscale_check"), "Tailscale is asked only after a box request fails");
});

test("box unreachable and Tailscale not connected: the chip says so at once, with Open Tailscale", async () => {
  useStore.setState({ vaultPath: offline });
  let st: any = null;
  const un = vs.subscribeBoxSync((s) => (st = s));
  await vs.ensureVaultSyncLoop(offline);
  await waitFor("the tailscale chip", () => st?.attention?.kind === "tailscale");
  un();
  assert.equal(st.attention.text, "Tailscale isn't connected");
  assert.match(st.attention.detail, /2 changes waiting/);
  assert.equal(st.tailscale.canOpen, true);
  assert.equal(fake.calls.filter((c) => c.cmd === "tailscale_check").length, 1);
});

test("the attention rules: Tailscale connected (or not installed) → the ordinary unreachable chip after a minute", () => {
  const now = Date.now();
  const base = {
    vault: offline,
    box: BOX,
    running: false,
    lastCycleAt: now,
    lastOkAt: null,
    report: unreachable as any,
    failingSince: now - 5_000,
    bigSince: null,
    githubFailingSince: null,
    attention: null,
  };
  const down = { installed: true, connected: false, state: "NoService", canOpen: false };
  const a = vs.boxAttentionOf({ ...base, tailscale: down }, now)!;
  assert.equal(a.kind, "tailscale");
  assert.match(a.detail, /not running/);
  // A blip with Tailscale fine: nothing yet; after a minute, the old chip.
  assert.equal(vs.boxAttentionOf({ ...base, tailscale: null }, now), null);
  assert.equal(vs.boxAttentionOf({ ...base, tailscale: null, failingSince: now - 61_000 }, now)!.kind, "offline");
  // Not installed: never blamed.
  const none = { installed: false, connected: false, state: "NotInstalled", canOpen: false };
  assert.equal(vs.boxAttentionOf({ ...base, tailscale: none, failingSince: now - 61_000 }, now)!.kind, "offline");
  // A git error (not a network one) is never blamed on Tailscale.
  const gitErr = { ...unreachable, error_kind: "git", error: "fatal: bad object" };
  assert.equal(vs.boxAttentionOf({ ...base, report: gitErr as any, tailscale: down }, now), null);
  // A conflict still comes first.
  const conflict = { ...unreachable, conflict: { files: ["a.md"], since: now } };
  assert.equal(vs.boxAttentionOf({ ...base, report: conflict as any, tailscale: down }, now)!.kind, "conflict");
});

test("a box merge that brings in notes reloads the Notes panel (and only for notes, or unknown paths)", async () => {
  assert.equal(vs.mergedNotes([".vault-chat/notes.jsonl", "a.md"]), true);
  assert.equal(vs.mergedNotes(["a.md"]), false);
  assert.equal(vs.mergedNotes([]), true, "unknown paths: reload to be safe");
  assert.equal(vs.mergedNotes(undefined), true);

  const notesVault = makeTempVault("vc-sync-notes-");
  boxOf[notesVault] = { box: BOX, vault: "notes" };
  const voiceNote = {
    id: "n-voice-1",
    timestamp: "2026-10-18T10:00:00.000Z",
    last_updated: "2026-10-18T10:00:00.000Z",
    anchors: [],
    turns: [],
    user_draft: "written on the box by voice",
    status: "open",
  };
  let onDisk: string[] = [];
  let reads = 0;
  fake.setHandler("box_get_json", ({ url }) => {
    assert.ok(url.includes("/notes?full=1&vault=notes"), "reload reads global box notes, not a second local store");
    reads++;
    return { status: 200, body: JSON.stringify({ notes: onDisk.map(line => JSON.parse(line)) }) };
  });
  let report: any = { ...okReport, committed: false };
  fake.setHandler("vault_box_sync", ({ vault }) => (vault === offline ? unreachable : vault === notesVault ? report : okReport));
  useStore.setState({ vaultPath: notesVault, notes: [], notesLoaded: true });
  let st: any = null;
  const un = vs.subscribeBoxSync((s) => (s?.vault === notesVault ? (st = s) : null));
  await vs.ensureVaultSyncLoop(notesVault);
  await waitFor("the first cycle", () => st?.report?.ok === true);
  assert.equal(reads, 0, "no merge, no reload");

  // The box wrote a voice note; the next cycle merges it.
  onDisk = [JSON.stringify(voiceNote)];
  report = { ...okReport, committed: false, merged: true, message: "merged box into master; pushed", merged_paths: [".vault-chat/notes.jsonl"] };
  await vs.boxSyncNow(notesVault);
  await waitFor("the notes reload", () => useStore.getState().notes.some((n: any) => n.id === "n-voice-1"));
  const after = reads;

  // A merge of other files leaves the notes alone.
  report = { ...report, merged_paths: ["Ad Hoc/plan.md"] };
  await vs.boxSyncNow(notesVault);
  await sleep(200);
  assert.equal(reads, after, "a merge without notes does not reload them");
  un();
});

test("a failing GitHub backup is told in plain words, with git's message behind it", () => {
  const now = Date.now();
  // What the laptop's push of school2's backlog said on 2026-10-23.
  const curl55 =
    "GitHub backup (git push github) failed (exit 1):\nerror: RPC failed; curl 55 Send failure: Connection was aborted\n" +
    "send-pack: unexpected disconnect while reading sideband packet\nfatal: the remote end hung up unexpectedly";
  const report = { ...okReport, github_warning: curl55, github_problem: "too_big", github_pending: 129, github_next_try_at: now + 600_000 } as any;
  const st = {
    vault: "/v",
    box: BOX,
    running: false,
    lastCycleAt: now,
    lastOkAt: now,
    report,
    failingSince: null,
    bigSince: null,
    githubFailingSince: now - 11 * 60_000,
    tailscale: null,
    attention: null,
  };
  const a = vs.boxAttentionOf(st, now)!;
  assert.equal(a.kind, "github");
  assert.equal(a.text, "GitHub backup catching up");
  assert.match(a.detail, /cut off part-way/);
  assert.match(a.detail, /129 changes are waiting for GitHub/);
  assert.match(a.detail, /tries again by itself at/);
  assert.match(a.detail, /Nothing is lost/);
  assert.match(a.detail, /What git said:\n.*RPC failed; curl 55/s);
  assert.doesNotMatch(a.text, /curl|RPC/);
  // Not before ten minutes (it usually recovers on its own first).
  assert.equal(vs.boxAttentionOf({ ...st, githubFailingSince: now - 60_000 }, now), null);
  // The other kinds.
  const k = (github_problem: string, extra = "") => vs.githubPlain({ ...report, github_problem, github_warning: curl55 + extra })!;
  assert.equal(k("offline").text, "GitHub unreachable");
  assert.match(k("auth").detail, /gh auth login/);
  assert.match(k("rejected").detail, /won't overwrite/);
  assert.match(k("too_big", "\n\n(one change alone adds 257 MB)").detail, /one change on its own adds 257 MB/);
  assert.equal(vs.githubPlain(okReport as any), null);
});

test("no remote named github but origin on GitHub: the backup says it is off instead of nothing (summer's GitHub copy sat at 2026-09-13 for 77 days)", async () => {
  const { githubNoRemoteWarning } = await import("../../src/boxSync/rules.ts");
  const origin = "https://github.com/carlwilsn/summer.git";
  const w = githubNoRemoteWarning(origin)!;
  assert.match(w, /no git remote named "github"/);
  assert.match(w, /git remote add github https:\/\/github\.com\/carlwilsn\/summer\.git/);
  assert.ok(githubNoRemoteWarning("git@github.com:carlwilsn/summer.git"));
  assert.equal(githubNoRemoteWarning(undefined), null, "no origin: nothing was ever backed up, nothing to say");
  const login = githubNoRemoteWarning("https://me:s3cret@github.com/me/v.git")!;
  assert.ok(!login.includes("s3cret"), "a login never reaches the log");
  assert.match(login, /git remote add github https:\/\/github\.com\/me\/v\.git/);
  assert.equal(githubNoRemoteWarning("https://gitlab.com/me/v.git"), null);
  const r = { ...okReport, github_problem: "no_remote", github_warning: w } as any;
  const g = vs.githubPlain(r)!;
  assert.equal(g.text, "No GitHub backup");
  assert.match(g.line, /no git remote named github/);
  assert.match(g.detail, /git remote add github/);
  // Logged once in sync-log.jsonl, like any backup failure.
  const a = vs.githubLogLine(null, r);
  assert.equal(a.line?.level, "error");
  assert.equal(vs.githubLogLine(a.sig, r).line, null);
});

test("a failing GitHub backup leaves git's own words in sync-log.jsonl, once, and its recovery (2026-10-29: the failure was unreadable once the retry worked)", () => {
  // Two laptop copies of one vault pushed master and box to GitHub at the same moment (school2's old
  // C:/Users/wada2/github/school2 and the folder's copy, 01:09:41Z). The real message was never kept; this one is the
  // shape git gives such a race (illustrative).
  const raced =
    "GitHub backup (git push github) failed (exit 1):\nerror: failed to push some refs to 'https://github.com/carlwilsn/school2.git'\n" +
    "To https://github.com/carlwilsn/school2.git\n!\trefs/remotes/box/box:refs/heads/box\t[remote rejected] (cannot lock ref 'refs/heads/box': is at 3c0b6837 but expected 5040897f)\nDone";
  const failing = { ok: true, github_warning: raced, github_problem: "other", github_pending: 7, github_pushed_at: 1 } as any;
  const a = vs.githubLogLine(null, failing);
  assert.equal(a.line?.level, "error");
  assert.equal(a.line?.message, raced, "git's whole message, not its first line");
  assert.deepEqual(a.line?.extra, { problem: "other", pending: 7 });
  // The same failure on the next cycles: not again.
  assert.equal(vs.githubLogLine(a.sig, failing).line, null);
  // A cycle that failed before the backup ran: no story about GitHub either way.
  assert.equal(vs.githubLogLine(a.sig, { ok: false, github_warning: null, github_pushed_at: 1 } as any).line, null);
  // It worked again.
  const b = vs.githubLogLine(a.sig, { ok: true, github_warning: null, github_pushed_at: 2 } as any);
  assert.equal(b.line?.level, "recovered");
  assert.equal(b.sig, null);
  assert.equal(vs.githubLogLine(b.sig, { ok: true, github_warning: null, github_pushed_at: 3 } as any).line, null);
});

test("a file over 50 MB: no chip while its bytes reach the box (Git LFS); one only when sending them fails", () => {
  const now = Date.now();
  const st = (big_files: any[], extra: any = {}) => ({
    vault: "/v",
    box: BOX,
    running: false,
    lastCycleAt: now,
    lastOkAt: now,
    report: { ...okReport, big_files, ...extra } as any,
    failingSince: null,
    bigSince: now - 1_000,
    githubFailingSince: null,
    tailscale: null,
    attention: null,
  });
  const rec = { path: "Recordings/screen.mp4", size: 67 * 1024 * 1024 };
  assert.equal(vs.boxAttentionOf(st([]), now), null);
  assert.equal(vs.boxAttentionOf(st([rec]), now), null, "no failure, no chip");
  const a = vs.boxAttentionOf(st([rec], { big_upload_error: "batch: the box answered 500" }), now)!;
  assert.equal(a.kind, "big");
  assert.equal(a.text, "Not on the box yet: screen.mp4");
  assert.match(a.detail, /retried every sync:\n  Recordings\/screen\.mp4 \(67/);
  assert.match(a.detail, /What git-lfs said:\nbatch: the box answered 500/);
  assert.doesNotMatch(a.detail, /too large|kept out of git/);
  assert.deepEqual(vs.boxLacks({ big_files: [rec], big_upload_error: null } as any), []);
});

test("a vault moved off this laptop is let go: no loop, no log written into it (which made the folder again), no alert", async () => {
  const S = await import("../../src/vaultSync.ts");
  const at = "C:/Users/carl/vc/vaults/moved", late = "C:/Users/carl/vc/vaults/moved-later";
  boxOf[at] = { box: BOX, vault: "moved" };
  boxOf[late] = { box: BOX, vault: "moved-later" };
  const there = new Set([late]);
  fake.setHandler("path_exists", ({ path: p }: any) => ![at, late].includes(p) || there.has(p));
  let broken = false;
  fake.setHandler("vault_box_sync", ({ vault }: any) => (vault === late && broken ? { ...okReport, ok: false, error: "this vault is not a git repository", error_kind: "git" } : vault === offline ? unreachable : okReport));
  const before = fake.calls.length;
  await S.ensureVaultSyncLoop(at);
  await S.ensureVaultSyncLoop(late);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!S.activeSyncVaults().includes(at), "gone at start: no loop");
  assert.ok(!S.trackedVaults().includes(at), "and never started at launch again");
  assert.ok(S.activeSyncVaults().includes(late));
  // Moved away while the app runs.
  there.clear();
  broken = true;
  S.stopVaultSyncLoop(late);
  there.add(late);
  await S.ensureVaultSyncLoop(late);
  there.clear();
  for (let i = 0; i < 40 && S.activeSyncVaults().includes(late); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(!S.activeSyncVaults().includes(late));
  assert.ok(!S.trackedVaults().includes(late));
  const wrote = fake.calls.slice(before).filter((c: any) => c.cmd === "append_sync_log" && JSON.stringify(c.args).includes("/vaults/moved"));
  assert.deepEqual(wrote, []);
});

test("a vault moved away takes its sync.json along: the cycle finds no box, and still nothing is logged into it", async () => {
  const v = "C:/Users/carl/vc/vaults/moved-config";
  boxOf[v] = { box: BOX, vault: "moved-config" };
  let there = true;
  fake.setHandler("path_exists", ({ path: p }: any) => p !== v || there);
  fake.setHandler("vault_box_sync", () => ((there = false), { ...okReport, ok: false, configured: false }));
  await vs.ensureVaultSyncLoop(v);
  await waitFor("the loop to end", () => !vs.activeSyncVaults().includes(v));
  await sleep(50);
  assert.ok(!vs.trackedVaults().includes(v));
  assert.ok(!fake.calls.some((c) => c.cmd === "append_sync_log" && c.args.vaultPath === v));
  fake.setHandler("path_exists", () => true);
});

const logLines = (vault: string) => fake.calls.filter((c) => c.cmd === "append_sync_log" && c.args.vaultPath === vault).map((c) => JSON.parse(c.args.line));

test("one outage is one line in sync-log.jsonl, though git's words carry a new duration every cycle", async () => {
  const v = makeTempVault("vc-sync-outage-");
  boxOf[v] = { box: BOX, vault: "outage" };
  let n = 0;
  let up = false;
  fake.setHandler("vault_box_sync", () => (up ? okReport : { ...unreachable, error: `git fetch box failed (exit 128):\nfatal: unable to access '${BOX}/': Failed to connect to thinkbox port 443 after ${2040 + ++n} ms: Couldn't connect to server` }));
  useStore.setState({ vaultPath: v });
  await vs.ensureVaultSyncLoop(v);
  await waitFor("the first cycle", () => n >= 1);
  await sleep(50);
  await vs.boxSyncNow(v);
  await vs.boxSyncNow(v);
  assert.ok(n >= 3);
  up = true;
  await vs.boxSyncNow(v);
  await sleep(50);
  assert.deepEqual(logLines(v).map((l) => l.level), ["error", "recovered"]);
});

test("a failing upload of a big file, and a failing push to origin, are each logged once with their recovery", async () => {
  const v = makeTempVault("vc-sync-biglog-");
  boxOf[v] = { box: BOX, vault: "biglog" };
  let report: any = { ...okReport, ok: false, big_files: [{ path: "a.mp4", size: 6e7 }], big_upload_error: "batch: the box answered 500", origin_warning: "git push origin main failed (exit 128)" };
  let n = 0;
  fake.setHandler("vault_box_sync", () => (n++, report));
  useStore.setState({ vaultPath: v });
  await vs.ensureVaultSyncLoop(v);
  await waitFor("the first cycle", () => n >= 1);
  await sleep(50);
  await vs.boxSyncNow(v);
  // A pull uploads nothing: it is no recovery.
  report = okReport;
  await vs.boxSyncNow(v, { pull: true });
  await sleep(50);
  assert.ok(!logLines(v).some((l) => l.level === "recovered"));
  report = { ...okReport, origin_push: "pushed main to origin" };
  await vs.boxSyncNow(v);
  await sleep(50);
  const got = logLines(v).map((l) => `${l.level}:${l.op}`).sort();
  assert.deepEqual(got, ["error:big-upload", "error:push-origin", "push-origin:box-sync", "recovered:big-upload"]);
});

test("a box config that could not be read for a moment: the box sync comes back by itself, and the log says so", async (t) => {
  const v = makeTempVault("vc-sync-back-");
  boxOf[v] = { box: BOX, vault: "back" };
  const was = vs.syncTiming.boxRecheckMs;
  t.after(() => (vs.syncTiming.boxRecheckMs = was));
  vs.syncTiming.boxRecheckMs = 50;
  let configured = false;
  let cycles = 0;
  // sync.json half-written: the cycle finds no box, and neither does the loop's restart.
  fake.setHandler("vault_box_sync", () => (cycles++, configured ? okReport : ((boxOf[v] = null), { ...okReport, ok: false, configured: false })));
  useStore.setState({ vaultPath: v });
  await vs.ensureVaultSyncLoop(v);
  await waitFor("the fall back to autosave", () => callsFor(v).includes("vault_commit_local"));
  configured = true;
  boxOf[v] = { box: BOX, vault: "back" };
  const before = cycles;
  await waitFor("the box cycle again", () => cycles > before);
  await sleep(50);
  assert.deepEqual(logLines(v).map((l) => `${l.level}:${l.op}`), ["error:box-config", "recovered:box-config"]);
});

test("a project whose box config vanishes is never autosaved by the vault's rules", async () => {
  const p = makeTempVault("vc-sync-project-");
  boxOf[p] = { box: BOX, vault: "site", project: true };
  let n = 0;
  fake.setHandler("vault_box_sync", () => (n++, (boxOf[p] = null), { ...okReport, ok: false, configured: false }));
  await vs.ensureProjectSyncLoop(p, `${p}-logs`);
  await waitFor("the cycle", () => n >= 1);
  await waitFor("the loop to stop", () => !vs.activeSyncVaults().includes(p));
  await sleep(100);
  assert.ok(!callsFor(p).includes("vault_commit_local"));
});
