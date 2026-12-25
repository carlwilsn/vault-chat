// Asking a vault for a chat it does not hold (ownerVault does, for every chat of another vault) must not read every
// older chat file again; and whatever then happens to those files, the answer is what a fresh read gives.
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const reads = vi.hoisted(() => ({ n: 0 }));
vi.mock("../commands/conversations", async (orig) => {
  const m = await orig<typeof import("../commands/conversations")>();
  return { ...m, readConversationObjects: (v: string) => (reads.n++, m.readConversationObjects(v)) };
});
import { legacySource } from "../convlog/importer";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const meta = (id: string, title = "T") => JSON.stringify({ id, title, createdAt: 1, lastActivityAt: 2 }) + "\n";
const said = (text: string) => JSON.stringify({ role: "user", content: text, ts: 3 }) + "\n";
/** Past the second in which a changed file proves nothing. */
const settle = () => new Promise((r) => setTimeout(r, 1100));

function rig() {
  const vault = mkdtempSync(join(tmpdir(), "vc-legacy-lookup-")); roots.push(vault);
  const notes = join(vault, ".vault-chat"), dir = join(notes, "conversations"), out = join(vault, "sessions");
  mkdirSync(dir, { recursive: true });
  const file = (n: string) => join(dir, `${n}.jsonl`);
  for (const id of ["one", "two"]) writeFileSync(file(id), meta(id) + said("hello"));
  const src = legacySource(vault);
  const strip = (r: any) => (r ? JSON.parse(JSON.stringify(r, (k, v) => (k === "timestamp" ? undefined : v))) : r);
  return { vault, notes, dir, file, src, get: (id: string) => strip(src.records(id, out)), fresh: (id: string) => strip(legacySource(vault).records(id, out)) };
}

describe("a chat this vault does not hold", () => {
  it("reads the older chats' files once, however often it is asked", async () => {
    const r = rig(); await settle();
    expect(r.get("project-elsewhere")).toBeNull();
    const n = reads.n;
    for (let i = 0; i < 20; i++) expect(r.get(`elsewhere-${i % 3}`)).toBeNull();
    expect(reads.n).toBe(n);
    expect(r.get("one")).toEqual(r.fresh("one"));
  });

  const steps: [string, (r: ReturnType<typeof rig>) => string][] = [
    ["a file arrives", (r) => (writeFileSync(r.file("new"), meta("new") + said("x")), "new")],
    ["a file is appended to, and now names the chat", (r) => (appendFileSync(r.file("one"), JSON.stringify({ id: "new", title: "N", createdAt: 1, lastActivityAt: 9 }) + "\n"), "new")],
    ["a file is truncated to an older head", (r) => { truncateSync(r.file("both"), Buffer.byteLength(meta("new"))); return "new"; }],
    ["a file is replaced by a rename, same size and times", (r) => {
      const t = r.file("tmp"), was = readFileSync(r.file("two"), "utf8"); writeFileSync(t, was.replace('"two"', '"new"')); utimesSync(t, 1, 1); renameSync(t, r.file("two")); return "new";
    }],
    ["a file is rewritten in place, same size and times", (r) => { writeFileSync(r.file("two"), readFileSync(r.file("two"), "utf8").replace('"two"', '"new"')); utimesSync(r.file("two"), 1, 1); return "new"; }],
    ["the files are rotated: one moved away, another in its place", (r) => { renameSync(r.file("one"), join(r.notes, "one.old")); writeFileSync(r.file("one"), meta("new") + said("y")); return "new"; }],
    ["the whole folder is replaced", (r) => { renameSync(r.dir, `${r.dir}.old`); mkdirSync(r.dir); writeFileSync(r.file("z"), meta("new")); return "new"; }],
    ["a tombstone is lifted", (r) => (writeFileSync(join(r.notes, "conversations-deleted.jsonl"), ""), "gone")],
  ];
  it.each(steps)("answers as a fresh read does after %s", async (what, change) => {
    const r = rig(); utimesSync(r.file("two"), 1, 1);
    if (what.includes("truncated")) writeFileSync(r.file("both"), meta("new") + JSON.stringify({ id: "both", title: "B", createdAt: 1, lastActivityAt: 9 }) + "\n");
    if (what.includes("tombstone")) {
      // A follower keeps the file its tombstone hides.
      mkdirSync(join(r.vault, ".git")); writeFileSync(join(r.vault, ".git", "vault-chat-sync-role"), "follower");
      writeFileSync(r.file("gone"), meta("gone") + said("z")); writeFileSync(join(r.notes, "conversations-deleted.jsonl"), JSON.stringify({ id: "gone" }) + "\n");
    }
    await settle();
    for (const id of ["new", "gone"]) expect(r.get(id)).toBeNull();
    const id = change(r);
    const now = r.get(id); // at once: before the change has settled
    expect(now).not.toBeNull();
    expect(now).toEqual(r.fresh(id));
    await settle();
    for (const x of ["one", "two", "new", "nobody"]) expect(r.get(x)).toEqual(r.fresh(x));
  });

  it("a chat whose file is removed is gone", async () => {
    const r = rig(); await settle();
    expect(r.get("one")).not.toBeNull();
    rmSync(r.file("one")); await new Promise((d) => setTimeout(d, 5100)); // (a held chat's list was always kept 5 s)
    expect(r.get("one")).toBeNull();
  }, 15_000);
});
