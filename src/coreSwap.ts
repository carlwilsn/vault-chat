// Carl's screen across a core swap (src/coreBundle.ts; src/coreFollow.ts followCoreOnce): the loader serves
// the new bundle and the window loads it, so what only lived in this page would go. Before the swap the main window
// keeps, in its sessionStorage (it survives the load, per window), the open chat, the chat's scroll (at the bottom, or
// where he was), the composer's draft (text, mentions, pictures, files), the panes (files, split, which is active, view
// or edit, unsaved text), the side panels and full-screen chat.
// On that load index.html shows no splash and keeps the new screen hidden (html.vc-swapping), so nothing new is
// painted and the webview keeps the old frame up (Chromium's paint holding: a same-origin load shows the old page
// until the new one first paints content); the new bundle puts everything back once its vault and chats are loaded
// (restoreAfterSwap, main.tsx) and only then shows itself. A swap older than SWAP_MAX_MS is not restored (a crash, a
// later launch: a fresh start).
// The old frame is not held that long on Carl's laptop (WebView2 drops it on the reload: a ~1.4 s blank, dark on his
// light theme), so the swap also keeps a picture of the screen (src/screenCapture.ts, at the window's own pixels) in
// sessionStorage: index.html paints it as the very first frame, and once the restored screen is drawn under it the
// picture fades out over it in SWAP_FADE_MS (12-09: Carl asked for a smoother transition; where nothing changed the two
// are the same and nothing is seen to move). The theme rides along (src/firstTheme.ts): the first frame is
// never the wrong colour.
// New chats with nothing sent (a tile's, the docked panel's) and every composer's draft go in the record themselves: the
// box knows neither (src/unsentChats.ts; 12-22: such a tile came back empty).
// The layout comes back exactly: the tiles (src/tiles.ts snapshotTiles: each spot's file, web page or chat, the lines
// between them, which is focused; an older core's split and chat column become tiles), the side panels, and the
// columns' widths (file tree, viewer, Chats: src/layoutOps.ts resizeColumns, what dragging the sashes does). The new window's first file listing refits the file tree; the kept widths win over it
// (keepColumns). Nothing asks "Reload site?" on the swap's load (src/swapHold.ts).
// What else Carl was looking at comes back as it was (12-09, "only what the update changed should change"): every
// scrolled box at its offset (the viewer's file, the file tree, the chat: keyed by its place in the page, src/domPlace.ts),
// the open folders of the file tree, the focused field and its caret, and the native web views (a YouTube video in a
// pane) are never closed: the new page adopts them as they are (src/inlineWeb.ts swap views), so nothing
// reloads. The picture is drawn cheaply (the fonts it inlines are fetched while the Ready card is up: warmSwapPicture)
// and fades into the restored screen in 150 ms; then the card's place says "Updated" for 2 s (src/coreReady.ts).
import { useStore, type Pane, type SplitDirection } from "./store";
import { isLook, isTheme, type Look, type Theme } from "./firstTheme";
import { holdForSwap, releaseSwapHold } from "./swapHold";
import { isWebAddress } from "./webPane";
import { domMeasure, keepColumns, resizeColumns } from "./layoutOps";
import { restoreChatDock } from "./chatDock";
import { restoreTiles, snapshotTiles, tilesFromLegacy, type SavedTiles } from "./tiles";
import { CHAT_REVEAL_EVENT } from "./chatRows";
import { chatPlaceOf, scrollToPlace, type ChatPlace } from "./plugins/chat/follow";
import type { Unsent } from "./unsentChats";
import { focusNow, scrollsNow, setFocus, setScrolls, type FocusAt, type ScrollAt } from "./domPlace";

/** index.html reads this key by name before any script loads: keep the two in step. */
export const SWAP_KEY = "vc.coreSwap";
export const SWAP_MAX_MS = 60_000;
/** index.html reads this key by name too: the picture of the screen (a data: URL). */
export const SWAP_SHOT_KEY = "vc.coreSwapShot";
/** The id index.html gives the picture's element. */
export const SWAP_SHOT_ID = "vc-swap-shot";
/** How long the columns' widths a swap put back win over the new window's refit of the file tree. */
export const KEEP_COLUMNS_MS = 15_000;
/** A picture bigger than this (characters) is not kept: sessionStorage has ~5 M. */
const SHOT_MAX_CHARS = 3_500_000;
/** Pane text kept as it is (unsaved edits included) up to this much in all; over it the files are read again. */
const PANE_TEXT_MAX = 1_500_000;

export type SwapState = {
  at: number;
  /** The theme the window shows (index.html paints its first frame in it). */
  theme?: Theme;
  /** And the look (left out: an older core's record; the window's own copy says). */
  look?: Look;
  vault: string | null;
  conv: string | null;
  scroll: ChatPlace | null;
  /** Where each chat tile was, by its chat. */
  chatScrolls?: (ChatPlace & { chat: string })[];
  draft: { input: string; mentions: unknown[]; images: unknown[]; files: unknown[]; picks?: unknown[] } | null;
  /** The chats with nothing sent yet, and the other composers' drafts (left out: an older core's record). */
  unsent?: Unsent;
  /** Too big for sessionStorage: this is the record without its attachments and pane text, all of it is in BIG_DB. */
  big?: boolean;
  panes: { file: string; mode: Pane["mode"]; content: string | null }[];
  split: SplitDirection;
  active: number;
  currentFile: string | null;
  currentContent: string | null;
  /** The one file's view or edit (a split's panes carry their own). */
  mode?: "view" | "edit";
  /** The columns' widths in pixels (0: a closed panel), null when there is no split on screen (full-screen chat). */
  sizes?: { leftPanel: number; viewer: number; chat: number } | null;
  /** An older core's viewer split: its two panes' sizes in pixels (not used: tiles keep their own lines). */
  paneSizes?: number[] | null;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  /** The docked chat panel open (src/chatDock.ts); left out: an older core's record (restoreChatDock decides). */
  chatDock?: boolean;
  chatFullscreen: boolean;
  /** The tiles (src/tiles.ts snapshotTiles, absolute paths). A record without them is an older core's: its split and
   *  chat column become tiles (tilesFromLegacy). */
  tiles?: SavedTiles;
  /** Every scrolled box in the page, by its place (src/domPlace.ts). */
  scrolls?: ScrollAt[];
  /** The focused field and its caret. */
  focus?: FocusAt | null;
  /** The file tree's open folders (absolute paths). */
  expanded?: string[];
  /** When OK was pressed (ms since the epoch): OK to the restored screen is measured from it. */
  okAt?: number;
  /** When the old page had kept all this, its picture drawn (ms since the epoch): the swap's first stage ends. */
  savedAt?: number;
};

/** Wall time as OK's own stamp takes it (src/coreReady.ts wallNow), comparable across the swap's load. */
const wallClock = (): number => (typeof performance !== "undefined" && performance.timeOrigin ? performance.timeOrigin + performance.now() : Date.now());

const ss = (): Storage | null => {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
};

/** The docked chat's scroller (a chat tile's carries its chat: data-chat). */
const chatScroller = (): HTMLElement | null => (typeof document !== "undefined" ? (document.querySelector('[data-el="chat-scroll"]:not([data-chat])') as HTMLElement | null) : null);
const tileScrollers = (): HTMLElement[] => (typeof document !== "undefined" ? [...document.querySelectorAll<HTMLElement>('[data-el="chat-scroll"][data-chat]')] : []);

/** Put a chat view back where it was; its row may take some frames to be drawn (until `ms`; Carl's own move ends it). */
async function placeChat(find: () => HTMLElement | null, at: ChatPlace, frame: () => Promise<void>, ms = SCROLL_TRY_MS): Promise<boolean> {
  const end = Date.now() + ms;
  let moved = false;
  const stop = () => void (moved = true);
  const evs = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
  for (const e of evs) document.addEventListener(e, stop, { capture: true });
  try {
    for (;;) {
      const el = find();
      if (el && (at.atBottom || !at.row)) {
        el.scrollTop = at.atBottom ? el.scrollHeight : at.top;
        return true;
      }
      if (!moved && el && scrollToPlace(el, at)) return true;
      if (moved || Date.now() > end) {
        if (!el || moved) return false;
        el.scrollTop = at.top;
        return true;
      }
      el?.dispatchEvent(new CustomEvent(CHAT_REVEAL_EVENT, { detail: { index: at.row!.index } }));
      await frame();
    }
  } finally {
    for (const e of evs) document.removeEventListener(e, stop, { capture: true });
  }
}

/** What the window shows now (pure over the store and the DOM; the composer's draft is passed in). */
export function swapStateNow(draft: SwapState["draft"], now = Date.now()): SwapState {
  const s = useStore.getState();
  const keepText = s.panes.reduce((n, p) => n + (p.content?.length ?? 0), 0) <= PANE_TEXT_MAX;
  const el = chatScroller();
  return {
    at: now,
    theme: isTheme(s.theme) ? s.theme : "graphite",
    look: isLook(s.look) ? s.look : "classic",
    vault: s.vaultPath,
    conv: s.activeConversationId,
    scroll: el ? chatPlaceOf(el) : null,
    chatScrolls: tileScrollers().map((t) => ({ chat: t.dataset.chat!, ...chatPlaceOf(t) })).filter((t) => !t.atBottom),
    draft,
    panes: s.panes.map((p) => ({ file: p.file, mode: p.mode, content: keepText ? p.content : null })),
    split: s.splitDirection,
    active: Math.max(0, s.panes.findIndex((p) => p.id === s.activePaneId)),
    currentFile: s.currentFile,
    currentContent: s.currentContent.length <= PANE_TEXT_MAX ? s.currentContent : null,
    mode: s.mode,
    sizes: domMeasure().sizes,
    leftCollapsed: s.leftCollapsed,
    rightCollapsed: s.rightCollapsed,
    chatDock: !s.rightCollapsed && !s.popoutOpen,
    chatFullscreen: s.chatFullscreen,
    tiles: snapshotTiles((p) => p),
    scrolls: scrollsNow(),
    focus: focusNow(),
    expanded: treeOpen(),
  };
}

/** The file tree's open folders (its model is loaded with the tree; none when it is not). */
let treeModel: typeof import("./plugins/filetree/model") | null = null;
const treeOpen = (): string[] => (treeModel ? [...treeModel.useTree.getState().expanded] : []);
void import("./plugins/filetree/model").then((m) => (treeModel = m)).catch(() => {});

/** The same record for a restart (src/restartScreen.ts): no picture, and nothing of this window is held or told. The open
 *  files' edits are saved first and their text read again after: a minute goes by, and a sync may have changed them. */
export async function restartState(): Promise<SwapState> {
  let st = swapStateNow(null);
  try {
    if (st.vault) await (await import("./saveBeforeSend")).editorWrites.flush(st.vault);
    st = { ...st, panes: st.panes.map((p) => ({ ...p, content: null })), currentContent: null };
  } catch {
    /* an edit that could not be saved is carried as it is */
  }
  try {
    const U = await import("./unsentChats");
    const { useDraft } = await import("./plugins/composer/draft");
    return { ...st, draft: U.keptDraft(useDraft.getState()), unsent: U.unsentNow() };
  } catch {
    return st; // no composer here
  }
}

/** Before the loader swaps the bundle (main window): keep the screen's state. Never throws. */
export async function saveSwapState(okAt?: number): Promise<SwapState | null> {
  const store = ss();
  if (!store) return null;
  const st: SwapState = { ...swapStateNow(null), ...(okAt ? { okAt } : {}) };
  // The native web views on screen live on through the load and the new page adopts them (nothing reloads).
  try {
    const { keepViewsForSwap } = await import("./webView");
    await keepViewsForSwap();
  } catch {
    /* no views: nothing to keep */
  }
  // The picture first, while the screen is still exactly as Carl sees it (no more than ~2 s; without it the swap still runs).
  const shot = await screenPicture();
  // The drafts after it: what he typed while it was drawn is kept too.
  let light: Partial<SwapState> = {};
  try {
    const U = await import("./unsentChats");
    const { useDraft } = await import("./plugins/composer/draft");
    const d = U.keptDraft(useDraft.getState());
    st.draft = d;
    st.unsent = U.unsentNow();
    light = { draft: U.lightDraft(d), unsent: U.lightUnsent(st.unsent) };
  } catch {
    /* no composer here */
  }
  st.savedAt = wallClock();
  // The load that follows is on purpose: the window's leave guard (src/linkNav.ts) stands aside for it, and the frames
  // in it leave (their own beforeunload would ask), after the picture so it still shows them.
  holdForSwap();
  try {
    const { emit } = await import("@tauri-apps/api/event");
    await emit("vc-core-swapping");
  } catch {
    /* no other windows to tell */
  }
  try {
    store.setItem(SWAP_KEY, JSON.stringify(st));
  } catch {
    // Too big (pictures in the drafts, long panes): all of it in IndexedDB, and the rest without them here.
    const big = await bigRecord("put", st).then(() => true, () => false);
    try {
      store.setItem(SWAP_KEY, JSON.stringify({ ...st, ...light, big, panes: st.panes.map((p) => ({ ...p, content: null })), currentContent: null }));
    } catch {
      return null;
    }
  }
  try {
    store.removeItem(SWAP_SHOT_KEY);
    if (shot) store.setItem(SWAP_SHOT_KEY, shot);
  } catch {
    /* too big for what is left: the theme-coloured frame instead */
  }
  return st;
}

/** A record too big for sessionStorage (~5 M characters), kept whole for the one load. */
const BIG_DB = "vc-core-swap";
function bigRecord(op: "put" | "get" | "delete", st?: SwapState): Promise<SwapState | null> {
  return new Promise((done, fail) => {
    const open = indexedDB.open(BIG_DB, 1);
    setTimeout(() => fail(new Error("IndexedDB did not answer")), 3000);
    open.onupgradeneeded = () => void open.result.createObjectStore("s");
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("s", "readwrite");
      const s = tx.objectStore("s");
      const r = op === "put" ? s.put(st, "swap") : op === "get" ? s.get("swap") : s.delete("swap");
      tx.oncomplete = () => (db.close(), done(op === "get" ? ((r.result as SwapState | undefined) ?? null) : null));
      tx.onerror = tx.onabort = () => (db.close(), fail(tx.error));
    };
  });
}

/** The swap did not start (the loader refused): the frames and the leave guard come back, in every window. */
export async function cancelSwap(): Promise<void> {
  releaseSwapHold();
  void import("./webView").then((m) => m.dropSwapViews()).catch(() => {});
  try {
    ss()?.removeItem(SWAP_KEY);
    ss()?.removeItem(SWAP_SHOT_KEY);
  } catch {
    /* none */
  }
  try {
    const { emit } = await import("@tauri-apps/api/event");
    await emit("vc-core-swap-cancelled");
  } catch {
    /* no other windows */
  }
}

/** While the Ready card waits: fetch what OK's picture inlines (the fonts), when the window is idle. Never throws. */
export function warmSwapPicture(): void {
  if (typeof window === "undefined") return;
  const go = () => void import("./screenCapture").then((m) => m.warmCapture()).catch(() => {});
  if ("requestIdleCallback" in window) (window as Window & { requestIdleCallback: (f: () => void, o?: { timeout: number }) => number }).requestIdleCallback(go, { timeout: 5000 });
  else setTimeout(go, 500);
}

/** The window as Carl sees it, at its own pixels, as a data: URL; null when it can't be drawn in time. Never throws. */
async function screenPicture(): Promise<string | null> {
  try {
    if (typeof window === "undefined") return null;
    const { captureWindow, viewportSize } = await import("./screenCapture");
    const px = Math.round(viewportSize().width * (window.devicePixelRatio || 1));
    const c = await captureWindow("window", { maxWidth: Math.min(Math.max(px, 1), 4096), timeoutMs: 2000, blankFrames: true });
    const url = `data:${c.mimeType};base64,${c.data}`;
    return url.length <= SHOT_MAX_CHARS ? url : null;
  } catch {
    return null;
  }
}

/** The kept state, once (it is removed), or null when none or too old. */
export function takeSwapState(now = Date.now()): SwapState | null {
  const store = ss();
  if (!store) return null;
  let st: SwapState | null = null;
  try {
    const raw = store.getItem(SWAP_KEY);
    st = raw ? (JSON.parse(raw) as SwapState) : null;
  } catch {
    st = null;
  }
  store.removeItem(SWAP_KEY);
  return st && typeof st.at === "number" && Math.abs(now - st.at) <= SWAP_MAX_MS ? st : null;
}

/** How long the picture of the old screen takes to fade into the restored one (Carl: "a smoother transition"). Where
 *  the update changed nothing on screen the two are the same and nothing is seen to move. */
export const SWAP_FADE_MS = 150;

/** Show the new screen (index.html kept it hidden on a swap's load): it is drawn under the picture in the next frame,
 *  then the picture fades out over it. Resolves once the picture is gone. */
export function revealAfterSwap(): Promise<void> {
  if (typeof document === "undefined") return Promise.resolve();
  document.documentElement.classList.remove("vc-swapping");
  try {
    ss()?.removeItem(SWAP_SHOT_KEY);
  } catch {
    /* gone already */
  }
  const shot = document.getElementById(SWAP_SHOT_ID) as HTMLElement | null;
  if (!shot) return Promise.resolve();
  return new Promise((done) => {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        shot.style.transition = `opacity ${SWAP_FADE_MS}ms ease-out`;
        shot.style.opacity = "0";
        setTimeout(() => (shot.remove(), done()), SWAP_FADE_MS + 20);
      }),
    );
  });
}

/** The longest the screen stays behind the picture for its scrolled boxes (a long PDF laying out its pages). */
export const SCROLL_WAIT_MS = 1000;
/** A box not laid out by then (a file still loading) still goes back when it is, up to this long after the load,
 *  unless Carl scrolls, clicks or types first. */
export const SCROLL_TRY_MS = 8000;
/** Then the page is let settle (the pages at that place drawn: no change in the page for SETTLE_QUIET_MS), at most
 *  SETTLE_MAX_MS, so the picture fades into the same screen, not into blank pages that fill in after. */
export const SETTLE_QUIET_MS = 100;
export const SETTLE_MAX_MS = 600;
export function settled(el: Element | null, quietMs = SETTLE_QUIET_MS, maxMs = SETTLE_MAX_MS): Promise<void> {
  if (!el || typeof MutationObserver === "undefined") return Promise.resolve();
  return new Promise((done) => {
    let quiet: ReturnType<typeof setTimeout>;
    const finish = () => (obs.disconnect(), clearTimeout(quiet), clearTimeout(cap), done());
    const obs = new MutationObserver(() => (clearTimeout(quiet), (quiet = setTimeout(finish, quietMs))));
    obs.observe(el, { childList: true, subtree: true, attributes: true, characterData: true });
    quiet = setTimeout(finish, quietMs);
    const cap = setTimeout(finish, maxMs);
  });
}

export type RestoreDeps = {
  /** A file's text (the panes whose text was not kept). */
  read: (path: string) => Promise<string>;
  /** Wait until the vault's chats are loaded (the open chat can be picked). False: the box's list was not read, so a
   *  chat missing from ours is not known to be deleted. */
  chatsLoaded: () => Promise<boolean | void>;
  setDraft: (d: NonNullable<SwapState["draft"]>) => void;
  /** Frames to wait for the transcript to lay out before scrolling. */
  frame: () => Promise<void>;
  /** Wait (bounded) until the vault's file listing is in: it refits the file tree, so the widths go back after it. */
  filesLoaded?: () => Promise<void>;
  /** The file tree's open folders (absolute paths). */
  setExpanded?: (paths: string[]) => void;
  /** How long the screen waits for the scrolled boxes before it shows (default SCROLL_WAIT_MS). */
  scrollWaitMs?: number;
};

/** Put back what the window showed before the swap. What it can't (a file gone, a chat deleted since) is left as the
 *  new start has it. Returns what it put back, for the log. */
export async function restoreSwapState(st: SwapState, d: RestoreDeps): Promise<string[]> {
  const done: string[] = [];
  const s = useStore.getState();
  if (st.vault && s.vaultPath !== st.vault) return done; // another vault opened since: nothing of it applies
  // The tiles: this core's own record, or an older core's split and chat column turned into tiles (kept text first).
  const kept = new Map<string, string>();
  for (const p of st.panes) if (p.content !== null) kept.set(p.file, p.content);
  if (st.currentFile && st.currentContent !== null) kept.set(st.currentFile, st.currentContent);
  // (A record whose tiles were never drawn, a window with no screen: its panes, as an older core's. A record with no
  // tiles and no files is this core's empty viewer: it stays empty; as an older core's it grew a chat tile beside the
  // docked chat, 12-10.)
  const legacy = !st.tiles || (!st.tiles.tiles?.length && (st.panes.length > 0 || !!st.currentFile));
  const files = st.panes.length >= 2 ? st.panes.map((p) => p.file) : st.currentFile ? [st.currentFile] : [];
  const saved: SavedTiles = !legacy && st.tiles ? st.tiles : tilesFromLegacy({ files, modes: st.panes.length >= 2 ? st.panes.map((p) => p.mode) : undefined, stacked: st.split === "vertical", active: st.active, chat: st.conv, chat_at: st.chatFullscreen ? "full" : st.rightCollapsed ? null : "right" });
  let known: boolean | void = true;
  if (saved.tiles.some((t) => t.chat) || st.unsent?.chats.length) known = await d.chatsLoaded();
  if (st.unsent) {
    const { withChats, putDrafts } = await import("./unsentChats");
    useStore.setState((x) => ({ conversations: withChats(x.conversations, st.unsent!.chats) }));
    putDrafts(st.unsent);
  }
  const back = await restoreTiles(saved, {
    vault: st.vault ?? s.vaultPath ?? "",
    read: async (f) => kept.get(f) ?? (isWebAddress(f) ? "" : await d.read(f)),
    how: legacy ? "legacy" : "swap",
    unsure: known === false,
    ...(legacy ? { from: { coreSwap: { panes: st.panes.map((p) => p.file), split: st.split, active: st.active, currentFile: st.currentFile, conv: st.conv, rightCollapsed: st.rightCollapsed, chatFullscreen: st.chatFullscreen } } } : {}),
  }).catch(() => false);
  if (back) done.push(legacy ? "tiles (from the split)" : "tiles");
  if (back && st.mode && useStore.getState().panes.length === 0) useStore.getState().setMode(st.mode);
  useStore.setState({ leftCollapsed: st.leftCollapsed, chatFullscreen: false });
  // The docked chat panel as it was (an older core's record: open unless a tile shows the chat already).
  restoreChatDock(typeof st.chatDock === "boolean" ? st.chatDock : undefined);
  if (st.sizes) {
    // The panels open or shut and the file listing in (it refits the tree), then the widths as they were.
    await d.filesLoaded?.();
    await d.frame();
    let sized = false;
    try {
      if (st.sizes) {
        const c = { ...(st.sizes.leftPanel > 0 ? { leftPanel: st.sizes.leftPanel } : {}), ...(st.sizes.chat > 0 ? { chat: st.sizes.chat } : {}) };
        keepColumns(c, KEEP_COLUMNS_MS);
        sized = resizeColumns(c) === null;
      }
    } catch (e) {
      console.warn("[core] the widths did not go back:", e);
    }
    if (sized) {
      await d.frame();
      done.push("sizes");
    }
  }
  if (st.conv) {
    await d.chatsLoaded();
    if (useStore.getState().conversations.some((c) => c.id === st.conv)) {
      if (useStore.getState().activeConversationId !== st.conv) {
        useStore.getState().selectConversation(st.conv);
        // Picking it loads its own draft a moment later (src/tiles.ts reconcile): the kept one goes in after that.
        if (st.unsent) await import("./plugins/composer/draft").then(() => {});
      }
      done.push("chat");
    }
  }
  // The draft after the chat: picking a chat puts that chat's own draft in the composer (src/chatScope.ts).
  if (st.draft && (st.draft.input || st.draft.mentions.length || st.draft.images.length || st.draft.files.length || st.draft.picks?.length)) {
    d.setDraft(st.draft);
    done.push("draft");
  }
  // The file tree's open folders (the listing is in: it would close them on a new vault, not on this one).
  if (st.expanded?.length && d.setExpanded) {
    await d.filesLoaded?.();
    d.setExpanded(st.expanded);
    done.push("folders");
  }
  if (st.scroll) {
    await d.frame();
    if (chatScroller() && (await placeChat(chatScroller, st.scroll, d.frame))) done.push("scroll");
  }
  if (st.chatScrolls?.length) {
    const n = (await Promise.all(st.chatScrolls.map((c) => placeChat(() => tileScrollers().find((t) => t.dataset.chat === c.chat) ?? null, c, d.frame)))).filter(Boolean).length;
    done.push(`chat tiles ${n}/${st.chatScrolls.length}`);
  }
  // Every other scrolled box (the file in the viewer, the tree): what is laid out within the wait goes back before
  // the screen shows; a slower one (a long file still loading) keeps being tried for a moment after.
  if (st.scrolls?.length) {
    await d.frame();
    const back = setScrolls(st.scrolls, { ms: SCROLL_TRY_MS, frame: d.frame });
    const n = await Promise.race([back, new Promise<null>((r) => setTimeout(() => r(null), d.scrollWaitMs ?? SCROLL_WAIT_MS))]);
    done.push(n === null ? "scrolls (still going)" : `scrolls ${n}/${st.scrolls.length}`);
  }
  return done;
}

/** Main window, at start: a swap just happened here, so put the screen back, then show it. `restart`: the record an
 *  install and restart kept instead (src/restartScreen.ts). */
export async function restoreAfterSwap(restart?: SwapState): Promise<void> {
  const mark = (v: string) => typeof document !== "undefined" && document.documentElement.setAttribute("data-vc-core-swap", v);
  const raw = ss()?.getItem(SWAP_KEY);
  let st = restart ?? takeSwapState();
  if (!st) {
    mark("none");
    void revealAfterSwap();
    return;
  }
  mark("restoring");
  // Kept until all is back: when this core fails before that, the loader's previous one still finds it.
  try {
    if (raw) ss()?.setItem(SWAP_KEY, raw);
  } catch {
    /* no room: this core's to put back */
  }
  const big = st.big;
  if (big) {
    const whole = await bigRecord("get").catch(() => null);
    if (whole?.at === st.at) st = whole;
  }
  const kept = st;
  // Where the time from OK to the restored screen goes (app.coreSwap in the box's app log): the old page keeping the
  // screen, the load of the new bundle, its vault, putting things back, the page settling, the fade.
  const t: Record<string, number> = {};
  const wall = wallClock;
  const since = (x: number) => (kept.okAt ? Math.round(x - kept.okAt) : -1);
  if (kept.savedAt) t.saved = since(kept.savedAt);
  if (typeof performance !== "undefined" && performance.timeOrigin) t.load = since(performance.timeOrigin);
  t.boot = since(wall());
  const until = (ok: () => boolean, ms: number) =>
    new Promise<void>((resolve) => {
      const end = Date.now() + ms;
      const look = () => (ok() || Date.now() > end ? resolve() : setTimeout(look, 50));
      look();
    });
  try {
    await until(() => !!useStore.getState().vaultPath, 8000);
    t.vault = since(wall());
    const [{ readForPane }, draftMod, { chatsKnown }] = await Promise.all([import("./boxFiles"), import("./plugins/composer/draft"), import("./unsentChats")]);
    const carried = new Set(kept.unsent?.chats.map((c) => c.id));
    const chats = [...new Set([kept.conv, ...(kept.tiles?.tiles ?? []).map((t) => (t.chat === "main" ? null : t.chat))])].filter((id): id is string => !!id && !carried.has(id));
    const done = await restoreSwapState(kept, {
      read: (p) => readForPane(p),
      chatsLoaded: () => chatsKnown(chats, 5000),
      setDraft: (x) => draftMod.useDraft.setState({ input: x.input, mentions: x.mentions as never, images: x.images as never, files: x.files as never, picks: (x.picks ?? []) as never }),
      frame: () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
      filesLoaded: () => until(() => useStore.getState().files.length > 0, 3000),
      setExpanded: (paths) => {
        const open = (m: NonNullable<typeof treeModel>) => m.setExpanded((prev) => new Set([...prev, ...paths]));
        if (treeModel) open(treeModel);
        else void import("./plugins/filetree/model").then(open);
      },
    });
    t.restored = since(wall());
    await settled(document.getElementById("root"));
    t.settled = since(wall());
    console.info(`[core] after the swap, put back: ${done.join(", ") || "nothing"}`);
    mark(done.join(",") || "nothing");
  } catch (e) {
    mark(`failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    console.warn("[core] could not put the screen back after the swap:", e);
  } finally {
    ss()?.removeItem(SWAP_KEY);
    if (big) void bigRecord("delete").catch(() => {});
    const shown = revealAfterSwap();
    // The focused field and its caret: only once the screen is shown (a hidden field takes no focus).
    // (A field drawn a moment later, the composer coming up, is waited for; something focused meanwhile wins.)
    if (kept.focus) void (async () => {
      const end = Date.now() + 1500;
      for (;;) {
        const a = document.activeElement;
        if (a && a !== document.body && a !== document.documentElement) break;
        if (setFocus(kept.focus)) return document.documentElement.setAttribute("data-vc-core-swap-focus", "1");
        if (Date.now() > end) break;
        await new Promise((r) => requestAnimationFrame(() => r(null)));
      }
    })();
    await shown;
    t.shown = since(wall());
    try {
      const { vlog } = await import("./debugLog");
      const { viewportSize } = await import("./screenCapture");
      const v = viewportSize();
      vlog("app.coreSwap", { ...(restart ? { restart: true } : {}), ms: t, dpr: window.devicePixelRatio, w: v.width, h: v.height, put: document.documentElement.getAttribute("data-vc-core-swap") });
    } catch {
      /* the log is best effort */
    }
    // OK to the restored screen shown (the picture gone): the swap's own number (box:perf core-swap).
    if (kept.okAt) {
      const ms = Math.round((await import("./coreReady")).wallNow() - kept.okAt);
      document.documentElement.setAttribute("data-vc-core-swap-ms", String(ms));
      console.info(`[core] OK to the restored screen: ${ms} ms`);
      void import("./laptopPerf").then((m) => m.notePerf("core-swap", ms)).catch(() => {});
    }
    // The card's place says "Updated" for a moment (src/coreReady.ts showUpdated).
    if (!restart) void import("./coreReady").then((m) => m.showUpdated()).catch(() => {});
  }
}
