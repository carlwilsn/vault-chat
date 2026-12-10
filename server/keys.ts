// The box's key store, read in-process: vault-chat's headless fallback
// (lib.rs:5942) — `secrets.age` is base64 of an age scrypt-passphrase file
// whose plaintext is a JSON {name: value} map; the passphrase is the content
// of the adjacent `fallback.key` (lib.rs:6002, 6025, 6101). Written only by
// saveKeys (POST /api/v1/keys: the connected laptop pushes its whole keychain
// — every key, each a name and a secret stored alike as user.<name>, plus Claude
// Code's sign-in). Anything that needs a key asks for it by name (keyValue).
// Values are never logged.
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, copyFileSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { Decrypter, Encrypter } from "age-encryption";
import { writeAtomic } from "./atomic";
import type { CommandFn } from "./commands/registry";
import { keyEnv, keyValueIn } from "../src/keyEnv";

/** The keychain name Claude Code's sign-in is stored under. */
export const CLAUDE_CODE_KEY = "service.claude-code";

let secrets: Map<string, string> = new Map();
let loadError: string | null = null;
/** When the store last changed (ms): the store file's own time, so a server started later knows it too. */
let changedAt = 0;

/** When the keys last changed (0: never seen). A Claude Code session whose process started before it has the old
 *  ones in its environment (claude/backend.ts restarts it once nothing runs in it). A time, never a value. */
export function keysChangedAt(): number {
  return changedAt;
}

/** Decrypt the store. Missing files yield an empty map plus a reason. */
export async function loadKeyStore(dir: string): Promise<{ count: number; error: string | null }> {
  secrets = new Map();
  loadError = null;
  let pass: string;
  let blob: string;
  try {
    pass = readFileSync(join(dir, "fallback.key"), "utf8").trim();
    blob = readFileSync(join(dir, "secrets.age"), "utf8").trim();
    changedAt = Math.max(changedAt, statSync(join(dir, "secrets.age")).mtimeMs);
  } catch (e) {
    loadError = `key store not readable in ${dir}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`;
    return { count: 0, error: loadError };
  }
  try {
    const d = new Decrypter();
    d.addPassphrase(pass);
    const text = await d.decrypt(Buffer.from(blob, "base64"), "text");
    const map = JSON.parse(text) as Record<string, unknown>;
    for (const [k, v] of Object.entries(map)) if (typeof v === "string") secrets.set(k, v);
  } catch (e) {
    loadError = `key store in ${dir} could not be decrypted (${(e as Error).message})`;
    return { count: 0, error: loadError };
  }
  return { count: secrets.size, error: null };
}

/** A key's name as the laptop's keychain spells it: api.<provider>,
 * service.<name> or user.<name>. */
export function validKeyName(n: string): boolean {
  return /^(api|service|user)\.[A-Za-z0-9_-]{1,64}$/.test(n);
}

/** Make the store exactly `keys` (the laptop's keychain is the source: a key
 * it no longer has is removed here). Same format; created if there is none;
 * an existing store that does not decrypt is never overwritten. Returns
 * whether anything changed. */
export async function saveKeys(dir: string, keys: Record<string, string>): Promise<boolean> {
  const ageFile = join(dir, "secrets.age");
  const passFile = join(dir, "fallback.key");
  if (existsSync(ageFile)) {
    const r = await loadKeyStore(dir);
    if (r.error) throw new Error(r.error);
  } else {
    mkdirSync(dir, { recursive: true });
    if (!existsSync(passFile) || !readFileSync(passFile, "utf8").trim()) {
      writeFileSync(passFile, randomBytes(32).toString("base64url"));
      try {
        chmodSync(passFile, 0o600);
      } catch {
        /* windows */
      }
    }
    secrets = new Map();
  }
  const next = new Map(Object.entries(keys).sort(([a], [b]) => a.localeCompare(b)));
  if (next.size === secrets.size && [...next].every(([k, v]) => secrets.get(k) === v)) return false;
  // The store as it was, kept beside it (still encrypted) before it is replaced:
  // a push that drops or renames a key can always be undone by hand.
  if (existsSync(ageFile)) {
    copyFileSync(ageFile, join(dir, "secrets.age.prev"));
    try {
      chmodSync(join(dir, "secrets.age.prev"), 0o600);
    } catch {
      /* windows */
    }
  }
  const e = new Encrypter();
  e.setPassphrase(readFileSync(passFile, "utf8").trim());
  const ct = await e.encrypt(JSON.stringify(Object.fromEntries(next)));
  writeAtomic(ageFile, Buffer.from(ct).toString("base64"));
  try {
    chmodSync(ageFile, 0o600);
  } catch {
    /* windows */
  }
  secrets = next;
  loadError = null;
  changedAt = Math.max(Date.now(), statSync(ageFile).mtimeMs);
  return true;
}

/** The names in the store (never the values). */
export function keyNames(): string[] {
  return [...secrets.keys()].filter((k) => !!secrets.get(k)).sort();
}

/** Every key as the agent's environment (src/keyEnv.ts names), read now — a
 * key synced since is in the next command. Values go only into child
 * processes' environments, never into a prompt or a log. */
export function agentKeyEnv(): Record<string, string> {
  return keyEnv(secrets);
}

/** The variable names agentKeyEnv() sets (for the agent's instructions). */
export function agentKeyEnvNames(): string[] {
  return Object.keys(agentKeyEnv()).sort();
}

/** A stored entry is there (by its store name: the sign-in, service.claude-code). */
export function hasKey(name: string): boolean {
  return !!secrets.get(name);
}

/** Key `name`'s value, by name (ELEVENLABS_API_KEY, lambda_api_key: any spelling
 *  that sets the same variable), or null. How everything on the box asks for a key. */
export function keyValue(name: string): string | null {
  return keyValueIn(secrets, name);
}

/** Claude Code's sign-in token (`claude setup-token`), or null. */
export function claudeCodeToken(): string | null {
  return secrets.get(CLAUDE_CODE_KEY)?.trim() || null;
}

export function keyStoreError(): string | null {
  return loadError;
}

export const keychainCommands: Record<string, CommandFn> = {
  // lib.rs:5883 keychain_get — on the box the fallback file IS the store.
  keychain_get: ({ key }) => secrets.get(String(key)) ?? null,
  // lib.rs:5903 / 5927 — the server never writes keys (no new credentials;
  // keys are managed on the box with the desktop app or by hand).
  keychain_set: ({ key }) => {
    throw `keychain is read-only on the server (refused to set ${key})`;
  },
  keychain_delete: ({ key }) => {
    throw `keychain is read-only on the server (refused to delete ${key})`;
  },
};
