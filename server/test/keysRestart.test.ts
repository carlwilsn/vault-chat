// A chat's Claude Code process gets Carl's keys once, when it starts; sessions live long (they even survive box
// updates). So when the keys change, a session started before is closed as soon as nothing runs in it (its next turn
// resumes it with the keys as they are now), one with work running is told to use StartJob until then, and every
// thread is told the names once. Fake values only; names and times are all that is compared.
import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveKeys, loadKeyStore, keysChangedAt } from "../keys";
import { ClaudeCodeBackend } from "../engine/claude/backend";

function rig(changedAt: { v: number }) {
  const root = mkdtempSync(join(tmpdir(), "vc-keysrestart-"));
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  const logs: string[] = [];
  const b = new ClaudeCodeBackend({
    install: { cli: join(root, "claude"), source: "path", argv: [join(root, "claude")] } as never,
    paths: { root, configDir, binDir: join(root, "bin"), threadsFile: join(root, "threads.json"), sessionsDir: join(root, "sessions"), instrDir: join(root, "instr") },
    vault: root,
    feedSessionsDir: join(root, "feed"),
    env: () => ({}),
    keysChangedAt: () => changedAt.v,
    keyNames: () => ["LAMBDA_API_KEY", "NEW_LAMBDA"],
    log: (s: string) => logs.push(s),
  } as never);
  const x = b as any;
  const live = (id: string, o: { envAt: number; workers?: number; turnId?: string | null }) => {
    const session = { closed: false, close() { this.closed = true; } };
    const l = { id, session, translator: { workers: () => o.workers ?? 0, scheduledUntil: () => 0 }, turnId: o.turnId ?? null, lastUsed: Date.now(), pending: new Map(), revoke: null, refreshTools: null, memory: {}, envAt: o.envAt };
    x.live.set(id, l);
    x.threads[id] = { sessionId: "s", cwd: root, model: "haiku", instructions: "", file: join(root, `${id}.jsonl`), keysToldAt: 100 };
    return l;
  };
  return { b, x, live, logs };
}

describe("a key change reaches running chats", () => {
  it("the store's change time moves only when a key changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vc-keys-"));
    await saveKeys(dir, { "user.lambda_api_key": "fake-1" });
    const first = keysChangedAt();
    expect(first).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 5));
    expect(await saveKeys(dir, { "user.lambda_api_key": "fake-1" })).toBe(false);
    expect(keysChangedAt()).toBe(first);
    await saveKeys(dir, { "user.lambda_api_key": "fake-1", "user.new_lambda": "fake-2" });
    expect(keysChangedAt()).toBeGreaterThan(first);
    // A server started later knows it from the store file.
    const after = keysChangedAt();
    await loadKeyStore(dir);
    expect(keysChangedAt()).toBe(after);
  });

  it("an idle session started before the change is closed at the next sweep; busy ones are left running", () => {
    const at = { v: 40 };
    const { x, live } = rig(at);
    const idle = live("cc-idle", { envAt: 50 });
    const working = live("cc-work", { envAt: 50, workers: 2 });
    const inTurn = live("cc-turn", { envAt: 50, turnId: "t1" });
    const fresh = live("cc-fresh", { envAt: 250 });
    x.reapIdle();
    // Before the change (the last one at 40) every session's env is current: only the 10-minute idle rule applies.
    expect(x.live.size).toBe(4);
    at.v = 200;
    x.reapIdle();
    expect(idle.session.closed).toBe(true);
    expect(x.live.has("cc-idle")).toBe(false);
    expect(working.session.closed).toBe(false);
    expect(inTurn.session.closed).toBe(false);
    expect(fresh.session.closed).toBe(false);
    // Once its workers are done, it goes too.
    working.translator.workers = () => 0;
    x.reapIdle();
    expect(working.session.closed).toBe(true);
    // A handed-over session from a server that did not know (envAt 0) counts as old.
    const handed = live("cc-handed", { envAt: 0 });
    x.reapIdle();
    expect(handed.session.closed).toBe(true);
  });

  it("nothing is closed while the server hands its sessions over", () => {
    const { x, live } = rig({ v: 200 });
    const idle = live("cc-idle", { envAt: 50 });
    x.handingOver = true;
    x.reapIdle();
    expect(idle.session.closed).toBe(false);
  });

  it("a session still on the old keys is told once to use StartJob; a current one is told the names once", () => {
    const at = { v: 200 };
    const { x, live } = rig(at);
    const working = live("cc-work", { envAt: 50, workers: 1 });
    const n1 = x.keysNote("cc-work", working) as string;
    expect(n1).toContain("StartJob");
    expect(n1).toContain("$NEW_LAMBDA");
    expect(x.keysNote("cc-work", working)).toBe("");
    // Restarted (resumed) since: the names, once, and the thread remembers it was told.
    const fresh = live("cc-work", { envAt: 300 });
    const n2 = x.keysNote("cc-work", fresh) as string;
    expect(n2).toContain("your shell has them");
    expect(n2).not.toContain("StartJob");
    expect(x.threads["cc-work"].keysToldAt).toBe(200);
    expect(x.keysNote("cc-work", fresh)).toBe("");
    // A thread already told of this change hears nothing.
    const other = live("cc-other", { envAt: 300 });
    x.threads["cc-other"].keysToldAt = 200;
    expect(x.keysNote("cc-other", other)).toBe("");
  });

  it("a parked spare from before the change is never handed to a new chat", async () => {
    const at = { v: 100 };
    const { x } = rig(at);
    let dropped = false;
    x.spare = { cwd: "/v", session: { dropSpare: () => (dropped = true) }, ready: Promise.resolve(true), envAt: 50 };
    at.v = 200;
    expect(await x.takeSpare("/v")).toBe(null);
    expect(dropped).toBe(true);
  });
});
