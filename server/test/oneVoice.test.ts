// One voice per reply. A voice call on a chat Carl had not written in yet (a new chat he calls into before his first
// line) never reached the chat: its voiceCall field was dropped while the chat had no record, so the lesson page
// following the chat read every reply aloud too, over the call (bench V1, 2026-12-02: two voices at once).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmp, cleanup } from "./helpers";

const root = tmp("onevoice-");
const vault = join(root, "vault");
mkdirSync(join(vault, ".vault-chat", "conversations"), { recursive: true });
process.env.VC_VAULT = vault;
process.env.VC_STATE_DIR = join(root, "state");
process.env.VC_LOCALSTORAGE = join(root, "ls.json");
process.env.VC_PUSH_SUBS = join(root, "subs.json");
process.env.VC_TOKEN_FILE = join(root, "token");
process.env.VC_SECRETS_DIR = join(root, "secrets");

/** A backend that runs nothing. */
class Backend extends EventEmitter {
  readonly name = "claude";
  blocked: string | null = null;
  turns: unknown[] = [];
  private n = 0;
  setHandlers() {}
  async ready() {
    return true;
  }
  cannotRun() {
    return this.blocked;
  }
  health() {
    return {};
  }
  async startThread() {
    this.n += 1;
    return { threadId: `cc-${this.n}` };
  }
  async resumeThread() {}
  async startTurn(threadId: string, o: unknown) {
    this.turns.push({ threadId, o });
    return { turnId: `t-${this.turns.length}` };
  }
  async steer() {}
  async interrupt() {}
  usageCalls() {
    return [];
  }
  childUsageCalls() {
    return [];
  }
  async followUp() {}
}

let engine: any;
let backend: Backend;
let pictureOf: (v: string, id: string) => any;

beforeAll(async () => {
  await import("../shims/globals");
  const { registerAll } = await import("../commands/registry");
  const { conversationCommands } = await import("../commands/conversations");
  const { fsCommands } = await import("../commands/fs");
  registerAll(fsCommands);
  registerAll(conversationCommands);
  const store = (await import("../../src/store")).useStore;
  store.setState({ vaultPath: vault, conversationsLoaded: true });
  pictureOf = (await import("../engine/convs")).pictureOf;
  const { configureContext } = await import("../context");
  configureContext({ vault, agentModel: "sonnet" });
  const { Engine } = await import("../engine/engine");
  backend = new Backend();
  engine = new Engine({
    vault,
    backend: backend as any,
    ledger: { settle: async () => ({ calls: 0, usd: 0, missing: 0, byId: {} }), has: () => false } as any,
    jobEnv: { logDir: join(root, "jobs"), wrap: null, env: {} } as any,
    model: () => "sonnet",
    webSearchModel: "x",
    apiKey: () => null,
    notify: async () => "sent",
    broadcast: () => {},
    log: () => {},
  });
  engine.start();
});

afterAll(() => {
  engine?.stop();
  cleanup(root);
});

const until = async (fn: () => Promise<boolean> | boolean, ms = 10_000) => {
  const t0 = Date.now();
  while (!(await fn())) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

const call = (id: string) => pictureOf(vault, id)?.meta?.voiceCall ?? null;

describe("a call on a chat not made yet", () => {
  it("the chat says a call speaks it from its first record, and no longer once the call ends", async () => {
    const id = "newchat-onevoice-1";
    engine.voiceNote(id, { voiceCall: true });
    expect(pictureOf(vault, id)).toBe(null);
    await engine.message({ convId: id, text: "Teach me Adam versus AdamW." });
    await until(() => call(id) === true);
    engine.voiceNote(id, { voiceCall: null, voiceCue: null });
    await until(() => call(id) === null);
  });

  it("a call that ended before the chat was made leaves nothing on it", async () => {
    const id = "newchat-onevoice-2";
    engine.voiceNote(id, { voiceCall: true });
    engine.voiceNote(id, { voiceCall: null, voiceCue: null });
    await engine.message({ convId: id, text: "hello" });
    await until(() => !!pictureOf(vault, id));
    expect(call(id)).toBe(null);
  });
});
