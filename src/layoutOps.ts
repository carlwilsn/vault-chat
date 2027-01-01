// The app's layout as data and as actions: what the screen looks like (panes and their files, split, left panel, chat,
// viewport and panel sizes) and the ops that change it. One implementation for everyone who arranges the screen:
// a plugin (api.host.layout, src/hostApi.ts) and the agent's Layout tool (server/layoutTool.ts → a "layout" signal on the
// feed → src/boxChat.ts → here). Every apply returns the layout AFTER the ops, read back from the store, never assumed.
//
// Names: the two panes of a split are "left" and "right" (src/paneLayout.ts; in a stacked split left is the top one).
// "leftPanel" is the file tree; "chat" is the right panel (or the full-screen chat).
import { isWindowTile, windowOf } from "./windows/address";
import { useStore } from "./store";
import { onZoomMoved } from "./plugins/viewer/zoom";
import { PANE_SIDES, relToVault, sideOf } from "./paneLayout";
import { isBoxPath, readForPane } from "./boxFiles";
import { SPOTS, leaveApp, spotName, rectEq, zoomTile, setWebBar, webBarHidden, closeTile, ensureChatTile, ensureTilesStarted, fileTilesInPlace, fillTile, findLeaf, findSlot, focusTile, moveTile, newChatAt, openAt, openBeside, openFilling, openFree, chatsUnder, placeKeeping, chatsCovered, restoreTiles, restoredFrom, setSplit, takeMigration, tileAtSide, tilesFromLegacy, tileOfPane, tilesForLayout, useTiles, type Rect, type SavedTiles, type TileWhat } from "./tiles";
import type { HostLayout, LayoutOp, LayoutOpResult, LayoutResult, PaneSide, WebPageSeen } from "./layoutTypes";
import { isPicking, isWebAddress, navigateWebPane, openWebInPane, paneKey, webPageAct } from "./webPane";
import { signOutOfSites } from "./webProfile";
import { chatsListShown, openChatDock, restoreChatDock, toggleChatDock, toggleChatsList } from "./chatDock";
import { onSettingsChanged, saveSetting, setting } from "./settings";
import { closeWindow, openWindow } from "./newWindow";
import { isSecondWindow, windowNo } from "./windowKind";
export type { HostLayout, LayoutOp, LayoutOpResult, LayoutResult, WebPageSeen } from "./layoutTypes";

export const LAYOUT_OPS = ["openLeftPanel", "closeLeftPanel", "openRightPanel", "closeRightPanel", "closePane", "openInPane", "webPage", "split", "focus", "chatSidebar", "resize", "signOutOfSites", "moveTile", "zoom", "page", "newChat", "autoHideTitleBar", "webBar", "newWindow", "closeWindow", "background"] as const;

/** The outer split's own resize (Allotment's, registered by src/App.tsx): what dragging a sash does, in pixels per column. */
let outerResize: ((sizes: number[]) => void) | null = null;
export function registerOuterResize(fn: (sizes: number[]) => void): () => void {
  outerResize = fn;
  return () => {
    if (outerResize === fn) outerResize = null;
  };
}

/**
 * At start, the tiles the box kept for this vault (GET /api/v2/layout; src/tiles.ts restoreTiles), unless a core swap
 * already put this window's own back. An older layout kept there (a split, the chat column) becomes tiles once
 * (tilesFromLegacy); the box backs it up when it hears of it. Never throws.
 */
export async function restoreKeptTiles(get: () => Promise<{ layout?: unknown } | null>, vault: string): Promise<string> {
  try {
    if (restoredFrom()) return `already put back (${restoredFrom()})`;
    const r = await get();
    const l = (r?.layout ?? null) as (Partial<HostLayout> & { tiles?: unknown; tileSplit?: SavedTiles["tileSplit"] }) | null;
    if (!l || restoredFrom()) return "nothing kept";
    // The chats first (a chat tile names one).
    const { chatsKnown } = await import("./unsentChats");
    const ids = Array.isArray(l.tiles) ? (l.tiles as SavedTiles["tiles"]).flatMap((t) => (t.chat && t.chat !== "main" ? [t.chat] : [])) : [];
    const known = await chatsKnown(ids, 8_000);
    if (restoredFrom()) return `already put back (${restoredFrom()})`;
    const read = readForPane;
    if (Array.isArray(l.tiles)) {
      const ok = await restoreTiles({ tiles: l.tiles as SavedTiles["tiles"], tileSplit: l.tileSplit }, { vault, read, how: "box", unsure: !known });
      // The docked chat panel as kept (a layout from before it: restoreChatDock decides).
      restoreChatDock(typeof l.chatPanel?.open === "boolean" ? l.chatPanel.open : undefined);
      return ok ? "tiles put back" : "the kept tiles did not fit";
    }
    if (!Array.isArray(l.panes)) return "nothing kept";
    const files = l.panes.map((p) => ("file" in p ? p.file : p.url)).filter((f): f is string => typeof f === "string" && !!f);
    const active = Math.max(0, l.panes.findIndex((p) => p.active));
    const chat = useStore.getState().activeConversationId;
    const saved = tilesFromLegacy({ files, stacked: l.direction === "stacked", active, chat, chat_at: (l as { chatFullscreen?: boolean }).chatFullscreen ? "full" : l.rightPanelOpen ? "right" : null });
    if (!saved.tiles.length) return "nothing kept";
    const ok = await restoreTiles(saved, { vault, read, how: "legacy", from: { box: l } });
    restoreChatDock(undefined);
    return ok ? "the older layout became tiles" : "the older layout did not fit";
  } catch (e) {
    return `not put back: ${(e as Error).message}`;
  }
}

/**
 * Tell the box the layout when it changes, whoever changed it (a sash dragged, a panel toggled, a file opened): the
 * workspace noun's state and its watch (server/model/workspace.ts). Compared as read back; sent at most every 300 ms.
 * Returns the undo.
 */
export function pushLayoutChanges(post: (layout: HostLayout, migratedFrom?: unknown) => void, measure: () => Pick<HostLayout, "viewport" | "sizes"> = domMeasure, postFirst = false): () => void {
  let last = "";
  let t: ReturnType<typeof setTimeout> | null = null;
  const check = () => {
    t = null;
    const l = readLayout(measure);
    const j = JSON.stringify(l);
    if (j === last) return;
    const first = last === "";
    last = j;
    if (!first || postFirst) {
      const m = takeMigration();
      post(l, ...(m !== null ? [m] : []));
    }
  };
  const soon = () => {
    if (!t) t = setTimeout(check, 300);
  };
  try {
    check();
  } catch {
    /* no screen to read here (a test, a headless app) */
  }
  const offStore = useStore.subscribe(soon);
  const onWin = () => soon();
  const win = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
  win?.addEventListener("resize", onWin);
  const offSash = onSashMoved(soon);
  const offTiles = useTiles.subscribe(soon);
  // A PDF's or image's own zoom (its buttons, Ctrl+wheel, a pinch, Ctrl+= on its tile): layout.tiles[].zoom.
  const offZoom = onZoomMoved(soon);
  const offSettings = onSettingsChanged(soon);
  return () => {
    offZoom();
    offSettings();
    offStore();
    offSash();
    offTiles();
    win?.removeEventListener("resize", onWin);
    if (t) clearTimeout(t);
  };
}

/** The tile area narrower than this (dragging the docked chat's edge left, or resize {chat}) collapses to 0: the chat
 *  takes the whole window (Carl 11-26); dragging the edge back out past it brings the tiles back. Half their minimum. */
export const TILES_SNAP = 100;

const sashFns = new Set<() => void>();
/** As dragging the sashes: the file tree's and the chat's widths (a width left out stays), the viewer takes the rest.
 *  Returns why it can't, or null. */
export function resizeColumns(c: { leftPanel?: number; chat?: number }, measure: () => Pick<HostLayout, "viewport" | "sizes"> = domMeasure): string | null {
  const m = measure();
  if (!outerResize || !m.sizes || !m.viewport) return "the columns can't be resized here (full-screen chat, or no split on screen)";
  const left = typeof c.leftPanel === "number" ? Math.max(0, c.leftPanel) : m.sizes.leftPanel;
  const chat = typeof c.chat === "number" ? Math.max(0, c.chat) : m.sizes.chat;
  const total = m.sizes.leftPanel + m.sizes.viewer + m.sizes.chat;
  // A chat wide enough to leave the tiles less than TILES_SNAP takes it all (the tiles collapse, as dragging past it).
  const rest = total - left - chat;
  outerResize(rest < TILES_SNAP ? [left, 0, total - left] : [left, Math.max(340, rest), chat]);
  return null;
}

/**
 * The outer columns [files, tiles, chat] for a window whose columns add up to `total` px, after it was resized (Windows
 * Snap to half or a quarter of the screen and back, maximize / restore, another monitor): each side column at the width
 * Carl gave it (`want`; 0 = hidden), up to its cap, shrunk only as far as the tiles' minimum needs, each down to its own
 * minimum in proportion to its room above it; the tiles take the rest. Without it a window snapped to half left the
 * side columns at their minimums for good (the tiles took all the room when it grew back).
 */
export function fitColumns(
  total: number,
  want: { left: number; chat: number },
  lim: { leftMin: number; leftMax: number; chatMin: number; tilesMin: number },
): [number, number, number] {
  let left = want.left > 0 ? Math.max(lim.leftMin, Math.min(lim.leftMax, want.left)) : 0;
  let chat = want.chat > 0 ? Math.max(lim.chatMin, want.chat) : 0;
  const over = left + chat + lim.tilesMin - total;
  if (over > 0) {
    const roomL = left > 0 ? left - lim.leftMin : 0;
    const roomC = chat > 0 ? chat - lim.chatMin : 0;
    const room = roomL + roomC;
    if (room > 0) {
      const take = Math.min(over, room);
      const takeL = Math.round((take * roomL) / room);
      left -= takeL;
      chat -= take - takeL;
    }
  }
  left = Math.round(left);
  chat = Math.round(chat);
  return [left, Math.max(0, Math.round(total) - left - chat), chat];
}

// Column widths a core swap put back (src/coreSwap.ts): the new window's first file listing refits the file tree
// (src/App.tsx resets the columns when its fit width changes), which would undo them; for a short while after the
// swap the refit puts them back instead.
let keptColumns: { leftPanel?: number; chat?: number; until: number } | null = null;
export function keepColumns(c: { leftPanel?: number; chat?: number }, ms: number, now = Date.now()): void {
  keptColumns = { ...c, until: now + ms };
}
/** After the columns were reset (src/App.tsx): the kept widths again, while they are kept. True when it did. */
export function reapplyKeptColumns(now = Date.now()): boolean {
  if (!keptColumns || now > keptColumns.until) {
    keptColumns = null;
    return false;
  }
  return resizeColumns(keptColumns) === null;
}

// The viewer's own split (two panes, src/MarkdownArea.tsx): its sizes, as its sash leaves them.
let paneSplitResize: ((sizes: number[]) => void) | null = null;
export function registerPaneSplitResize(fn: (sizes: number[]) => void): () => void {
  paneSplitResize = fn;
  return () => {
    if (paneSplitResize === fn) paneSplitResize = null;
  };
}
/** The two panes' sizes in pixels (widths side by side, heights stacked), or null when the viewer is not split. */
export function paneSplitSizes(): number[] | null {
  if (typeof document === "undefined") return null;
  try {
    const split = document.querySelector('[data-el="markdown-area"] .split-view');
    const views = split ? [...split.querySelectorAll(":scope > .split-view-container > .split-view-view")] : [];
    if (views.length !== 2) return null;
    const vertical = split!.classList.contains("split-view-vertical");
    return views.map((v) => Math.round(vertical ? v.getBoundingClientRect().height : v.getBoundingClientRect().width));
  } catch {
    return null;
  }
}
/** The viewer's split to these sizes, as dragging its sash. False when there is no split on screen. */
export function resizePaneSplit(sizes: number[]): boolean {
  if (!paneSplitResize || sizes.length !== 2) return false;
  paneSplitResize(sizes);
  return true;
}

/** The outer split's columns changed size (Allotment's onChange, src/App.tsx). */
export function sashMoved(): void {
  for (const f of [...sashFns]) f();
}
export function onSashMoved(fn: () => void): () => void {
  sashFns.add(fn);
  return () => void sashFns.delete(fn);
}

/** What applying needs from outside the store: putting a file in a pane (it must be read; the agent's path syncs first). */
export type LayoutIO = {
  openInPane(path: string, pane: PaneSide): Promise<{ ok: boolean; note?: string; error?: string }>;
  /** The agent's: a chat tile never closes to make room, unless he asked for that (`replace: true`). */
  keepChats?: boolean;
  /** Measures the screen (default: the DOM). */
  measure?: () => Pick<HostLayout, "viewport" | "sizes">;
};

/** The columns of the app's outer split, from the DOM (Allotment's views, in order: tree, viewer, chat). */
export function domMeasure(): Pick<HostLayout, "viewport" | "sizes"> {
  if (typeof window === "undefined" || typeof document === "undefined") return { viewport: null, sizes: null };
  const viewport = { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) };
  try {
    const outer = document.querySelector(".split-view-horizontal, .split-view");
    const views = outer ? [...outer.querySelectorAll(":scope > .split-view-container > .split-view-view")] : [];
    const w = (el: Element | undefined) => (el ? Math.round(el.getBoundingClientRect().width) : 0);
    if (views.length >= 2) return { viewport, sizes: { leftPanel: w(views[0]), viewer: w(views[1]), chat: w(views[2]) } };
  } catch {
    /* no layout engine: the viewport alone */
  }
  return { viewport, sizes: null };
}

/** The layout now, read from the store. */
export function readLayout(measure: () => Pick<HostLayout, "viewport" | "sizes"> = domMeasure): HostLayout {
  ensureTilesStarted();
  const s = useStore.getState();
  const vault = s.vaultPath;
  const split = s.panes.length >= 2;
  // A pane's content: a vault file, or a web page (its address, and its title when the page said it).
  // picking: its Select is on, waiting for Carl's click on the page.
  const content = (f: string, key: string) =>
    isWebAddress(f)
      ? { url: f, ...(s.webTitles[f] ? { title: s.webTitles[f] } : {}), ...(s.webPages[f] ? { page: { ...s.webPages[f], main: undefined } } : {}), ...(isPicking(key) ? { picking: true } : {}), ...(barHiddenOf(key) ? { barHidden: true } : {}) }
      : isWindowTile(f)
        ? { file: f, window: windowOf(f)?.title }
        : { file: relToVault(vault, f), ...(s.webPages[f]?.elements ? { page: s.webPages[f] } : {}) };
  // Two or more files: in place order (the tiles'), "left" and "right" the first two (src/tiles.ts tileAtSide).
  const inPlace = fileTilesInPlace().map((l) => s.panes.find((p) => p.id === l.content.paneId)).filter((p): p is (typeof s.panes)[number] => !!p);
  const panes: HostLayout["panes"] = split
    ? (inPlace.length >= 2 ? inPlace : s.panes).slice(0, 2).map((p, i) => ({ side: PANE_SIDES[i]!, ...content(p.file, paneKey(p.id)), active: p.id === s.activePaneId }))
    : s.currentFile
      ? [{ side: "single" as const, ...content(s.currentFile, paneKey(null)), active: true }]
      : [];
  const activePane = split ? sideOf(s, s.activePaneId) : s.currentFile ? "single" : null;
  const web = isWebAddress(s.currentFile);
  return {
    ...(isSecondWindow ? { window: windowNo } : {}),
    split,
    direction: split ? (s.splitDirection === "vertical" ? "stacked" : "side-by-side") : null,
    panes,
    currentFile: s.currentFile && !web ? relToVault(vault, s.currentFile) : null,
    ...(web ? { currentUrl: s.currentFile! } : {}),
    activePane,
    leftPanelOpen: !s.leftCollapsed,
    rightPanelOpen: !s.rightCollapsed && !s.popoutOpen,
    chatPoppedOut: s.popoutOpen,
    chatSidebarOpen: chatsListShown(s),
    // The docked chat panel (right of the tiles): open, the chat list's overlay shown, the chat it shows.
    chatPanel: { open: !s.rightCollapsed && !s.popoutOpen, list: chatsListShown(s), chat: s.activeConversationId },
    titleBarAutoHide: setting("titleBarAutoHide") === true,
    tiles: tilesForLayout((p) => relToVault(vault, p)),
    tileSplit: { ...useTiles.getState().split },
    ...measure(),
    ...(s.webDownloads.length ? { downloads: s.webDownloads } : {}),
    ...(s.webSignedOut ? { sitesSignedOut: s.webSignedOut } : {}),
    ...(s.webBackground.length ? { background: s.webBackground } : {}),
    // (A few seconds, so a layout pushed right behind the answer does not take it away.)
    ...(appRead && Date.now() - Date.parse(appRead.at) < 5000 ? { app: { page: appRead } } : {}),
  };
}

/** The app's own window as this action's webPage {pane: "app"} read it: in its answer, gone with the next action. */
let appRead: WebPageSeen | null = null;

/** A web pane's tile has its title row hidden (src/tiles.ts setWebBar). */
const barHiddenOf = (key: string) => webBarHidden(findSlot(useTiles.getState().slots, tileOfPane(key === paneKey(null) ? null : key)?.id ?? null));

const sideOk = (v: unknown): v is PaneSide => PANE_SIDES.includes(v as PaneSide);
const done = (note?: string) => ({ ok: true, ...(note ? { note } : {}) });
const no = (error: string) => ({ ok: false, error });

const NO_ROOM = "no free place on screen: nothing was opened, nothing of his was closed. Give the tile it may replace (tile: a file he is done with, never a chat), or ask him which";

/** His chat would close under what the agent opens: refused, and what to do instead. */
function chatKept(op: LayoutOp & { op: "openInPane" }, io: LayoutIO, what: TileWhat): Omit<LayoutOpResult, "op"> | null {
  const o = op as { spot?: string; tile?: string; replace?: boolean };
  if (!io.keepChats || o.replace === true || (!o.spot && !o.tile)) return null;
  const gone = chatsCovered(what, o.spot === "full" ? null : o.spot ? SPOTS[o.spot as keyof typeof SPOTS] : o.tile!);
  return gone.length ? no(`a chat of his is there (${gone.join(", ")}) and would close: nothing was opened. Leave out spot and tile: it takes a free place and nothing closes. Only when he asked for it in the chat's place: replace: true`) : null;
}
/** The same for a tile the agent moves. */
function chatInTheWay(id: string, to: Rect, io: LayoutIO, asked?: boolean): ReturnType<typeof no> | null {
  const gone = io.keepChats && !asked ? chatsUnder(id, to) : [];
  return gone.length ? no(`a chat of his is there (${gone.join(", ")}) and would close: nothing was moved. Move the chat first, or give this another spot. Only when he asked for the chat to go: replace: true`) : null;
}
/** Next to a tile. The agent's closes nothing of his for it: a free place, else none. */
function putBeside(what: TileWhat, from: string, io: LayoutIO): Omit<LayoutOpResult, "op"> {
  if (!findSlot(useTiles.getState().slots, from)) return no(`no tile "${from}" (see the layout's tiles)`);
  return (io.keepChats ? openFree(what) : openBeside(what, from)) ? done() : no(io.keepChats ? NO_ROOM : "it can't go there");
}

async function applyOne(op: LayoutOp, io: LayoutIO): Promise<{ ok: boolean; note?: string; error?: string }> {
  const st = () => useStore.getState();
  switch (op.op) {
    case "openLeftPanel":
    case "closeLeftPanel": {
      const open = op.op === "openLeftPanel";
      if (st().leftCollapsed === !open) return done(`the left panel was already ${open ? "open" : "closed"}`);
      st().toggleLeft();
      return done();
    }
    case "openRightPanel":
    case "closeRightPanel": {
      // The right panel is the docked chat panel (src/chatDock.ts); the chat list is chatSidebar.
      const open = op.op === "openRightPanel";
      if (st().popoutOpen) return no("the chat is popped out into its own window; it has no right panel");
      if (st().rightCollapsed === !open) return done(`the chat panel was already ${open ? "open" : "closed"}`);
      // Opened while its chat is in a tile: the tile stays, the dock opens on a new chat in that place (as Ctrl+Shift+B).
      toggleChatDock(open);
      return done();
    }
    case "closePane": {
      if (op.tile) return closeTile(op.tile) ? done() : no(`no tile "${op.tile}" (see the layout's tiles)`);
      if (op.pane !== undefined && !sideOk(op.pane)) return no(`pane is "left" or "right", not "${String((op as { pane?: unknown }).pane)}"`);
      const s = st();
      if (s.panes.length < 2) {
        // One file: it closes (as its tile's Close does), when no side was named.
        if (op.pane) return no("there is no split: only one file is open, so there is no second pane to close (leave pane out to close it, or name its tile)");
        const one = tileOfPane(null);
        if (!one) return done("no file was open");
        closeTile(one.id);
        return done();
      }
      if (!op.pane) return no('closePane with several files open needs pane: "left" or "right", or tile');
      const t = tileAtSide(op.pane);
      if (!t) return no(`no ${op.pane} pane`);
      closeTile(t.id);
      return done();
    }
    case "openInPane": {
      if (op.pane !== undefined && !sideOk(op.pane)) return no(`pane is "left" or "right", not "${String((op as { pane?: unknown }).pane)}"`);
      if ("laptopWindow" in op) {
        if (op.spot && op.spot !== "full" && !(op.spot in SPOTS)) return no(`spot is one of full, ${Object.keys(SPOTS).join(", ")}`);
        const { openNamedWindow } = await import("./windows/open");
        return openNamedWindow(op.laptopWindow, op).then((title) => done(`showing "${title}"`), (e: Error) => no(e.message));
      }
      if ("url" in op && op.url !== undefined) {
        if (!isWebAddress(op.url)) return no("openInPane's url is an http(s) address");
        // a web tile (its id) goes to the url, as its address bar's Enter; a file's closes for it.
        if (op.tile) {
          const c = findSlot(useTiles.getState().slots, op.tile)?.content;
          if (c?.type !== "file") return no(`no file or web tile "${op.tile}" (see the layout's tiles)`);
          const cur = c.paneId ? st().panes.find((p) => p.id === c.paneId)?.file : st().currentFile;
          if (!cur || !isWebAddress(cur)) return openAt({ file: op.url.trim(), text: "" }, op.tile) ? done() : no("it can't go there");
          leaveApp(c.paneId, op.url.trim());
          navigateWebPane(c.paneId, op.url.trim());
          return done();
        }
        if (op.spot) {
          // In a spot, as a drop there (a link dragged from its popover: src/LinkChoice.tsx).
          if (op.spot !== "full" && !(op.spot in SPOTS)) return no(`spot is one of full, ${Object.keys(SPOTS).join(", ")}`);
          const what = { file: op.url.trim(), text: "" };
          const kept = chatKept(op, io, what);
          if (kept) return kept;
          if (op.spot === "full") return openFilling(what), done();
          return openAt(what, SPOTS[op.spot]) ? done() : no("it can't go there");
        }
        if (op.beside) return putBeside({ file: op.url.trim(), text: "" }, op.beside, io);
        if (!op.pane) return placeKeeping({ file: op.url.trim(), text: "" }) ? done() : no(NO_ROOM);
        const r = openWebInPane(op.url.trim(), op.pane);
        return r.error === undefined ? done(r.landed) : no(r.error);
      }
      if (op.chat || op.tile || op.spot || op.beside || (!op.pane && op.path)) {
        // a file or a chat in a spot (a half, a quarter or full, as a drag there; or a spot's id: in it);
        // neither: where new things go (an empty spot, else the whole viewer). No stacking: what it covers closes.
        if (op.tile && !findSlot(useTiles.getState().slots, op.tile)) return no(`no tile "${op.tile}" (see the layout's tiles)`);
        if (op.spot && op.spot !== "full" && !(op.spot in SPOTS)) return no(`spot is one of full, ${Object.keys(SPOTS).join(", ")}`);
        let what: TileWhat;
        if (op.chat) {
          if (op.chat !== "main" && !st().conversations.some((c) => c.id === op.chat)) return no(`no chat "${op.chat}"`);
          what = { chat: op.chat };
        } else if (typeof op.path === "string" && op.path) {
          const vault = st().vaultPath ?? "";
          const abs = /^([a-zA-Z]:)?[\\/]/.test(op.path) || isBoxPath(op.path) ? op.path : `${vault.replace(/[\\/]+$/, "")}/${op.path}`;
          // This disk's copy, else the box's (not synced yet, or machine-local: .vault-chat/local/), as a chat's page.
          what = { file: abs, text: await readForPane(abs) };
        } else return no("openInPane needs a path or a chat");
        const kept = chatKept(op, io, what);
        if (kept) return kept;
        if (op.beside) return putBeside(what, op.beside, io);
        if (op.spot === "full") return openFilling(what), done();
        if (op.spot) return openAt(what, SPOTS[op.spot]) ? done() : no("it can't go there");
        if (op.tile) return openAt(what, op.tile) ? done() : no("it can't go there");
        return placeKeeping(what) ? done() : no(NO_ROOM);
      }
      const path = (op as { path?: unknown }).path;
      if (typeof path !== "string" || !path) return no("openInPane needs a path (a vault file) or a url (a web page)");
      if (!op.pane) return no('openInPane of a file needs pane: "left" or "right"');
      return io.openInPane(path, op.pane);
    }
    case "webPage": {
      if (op.pane !== undefined && op.pane !== "app" && !sideOk(op.pane)) return no(`pane is "left", "right" or "app", not "${String((op as { pane?: unknown }).pane)}"`);
      if (op.pane !== undefined && op.id !== undefined) return no("webPage takes pane (a page on screen) or id (a page in the background), not both");
      const r = await webPageAct(op.do, op.pane, op.url, op);
      if (op.pane === "app") appRead = (await import("./appDrive")).takeAppSeen();
      return r;
    }
    case "split": {
      const s = st();
      if (op.on) return s.panes.length >= 2 ? done("already split") : no("a split needs two files: openInPane a second file with the other pane");
      if (s.panes.length < 2) return done("already not split");
      // Off: the active file's tile fills the viewer (the others close, as a drop in the center).
      const keep = tileOfPane(s.activePaneId ?? s.panes[0]!.id);
      const kept = keep && chatInTheWay(keep.id, { x: 0, y: 0, w: 2, h: 2 }, io);
      if (kept) return kept;
      if (keep) fillTile(keep.id);
      return done();
    }
    case "focus": {
      const s = st();
      if (op.target === "chat") {
        if (s.popoutOpen) return no("the chat is popped out into its own window");
        if (s.activeConversationId) ensureChatTile(s.activeConversationId);
        if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new CustomEvent("vc-focus-composer"));
        return done();
      }
      if (findSlot(useTiles.getState().slots, op.target)) return focusTile(op.target), done();
      if (!sideOk(op.target)) return no(`focus is "left", "right" or "chat", not "${String((op as { target?: unknown }).target)}"`);
      if (s.panes.length < 2) return no("there is no split: only one file is open");
      const t = tileAtSide(op.target);
      if (!t) return no(`no ${op.target} pane`);
      focusTile(t.id);
      return done();
    }
    case "page": {
      // Settings and Notes are modals over everything (never tiles), as their title-bar buttons.
      const s = st();
      if (op.page === "settings") s.setShowSettings(!!op.open);
      else if (op.page === "notes") s.setShowNotesPanel(!!op.open);
      else return no('page is "settings" or "notes"');
      return done();
    }
    case "moveTile": {
      // As dragging a tile to an edge, a corner or the center: it takes that half, quarter or the whole viewer; the
      // tiles it covers close (no stacking), its old spot is left empty.
      if (!findLeaf(useTiles.getState().slots, op.tile)) return no(`no tile "${String(op.tile)}" (see the layout's tiles)`);
      if (op.spot !== "full" && !(op.spot in SPOTS)) return no(`spot is one of full, ${Object.keys(SPOTS).join(", ")}`);
      const to = op.spot === "full" ? { x: 0, y: 0, w: 2, h: 2 } : SPOTS[op.spot];
      const kept = chatInTheWay(op.tile, to, io, op.replace);
      if (kept) return kept;
      if (moveTile(op.tile, to)) return done();
      return rectEq(findSlot(useTiles.getState().slots, op.tile)!.rect, to) ? done(`it is in ${op.spot} already`) : no(`it can't go to ${op.spot} (three columns come only from two halves, for something new; in three columns, only columns, their halves or full; at most 4 spots)`);
    }
    case "zoom": {
      // As Ctrl+= / Ctrl+- / Ctrl+0 on that tile: its content, not the app.
      const id = op.tile ?? useTiles.getState().focused;
      if (!findLeaf(useTiles.getState().slots, id)) return no(`no tile "${String(op.tile ?? "focused")}" (see the layout's tiles)`);
      const z = zoomTile(id, op.zoom);
      return z === null ? no('zoom is "in", "out", "reset" or a factor > 0') : done(`zoom ${z}`);
    }
    case "newChat": {
      const cc = await import("./chat-controller");
      if (op.tile) {
        if (findSlot(useTiles.getState().slots, op.tile)?.content?.type !== "chat") return no(`"${op.tile}" is not a chat tile (see the layout's tiles)`);
        return cc.newChatInTile(op.tile) ? done() : no("no new chat");
      }
      if (op.spot && op.spot !== "full" && !(op.spot in SPOTS)) return no(`spot is one of full, ${Object.keys(SPOTS).join(", ")}`);
      const place = op.place ?? null;
      const at = op.spot === "full" ? { fill: true as const } : op.spot ? { rect: SPOTS[op.spot] } : null;
      if (at) newChatAt(() => cc.newChatIn(place), at);
      else {
        // No spot: the new chat is the docked chat panel's (as the chat list's New chat), which opens.
        cc.newChatIn(place);
        openChatDock();
      }
      return done();
    }
    case "autoHideTitleBar": {
      if (typeof op.on !== "boolean") return no("autoHideTitleBar needs on: true or false");
      if ((setting("titleBarAutoHide") === true) === op.on) return done(`the title bar was already ${op.on ? "auto-hidden" : "shown"}`);
      const why = await saveSetting("titleBarAutoHide", op.on);
      return why ? no(why) : done();
    }
    case "webBar": {
      // As the web tile's title row right-click Hide bar / Show bar.
      if (typeof op.hidden !== "boolean") return no("webBar needs hidden: true or false");
      if (op.pane !== undefined && !sideOk(op.pane)) return no('webBar\'s pane is "left" or "right"');
      const id = op.tile ?? (op.pane ? tileAtSide(op.pane)?.id : useTiles.getState().focused) ?? null;
      const why = setWebBar(id, op.hidden);
      return why ? no(why) : done();
    }
    case "chatSidebar": {
      // The chat list's overlay over the docked chat panel, as Ctrl+Shift+C (only the overlay: the panel stays as it is).
      if (chatsListShown() === !!op.open) return done(`the list was already ${op.open ? "open" : "closed"}`);
      toggleChatsList(!!op.open);
      return done();
    }
    case "resize": {
      // the lines between spots, as dragging their dividers (a spot dragged away is not collapsed here).
      if (op.tiles) {
        // x alone: the line between the sides in both rows; with xb: the top row's (x) and the bottom row's (xb).
        setSplit(op.tiles.x !== undefined && op.tiles.xb === undefined ? { ...op.tiles, xb: op.tiles.x } : op.tiles);
        if (op.leftPanel === undefined && op.chat === undefined) return done();
      }
      const why = resizeColumns({ leftPanel: op.leftPanel, chat: op.chat }, io.measure);
      return why ? no(why) : done();
    }
    case "newWindow":
      // The main window opens it (a New window's own button is not drawn).
      return openWindow();
    case "closeWindow":
      return closeWindow(op.window ?? (isSecondWindow ? windowNo : undefined));
    case "background": {
      // A page kept playing with no tile (src/webBackground.ts), loaded when used (it pulls in the native views).
      if (op.pane !== undefined && !sideOk(op.pane)) return no(`pane is "left" or "right", not "${String((op as { pane?: unknown }).pane)}"`);
      return (await import("./webBackground")).backgroundAct(op.do, { url: op.url, play: op.play, pane: op.pane, id: op.id });
    }
    case "signOutOfSites": {
      const r = await signOutOfSites("agent");
      return r.ok ? done(r.note) : no(r.error ?? "not signed out");
    }
    default:
      return no(`unknown layout op "${String((op as { op?: unknown }).op)}" (${LAYOUT_OPS.join(", ")})`);
  }
}

/** Apply the ops in order (a failed one is reported and the rest still run), then read the layout back. */
export async function applyLayoutOps(ops: LayoutOp[], io: LayoutIO): Promise<LayoutResult> {
  ensureTilesStarted();
  const results: LayoutOpResult[] = [];
  if (ops.length) appRead = null;
  for (const op of ops) {
    let r: Omit<LayoutOpResult, "op">;
    try {
      r = await applyOne(op, io);
    } catch (e) {
      r = no((e as Error)?.message ?? String(e));
    }
    results.push({ op: String((op as { op?: unknown })?.op), ...r });
  }
  // Let the store's change reach the screen (Allotment resizes) before the sizes are read.
  if (typeof requestAnimationFrame === "function") await new Promise<void>((res) => requestAnimationFrame(() => setTimeout(res, 60)));
  return { ok: results.every((r) => r.ok), results, layout: readLayout(io.measure) };
}

/** Carl dropping a page from a chat on a spot (its header bar dragged: src/tileDrag.ts startPageDrag; the drop:
 *  src/TileArea.tsx): the agent's own openInPane there, so it is read the same way (this disk, else the box's copy:
 *  boxFiles.ts readForPane) and lands the same. `fill`: the center box, the whole viewer. */
export function pageDropOp(path: string, spot: Rect, fill = false): LayoutOp {
  return { op: "openInPane", path: relToVault(useStore.getState().vaultPath, path), spot: fill ? "full" : spotName(spot) };
}
export function dropPage(path: string, spot: Rect, fill = false): Promise<LayoutResult> {
  return applyLayoutOps([pageDropOp(path, spot, fill)], { openInPane: async () => no("a drop names a spot, not a pane") });
}

/** Carl dropping a link on a spot (its popover's "Open in vault-chat" dragged: src/LinkChoice.tsx): the agent's own
 *  openInPane {url, spot}. `fill`: the center box, the whole viewer. */
export function webDropOp(url: string, spot: Rect, fill = false): LayoutOp {
  return { op: "openInPane", url, spot: fill ? "full" : spotName(spot) };
}
export function dropWeb(url: string, spot: Rect, fill = false): Promise<LayoutResult> {
  return applyLayoutOps([webDropOp(url, spot, fill)], { openInPane: async () => no("a drop names a spot, not a pane") });
}

/** A line for the agent / a log: what the layout is. */
export function layoutText(l: HostLayout): string {
  const seen = (p: { page?: WebPageSeen }) =>
    p.page ? ` (${p.page.textLength} chars of text${p.page.elements ? `, ${p.page.elementCount ?? p.page.elements.length} elements` : ""}${p.page.errors ? `, ${p.page.errors.length} errors` : ""}${p.page.failed ? `, ${p.page.failed.length} failed requests` : ""})` : "";
  const what = (p: HostLayout["panes"][number]) => ("url" in p ? `page ${p.url}${p.title ? ` "${p.title}"` : ""}${seen(p)}` : p.file);
  const one = l.panes[0];
  const where = l.split ? `split ${l.direction}: ${l.panes.map((p) => `${p.side}=${what(p)}${p.active ? " (active)" : ""}`).join(", ")}` : one ? ("url" in one ? `one web ${what(one)}` : `one file: ${one.file}`) : "nothing open in the viewer";
  const chat = l.chatPoppedOut ? "chat popped out" : `chat panel ${l.rightPanelOpen ? `open${l.chatPanel?.chat ? ` (chat ${l.chatPanel.chat}${l.chatPanel.list ? ", list shown" : ""})` : ""}` : "closed"}`;
  const size = l.viewport ? `; window ${l.viewport.width}x${l.viewport.height}${l.sizes ? ` (left panel ${l.sizes.leftPanel}px, viewer ${l.sizes.viewer}px, chat ${l.sizes.chat}px)` : ""}` : "";
  const bg = l.background?.length ? `; in the background: ${l.background.map((b) => `${b.title ? `"${b.title}"` : b.url} ${b.playing ? "playing" : b.playing === false ? `not playing${b.blocked ? `: ${b.blocked}` : ""}` : "no media"} (id ${b.id})`).join(", ")}` : "";
  return `${l.window ? `window ${l.window}: ` : ""}${where}${bg}; left panel ${l.leftPanelOpen ? "open" : "closed"}; ${chat}${size}`;
}
