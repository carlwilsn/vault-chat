// The laptop's half of pi's Show tool (server/show.ts): the box puts a
// {type:"show", to:"laptop", id, path | url, target?} signal on the feed
// (/poll); src/boxChat.ts hands it here; this opens the file the way clicking
// it in the file tree does (setCurrentFile — never a second time when it is
// already on screen, so an open file only scrolls), sends the target to the
// viewer through the same request voice's ScrollTo uses (requestScrollAnchor +
// the viewer's answer, src/scrollTarget.ts), and acks the box with what
// actually happened: the spot it landed on, or the viewer's error.
//
// A file the vault sync has not brought yet, or brought an older copy of (the
// signal's `sha` is the box's copy), opens from the box's copy (GET
// /api/v1/vault/file, the same bytes liveReload shows ahead of the disk while a
// merge is on its way), and the sync is kicked to catch the disk up behind it.
// A sync lag is never an error; only a file neither the box nor the disk can
// give is.
//
// With `pane` ("left" | "right", src/paneLayout.ts's names) it goes into that
// pane of the split screen instead, turning split on when one other file is
// open (the store's drop-at-edge). Whenever the screen is split afterwards, the
// ack says which pane holds what, so the agent can describe and rebuild it.
//
// With `vault` (a registered vault's name: Show {path, vault}, or an absolute path inside another vault) the path is in
// that vault: the laptop opens it as the workspace first (the vault picker's open; conversations never change with it),
// then the file, and the ack names the vault so the box knows this app understood it.
//
// A `url` (a public page, or the agent's dev server through the box) opens in the viewer as a web page (src/webPane.ts),
// in the named pane or in place of the active pane's; its title row has Open in browser.
import { voiceAt } from "./voiceMark";
import { invoke } from "@tauri-apps/api/core";
import { useStore } from "./store";
import { fileKind, isUnreadableAsText } from "./fileKind";
import { holdBoxCopy } from "./liveReload";
import { awaitScroll } from "./scrollTarget";
import { encodeTarget, hasTarget, type ViewTarget } from "./viewTarget";
import { layoutLine, placeInPane, PANE_SIDES, type PaneSide } from "./paneLayout";
import { openWebInPane, paneKey, webPaneHandle } from "./webPane";
import { findSlot, openFree, placeKeeping, useTiles } from "./tiles";
import { noRoom, VIEWER_FULL, type NoRoom } from "./plugins/ask/room";

/** `sha`: the sha256 (hex) of the box's copy of `path`. */
export type ShowSignal = { type: "show"; id: string; to?: string; path?: string; vault?: string; url?: string; target?: ViewTarget; pane?: string; sha?: string; /** Beside what he has, which stays (Ctrl+K). */ beside?: boolean; /** What is there to read on the page at `url`, open in a tile (box:voice say): in the ack's data. */ source?: boolean; /** At a word the voice says: marked there (./voiceMark.ts), the view moved only when it must. */ voice?: boolean };
/** `pane`: the pane it was put in (only when one was asked for — an older app has none). `layout`: the split afterwards. */
export type ShowAck = { ok: boolean; landed?: string; error?: string; pane?: PaneSide; layout?: string; vault?: string; data?: unknown };

export type ShowDeps = {
  /** Bring the box's latest files here now (a file the agent just made may not have synced yet). */
  sync?: () => Promise<void>;
  /** The box's copy of a vault-relative file (null: the box did not give it); `vault`: another registered vault's. */
  boxFile?: (rel: string, vault?: string) => Promise<Uint8Array | null>;
  /** Whether the box has a file that streams (a video, a sound): it plays from there, so its bytes are never fetched. */
  boxPlays?: (rel: string, vault?: string) => Promise<boolean>;
  /** Open the named vault as the workspace (default: the vault-chat folder's vaults/<name>, as the picker does). */
  openVault?: (name: string) => Promise<{ path: string; switched: boolean } | { error: string }>;
  /** How long the viewer has to say where it landed (a PDF loads first). */
  answerMs?: number;
};

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const nameOf = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** No free spot: the Ctrl+K box asks him which tile makes way. */
const viewerFull = (what: NoRoom): ShowAck => ({ ok: false, error: noRoom(what) ? VIEWER_FULL : "the viewer is full; nothing was opened" });

/** The laptop path for a vault-relative one. */
function localPath(vault: string, rel: string): string {
  return `${vault.replace(/[\\/]+$/, "")}/${rel.replace(/^[\\/]+/, "")}`;
}

async function exists(path: string): Promise<boolean> {
  try {
    return await invoke<boolean>("path_exists", { path });
  } catch {
    // An older shell without the command: reading it says.
    try {
      await invoke<string>("read_text_file", { path });
      return true;
    } catch {
      return false;
    }
  }
}

async function shaOf(path: string): Promise<string | null> {
  try {
    const bytes = new Uint8Array(await invoke<number[]>("read_binary_file", { path }));
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

/** The box's copy, when it can be shown ahead of the disk (text, PDFs, images). */
async function boxCopy(deps: ShowDeps, rel: string, path: string, vault?: string): Promise<Uint8Array | null> {
  const kind = fileKind(path).kind;
  if (!deps.boxFile || kind === "video" || kind === "unsupported") return null;
  try {
    return await (vault ? deps.boxFile(rel, vault) : deps.boxFile(rel));
  } catch {
    return null;
  }
}

/** The named vault as the workspace: vaults/<name> under the vault-chat folder, opened unless it already is. */
export async function openNamedVault(name: string): Promise<{ path: string; switched: boolean } | { error: string }> {
  // src/master.ts's rules (validRepoName, masterPath, masterLayout), read here without importing it: it brings
  // @tauri-apps/api/path, which the box's bundle of this module has no shim for.
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || name.startsWith(".") || name.endsWith(".git")) return { error: `"${name}" is not a vault name` };
  let m: string | null = null;
  try {
    m = localStorage.getItem("vault_chat_master_path");
  } catch {
    /* no storage */
  }
  if (!m) return { error: "the vault-chat folder is not set on this laptop (Settings), so no vault can be opened by name" };
  const path = `${m.replace(/\\/g, "/").replace(/\/+$/, "")}/vaults/${name}`;
  const cur = useStore.getState().vaultPath;
  if (cur && norm(cur) === norm(path)) return { path: cur, switched: false };
  if (!(await exists(path))) return { error: `there is no vault ${name} on this laptop (${path}); nothing was opened` };
  await (await import("./openVault")).openVaultAt(path);
  return { path: useStore.getState().vaultPath ?? path, switched: true };
}

/** Do what the signal asks; never throws (the answer is the ack). */
export async function showOnLaptop(sig: ShowSignal, deps: ShowDeps = {}): Promise<ShowAck> {
  try {
    if (sig.url) {
      // A web page opens in the viewer (src/webPane.ts): in the named pane, or in place of the active pane's.
      if (!/^https?:\/\//i.test(sig.url)) return { ok: false, error: "a url opens only when it is http(s)" };
      if (sig.source) {
        const s = useStore.getState();
        const at = s.panes.length >= 2 ? s.panes.find((p) => p.file === sig.url) : s.currentFile === sig.url ? { id: null } : undefined;
        const drive = at && webPaneHandle(paneKey(at.id))?.drive;
        if (!drive) return { ok: false, error: "that page is not open in a tile (its address is in the layout's panes)" };
        return { ok: true, data: await drive({ op: "source" }) };
      }
      if (sig.voice && sig.target?.text) {
        const why = await voiceAt(sig.url, sig.target);
        return why ? { ok: false, error: `nothing is marked in ${sig.url}: ${why}` } : { ok: true, landed: `marked in ${sig.url}` };
      }
      const pane = PANE_SIDES.includes(sig.pane as PaneSide) ? (sig.pane as PaneSide) : undefined;
      if (sig.pane !== undefined && !pane) return { ok: false, error: `pane is "left" or "right", not "${sig.pane}"` };
      const beside = sig.beside && !pane;
      if (beside && !openFree({ file: sig.url, text: "" })) return viewerFull({ file: sig.url, text: "" });
      const r = beside ? { landed: `opened ${sig.url}` } : openWebInPane(sig.url, pane);
      if ("error" in r && r.error !== undefined) return { ok: false, error: r.error };
      const landed = r.landed;
      const after = useStore.getState();
      const layout = after.panes.length >= 2 ? layoutLine(after, after.vaultPath) : "";
      return { ok: true, landed: `${landed}${layout ? `. ${layout}` : ""} (its title row has Open in browser)`, ...(pane ? { pane } : {}), ...(layout ? { layout } : {}) };
    }
    if (!sig.path) return { ok: false, error: "nothing to show (no path or url)" };
    // Another registered vault: it becomes the workspace first.
    let switched = "";
    if (sig.vault) {
      const v = await (deps.openVault ?? openNamedVault)(sig.vault);
      if ("error" in v) return { ok: false, error: v.error };
      if (v.switched) switched = `opened the vault ${sig.vault}; `;
    }
    const vault = useStore.getState().vaultPath;
    if (!vault) return { ok: false, error: "no vault is open in the laptop app" };
    const want = localPath(vault, sig.path);
    const name = nameOf(want);
    const pane = PANE_SIDES.includes(sig.pane as PaneSide) ? (sig.pane as PaneSide) : null;
    if (sig.pane !== undefined && !pane) return { ok: false, error: `pane is "left" or "right", not "${sig.pane}"` };
    const s = useStore.getState();
    // On screen already (the main view or a split pane): it is not opened again, only moved.
    const shown = [s.currentFile, ...s.panes.map((p) => p.file)].find((f): f is string => !!f && norm(f) === norm(want));
    const path = shown ?? want;
    // Not here yet, or an older copy: the box's copy is shown now and the sync catches the disk up behind it.
    let ahead: Uint8Array | null = null;
    if (!shown) {
      const here = await exists(want);
      const stale = here && !!sig.sha && (await shaOf(want)) !== sig.sha;
      if (!here || stale) {
        const plays = fileKind(want).kind === "video" && !!(await deps.boxPlays?.(sig.path, sig.vault).catch(() => false));
        ahead = await boxCopy(deps, sig.path, want, sig.vault);
        if (ahead || plays) void deps.sync?.().catch(() => {});
        else if (!here) {
          await deps.sync?.().catch(() => {});
          if (!(await exists(want))) return { ok: false, error: `${sig.path} could not be fetched from the box and is not on the laptop; nothing was opened` };
        }
      }
    }
    const copy = ahead;
    const read = async () => (copy ? (holdBoxCopy(path, copy) ?? "") : isUnreadableAsText(path) ? "" : await invoke<string>("read_text_file", { path }));
    let opened = false;
    if (pane) {
      const r = placeInPane(pane, path, shown ? "" : await read());
      // A file already on screen keeps its live content: the swap / focus moved it, nothing was read.
      opened = r.opened;
    } else if (sig.beside) {
      const what = { file: path, text: shown ? "" : await read() };
      if (!openFree(what)) return viewerFull({ ...what, ...(hasTarget(sig.target ?? {}) ? { target: encodeTarget(sig.target!) } : {}) });
      opened = !shown;
    } else if (!shown) {
      const text = await read();
      // From a chat tile (he asks there) it goes beside: the chat, and what else is on screen, stays.
      const t = useTiles.getState();
      if (findSlot(t.slots, t.focused)?.content?.type === "chat") {
        if (!placeKeeping({ file: path, text })) return { ok: false, error: "no free place on screen: nothing was opened, nothing of his was closed. Give pane (left or right) for the place it may take, or ask him which" };
      } else useStore.getState().setCurrentFile(path, text);
      opened = true;
    }
    const after = useStore.getState();
    const split = after.panes.length >= 2;
    const layout = split ? layoutLine(after, vault) : "";
    const where = pane ? (split ? ` in the ${pane} pane` : " (alone: a split needs a second file — Show another one with the other pane)") : "";
    const tail = (t: string) => `${switched}${t}${layout ? `. ${layout}` : ""}`;
    const extra = { ...(pane ? { pane } : {}), ...(layout ? { layout } : {}), ...(sig.vault ? { vault: sig.vault } : {}) };
    // The viewer must be on screen: the full-screen chat has none.
    const st = useStore.getState();
    if (st.chatFullscreen) st.toggleChatFullscreen();
    const t = sig.target ?? {};
    if (!hasTarget(t)) return { ok: true, landed: tail(opened ? `opened ${name}${where}` : `${name} is open${where} (it already was)`), ...extra };
    if (sig.voice && (t.text || t.page || t.line)) {
      const why = await voiceAt(path, t, true);
      return why ? { ok: false, error: `${name} is open, but nothing is marked: ${why}` } : { ok: true, landed: tail(`marked in ${name}`), ...extra };
    }
    const answer = awaitScroll(path, encodeTarget(t), deps.answerMs ?? 9000);
    useStore.getState().requestScrollAnchor(path, encodeTarget(t));
    const outcome = await answer;
    if (outcome === null) return { ok: false, ...extra, error: `${name} is open, but its viewer did not say where it landed within ${Math.round((deps.answerMs ?? 9000) / 1000)} s (still loading?)` };
    if (/^Error/.test(outcome) || /^Superseded/.test(outcome)) return { ok: false, ...extra, error: `${name} is open, but: ${outcome.replace(/^Error:\s*/, "").replace("Call ScrollTo again", "Call Show again")}` };
    return { ok: true, landed: tail(`${opened ? `opened ${name}${where}; ` : pane && split ? `${name} is in the ${pane} pane; ` : ""}${outcome.charAt(0).toLowerCase()}${outcome.slice(1)}`), ...extra };
  } catch (e) {
    return { ok: false, error: `the laptop could not open it: ${(e as Error)?.message ?? String(e)}` };
  }
}
