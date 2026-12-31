// Scenario-scripted host commands: vault sync (the box loop and local autosave;
// the git-remote commands stay for the before side),
// the key store (fake values only), the shell (scripted outputs) and the
// Tauri plugins (updater, dialog, opener, window, app).
import { report } from "../overlay";
import { resolveProposal, type EditDoc } from "../../../server/engine/proposeEdit";
import type { EditProposal } from "../../../src/complete";
import * as fs from "../shims/memfs";
import { gitDirty } from "./memgit";
import { MemoryBox } from "../../../src/convlog/memoryBox";
import { emptySettings, isSettingKey } from "../../../src/settingsRecords";
import { canonicalKeyName } from "../../../src/keyEnv";
import { answerComplete } from "../llm";
import { parseLiveNeeds } from "../../../src/liveBridge";
import { foldPluginState, logSignal, stateQuery, stateSignal, type PluginState } from "../../../src/pluginRecords";
import { budgetSignal, desiredSignal, Supervisor } from "../../../src/pluginSupervisor";
import { BUILT_IN, changeSignal, landing } from "../../../src/pluginDrafts";
import { autoUndoText, changeLineId, plainWhat, plainWhy } from "../../../src/changeFlow";
import { previewShell, setPreviewWindows, windowCommands } from "./windows";
import { coreBoxGet, coreChange, coreCommands, coreSignals, setCoreConfig, type CoreConfig } from "./core";
import { fsCommands } from "../../../server/commands/fs";
import { converseAfter, converseIntent } from "../../../src/pluginConverse";
import { catalogAppPlugins, catalogPlugin, catalogReads, catalogServices } from "../../../src/pluginCatalog";

/** [roleplay] A REAL box behind the preview: a scenario whose box is http://realbox.localhost sends every box request
 *  to the dev server's /__realbox proxy (VC_REALBOX, e.g. an ssh tunnel to a throwaway test instance), so the real
 *  desktop frontend runs against a real server: its chat, its voice call, its waiting line. */
export const REALBOX_HOST = "realbox.localhost";
async function realBox(url: string, method: string, body?: string): Promise<{ status: number; body: string } | null> {
  const u = new URL(url);
  if (u.hostname !== REALBOX_HOST) return null;
  const r = await fetch(`${import.meta.env.BASE_URL}__realbox${u.pathname}${u.search}`, { method, headers: { "Content-Type": "application/json" }, body: method === "GET" ? undefined : body });
  return { status: r.status, body: await r.text() };
}

/** The box's side threads (server/engine/pi/side.ts): Ctrl+K and the one-shots, answered by the scenario's scripts. */
type PreviewSide = { proposals?: EditProposal[]; sys: string; text: string; v: number; done: boolean; error: string | null; wait: Promise<void> };
const sides = new Map<string, PreviewSide>();

/** The fake box's plugin records (server/pluginState.ts): one log of plugin.* signals, folded the box's way. */
const pluginLog: { seq: number; type: "signal"; signal: Record<string, unknown> }[] = [];
const pluginStates = new Map<string, PluginState>();
const pluginWaiters = new Set<() => void>();
async function pluginCall(page: string, method: string, path: string, body: string): Promise<{ status: number; body: string }> {
  const out = (status: number, v: unknown) => ({ status, body: JSON.stringify(v) });
  const st = /^\/api\/v2\/plugin\/state(?:\?(.*))?$/.exec(path);
  if (st && method === "GET") {
    const { after, wait } = stateQuery(st[1] ?? "");
    const now = () => pluginStates.get(page) ?? { seq: 0, state: {} };
    const t0 = Date.now();
    while (after !== null && now().seq === after && Date.now() - t0 < wait) await new Promise<void>((r) => { pluginWaiters.add(r); setTimeout(r, wait); });
    return out(200, now());
  }
  const sig = st && method === "POST" ? stateSignal(page, body) : path === "/api/v2/plugin/log" && method === "POST" ? logSignal(page, body) : null;
  if (!sig) return out(403, { error: "this page was not allowed to do that" });
  if ("error" in sig) return out(sig.status, { error: sig.error });
  const rec = { seq: pluginLog.length + 1, type: "signal" as const, signal: sig as unknown as Record<string, unknown> };
  pluginLog.push(rec);
  foldPluginState(pluginStates, rec);
  for (const w of [...pluginWaiters]) { pluginWaiters.delete(w); w(); }
  return out(200, { ok: true, seq: rec.seq });
}

export type BoxReport = {
  configured: boolean;
  ok: boolean;
  message: string;
  committed: boolean;
  merged: boolean;
  merged_paths?: string[];
  conflict: { files: string[]; since: number } | null;
  error: string | null;
  error_kind: "unreachable" | "git" | null;
  changes_waiting: number;
  big_files: { path: string; size: number }[];
  big_upload_error?: string | null;
  github_warning: string | null;
  github_pushed_at: number | null;
};

export type SyncScript = {
  /** `.vault-chat/sync.json`'s box, or null for the plain git-remote loop.
   *  Settings → Box changes it (vault_box_connect / vault_box_disconnect). */
  box?: { box: string; vault: string; name?: string } | null;
  /** Settings → Box: what `box_discover` finds (machines answering now). */
  discover?: { name: string; url: string; version: string | null; online: boolean; hasKey: boolean }[];
  /** The fake boxes behind those URLs: health, key, vaults. Offline ones never answer. */
  boxes?: Record<string, FakeBox>;
  /** vault_box_sync replies, in order; the last one repeats. */
  reports?: Partial<BoxReport>[];
  remote?: string | null;
  ahead?: number;
  pull?: { ok: boolean; message: string; error: boolean };
  push?: { ok: boolean; message: string; error: boolean };
  role?: "writer" | "follower";
  /** `tailscale status --json` on the laptop (asked only after a box request
   *  failed). Default: connected. "Open Tailscale" connects it, and the box
   *  answers from the next cycle on. */
  tailscale?: { installed: boolean; connected: boolean; state: string; canOpen: boolean };
  /** Box-mode chat (src/boxChat.ts): the conversations the box serves and a
   *  script of what happens next, one step per boxNext() (a scenario step). */
  boxChat?: BoxChatScript;
};

/** A fake box. `keys` is what the laptop pushed to it (fake values; the
 *  health route shows only the names, like the real box). */
export type FakeBox = { name: string; version: string; keys?: Record<string, string>; online?: boolean; vaults?: string[] };

export type BoxConv = { title: string; source?: string; status?: "running" | "idle"; meta?: Record<string, unknown>; messages: unknown[] };
/** A step of a box script. The box writes its conversation log
 *  (src/convlog/memoryBox.ts); the older step shapes below are what the scripts
 *  were written in, and `log` writes records directly. */
export type BoxStep = {
  /** Write records through the box's helpers (open/say/tool/deliver/endTurn …). */
  log?: (box: MemoryBox) => void;
  /** Poll events delivered for this step (status / runtime / message / chat). */
  events?: unknown[];
  /** Messages the box now has at the end of a conversation. */
  append?: Record<string, unknown[]>;
  meta?: Record<string, Record<string, unknown>>;
  status?: Record<string, "running" | "idle">;
  /** Files the box's agent changed (vault-relative → text): they reach the
   *  laptop's working copy on its next vault_box_sync, as a merge would. */
  merge?: Record<string, string | ((old: string | null) => string)>;
  /** The box process restarts: a new process on the same log (its pollers are cut off; nothing is lost). */
  restart?: boolean;
  /** /poll answers this many ms late from now on (the tailnet). */
  pollDelayMs?: number;
  /** The box is unreachable (true) or back (false): every request to it times out meanwhile. */
  down?: boolean;
};
export type BoxChatScript = {
  convs: Record<string, BoxConv>;
  steps?: BoxStep[];
  /** /api/v1/models (Settings' box model checks). */
  models?: unknown;
  /** Record what the laptop sends (/message, subagent steer/stop) on
   *  the box like the engine does: the turn appended, its poll events queued.
   *  The reply itself stays the script's (boxNext). */
  live?: boolean;
  /** Projects that work in a folder on the box (server/projectFolders.ts): slug → the folder. */
  projectFolders?: Record<string, string>;
  /** The box's vault-chat folder (server/master.ts, GET /api/v1/master; VC_MASTER, set at install). */
  master?: { master: string | null; vaults: { name: string; path: string }[]; projects: { name: string; path: string; branch: string | null; origin: string | null; syncing: boolean; ok: boolean | null; error: string | null }[] };
};
/** `vault`: the vault the laptop named (?vault=), as the real box scopes it. */
export type BoxPost = { path: string; body: any; vault?: string | null };

export type BashRule = { match: RegExp; stdout?: string; stderr?: string; code?: number; delayMs?: number };

export type HostConfig = {
  sync?: SyncScript;
  keys?: Record<string, string | null>;
  bash?: BashRule[];
  updater?: { version: string; notes?: string } | null;
  appVersion?: string;
  dialogOpen?: string | string[] | null;
  /** The hot core (./core.ts): bundles the box built; the fake loader runs the one the records keep. */
  core?: CoreConfig;
  /** Open windows on the laptop, for the window tile (./windows.ts). */
  windows?: boolean;
};

let cfg: HostConfig = {};
// The fake box's own disk beyond the vault (server/projectFolders.ts): a few folders under /home/carl,
// project folders the laptop reads and writes through the box's routes. A path → its text; null: a folder.
const BOX_HOME = "/home/carl";
const BOX_DISK_SEED: Record<string, string | null> = {
  "/home/carl": null,
  "/home/carl/github": null,
  "/home/carl/github/vault-chat": null,
  "/home/carl/github/vault-chat/AGENTS.md": "# vault-chat\n\nRun the gates (tsc ×4, test:harness, test:server, build:server) before you push.\n",
  "/home/carl/github/vault-chat/README.md": "# vault-chat\n\nA viewer + chat for a folder of notes, with its agent on the box.\n",
  "/home/carl/github/vault-chat/package.json": '{\n  "name": "vault-chat",\n  "version": "0.7.4"\n}\n',
  "/home/carl/github/vault-chat/src": null,
  "/home/carl/github/vault-chat/src/main.tsx": 'import { App } from "./App";\n',
  "/home/carl/github/vault-chat/src/boxFiles.ts": '// A project\'s folder on the box, shown and edited from the laptop.\nexport const BOX_PREFIX = "box:";\n',
  "/home/carl/github/vault-chat/server": null,
  "/home/carl/github/vault-chat/server/projectFolders.ts": "// A project's folder on the box.\n",
  "/home/carl/github/AgentOS": null,
  "/home/carl/machine": null,
  "/home/carl/machine/DESIGN.md": "# AgentOS\n",
  "/home/carl/projects": null,
  "/home/carl/vaults": null,
  "/home/carl/.ssh": null,
  "/home/carl/.config": null,
};
let boxDisk = new Map<string, string | null>(Object.entries(BOX_DISK_SEED));
let boxFolders: Record<string, string> = {};
const parentOf = (p: string) => p.replace(/\/[^/]+$/, "") || "/";
const childrenOf = (dir: string) =>
  [...boxDisk.keys()]
    .filter((k) => k !== dir && parentOf(k) === dir)
    .sort((a, b) => {
      const da = boxDisk.get(a) === null;
      const db = boxDisk.get(b) === null;
      return da === db ? a.localeCompare(b) : da ? -1 : 1;
    });
const inBoxFolder = (p: string) => Object.values(boxFolders).some((f) => p === f || p.startsWith(`${f}/`));
/** server/projectFolders.ts checkFolder, as far as the preview's disk goes. */
const folderOk = (p: string) => boxDisk.get(p) === null && p.startsWith(`${BOX_HOME}/`) && !/\/\./.test(p.slice(BOX_HOME.length)) && !p.startsWith(`${BOX_HOME}/vaults`);
function boxDiskGet(u: URL): { status: number; body: string } | null {
  const ok = (v: unknown) => ({ status: 200, body: JSON.stringify(v) });
  const no = (error: string) => ({ status: 403, body: JSON.stringify({ error }) });
  if (u.pathname.endsWith("/api/v1/box/folders")) {
    const at = (u.searchParams.get("path") || BOX_HOME).replace(/\/+$/, "") || "/";
    if (boxDisk.get(at) !== null) return no(`${at} does not exist`);
    const dirs = childrenOf(at).filter((k) => boxDisk.get(k) === null && !k.split("/").pop()!.startsWith("."));
    const why = folderOk(at) ? {} : { why: at === BOX_HOME ? "~ is your whole home folder: choose a folder in it" : `${at} can't be a project's folder` };
    return ok({ path: at, parent: at === "/" ? null : parentOf(at), home: BOX_HOME, ok: folderOk(at), ...why, dirs: dirs.map((d) => ({ name: d.split("/").pop(), path: d, is_dir: true, ok: folderOk(d) })) });
  }
  if (u.pathname.endsWith("/api/v1/box/dir")) {
    const at = (u.searchParams.get("path") ?? "").replace(/\/+$/, "");
    if (!inBoxFolder(at) || boxDisk.get(at) !== null) return no(`${at} is not in a project's folder`);
    return ok({ path: at, entries: childrenOf(at).map((k) => ({ name: k.split("/").pop(), path: k, is_dir: boxDisk.get(k) === null })) });
  }
  if (u.pathname.endsWith("/api/v1/vault/file") && (u.searchParams.get("path") ?? "").startsWith("/")) {
    const at = u.searchParams.get("path")!;
    const text = boxDisk.get(at);
    if (!inBoxFolder(at) || typeof text !== "string") return no(`${at} is not in a project's folder`);
    const bytes = new TextEncoder().encode(text);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return ok({ path: at, size: bytes.length, base64: btoa(bin) });
  }
  return null;
}
// The fake box's live state for box-mode chat.
/** The fake box's settings (server/settings.ts GET / POST /api/v2/settings): kept for this frame's ns in
 *  sessionStorage, so a setting outlives a reload as the box's records do. */
const boxSettingsKey = () => `vcp-box-settings:${new URLSearchParams(location.search).get("ns") ?? ""}`;
function boxSettings(): Record<string, unknown> {
  try {
    return JSON.parse(sessionStorage.getItem(boxSettingsKey()) ?? "{}");
  } catch {
    return {};
  }
}
function boxSettingsAnswer() {
  const set = boxSettings();
  return { seq: Object.keys(set).length, values: { ...emptySettings().values, ...set }, set: Object.fromEntries(Object.keys(set).map((k) => [k, true])) };
}
function boxSettingsPost(b: any) {
  const set = boxSettings();
  if (b && typeof b.migrate === "object") for (const [k, v] of Object.entries(b.migrate)) if (isSettingKey(k) && !(k in set)) set[k] = v;
  if (b && isSettingKey(b.key)) b.value === null ? delete set[b.key] : (set[b.key] = b.value);
  sessionStorage.setItem(boxSettingsKey(), JSON.stringify(set));
  return { ok: true, ...(b && isSettingKey(b.key) ? { key: b.key, value: b.value } : {}), ...boxSettingsAnswer() };
}

/** The fake box's kept layout (server/layoutTool.ts GET / POST /api/v2/layout): this frame's ns in sessionStorage, so
 *  the tiles come back on a reload as the box keeps them. */
// A New window (?window=2, src/newWindow.ts) keeps its own, as the box keeps each window's.
const boxLayoutKey = () => {
  const q = new URLSearchParams(location.search);
  const win = Number(q.get("window") ?? 1);
  return `vcp-box-layout:${q.get("ns") ?? ""}${win > 1 ? `:window-${win}` : ""}`;
};
function boxLayout(): { layout: unknown; at: number | null } {
  try {
    return JSON.parse(sessionStorage.getItem(boxLayoutKey()) ?? "null") ?? { layout: null, at: null };
  } catch {
    return { layout: null, at: null };
  }
}

/** The keys removed in Settings (their names), kept for this frame's ns in sessionStorage like the box's settings, so
 *  a removed key stays removed across a reload: the scenario's seeded keys skip them (setHostConfig, and the key
 *  registry in boot.ts seedLocalStorage). Adding a key with that name again brings it back. */
export const removedKeysKey = () => `vcp-box-keys-removed:${new URLSearchParams(location.search).get("ns") ?? ""}`;
export function removedKeys(): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(removedKeysKey()) ?? "[]"));
  } catch {
    return new Set();
  }
}
function markKeyRemoved(entry: string, removed: boolean): void {
  if (!entry.startsWith("user.")) return;
  const set = removedKeys();
  const name = entry.slice(5);
  if (removed) set.add(name);
  else set.delete(name);
  sessionStorage.setItem(removedKeysKey(), JSON.stringify([...set]));
}

/** Whether Claude is signed out on the fake box: Sign out in Settings (keychain_delete of the Claude credential) sets
 *  it, a sign-in clears it, and it is kept for this frame's ns in sessionStorage like the removed keys, so a reload
 *  stays signed out. Until either happens, `&claude=out` in the URL starts the scenario signed out. */
export const claudeOutKey = () => `vcp-box-claude:${new URLSearchParams(location.search).get("ns") ?? ""}`;
export function claudeSignedOut(): boolean {
  const v = sessionStorage.getItem(claudeOutKey());
  if (v !== null) return v === "out";
  return new URLSearchParams(location.search).get("claude") === "out";
}
function setClaudeSignedOut(out: boolean): void {
  sessionStorage.setItem(claudeOutKey(), out ? "out" : "in");
}
const CLAUDE_KEY = "service.claude-code";

let box = new MemoryBox();
let boxPollDelay = 0;
let boxDown = false;
/** The box's process (a restart cuts its pollers off). */
let boxProc = 1;
let boxStep = 0;
/** The box's published edits the laptop has not merged yet (BoxStep.merge). */
let boxMerge: NonNullable<BoxStep["merge"]> = {};
/** The laptop's vault (the fake box's working copy = it plus boxMerge). */
let laptopVault: string | null = null;
/** Play the box script's next step (a scenario/tour step calls it). */
export function boxNext(): boolean {
  const st = cfg.sync?.boxChat?.steps?.[boxStep];
  if (!st) return false;
  boxStep++;
  boxPlay(st);
  return true;
}
/** Play one step the check itself wrote (a turn the scenario does not script). */
export function boxPlay(st: BoxStep): void {
  box.applyLegacyStep(st as any);
  st.log?.(box);
  Object.assign(boxMerge, st.merge ?? {});
  if (st.restart) boxProc++;
  if (st.pollDelayMs !== undefined) boxPollDelay = st.pollDelayMs;
  if (st.down !== undefined) boxDown = st.down;
}
/** The fake box itself (checks drive it directly). */
/** The fake box's disk beyond the vault (checks read what the laptop wrote there). */
export function fakeBoxDisk(): Map<string, string | null> {
  return boxDisk;
}
/** The fake box's supervisor, folded from its log now. */
function supervisorNow(): Supervisor {
  const sup = new Supervisor();
  for (const r of box.recs) if (r.conv === null) sup.fold(r as any);
  return sup;
}
export function fakeBoxLog(): MemoryBox {
  return box;
}
let boxCalls = 0;
let tailscaleOpened = false;
const boxPosts: BoxPost[] = [];
/** What the laptop POSTed to the fake box (scenario checks). */
export function boxPostLog(): BoxPost[] {
  return boxPosts;
}
const keys = new Map<string, string>();

export function setHostConfig(c: HostConfig, now: () => number): void {
  cfg = c ? { ...c, sync: c.sync ? JSON.parse(JSON.stringify({ ...c.sync, boxChat: undefined, reports: undefined })) : undefined } : {};
  if (cfg.sync && c.sync) Object.assign(cfg.sync, { boxChat: c.sync.boxChat, reports: c.sync.reports });
  boxCalls = 0;
  tailscaleOpened = false;
  box = new MemoryBox();
  for (const [id, c] of Object.entries((cfg.sync?.boxChat?.convs ?? {}) as Record<string, BoxConv>)) {
    // The chat a scenario plays its steps in is one Carl continues (a separate chat beside Main, src/threads.ts);
    // its other chats are older chats (read only, not in the panel) unless it says otherwise.
    const played = JSON.stringify(cfg.sync?.boxChat?.steps ?? "").includes(JSON.stringify(id));
    box.import(id, { title: c.title, source: c.source ?? "phone", ...(played ? { kind: "separate" } : {}), ...(c.meta ?? {}) } as any, JSON.parse(JSON.stringify(c.messages)) as any);
    if (c.status === "running") box.startTurn(id);
  }
  boxMerge = {};
  boxPollDelay = 0;
  boxDown = false;
  boxProc = 1;
  laptopVault = null;
  boxDisk = new Map(Object.entries(BOX_DISK_SEED));
  boxFolders = { ...(cfg.sync?.boxChat?.projectFolders ?? {}) };
  boxStep = 0;
  boxPosts.length = 0;
  keys.clear();
  const defaults: Record<string, string> = { "api.openrouter": "sk-or-PREVIEW-0000000000000000000000000000000000000000", "service.elevenlabs": "sk_PREVIEW0000000000000000000000000000000000" };
  const gone = removedKeys();
  for (const [k, v] of Object.entries({ ...defaults, ...(cfg.keys ?? {}) })) if (v && !gone.has(canonicalKeyName(k) ?? "")) keys.set(k, v);
  // The hot core: its records outlive a core swap's load, as the box's log does.
  setCoreConfig(c?.core);
  setPreviewWindows(c?.windows);
  for (const sig of coreSignals()) box.emit(null, { type: "signal", signal: sig } as any);
  void now;
}

function okBox(): BoxReport {
  return {
    configured: true,
    ok: true,
    message: "in sync",
    committed: false,
    merged: false,
    conflict: null,
    error: null,
    error_kind: null,
    changes_waiting: 0,
    big_files: [],
    github_warning: null,
    github_pushed_at: Date.now() - 4 * 60_000,
  };
}

/** The scenario's fake box behind a URL; offline (or unknown) ones don't answer. */
/** Like the real box: a request naming a vault this box doesn't have is 404 (only for a fake box that lists its vaults). */
function unknownVault(u: URL): { status: number; body: string } | null {
  const v = u.searchParams.get("vault");
  const list = cfg.sync?.boxes?.[u.origin]?.vaults;
  return v && list && !list.includes(v) ? { status: 404, body: JSON.stringify({ error: `no vault ${v} on this box` }) } : null;
}

function fakeBox(u: URL): FakeBox {
  // A scenario that starts connected (sync.box) gets that box online with an
  // empty key store unless it lists its boxes itself.
  const boxes = ((cfg.sync ??= {} as any).boxes ??= {}) as Record<string, FakeBox>;
  const conf = cfg.sync?.box as unknown;
  const confUrl = typeof conf === "string" ? conf : (conf as { box?: string } | undefined)?.box;
  let confOrigin = "";
  try {
    confOrigin = confUrl ? new URL(confUrl).origin : "";
  } catch {
    /* not a URL */
  }
  if (!boxes[u.origin] && confOrigin === u.origin)
    boxes[u.origin] = {
      name: u.hostname.split(".")[0],
      version: "0.6.33",
      online: true,
      keys: {},
      // It runs the vault the scenario connects (requests name it: ?vault=).
      vaults: [(conf as { vault?: string } | undefined)?.vault].filter((v): v is string => !!v),
    } as FakeBox;
  const b = boxes[u.origin];
  if (!b || b.online === false) throw `error sending request for url (${u.href}): operation timed out`;
  return b;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** [roleplay] The laptop's copy of a real box's file (as the vault's sync brings it): a file the synthetic vault does not
 *  have is read from the box (GET /api/v1/vault/file) and kept, so a page or code file the agent wrote opens. */
async function mirrored(path: string): Promise<boolean> {
  const box = cfg.sync?.box as { box?: string; vault?: string } | null | undefined;
  if (!box?.box || new URL(box.box).hostname !== REALBOX_HOST || !laptopVault) return false;
  const p = String(path).split("\\").join("/");
  const root = laptopVault.split("\\").join("/").replace(/\/+$/, "");
  if (!p.startsWith(root + "/")) return false;
  const rel = p.slice(root.length + 1);
  const r = await fetch(`${import.meta.env.BASE_URL}__realbox/api/v1/vault/file?path=${encodeURIComponent(rel)}${box.vault ? `&vault=${encodeURIComponent(box.vault)}` : ""}`);
  const j = r.ok ? ((await r.json().catch(() => null)) as { base64?: string } | null) : null;
  if (typeof j?.base64 !== "string") return false;
  const bin = atob(j.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  fs.mkdirSync(p.split("/").slice(0, -1).join("/"), { recursive: true });
  fs.writeFileSync(p, bytes);
  return true;
}
const withMirror = (cmd: string) => async (a: Record<string, any>) => {
  try {
    return await (fsCommands as Record<string, (a: Record<string, any>) => unknown>)[cmd]!(a);
  } catch (e) {
    if (await mirrored(String(a.path ?? "")).catch(() => false)) return (fsCommands as Record<string, (a: Record<string, any>) => unknown>)[cmd]!(a);
    throw e;
  }
};

export const hostCommands: Record<string, (a: Record<string, any>) => unknown> = {
  ...coreCommands,
  ...windowCommands,
  core_status: (a) => previewShell() ?? coreCommands.core_status!(a),
  read_text_file: withMirror("read_text_file"),
  read_binary_file: withMirror("read_binary_file"),
  // ---- sync ----
  vault_box_config: ({ vault }) => {
    if (vault) laptopVault = String(vault);
    // [final-model] Each vault in the laptop's vault-chat folder names its own box vault (as its sync.json does);
    // anything else is the box's main vault.
    const per = (cfg.sync as { boxPerVault?: boolean } | undefined)?.boxPerVault;
    const m = per && vault ? /\/vc\/vaults\/([^/]+)\/?$/.exec(String(vault).split("\\").join("/")) : null;
    if (cfg.sync?.box && per) return { ...cfg.sync.box, vault: m ? m[1] : "" };
    return cfg.sync?.box ?? null;
  },
  vault_box_sync: async ({ vault }) => {
    const list = cfg.sync?.reports ?? [];
    const r = list.length ? list[Math.min(boxCalls, list.length - 1)] : {};
    boxCalls++;
    await sleep(250);
    if (!cfg.sync?.box) return { ...okBox(), configured: false };
    const merged = Object.keys(boxMerge);
    if (merged.length && vault) {
      // The merge gate let the box's commit in: its files land in the working copy.
      for (const rel of merged) {
        const m = boxMerge[rel]!;
        // A merge brings new folders too (an image in a new assets/).
        fs.mkdirSync(`${vault}/${rel}`.replace(/\/[^/]*$/, ""), { recursive: true });
        fs.writeFileSync(`${vault}/${rel}`, typeof m === "function" ? m(fs.readText(`${vault}/${rel}`)) : m);
      }
      boxMerge = {};
      report("info", `box sync merged ${merged.join(", ")}`);
      return { ...okBox(), ...r, merged: true, merged_paths: merged, message: "merged box into master; pushed" };
    }
    if (tailscaleOpened) return okBox();
    return { ...okBox(), ...r };
  },
  tailscale_check: () => (tailscaleOpened ? null : cfg.sync?.tailscale) ?? { installed: true, connected: true, state: "Running", canOpen: true },
  tailscale_open: () => {
    tailscaleOpened = true;
    report("info", "Tailscale opened (the preview connects it; the box answers from the next cycle)");
    return null;
  },
  box_discover: async () => {
    await sleep(700);
    return cfg.sync?.discover ?? [];
  },
  vault_box_connect: ({ boxUrl, boxVault, name }) => {
    cfg.sync = { ...(cfg.sync ?? {}), box: { box: String(boxUrl).replace(/\/+$/, ""), vault: boxVault, name } };
    return null;
  },
  vault_box_disconnect: () => {
    cfg.sync = { ...(cfg.sync ?? {}), box: null };
    return null;
  },
  vault_sync_role: () => cfg.sync?.role ?? "writer",
  vault_sync_status: ({ vault }) => ({
    has_repo: true,
    remote: cfg.sync?.remote === undefined ? "https://github.com/carl-wilson/summer-preview.git" : cfg.sync.remote,
    has_changes: gitDirty(vault) > 0,
    ahead: cfg.sync?.ahead ?? 0,
    nested_repos: [],
  }),
  vault_sync_set_remote: ({ url }) => {
    cfg.sync = { ...(cfg.sync ?? {}), remote: url };
    return null;
  },
  vault_sync_commit_local: () => ({ ok: true, message: "nothing to commit", error: false }),
  vault_commit_local: () => ({ ok: true, message: "nothing to commit", error: false }),
  vault_sync_pull: async () => {
    await sleep(300);
    return cfg.sync?.pull ?? { ok: true, message: "Already up to date.", error: false };
  },
  vault_sync_push: async () => {
    await sleep(300);
    return cfg.sync?.push ?? { ok: true, message: "Everything up-to-date", error: false };
  },
  vault_sync_gh_create_repo: () => ({ ok: false, message: "preview: no GitHub in the preview", error: true }),
  // [phase 2] Box-mode chat (src/boxChat.ts) talks to the box over these. The
  // preview's box is reachable: it serves the scenario's box conversations
  // (sync.boxChat, none by default) and an event ring fed by boxNext(). A
  // scenario overrides them to make it unreachable.
  box_get_json: async ({ url }) => {
    const real = await realBox(String(url), "GET");
    if (real) return real;
    const u = new URL(String(url));
    const core = coreBoxGet(u);
    if (core) return core;
    if (u.pathname === "/api/v1/health") {
      const b = fakeBox(u);
      await sleep(400);
      const names = Object.keys(b.keys ?? {}).sort();
      const has = (n: string) => names.includes(n);
      return {
        status: 200,
        body: JSON.stringify({
          ok: true,
          app: "vault-chat-server",
          name: b.name,
          version: b.version,
          hasKey: has("api.openrouter"),
          keyNames: names,
          keys: { openrouter: has("api.openrouter"), elevenlabs: has("service.elevenlabs") },
          // The box runs Claude Code and is signed in (src/engineHealth.ts claudeOf).
          // Signed out when Carl signed out in Settings, or the URL says &claude=out (claudeSignedOut).
          engine: { engines: { claude: { signedIn: !claudeSignedOut(), version: "2.1.319", tokenOk: true } } },
          // The box's account and the requested vault's working copy (the terminal button's ssh target).
          user: "carl",
          vaults: (b.vaults ?? []).map((name) => ({ name, path: `/home/carl/vaults/${name}` })),
          vaultPath: `/home/carl/vaults/${u.searchParams.get("vault") || (b.vaults ?? [])[0] || "summer-demo"}`,
        }),
      };
    }
    if (u.pathname === "/api/v1/usage") {
      // Carl's plan usage (server/planUsage.ts): the 5-hour window and the weekly limit.
      fakeBox(u);
      return { status: 200, body: JSON.stringify({ fiveHour: { percent: 42, resetsAt: Date.now() + 2 * 3600_000 + 14 * 60_000 }, weekly: { percent: 18, resetsAt: Date.now() + 3 * 86400_000 }, at: Date.now(), source: "usage" }) };
    }
    if (u.pathname === "/api/v1/vaults") {
      const b = fakeBox(u);
      return { status: 200, body: JSON.stringify({ vaults: (b.vaults ?? []).map((name, i) => ({ name, main: i === 0, syncing: true })) }) };
    }
    if (u.pathname === "/api/v1/master") {
      const m = cfg.sync?.boxChat?.master ?? { master: null, vaults: [], projects: [] };
      return { status: 200, body: JSON.stringify(m) };
    }
    const miss = unknownVault(u);
    if (miss) return miss;
    const sideM = /\/api\/v1\/side\/([^/]+)$/.exec(u.pathname);
    if (sideM) {
      const st = sides.get(decodeURIComponent(sideM[1]!));
      if (!st) return { status: 404, body: JSON.stringify({ error: "no such side thread" }) };
      const after = Number(u.searchParams.get("after") ?? 0);
      while (!st.done && st.v <= after) await sleep(20);
      return { status: 200, body: JSON.stringify({ id: sideM[1], text: st.text, v: st.v, done: st.done, error: st.error, proposals: st.proposals }) };
    }
    const disk = boxDiskGet(u);
    if (disk) return disk;
    if (u.pathname.endsWith("/api/v1/vault/file")) {
      // server/http.ts vaultFileRoute: a file as the box has it now (its agent's
      // edits not merged here yet included), base64; inside the vault only.
      const rel = u.searchParams.get("path") ?? "";
      if (!laptopVault || !rel || rel.startsWith("/") || rel.split("/").includes("..") || rel.split("/").includes(".git"))
        return { status: 403, body: JSON.stringify({ error: "outside the vault" }) };
      const cur = fs.readText(`${laptopVault}/${rel}`);
      const m = boxMerge[rel];
      const text = m === undefined ? cur : typeof m === "function" ? m(cur) : m;
      if (text == null) return { status: 404, body: JSON.stringify({ error: "no such file" }) };
      // Bytes as they are (a video beside a page), unless the box's merge changed the text.
      const bytes = (m === undefined ? fs.bytesOf(`${laptopVault}/${rel}`) : null) ?? new TextEncoder().encode(text);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      return { status: 200, body: JSON.stringify({ path: rel, size: bytes.length, base64: btoa(bin) }) };
    }
    const p = u.pathname.replace(/^.*?(\/(poll|api\/v2\/.*|status|api\/v1\/models|projects))$/, "$1");
    // The box's projects (server/projectRoutes.ts): each project's one thread, its title the name (src/threads.ts).
    if (p === "/projects") return { status: 200, body: JSON.stringify({ projects: box.rows().filter((r) => r.kind === "project" && r.project).map((r) => ({ slug: r.project, name: r.title, ...(boxFolders[r.project!] ? { folder: boxFolders[r.project!] } : {}) })) }) };
    if (p === "/api/v1/models" && cfg.sync?.boxChat?.models) return { status: 200, body: JSON.stringify(cfg.sync.boxChat.models) };
    const ok = (v: unknown) => ({ status: 200, body: JSON.stringify(v) });
    if (p === "/status") return ok({ runs: box.rows().filter((r) => r.running).map((r) => ({ convId: r.id })) });
    // The box's conversation log: /poll, /api/v2/conversations, a conversation's checkpoint.
    const proc = boxProc;
    if (boxDown) {
      await sleep(1500);
      throw `error sending request for url (${u.href}): operation timed out`;
    }
    if (u.pathname.endsWith("/notes") && laptopVault) {
      // The box's notes (server/http.ts GET /notes?full=1): the vault's .vault-chat/notes.jsonl, newest line per id.
      const byId = new Map<string, unknown>();
      for (const line of (fs.readText(`${laptopVault}/.vault-chat/notes.jsonl`) ?? "").split("\n")) {
        try {
          const n = JSON.parse(line);
          if (n && typeof n.id === "string") byId.set(n.id, n);
        } catch { /* a blank or partial line */ }
      }
      return ok({ notes: [...byId.values()] });
    }
    if (u.pathname.endsWith("/api/v2/settings")) return ok(boxSettingsAnswer());
    if (u.pathname.endsWith("/api/v2/layout")) return ok({ ...boxLayout(), open: null });
    if (p === "/api/v2/plugin/app-state") {
      // The app plugins' own state (server/pluginState.ts appPluginStateRoute): the fake box's log, folded the box's way.
      const states = new Map<string, PluginState>();
      for (const r of box.recs) if (r.conv === null) foldPluginState(states, r as any);
      const app = Object.fromEntries([...states].filter(([id]) => id.startsWith("app/")));
      const one = u.searchParams.get("plugin");
      return ok(one ? (app[one] ?? { seq: 0, state: {} }) : { states: app });
    }
    if (p === "/api/v2/supervisor") {
      // The supervisor's records (server/supervisor.ts): the fake box's log, folded the box's way.
      const sup = new Supervisor();
      for (const r of box.recs) if (r.conv === null) sup.fold(r);
      return ok({ seq: sup.seq, records: sup.records() });
    }
    if (p === "/poll" && boxPollDelay) await sleep(boxPollDelay);
    const routed = await box.route("GET", p, u.searchParams, null, 2500);
    // A restart (or an outage) while it waited: the old process's answer never comes (the connection drops).
    if (proc !== boxProc || boxDown) throw `error sending request for url (${u.href}): connection reset (the box restarted)`;
    if (routed) return { status: routed.status, body: JSON.stringify(routed.body) };
    return { status: 404, body: JSON.stringify({ error: "not found" }) };
  },
  box_post_json: async ({ url, body }) => {
    const real = await realBox(String(url), "POST", String(body ?? "{}"));
    if (real) return real;
    const u = new URL(String(url));
    if (u.pathname === "/api/v1/keys" || u.pathname === "/api/v1/vaults") {
      const b = fakeBox(u);
      const j = JSON.parse(String(body || "{}"));
      await sleep(500);
      if (u.pathname === "/api/v1/keys") {
        // The whole set: a name the laptop no longer has is removed.
        if (!j.keys || typeof j.keys !== "object") return { status: 400, body: JSON.stringify({ error: "keys: a {name: value} map is required" }) };
        b.keys = { ...j.keys };
        report("info", `fake box ${b.name} received keys: ${Object.keys(b.keys).sort().join(", ")}`);
        return { status: 200, body: JSON.stringify({ ok: true, changed: true, names: Object.keys(b.keys).sort() }) };
      }
      const created = !(b.vaults ??= []).includes(j.name);
      // A box with a vault-chat folder makes it there (server/master.ts): GET /api/v1/master lists it.
      const bm = cfg.sync?.boxChat?.master;
      if (bm?.master && !bm.vaults.some((v) => v.name === j.name)) bm.vaults = [...bm.vaults, { name: j.name, path: `${bm.master}/vaults/${j.name}` }].sort((x, y) => x.name.localeCompare(y.name));
      if (created) b.vaults.push(j.name);
      // Each vault on the box gets its own agent there; the laptop names it on every request.
      report("info", `fake box ${b.name} vaults: ${b.vaults.join(", ")}`);
      return { status: 200, body: JSON.stringify({ ok: true, name: j.name, created }) };
    }
    const miss = unknownVault(u);
    if (miss) return miss;
    report("info", `box POST ${url} (answered by the preview)`);
    const path = new URL(String(url)).pathname.replace(/^.*?(\/(message|answer|kill|api\/v1\/.*|api\/v2\/.*))$/, "$1");
    let b: any = {};
    try {
      b = JSON.parse(String(body ?? "{}"));
    } catch {
      b = {};
    }
    boxPosts.push({ path, body: b, vault: u.searchParams.get("vault") });
    // The box's notes noun (server/model/notes.ts): add, edit, delete, status, write, kept in the vault's notes.jsonl as
    // one line per change (GET /notes above reads the newest line per id), so the panel's edits stay in the preview.
    const notesOp = /\/notes(?:\/(edit|delete|status|write))?$/.exec(u.pathname);
    if (notesOp && laptopVault) {
      const file = `${laptopVault}/.vault-chat/notes.jsonl`;
      const cur = fs.readText(file) ?? "";
      const byId = new Map<string, any>();
      for (const line of cur.split("\n")) {
        try {
          const n = JSON.parse(line);
          if (n && typeof n.id === "string") byId.set(n.id, n);
        } catch { /* a blank line */ }
      }
      const at = new Date().toISOString();
      const put = (n: any) => fs.writeFileSync(file, `${cur.replace(/\n?$/, "\n")}${JSON.stringify(n)}\n`);
      const one = byId.get(String(b.id ?? ""));
      switch (notesOp[1]) {
        case undefined:
          put({ id: String(b.id ?? `n${Date.now()}`), timestamp: at, last_updated: at, anchors: b.anchors ?? [], turns: b.turns ?? [], user_draft: String(b.text ?? ""), status: "open" });
          break;
        case "edit":
          if (one) put({ ...one, user_draft: String(b.text ?? ""), turns: [], formatted: null, title: null, last_updated: at });
          break;
        case "delete":
          if (one) put({ ...one, status: "cleared", last_updated: at });
          break;
        case "status":
          if (one) put({ ...one, status: b.status, last_updated: at });
          break;
        case "write":
          fs.writeFileSync(file, (Array.isArray(b.notes) ? b.notes : []).map((n: unknown) => JSON.stringify(n)).join("\n") + "\n");
          break;
      }
      return { status: 200, body: JSON.stringify({ ok: true }) };
    }
    // One chat's model and effort (src/chatModels.ts): the box keeps the choice
    // on the conversation, so the preview just answers that it took it.
    const modelOf = /^\/api\/v1\/conversations\/([^/]+)\/model$/.exec(path);
    if (modelOf) {
      return { status: 200, body: JSON.stringify({ ok: true, convId: decodeURIComponent(modelOf[1]!), ...(b.model !== undefined ? { model: b.model } : {}), ...(b.effort !== undefined ? { effort: b.effort } : {}) }) };
    }
    if (path === "/projects") {
      const name = String(b.name ?? "").trim();
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      if (!slug) return { status: 400, body: JSON.stringify({ error: "name required" }) };
      const convId = `project-${slug}`;
      // A folder on the box it works in (server/projectFolders.ts): one Carl chose, or a new ~/projects/<slug>.
      let folder: string | undefined;
      if (typeof b.folder === "string" && b.folder) {
        if (!folderOk(b.folder)) return { status: 400, body: JSON.stringify({ error: `${b.folder} can't be a project's folder` }) };
        folder = b.folder;
      } else if (b.newFolder === true) {
        folder = `${BOX_HOME}/projects/${slug}`;
        boxDisk.set(folder, null);
      }
      if (folder) boxFolders[slug] = folder;
      if (!box.picture(convId)) box.create(convId, { title: name, source: "project", kind: "project", project: slug });
      return { status: 200, body: JSON.stringify({ ok: true, slug, name, convId, created: true, ...(folder ? { folder } : {}) }) };
    }
    if (path === "/api/v1/vault/file") {
      const at = String(b.path ?? "");
      if (!inBoxFolder(at) || typeof b.text !== "string") return { status: 403, body: JSON.stringify({ error: `${at} is not in a project's folder` }) };
      boxDisk.set(at, b.text);
      return { status: 200, body: JSON.stringify({ ok: true, path: at, size: b.text.length }) };
    }
    if (path === "/api/v2/plugin/app-state") {
      // An app plugin's state set (server/pluginState.ts): a plugin.state record in the fake box's log, on /poll.
      const plugin = String(b?.plugin ?? "");
      if (!/^app\/[a-z][a-z0-9-]{0,40}$/.test(plugin)) return { status: 400, body: JSON.stringify({ error: "name an app plugin: app/<name>" }) };
      const sig = stateSignal(plugin, JSON.stringify({ key: b?.key, value: b?.value ?? null }));
      if ("error" in sig) return { status: sig.status, body: JSON.stringify({ error: sig.error }) };
      const rec = box.emit(null, { type: "signal", signal: sig } as any);
      return { status: 200, body: JSON.stringify({ ok: true, seq: rec.seq }) };
    }
    if (path === "/api/v2/supervisor") {
      // The app's core (./core.ts): resolved as the box does, kept across a core swap's load.
      const cc = coreChange(b);
      if (cc) {
        if (!cc.sig) return { status: cc.status, body: JSON.stringify({ error: cc.error }) };
        const rec = box.emit(null, { type: "signal", signal: cc.sig } as any);
        return { status: 200, body: JSON.stringify({ ok: true, seq: rec.seq, text: `the core is ${cc.sig.version} now (was ${cc.sig.from})` }) };
      }
      // Carl's word on a plugin (server/supervisor.ts): a record in the fake box's log, on /poll like the box's.
      // Carl's word on a draft (change by asking): only the record here; the app runs a kept draft from the record.
      const sig = b && "change" in b ? changeSignal(b, typeof b.by === "string" ? b.by : "carl", Date.now()) : b && "callsPerMinute" in b ? budgetSignal(b, "carl", Date.now()) : desiredSignal(b, "carl", Date.now());
      if ("error" in sig) return { status: sig.status, body: JSON.stringify({ error: sig.error }) };
      if ("change" in sig) {
        // As the box lands it (server/pluginDrafts.ts landChange): a keep names what it replaced; a switch goes back to
        // that, naming what it took away.
        const land = landing(supervisorNow().changes(sig.plugin));
        if (sig.change === "keep") (sig as any).from = land?.version ?? BUILT_IN;
        if (sig.change === "switch") {
          if (!land || land.change !== "keep") return { status: 409, body: JSON.stringify({ error: "nothing to switch back to" }) };
          (sig as any).version = land.from ?? BUILT_IN;
          (sig as any).from = land.version;
        }
      }
      const rec = box.emit(null, { type: "signal", signal: sig } as any);
      // A change that went back by itself: the chat that asked for it says so (server/changeNotices.ts autoUndone).
      if ("change" in sig && sig.by === "auto" && (sig.change === "switch" || sig.change === "discard")) {
        const changes = supervisorNow().changes(sig.plugin);
        const v = sig.change === "switch" ? ((sig as any).from as string) : sig.version;
        const kept = [...changes].reverse().find((c) => c.version === v && (c.what || c.conv));
        const what = plainWhat(kept?.what ?? "", sig.plugin.split("/").pop()?.replace(/\.m?js$/, ""));
        const conv = kept?.conv ?? "main";
        if (box.picture(conv)) box.note(conv, changeLineId("auto", sig.plugin, v), { kind: "notice", text: autoUndoText(what, plainWhy(sig.reason ?? "")), level: "error", change: { plugin: sig.plugin, version: v } });
      }
      return { status: 200, body: JSON.stringify({ ok: true, seq: rec.seq }) };
    }
    if (path === "/api/v2/changes/undo-last") {
      // The shell's Undo (server/changeNotices.ts undoLast): the newest applied change switches back.
      const sup = supervisorNow();
      let best: { plugin: string; at: number } | null = null;
      for (const plugin of sup.changedPlugins()) {
        const l = landing(sup.changes(plugin));
        if (l && l.change === "keep" && (!best || l.at > best.at)) best = { plugin, at: l.at };
      }
      if (!best) return { status: 200, body: JSON.stringify({ ok: true, text: "Nothing to undo: no change applied in the last day.", undone: [] }) };
      const l = landing(sup.changes(best.plugin))!;
      const sw = changeSignal({ plugin: best.plugin, change: "switch", by: String(b?.by ?? "carl") }, String(b?.by ?? "carl"), Date.now());
      if ("error" in sw) return { status: 500, body: "{}" };
      box.emit(null, { type: "signal", signal: { ...sw, version: l.from ?? BUILT_IN, from: l.version } } as any);
      const what = plainWhat(l.what ?? "", best.plugin.split("/").pop());
      const conv = l.conv ?? "main";
      if (box.picture(conv)) box.note(conv, changeLineId("auto", best.plugin, l.version), { kind: "notice", text: `Undid ${what} (Ctrl+Alt+Z).`, change: { plugin: best.plugin, version: l.version } });
      return { status: 200, body: JSON.stringify({ ok: true, text: `Undid ${what}.`, undone: [{ plugin: best.plugin, what }] }) };
    }
    // Live pages (server/liveProxy.ts): the manifest from the vault's file, a token, and the side protocol through the gateway.
    if (path === "/api/v2/live/manifest" || path === "/api/v2/live/token") {
      const html = fs.readText(`${laptopVault}/${String(b.path ?? "")}`);
      // Every vault page is live, manifest or not (as on the box): its state and log need no grant.
      if (html === null || !/\.html?$/i.test(String(b.path ?? ""))) return { status: 404, body: JSON.stringify({ error: "not a live page" }) };
      const { caps, refused } = parseLiveNeeds(html);
      let h = 0;
      for (let i = 0; i < html.length; i++) h = (h * 31 + html.charCodeAt(i)) | 0;
      const isManifest = path.endsWith("manifest");
      // The token names its page (the plugin id the box takes from a real token's claims).
      return { status: 200, body: JSON.stringify(isManifest ? { caps, hash: String(h), ...(refused.length ? { refused } : {}) } : { token: `preview-token|${String(b.path ?? "")}`, exp: Date.now() + 900_000 }) };
    }
    if (path === "/api/v2/live/fetch") {
      if (typeof b.token !== "string" || !b.token.startsWith("preview-token|")) return { status: 401, body: JSON.stringify({ error: "bad token" }) };
      if (String(b.path) === "/api/v2/plugin/catalog") {
        // catalog (change 1.4): the registered services and the plugins in the preview's vault, read as the box reads them.
        const caps = parseLiveNeeds(fs.readText(`${laptopVault}/${b.token.slice("preview-token|".length)}`) ?? "").caps;
        const allowed = caps.includes("catalog") && b.method === "GET";
        const plugins = fs.listFiles(String(laptopVault)).filter(catalogReads).flatMap((p) => catalogPlugin(p, fs.readText(`${laptopVault}/${p}`) ?? "") ?? []);
        const body = JSON.stringify(allowed ? { services: catalogServices(), plugins, app: catalogAppPlugins() } : { error: "this page was not allowed to do that" });
        const bytes = new TextEncoder().encode(body);
        let bin = "";
        for (const x of bytes) bin += String.fromCharCode(x);
        return { status: 200, body: JSON.stringify({ ok: true, status: allowed ? 200 : 403, headers: { "content-type": "application/json" }, bodyBase64: btoa(bin) }) };
      }
      if (String(b.path).startsWith("/api/v2/plugin/")) {
        // state / log (change 1.2): the page's own records, as the box keeps them.
        const r = await pluginCall(b.token.slice("preview-token|".length), String(b.method), String(b.path), atob(String(b.bodyBase64 || "")));
        if (r.status !== 200) return { status: r.status, body: r.body };
        return { status: 200, body: JSON.stringify({ ok: true, status: 200, headers: { "content-type": "application/json" }, bodyBase64: btoa(r.body) }) };
      }
      const conv = /^\/api\/v2\/(?:intent$|conversations(?:$|\/([A-Za-z0-9_-]{1,120})\/events(?:\?(.*))?$))/.exec(String(b.path));
      if (conv) {
        // converse (change 1.3): the page's start/send become the fake box's own send intent, as on the box; list and read are its routes.
        const page = b.token.slice("preview-token|".length);
        const caps = parseLiveNeeds(fs.readText(`${laptopVault}/${page}`) ?? "").caps;
        const ok = (status: number, v: unknown) => ({ status: 200, body: JSON.stringify({ ok: true, status, headers: { "content-type": "application/json" }, bodyBase64: btoa(JSON.stringify(v)) }) });
        if (!caps.includes("converse")) return ok(403, { error: "this page was not allowed to do that" });
        if (b.method === "GET" && String(b.path) === "/api/v2/conversations") {
          const r = await box.route("GET", "/api/v2/conversations", new URLSearchParams(), null);
          return ok(r!.status, r!.body);
        }
        if (b.method === "GET" && conv[1]) {
          const r = await box.route("GET", `/api/v2/conversations/${conv[1]}/events`, new URLSearchParams({ after: String(converseAfter(conv[2] ?? "")) }), null);
          return ok(r!.status, r!.body);
        }
        if (b.method !== "POST" || conv[1] || String(b.path) !== "/api/v2/intent") return ok(403, { error: "this page was not allowed to do that" });
        const made = converseIntent(page, atob(String(b.bodyBase64 || "")), () => crypto.randomUUID());
        if ("error" in made) return { status: made.status, body: JSON.stringify({ error: made.error }) };
        if (made.kind === "send" && !box.picture(made.intent.convId)) return { status: 404, body: JSON.stringify({ error: "no such conversation" }) };
        const r = await box.route("POST", "/api/v2/intent", new URLSearchParams(), made.intent);
        return ok(r!.status, r!.body);
      }
      if (String(b.path).startsWith("/api/v2/lab/")) {
        // The voice lab: the dev server runs the real lab proxy against the real local service.
        const r = await fetch(`${import.meta.env.BASE_URL}__preview/lab`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method: b.method, path: b.path, headers: b.headers, bodyBase64: b.bodyBase64 }) });
        return { status: r.status, body: await r.text() };
      }
      const inner = JSON.parse(atob(String(b.bodyBase64 || "")) || "{}");
      const sideM = /^\/api\/v1\/side(?:\/([^/?]+))?/.exec(String(b.path));
      let res: { status: number; body: string } | null = null;
      if (sideM && !sideM[1] && b.method === "POST") {
        const id = `side-${sides.size + 1}`;
        const st: PreviewSide = { sys: String(inner.system ?? inner.text), text: "", v: 1, done: false, error: null, wait: Promise.resolve() };
        st.wait = answerComplete({ instructions: st.sys, text: String(inner.text ?? "") }).then((t) => void (st.text = t)).finally(() => { st.done = true; st.v++; });
        sides.set(id, st);
        res = { status: 200, body: JSON.stringify({ ok: true, id, v: st.v }) };
      } else if (sideM?.[1]) {
        const st = sides.get(sideM[1]);
        if (!st) res = { status: 403, body: JSON.stringify({ error: "not a session this page started" }) };
        else { await st.wait; res = { status: 200, body: JSON.stringify({ id: sideM[1], text: st.text, v: st.v, done: st.done, error: st.error }) }; }
      }
      if (!res) return { status: 200, body: JSON.stringify({ ok: true, status: 403, headers: {}, bodyBase64: btoa('{"error":"this page was not allowed to do that"}') }) };
      return { status: 200, body: JSON.stringify({ ok: true, status: res.status, headers: { "content-type": "application/json" }, bodyBase64: btoa(res.body) }) };
    }
    // A side thread (Ctrl+K, a note's title): the scenario's scripted model answers; GET /api/v1/side/:id reads it.
    // The scripts match the first request's rules (a one-shot's system prompt, Ctrl+K's own text).
    if (path === "/api/v1/side") {
      const prev = typeof b.side === "string" ? sides.get(b.side) : undefined;
      if (b.side && !prev) return { status: 502, body: JSON.stringify({ error: "that side thread is gone" }) };
      const id = prev ? String(b.side) : `side-${sides.size + 1}`;
      const sys = prev?.sys ?? String(b.system ?? b.text ?? "");
      const st: PreviewSide = { sys, text: "", v: (prev?.v ?? 0) + 1, done: false, error: null, wait: Promise.resolve() };
      // Its ProposeEdit calls, by the box's own code; one it refuses is answered with why (a real agent would try again).
      let refused = "";
      const onTools = (calls: { name: string; args: Record<string, unknown> }[]) => {
        for (const c of calls) {
          const r = resolveProposal((b.doc as EditDoc) ?? null, c.args);
          if (r.ok) st.proposals = [...(st.proposals ?? []), r.proposal];
          else refused = /Select the text you want changed\./.exec(r.error)?.[0] ?? r.error;
        }
        st.v++;
      };
      st.wait = answerComplete({ instructions: sys, text: String(b.text ?? ""), images: b.images, onTools })
        .then(
          async (t) => {
            // A few words at a time, as the model writes.
            const words = refused ? [refused] : (t.match(/\s*\S+/g) ?? []);
            for (let i = 0; i < words.length; i += 4) {
              st.text += words.slice(i, i + 4).join("");
              st.v++;
              await sleep(30);
            }
          },
          (e) => void (st.error = String((e as Error)?.message ?? e)),
        )
        .finally(() => {
          st.done = true;
          st.v++;
        });
      sides.set(id, st);
      return { status: 200, body: JSON.stringify({ ok: true, id, v: st.v }) };
    }
    if (/^\/api\/v1\/side\/[^/]+\/stop$/.test(path)) return { status: 200, body: JSON.stringify({ ok: true }) };
    if (boxDown) {
      await sleep(1500);
      throw `error sending request for url (${u.href}): operation timed out`;
    }
    if (path.endsWith("/api/v2/settings")) return { status: 200, body: JSON.stringify(boxSettingsPost(b)) };
    if (path.endsWith("/api/v2/layout")) {
      if (b?.closed === true) sessionStorage.removeItem(boxLayoutKey());
      else sessionStorage.setItem(boxLayoutKey(), JSON.stringify({ layout: b?.layout ?? null, at: Date.now() }));
      return { status: 200, body: JSON.stringify({ ok: true }) };
    }
    // Intents: the box writes their effect into its feed (src/convlog/memoryBox.ts intent()).
    const routed = await box.route("POST", path, new URLSearchParams(), b);
    if (routed) return { status: routed.status, body: JSON.stringify(routed.body) };
    return { status: 200, body: "{\"ok\":true}" };
  },

  // ---- keys: fake values only ----
  keychain_get: ({ key }) => keys.get(key) ?? null,
  keychain_set: ({ key, value }) => {
    keys.set(key, String(value));
    markKeyRemoved(String(key), false);
    if (key === CLAUDE_KEY) setClaudeSignedOut(false);
    return null;
  },
  keychain_delete: ({ key }) => {
    keys.delete(key);
    markKeyRemoved(String(key), true);
    // Sign out (src/ClaudeCodeSignIn.tsx signOut): the box loses its copy too, as the key push that follows does.
    if (key === CLAUDE_KEY) setClaudeSignedOut(true);
    return null;
  },

  // ---- Claude sign-in (src-tauri/src/claude_signin.rs): the one-click flow, faked to succeed after a second ----
  claude_signin_available: () => true,
  claude_setup_token_cli: () => ({ version: "2.1.319" }),
  claude_cli_ensure: () => ({ cli: "claude", version: "2.1.319" }),
  claude_signin_run: async () => {
    await sleep(1000);
    keys.set(CLAUDE_KEY, "sk-ant-oat01-PREVIEW" + "0".repeat(90));
    setClaudeSignedOut(false);
    return null;
  },
  claude_signin_cancel: () => null,
  keystore_encrypt: ({ plaintext }) => "PREVIEW:" + btoa(unescape(encodeURIComponent(String(plaintext)))),
  keystore_decrypt: ({ blob }) => {
    const s = String(blob);
    if (!s.startsWith("PREVIEW:")) throw "wrong passphrase or corrupt key store";
    return decodeURIComponent(escape(atob(s.slice(8))));
  },

  // ---- shell: scripted, never executed ----
  bash_shell_kind: () => ({ kind: "git-bash", path: "C:/Program Files/Git/bin/bash.exe" }),
  bash_exec: async ({ command }) => {
    const rule = (cfg.bash ?? []).find((r) => r.match.test(String(command)));
    await sleep(rule?.delayMs ?? 400);
    if (rule) return { stdout: rule.stdout ?? "", stderr: rule.stderr ?? "", code: rule.code ?? 0, timed_out: false };
    return { stdout: "", stderr: `preview: shell commands don't run in the preview (${String(command).slice(0, 80)})`, code: 127, timed_out: false };
  },
  bash_cancel: () => null,

  // ---- start-up: self-test, installer pick, status file, first-run tutorial (all inert in the preview) ----
  selftest_config: () => null,
  setup_take: () => null,
  app_status_write: () => null,
  first_run_seed: () => ({ seeded: false, why: "preview" }),
  // No local server in the preview: the app works as it does with no server carried.
  local_server_start: () => null,

  // ---- Tauri plugins ----
  // @tauri-apps/api/path: every base directory is the preview's own home.
  "plugin:path|resolve_directory": () => "C:/Users/preview",
  "plugin:app|version": () => cfg.appVersion ?? "0.6.32",
  "plugin:app|name": () => "vault-chat",
  "plugin:app|tauri_version": () => "2.10.1",
  "plugin:app|identifier": () => "com.vault-chat.app",
  "plugin:updater|check": () =>
    cfg.updater
      ? { rid: 1, currentVersion: cfg.appVersion ?? "0.6.32", version: cfg.updater.version, date: "2026-10-09T18:00:00Z", body: cfg.updater.notes ?? "", rawJson: {} }
      : null,
  "plugin:updater|download_and_install": () => {
    report("info", "update install is not run in the preview");
    return null;
  },
  "plugin:autostart|is_enabled": () => false,
  "plugin:autostart|enable": () => null,
  "plugin:autostart|disable": () => null,
  "plugin:dialog|open": () => cfg.dialogOpen ?? null,
  "plugin:dialog|save": () => null,
  "plugin:dialog|message": () => true,
  "plugin:dialog|ask": () => true,
  "plugin:dialog|confirm": () => true,
  "plugin:opener|open_url": ({ url }) => {
    report("refused", `open_url ${url} (outside links don't open from the preview)`);
    return null;
  },
  "plugin:opener|open_path": ({ path }) => {
    report("info", `would open ${path} in its default app`);
    return null;
  },
  "plugin:opener|reveal_item_in_dir": ({ path }) => {
    report("info", `would reveal ${path}`);
    return null;
  },
  "plugin:process|exit": () => null,
  "plugin:process|restart": () => {
    location.reload();
    return null;
  },
  "plugin:resources|close": () => null,
  "plugin:webview|create_webview_window": ({ options }) => {
    const url = options?.url ?? "index.html?view=chat";
    const full = new URL(String(url), location.href);
    for (const [k, v] of new URLSearchParams(location.search)) if (!full.searchParams.has(k) && k !== "view") full.searchParams.set(k, v);
    window.open(full.href, `vc-preview-${options?.label ?? "popout"}`, "width=980,height=820");
    return null;
  },
};

// Window plugin: every getter answers like a 1400×900 undecorated window.
const windowState = { maximized: false, focused: true, visible: true, minimized: false, fullscreen: false };
export function windowCommand(cmd: string, args: Record<string, any>): { handled: boolean; value?: unknown } {
  if (!cmd.startsWith("plugin:window|") && !cmd.startsWith("plugin:webview|")) return { handled: false };
  const op = cmd.split("|")[1];
  switch (op) {
    case "is_maximized":
      return { handled: true, value: windowState.maximized };
    case "maximize":
      windowState.maximized = true;
      return { handled: true, value: null };
    case "unmaximize":
      windowState.maximized = false;
      return { handled: true, value: null };
    case "toggle_maximize":
      windowState.maximized = !windowState.maximized;
      return { handled: true, value: null };
    case "is_focused":
      return { handled: true, value: document.hasFocus() };
    case "is_visible":
      return { handled: true, value: true };
    case "is_minimized":
    case "is_fullscreen":
      return { handled: true, value: false };
    case "is_decorated":
      return { handled: true, value: false };
    case "scale_factor":
      return { handled: true, value: window.devicePixelRatio || 1 };
    case "inner_size":
    case "outer_size":
      return { handled: true, value: { width: window.innerWidth, height: window.innerHeight } };
    case "inner_position":
    case "outer_position":
      return { handled: true, value: { x: 0, y: 0 } };
    case "get_all_windows":
    case "get_all_webviews":
      return { handled: true, value: [{ label: "main" }] };
    case "close":
    case "destroy":
      if ((window as any).__VCP_TAURI_INTERNALS__?.metadata?.currentWindow?.label !== "main") window.close();
      else report("info", "the main window would close here");
      return { handled: true, value: null };
    case "create_webview_window":
      return { handled: false };
    default:
      // minimize, start_dragging, set_focus, show, hide, set_* …: accepted, no-op.
      void args;
      return { handled: true, value: null };
  }
}

export function fileForConvert(path: string): string {
  return fs.urlFor(path) ?? `${import.meta.env.BASE_URL}__preview/vfs?path=${encodeURIComponent(path)}`;
}
