// Files on this laptop beyond the vault, for the file tree's laptop actions (./index.tsx laptopList, laptopRead,
// laptopWrite, copyToLaptop, and upload's sources): Carl's user profile (his OneDrive, Documents, Downloads …), through
// the shell's existing file commands (list_dir, file_sizes, read_binary_file, path_exists, write_text_file,
// copy_into_vault), so nothing here needs a new installer. The guard is here, in one place:
// - only inside the user profile (no other drive, no system folder); "~/x" and a relative path are in the profile;
// - never a dot folder or file (.ssh, .aws, .claude, .env …), AppData (browser profiles, saved credentials, app
//   tokens), the registry hive (NTUSER.*) or a key file (id_rsa, *.pem, *.key, *.pfx, *.kdbx …): secrets never enter
//   state, logs or replies. A listing leaves them out and says how many it left out;
// - nothing existing is overwritten: laptopWrite makes new files only, copyToLaptop names a clash "name (1)".
// The guard is lexical: a junction inside the profile that points elsewhere is not followed up by it.
import { invoke } from "@tauri-apps/api/core";

/** A path the agent gave, "/"-separated, "." and ".." resolved, against the profile (`home`). */
export function laptopPath(raw: unknown, home: string): string {
  const h = fwd(home);
  let p = fwd(String(raw ?? "").trim());
  if (!p || p === "~") return h;
  if (p.startsWith("~/")) p = `${h}/${p.slice(2)}`;
  else if (!/^[A-Za-z]:(\/|$)/.test(p) && !p.startsWith("/")) p = `${h}/${p}`;
  const m = /^(\/\/[^/]+|[A-Za-z]:|)(\/.*)?$/.exec(p);
  const root = m?.[1] ?? "";
  const out: string[] = [];
  for (const s of (m?.[2] ?? "").split("/")) {
    if (!s || s === ".") continue;
    if (s === "..") {
      if (!out.length) throw new Error(`${raw} goes above the top of the drive`);
      out.pop();
    } else out.push(s);
  }
  return `${root}/${out.join("/")}`.replace(/\/$/, "") || "/";
}
const fwd = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");

/** Why a path inside the profile is never reached (a secret could be there), or null. `rel`: from the profile. */
export function withheld(rel: string): string | null {
  const parts = rel.split("/").filter(Boolean);
  if (parts.some((s) => s.startsWith("."))) return "a dot folder or file (settings and keys live there)";
  if (parts[0]?.toLowerCase() === "appdata") return "AppData (app data, browser profiles, saved credentials)";
  const name = parts[parts.length - 1] ?? "";
  if (/^ntuser\./i.test(name)) return "the registry hive";
  if (KEY_FILE.test(name)) return "a key or credential file";
  return null;
}
const KEY_FILE = /^(id_(rsa|dsa|ecdsa|ed25519)(_sk)?(\.pub)?|credentials(\.\w+)?|.*\.(pem|key|pfx|p12|ppk|kdbx|keychain|jks|gpg|asc|ovpn))$/i;

/** The path relative to the profile, or null when it is outside it (Windows paths compare without case). */
export function inProfile(p: string, home: string): string | null {
  const h = fwd(home);
  const win = /^[A-Za-z]:/.test(h);
  const a = win ? p.toLowerCase() : p;
  const b = win ? h.toLowerCase() : h;
  if (a === b) return "";
  return a.startsWith(b + "/") ? p.slice(h.length + 1) : null;
}

/** A laptop path the agent may reach: absolute, inside the profile, no secret store. Throws saying why not. */
export function guardLaptop(raw: unknown, home: string): string {
  const p = laptopPath(raw, home);
  const rel = inProfile(p, home);
  if (rel === null) throw new Error(`${p} is outside Carl's user profile (${fwd(home)}): only files in it are reached`);
  const why = withheld(rel);
  if (why) throw new Error(`${p} is not reached: ${why}`);
  return p;
}

let homeCache: string | null = null;
/** The user profile (C:/Users/<him>), from the shell. */
export async function laptopHome(): Promise<string> {
  if (homeCache) return homeCache;
  const { homeDir } = await import("@tauri-apps/api/path");
  homeCache = fwd(await homeDir());
  return homeCache;
}

type Entry = { path: string; name: string; is_dir: boolean };
export const LIST_MAX = 150;
/** Text shown per laptopRead (the answer to the box is cut at 12k characters, state read back included). */
export const TEXT_CHUNK = 8_000;
/** A binary file's bytes come back (base64) only up to this; bigger ones go into the vault (upload) to be read there. */
export const BINARY_MAX = 6_000;
/** Bigger files are not read here at all. */
export const READ_MAX = 8 * 1024 * 1024;

const sizeOf = async (dir: string, names: string[]): Promise<(number | null)[] | null> => {
  try {
    return await invoke<(number | null)[]>("file_sizes", { root: dir, paths: names });
  } catch {
    return null;
  }
};
const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Nothing at the path is said as that, never as a wrong kind of thing. */
async function mustExist(p: string): Promise<void> {
  if (!(await invoke<boolean>("path_exists", { path: p }).catch(() => true))) throw new Error(`there is nothing at ${p} on this laptop`);
}

/** A laptop folder's entries (dirs first, as list_dir sorts), file sizes, and what was left out. */
export async function listLaptop(raw: unknown) {
  const home = await laptopHome();
  const dir = guardLaptop(raw ?? "", home);
  await mustExist(dir);
  const all = await invoke<Entry[]>("list_dir", { path: dir });
  const kept = all.filter((e) => !withheld(inProfile(fwd(e.path), home) ?? ""));
  const shown = kept.slice(0, LIST_MAX);
  const sizes = await sizeOf(dir, shown.filter((e) => !e.is_dir).map((e) => e.name));
  let i = 0;
  const entries = shown.map((e) => (e.is_dir ? { name: e.name, dir: true } : { name: e.name, size: sizes?.[i++] ?? null }));
  const left = all.length - kept.length;
  return {
    path: dir,
    entries,
    ...(kept.length > shown.length ? { more: kept.length - shown.length } : {}),
    ...(left ? { withheld: `${left} entr${left === 1 ? "y" : "ies"} not listed (AppData, key or credential files); dot files are never listed` } : {}),
  };
}

/** A laptop file: text from `offset` (TEXT_CHUNK characters), or a small binary file as base64. */
export async function readLaptop(raw: unknown, offset = 0) {
  const home = await laptopHome();
  const p = guardLaptop(raw, home);
  await mustExist(p);
  const size = (await sizeOf(parentOf(p), [nameOf(p)]))?.[0];
  if (size === null) throw new Error(`${p} is not a file (a folder: laptopList it)`);
  if (size !== undefined && size > READ_MAX) throw new Error(`${p} is ${size} bytes, too big to read here: upload it into the vault and read it on the box`);
  const bytes = new Uint8Array(await invoke<number[]>("read_binary_file", { path: p }));
  let text: string | null = null;
  try {
    if (!bytes.subarray(0, 8192).includes(0)) text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    text = null;
  }
  if (text !== null) {
    const from = Math.max(0, Math.min(Math.trunc(offset) || 0, text.length));
    const end = Math.min(text.length, from + TEXT_CHUNK);
    return { path: p, size: bytes.length, text: text.slice(from, end), from, end, chars: text.length, ...(end < text.length ? { more: `laptopRead {path, offset: ${end}} for the rest` } : {}) };
  }
  if (bytes.length <= BINARY_MAX) {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return { path: p, size: bytes.length, base64: btoa(s) };
  }
  return { path: p, size: bytes.length, binary: true, note: "a binary file too big to show here: upload it into the vault (app/filetree upload {sources: [path], into}) and read it on the box (a PDF with PdfRead)" };
}

/** A new text file on the laptop (its folders made); an existing file is never overwritten. */
export async function writeLaptop(raw: unknown, text: string) {
  const home = await laptopHome();
  const p = guardLaptop(raw, home);
  if (await invoke<boolean>("path_exists", { path: p })) throw new Error(`${p} already exists: laptopWrite makes new files only, nothing was changed`);
  await invoke("write_text_file", { path: p, contents: text });
  return { path: p, bytes: new TextEncoder().encode(text).length };
}

/** Copy vault files or folders (absolute paths) into a laptop folder (made if missing): a name already there gets
 *  " (1)" (copy_into_vault's rule), so nothing is overwritten. Returns where each landed. */
export async function copyToLaptop(sources: string[], to: unknown) {
  const home = await laptopHome();
  const dst = guardLaptop(to, home);
  const there = (await sizeOf(parentOf(dst), [nameOf(dst)]))?.[0];
  if (typeof there === "number") throw new Error(`${dst} is a file, not a folder`);
  const copies: { from: string; to: string }[] = [];
  for (const src of sources) copies.push({ from: src, to: fwd(await invoke<string>("copy_into_vault", { dstDir: dst, src })) });
  return { to: dst, copies };
}

/** True when a folder's desktop.ini (UTF-8/ANSI or UTF-16, as Windows writes either) names OneDrive: Explorer gives
 *  OneDrive's own folders that icon, and a synced shared library's organisation folder ("Northwestern University",
 *  beside "OneDrive - Northwestern University") carries no other mark the shell can read. */
export function oneDriveIni(bytes: Uint8Array): boolean {
  const s = new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8").decode(bytes).replace(/\0/g, "");
  return /^\s*IconResource\s*=.*\bOneDrive(\.exe|\b)/im.test(s);
}

/** The profile and its OneDrive folders (state; listed at most once a minute): the top-level folders named OneDrive
 *  ("OneDrive", "OneDrive - <Org>") and those whose desktop.ini names OneDrive (synced SharePoint libraries' "<Org>"). */
let rootsCache: { at: number; v: unknown } | null = null;
export async function laptopRoots(now = Date.now()): Promise<unknown> {
  if (rootsCache && now - rootsCache.at < 60_000) return rootsCache.v;
  try {
    const home = await laptopHome();
    const dirs = (await invoke<Entry[]>("list_dir", { path: home })).filter((e) => e.is_dir && !withheld(e.name));
    const marked = await Promise.all(
      dirs.map(async (e) => {
        if (/^onedrive\b/i.test(e.name)) return true;
        try {
          return oneDriveIni(new Uint8Array(await invoke<number[]>("read_binary_file", { path: `${fwd(e.path)}/desktop.ini` })));
        } catch {
          return false;
        }
      }),
    );
    const v = { home, oneDrive: dirs.filter((_, i) => marked[i]).map((e) => fwd(e.path)) };
    rootsCache = { at: now, v };
    return v;
  } catch {
    return null;
  }
}

/** Tests: forget the profile. */
export function _resetLaptop(): void {
  homeCache = null;
  rootsCache = null;
}
