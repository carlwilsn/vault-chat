// Carl's normal claude.ai sign-in (engine/claude/auth.ts claudeLogin): Claude Code's own Claude in Chrome needs one.
// Used when it is there; when it is missing or stops working, chats run on the setup token as before.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { claudeCliEnv } from "../engine/claude/cliEnv";
import { cleanup, makeKeyStore, makeVault, startServer, tmp, waitFor, type Running } from "./helpers";
import { fakeAnthropic } from "./claudeFakeApi";

const homes: string[] = [];
afterAll(() => {
  for (const h of homes.splice(0)) cleanup(h);
});
const home = () => {
  const h = tmp("vclogin-");
  homes.push(h);
  return h;
};
/** A made-up sign-in, with nothing to refresh it. */
const FAKE = JSON.stringify({ claudeAiOauth: { accessToken: "made-up-login", refreshToken: null, expiresAt: 4e12, scopes: ["user:inference", "user:profile"], subscriptionType: "max" } });
const signIn = (dir: string, at = Date.now() / 1000) => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, ".credentials.json");
  writeFileSync(file, FAKE);
  utimesSync(file, at, at);
};
/** The module keeps which sign-in stopped working: each test gets its own. */
let auth: typeof import("../engine/claude/auth");
beforeEach(async () => {
  vi.resetModules();
  auth = await import("../engine/claude/auth");
});

describe("Carl's normal claude.ai sign-in", () => {
  const env = (login: string | null) => claudeCliEnv({ processEnv: { PATH: "/bin" }, configDir: "/tmp/cfg", token: "made-up-token", login, keys: { ANTHROPIC_API_KEY: "made-up-key" } });

  it("replaces the token for the CLI, bills no API key and brings none of his claude.ai connectors", () => {
    const on = env("/tmp/login");
    expect(on).toMatchObject({ CLAUDE_SECURESTORAGE_CONFIG_DIR: "/tmp/login", CLAUDE_CONFIG_DIR: "/tmp/cfg", ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
    expect(on.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(on.ANTHROPIC_API_KEY).toBeUndefined();
    const off = env(null);
    expect(off.CLAUDE_CODE_OAUTH_TOKEN).toBe("made-up-token");
    expect(off.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
  });

  it("is taken up when he signs in, left when it stops working, and taken up again when he signs in again", () => {
    const dir = join(home(), "login");
    expect(auth.claudeLogin(dir)).toBeNull();
    expect(auth.loginChangedAt()).toBe(0);
    signIn(dir, 1000);
    // Seen by the staleness check alone: open sessions restart onto it.
    expect(auth.loginChangedAt()).toBeGreaterThan(0);
    expect(auth.claudeLogin(dir)).toBe(dir);
    // A turn that failed for another reason says nothing about it.
    for (const s of ["500 internal server error", "fetch failed", null]) expect(auth.loginLost(s, true), String(s)).toBe(false);
    // Nor does the token being refused, in a session that runs on the token.
    expect(auth.loginLost("401 OAuth access token is invalid", false)).toBe(false);
    expect(auth.claudeLogin(dir)).toBe(dir);
    expect(auth.loginLost("Failed to authenticate: OAuth session expired and could not be refreshed")).toBe(true);
    expect(auth.claudeLogin(dir)).toBeNull();
    signIn(dir, 2000);
    expect(auth.claudeLogin(dir)).toBe(dir);
    // Claude Code refreshing it (a new file time) is no change: no session restarts for that.
    const at = auth.loginChangedAt();
    signIn(dir, 3000);
    expect(auth.loginChangedAt()).toBe(at);
    rmSync(dir, { recursive: true });
    expect(auth.claudeLogin(dir)).toBeNull();
  });

  it("refused: the same turn goes on by itself, on the token", async () => {
    const h = home();
    const vault = makeVault(join(h, "vault"));
    const secrets = await makeKeyStore(join(h, "secrets"), { "service.claude-code": "made-up-token" });
    signIn(join(h, "state", "claude", "login"));
    const api = await fakeAnthropic();
    api.reply = "Here on the token.";
    // In front of the stand-in: which sign-in each model call came with; the claude.ai one is refused.
    const used: string[] = [];
    const door = createServer((q, r) => {
      const parts: Buffer[] = [];
      q.on("data", (d) => parts.push(d));
      q.on("end", async () => {
        const bearer = String(q.headers.authorization ?? "");
        if (q.url!.startsWith("/v1/messages")) used.push(bearer);
        if (bearer === "Bearer made-up-login") {
          r.writeHead(401, { "content-type": "application/json" });
          return r.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "OAuth access token is invalid" } }));
        }
        const a = await fetch(api.url + q.url, { method: q.method, headers: { "content-type": "application/json" }, ...(parts.length ? { body: Buffer.concat(parts) } : {}) });
        r.writeHead(a.status, { "content-type": a.headers.get("content-type") ?? "application/json" });
        r.end(Buffer.from(await a.arrayBuffer()));
      });
    });
    await new Promise<void>((r) => door.listen(0, "127.0.0.1", r));
    let srv: Running | undefined;
    try {
      srv = await startServer({ home: h, vault, secrets, anthropic: `http://127.0.0.1:${(door.address() as AddressInfo).port}`, extra: { ANTHROPIC_API_KEY: "" } });
      const picture = async () => (await (await fetch(srv!.base + "/api/v2/conversations/main/checkpoint")).json()).picture;
      await fetch(srv.base + "/api/v2/intent", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "send", convId: "main", clientId: "c-1", text: "One." }) });
      // One message from him, and an answer.
      const items = await waitFor(async () => {
        const s = JSON.stringify((await picture()).items);
        return s.includes("Here on the token.") && s;
      }, 60_000);
      expect(items).not.toContain("would not take");
      expect(used).toContain("Bearer made-up-login");
      expect(used.at(-1)).toBe("Bearer made-up-token");
      const claude = await waitFor(async () => {
        const c = (await (await fetch(srv!.base + "/api/v1/health")).json()).engine.claude;
        return c.tokenOk !== undefined && c;
      });
      expect(claude).toMatchObject({ signedIn: true, tokenOk: true });
    } catch (e) {
      console.log(srv?.logs().slice(-3000), used);
      throw e;
    } finally {
      await srv?.stop();
      door.close();
      await api.close();
    }
  }, 180_000);
});
