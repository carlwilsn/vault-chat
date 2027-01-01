// The environment Claude Code runs in. Its Bash tool, Delegate workers and
// subagents all inherit it, so this is where Carl's saved keys (src/keyEnv.ts
// names: ELEVENLABS_API_KEY, TAVILY_API_KEY, ...) reach the agent's shell.
// Values go only into the child's environment, never a log or an event.

import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "../../atomic";

/** A hundred years: Claude Code 2.1.358 then keeps a transcript of any age (its docs give 0 another meaning than "forever"). */
export const KEEP_DAYS = 36_500;

/**
 * Claude Code deletes a session's transcript 30 days after its last use unless its settings.json says otherwise, and a
 * chat whose transcript is gone cannot be resumed (12-26: 154 of 218 chats). Every Claude Code on this config dir reads
 * this file, so it is where the chats are kept from. Its other settings stay as they are.
 */
export function keepChats(configDir: string): void {
  const file = join(configDir, "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8"));
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("not an object");
    } catch {
      // Claude Code cannot read it either: set aside, never lost.
      renameSync(file, `${file}.unreadable`);
      settings = {};
    }
  }
  if (Number(settings.cleanupPeriodDays) >= KEEP_DAYS) return;
  mkdirSync(configDir, { recursive: true });
  writeAtomic(file, `${JSON.stringify({ ...settings, cleanupPeriodDays: KEEP_DAYS }, null, 2)}\n`);
}

export interface CliEnvInput {
  /** process.env of the server (deployment overrides). */
  processEnv: NodeJS.ProcessEnv;
  configDir: string;
  /** Claude Code's own sign-in token, or null. */
  token: string | null;
  /** The folder of Carl's normal claude.ai sign-in (auth.ts claudeLogin), used instead of the token; null: none. */
  login?: string | null;
  /** agentKeyEnv(): every saved key under its documented variable name. */
  keys: Record<string, string>;
}

export function claudeCliEnv(i: CliEnvInput): NodeJS.ProcessEnv {
  const keys = { ...i.keys };
  // A saved Anthropic API key would make Claude Code bill that key instead of
  // Carl's subscription sign-in (the API key takes precedence), so with a
  // sign-in present it stays out of the CLI's env (StartJob jobs still get it).
  if (i.token || i.login) delete keys.ANTHROPIC_API_KEY;
  // The box's test-browser launcher (server/testBrowsers.ts): `chromium` in its shells, and the browser of every
  // vault-chat checkout's own tools there.
  const browser = i.processEnv.VC_HEADLESS_BROWSER;
  const launcher = browser && /\/bin\/test-browser\/chromium$/.test(browser) ? browser : null;
  const path = i.processEnv.PATH ?? "/run/current-system/sw/bin";
  return {
    // Re-read at every session start: a key saved since reaches the next session.
    ...keys,
    PATH: launcher ? `${dirname(launcher)}:${path}` : path,
    ...(launcher ? { VC_HEADLESS_BROWSER: launcher, CHROMIUM: launcher, PREVIEW_BROWSER: launcher } : {}),
    HOME: i.configDir,
    // Claude Code's config and credentials. vault-chat keeps its own, so a
    // session never sees Carl's plugins, skills or agents; VC_CLAUDE_CONFIG_DIR
    // points it at an existing Claude Code login instead.
    CLAUDE_CONFIG_DIR: i.processEnv.VC_CLAUDE_CONFIG_DIR || i.configDir,
    // Carl's Claude subscription: for the CLI only (not in agentKeyEnv).
    // His normal sign-in goes first (the token would override it); its claude.ai connectors (his mail, Drive) stay off.
    ...(i.login
      ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: i.login, ENABLE_CLAUDEAI_MCP_SERVERS: "false" }
      : i.token
        ? { CLAUDE_CODE_OAUTH_TOKEN: i.token }
        : {}),
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    // Its own ripgrep is itself, started again: on NixOS it runs under the loader (cliInstall.ts), which then finds no such
    // program, and Glob and Grep said "No files found" of every folder (12-31). The box's rg answers.
    ...(path.split(":").some((d) => d && existsSync(join(d, "rg"))) ? { USE_BUILTIN_RIPGREP: "0" } : {}),
    // An MCP call that says nothing for minutes (RecordUI) is not idle.
    CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
    // A deployment pointing the CLI at another endpoint names it and its key together.
    ...(i.processEnv.ANTHROPIC_BASE_URL ? { ANTHROPIC_BASE_URL: i.processEnv.ANTHROPIC_BASE_URL } : {}),
    ...(i.processEnv.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: i.processEnv.ANTHROPIC_API_KEY } : {}),
    // How often the runtime retries a failed request itself before the turn fails (and the engine's own retry,
    // engine.ts retryLater, takes over): a deployment's (or a test's) setting, the runtime's default otherwise.
    ...(i.processEnv.CLAUDE_CODE_MAX_RETRIES ? { CLAUDE_CODE_MAX_RETRIES: i.processEnv.CLAUDE_CODE_MAX_RETRIES } : {}),
  };
}
