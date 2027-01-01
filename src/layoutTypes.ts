// The layout's data shapes (src/layoutOps.ts reads and changes the screen): no imports, so a host that only names them
// (the plugin host API, src/hostApi.ts) does not pull in the app.

/** The two panes of a split ("left" is the top one when stacked). */
export type PaneSide = "left" | "right";
/** A Snap spot of the viewer: a half or a quarter; full: the whole viewer (every other tile closes, as a drop in its
 *  center box). */
export type TileSpot = "full" | "left" | "right" | "top" | "bottom" | "top-left" | "top-right" | "bottom-left" | "bottom-right"
  /** three columns (from two halves side by side) and a column's top / bottom half */
  | "left-third" | "middle-third" | "right-third" | "top-left-third" | "bottom-left-third" | "top-middle-third" | "bottom-middle-third" | "top-right-third" | "bottom-right-third";

export type LayoutOp =
  | { op: "openLeftPanel" }
  | { op: "closeLeftPanel" }
  | { op: "openRightPanel" }
  | { op: "closeRightPanel" }
  // A pane is also any tile (its id, from `tiles`; closing a tile leaves its spot empty, closing an
  // empty spot takes it away); openInPane also opens a chat, in a spot or a tile's spot (neither: where new
  // things go); moveTile is a drag of a tile to a spot; page opens / closes the Settings or Notes modal.
  | { op: "closePane"; pane?: PaneSide; tile?: string }
  // beside (a tile id): next to that tile, never in its place (alone: the other half; else an empty spot, else the
  // tile looked at least recently), as a link clicked in a note.
  | { op: "openInPane"; path?: string; chat?: string; pane?: PaneSide; tile?: string; spot?: TileSpot; beside?: string; url?: undefined }
  /** Another program's window, live (src/windows): by its title or program, or #handle; whole: all of it, not only its
   *  view. No place named: beside what is there. */
  | { op: "openInPane"; laptopWindow: string; whole?: boolean; pane?: PaneSide; tile?: string; spot?: TileSpot; beside?: string; url?: undefined }
  /** A web page (url: pane left out puts it in place of the active pane's; spot: in that spot, as a drop there). */
  | { op: "openInPane"; url: string; pane?: PaneSide; tile?: string; spot?: TileSpot; beside?: string }
  /** The web page in a pane (left out: the active one): Back, Forward, Reload, Open in browser (url: another address);
   *  read it again, act in it (src/webDrive.ts WebStep: click, doubleClick, rightClick, hover, drag, type, write, press, scroll,
   *  wait; an element by ref from its read or by text, or a point x, y), several in order (steps), select an element
   *  (Select: with ref it goes to the composer as a chip; without, Carl picks it on the page). pane "app": the app's
   *  own window instead of a page (src/appDrive.ts). */
  | ({ op: "webPage"; do: "back" | "forward" | "reload" | "browser" | "read" | "click" | "doubleClick" | "rightClick" | "hover" | "drag" | "type" | "write" | "press" | "hold" | "scroll" | "wait" | "routine" | "tell" | "stop" | "select" | "steps"; pane?: PaneSide | "app"; tile?: string; id?: string; url?: string } & Partial<Record<"ref" | "text" | "value" | "enter" | "by" | "x" | "y" | "to" | "key" | "times" | "speed" | "ms" | "steps" | "keys" | "wait" | "code" | "goal" | "look", unknown>>)
  | { op: "page"; page: "settings" | "notes"; open: boolean }
  | { op: "moveTile"; tile: string; spot: TileSpot; replace?: boolean }
  /** A tile's content zoomed (left out: the focused tile), as Ctrl+= / Ctrl+- / Ctrl+0: "in" / "out" one step, "reset", or a factor. */
  | { op: "zoom"; tile?: string; zoom: number | "in" | "out" | "reset" }
  /** The title bar auto-hidden (on) or always shown (off): the same setting as its right-click menu. */
  | { op: "autoHideTitleBar"; on: boolean }
  /** A web tile's title row hidden (the page fills the tile; a small handle in its corner shows the row on hover) or
   *  shown, as the row's right-click Hide bar / Show bar. tile left out: the focused tile; pane: a split's side. */
  | { op: "webBar"; hidden: boolean; tile?: string; pane?: PaneSide }
  /** A new chat: tile (a chat tile): in its place (its project or Main), replacing that tile's chat, as its New chat;
   *  else in place ("main" or a project's slug; left out: where Carl is) at spot (left out: where new things go), as
   *  "+ New chat" or a project row dropped there. */
  | { op: "newChat"; tile?: string; place?: string; spot?: TileSpot }
  | { op: "split"; on: boolean }
  | { op: "focus"; target: PaneSide | "chat" | string }
  | { op: "chatSidebar"; open: boolean }
  | { op: "resize"; leftPanel?: number; chat?: number; tiles?: { x?: number; xb?: number; left?: number; right?: number; t1?: number; t2?: number; c0?: number; c1?: number; c2?: number } }
  /** A web page kept playing with no tile (src/webBackground.ts): open a url there, send a pane's page there (its live
   *  view goes on, hidden), play / pause its audio or video, show it in a pane again, close it. id: which (left out:
   *  the one there; pause and close: all of them). */
  | { op: "background"; do: "open" | "send" | "play" | "pause" | "show" | "close"; url?: string; play?: boolean; pane?: PaneSide; id?: string }
  /** The web pages' browser profile wiped (src/webProfile.ts): signed out of every site, cookies and storage gone. */
  | { op: "signOutOfSites" }
  /** A second app window on this vault (the title bar's New window, src/newWindow.ts): its own tiles, Files and Chats
   *  closed at first; open already: brought to the front. */
  | { op: "newWindow" }
  /** Close a New window (window: 2; in that window, left out: itself): its tiles are dropped on the box. */
  | { op: "closeWindow"; window?: number };

/** What a page in a pane shows: its visible text (trimmed and capped; textLength is the whole) and `at`, when it was
 *  read. A dev-server page reports itself (server/devProxy.ts frameScript): also console and uncaught errors, and
 *  requests that failed (status 0: no answer). A read of the page (src/webDrive.ts: a public page on each load, any page
 *  on webPage read and after a step) adds its interactive elements, one line each with a ref ("e12 button \"Sign in\"",
 *  in view first; elementCount when more than listed), a password field only as filled / empty, the size of its view
 *  (CSS pixels: what x and y are in) and where it is scrolled. */
export type WebPageSeen = {
  text: string;
  textLength: number;
  /** The beginning of its main text (no menus, comments), as it was when it loaded: goes with his message (src/viewportContext.ts), not in the layout. */
  main?: string;
  errors?: string[];
  failed?: { status: number; url: string; how?: string }[];
  elements?: string[];
  elementCount?: number;
  view?: { width: number; height: number };
  scroll?: { y: number; max: number };
  /** A program of the agent's in the page (webPage routine): on or ended (and why), how long, the frames it saw, what it
   *  said last; in: the frame it runs in. */
  routine?: { on: boolean; ms: number; frames: number; said?: unknown; ended?: string; in?: string };
  /** What Carl did in it (src/pageInput.ts): the agent's box:workspace state `input`, not the layout's. */
  input?: PageInput;
  at: string;
};

/** Carl's input in a page in a pane, recorded by the page's own script (src/pageInput.ts): its form fields now (never a
 *  password, card or secret field) and his last actions, oldest first: click, change, input (typing, one per burst),
 *  key (not typing; n: pressed again), drag (from / to [x, y], ms, moves, onto), drop, submit, selectText; each with
 *  the element (el, id, name, class, text, label) and by: "Carl" (his real input) or "agent" (a box:workspace webPage step). */
export type PageInput = { fields: Record<string, unknown>; recent: Record<string, unknown>[]; selection?: string; at: string };

/** A file a web page downloaded (src/webProfile.ts): saved under the vault's .vault-chat/downloads. */
export type WebDownload = { name: string; /** vault-relative */ path: string; /** bytes; null when it failed */ size: number | null; at: string; ok: boolean; /** the source's host */ from?: string };

/** A web page in the background (src/webBackground.ts): its native view is alive, hidden, with no tile. playing: its
 *  audio or video plays (null: none found on the page); blocked: why the page did not let it play (a browser asking for
 *  a click first). */
/** A web page with no tile (src/webBackground.ts): playing (heard; null: no audio or video), blocked (why it is not
 *  heard), page (what it shows, as a pane's page: the agent's webPage {id} read / click / type / scroll there). */
export type BackgroundPage = { id: string; url: string; title?: string; playing: boolean | null; blocked?: string; page?: WebPageSeen; since: string };

export type HostLayout = {
  /** Which window this is, when it is not the main one (2: a New window, src/newWindow.ts): each has its own tiles. */
  window?: number;
  /** The title bar hides until the pointer rests at the top edge (its right-click menu's Auto-hide). */
  titleBarAutoHide?: boolean;
  /** The docked chat panel right of the tiles (Ctrl+Shift+B): open, the chat list's overlay shown at the right edge
   *  (Ctrl+Shift+C), and the chat it shows (the active chat; chat tiles are in `tiles`). Kept on the box: a start puts
   *  `open` back (src/chatDock.ts restoreChatDock). */
  chatPanel?: { open: boolean; list: boolean; chat: string | null };
  /** Two files side by side or stacked. */
  split: boolean;
  direction: "side-by-side" | "stacked" | null;
  /** The viewer's panes, in order (one entry when there is no split, none when nothing is open): a vault file
   *  (vault-relative) or a web page (its address now, and its title when known). */
  panes: ({ side: PaneSide | "single"; active: boolean } & ({ file: string; /** a vault HTML page, once driven */ page?: WebPageSeen } | { url: string; title?: string; page?: WebPageSeen; picking?: boolean; /** its tile's title row hidden (webBar) */ barHidden?: boolean }))[];
  /** The file the viewer is on (the active pane's; null when that is a web page). */
  currentFile: string | null;
  /** The web page the viewer is on, when the active pane holds one. */
  currentUrl?: string;
  activePane: PaneSide | "single" | null;
  /** The file tree. */
  leftPanelOpen: boolean;
  /** The docked chat panel at the right (chatPanel.open). */
  rightPanelOpen: boolean;
  chatPoppedOut: boolean;
  /** The chat list's overlay at the right edge (chatPanel.list). */
  chatSidebarOpen: boolean;
  /** the viewer's spots: [{ tile, spot: full|left|...|bottom-right, file|chat|page|empty, focused? }]. */
  tiles?: unknown;
  /** where the lines between spots are: x (left side's share of the width), left / right (each side's top
   *  spot's share of the height). */
  tileSplit?: { x: number; xb: number; left: number; right: number; t1: number; t2: number; c0: number; c1: number; c2: number };
  viewport: { width: number; height: number } | null;
  /** Pixel widths of the three columns, when the screen can say (null: not measurable here). */
  sizes: { leftPanel: number; viewer: number; chat: number } | null;
  /** The web pages' downloads this session, newest first (at most 20): each saved to <vault>/.vault-chat/downloads. */
  downloads?: WebDownload[];
  /** The web pages' last sign-out of every site this session (Settings' button or signOutOfSites): when, by whom. */
  sitesSignedOut?: { at: string; by: "carl" | "agent" };
  /** Web pages playing in the background: no tile, their views alive and hidden (src/webBackground.ts). */
  background?: BackgroundPage[];
  /** The app's own window as webPage {pane: "app"} last read it, in that action's answer only. */
  app?: { page: WebPageSeen };
};

export type LayoutOpResult = { op: string; ok: boolean; note?: string; error?: string; /** webPage look: its picture */ image?: { data: string; mimeType: string } };
export type LayoutResult = { ok: boolean; results: LayoutOpResult[]; layout: HostLayout };
