import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Allotment, LayoutPriority, type AllotmentHandle } from "allotment";
import { invoke } from "@tauri-apps/api/core";
import { openTerminal } from "./terminal";
import type { FileEntry } from "./store";
import "allotment/dist/style.css";
import { FileTree } from "./FileTree";
import { AppsFoot } from "./apps/AppMenu";
import { MarkdownArea } from "./MarkdownArea";
import { Titlebar } from "./Titlebar";
import { AutoHideTitlebar } from "./AutoHideTitlebar";
import { NotePopup } from "./NotePopup";
import { VoiceSlot } from "./VoiceSlot";
import { PlaceMount } from "./PluginMount";
import { domMeasure, fitColumns, reapplyKeptColumns, registerOuterResize, sashMoved, TILES_SNAP } from "./layoutOps";
import { placeModule } from "./places";
import { ASK_PLUGIN, CHAT_PLUGIN, CHAT_ROWS_PLUGIN, CHATS_PLUGIN, COMPOSER_PLUGIN, CONTEXT_PLUGIN, DICTATION_PLUGIN, ELEVENLABS_VOICE_PLUGIN, FILETREE_PLUGIN, NOTES_PLUGIN, SETTINGS_PLUGIN, TITLEBAR_PLUGIN, VAULTS_PLUGIN, VIEWER_PLUGIN } from "./appPlugins";
import * as titlebarPlugin from "./plugins/titlebar";
import * as settingsPlugin from "./plugins/settings";
import * as vaultsPlugin from "./plugins/vaults";
import * as fileTreePlugin from "./plugins/filetree";
import * as viewerPlugin from "./plugins/viewer";
import * as chatsPlugin from "./plugins/chats";
import * as chatPlugin from "./plugins/chat";
import * as chatRowsPlugin from "./plugins/chat-rows";
import * as composerPlugin from "./plugins/composer";
import * as notesPlugin from "./plugins/notes";
import * as elevenLabsVoicePlugin from "./plugins/elevenlabs-voice";
import * as dictationPlugin from "./plugins/dictation";
import * as contextPlugin from "./plugins/context";
import * as askPlugin from "./plugins/ask";
import { bindContextSource } from "./contextSource";
import { ChatsPanel } from "./ChatsPanel";
import { ChatPane, ChatPaneHost } from "./ChatPane";
import { openChatDock, startChatDockDrag, toggleChatDock, toggleChatsList, watchDockedChat } from "./chatDock";
import { Notices } from "./UpdateBanner";
import { ChangeKeeper } from "./ChangeKeeper";
import { hit, isMod } from "./shortcuts";
import { fileKind } from "./fileKind";
import type { NoteAnchor } from "./notes";
import { useStore } from "./store";
import { gitInitIfNeeded } from "./git";
import { useGlobalAnchorClickHandler } from "./linkNav";
import { LargeImage } from "./LargeImage";
import { LinkChoice } from "./LinkChoice";
import { OpenAskBoxes } from "./InlineEditPrompt";
import { toggleVoiceMute } from "./voiceCall";
import { pressAloud, resumeAloud } from "./speakAloud";
import { applyHljsTheme } from "./hljsTheme";
import { showLook } from "./firstTheme";
import { filesFootRef } from "./filesFoot";
import {
  ensureVaultSyncLoop,
  stopVaultSyncLoop,
  focusVaultSync,
  readVaultSyncConfig,
  trackedVaults,
  untrackVault,
} from "./vaultSync";
import { startActivityWatch } from "./activity";
import { clearSavedLayouts } from "./paneLayout";
import { startTiles, zoomTile } from "./tiles";
import { startChatRowDrag, startDevDragHook, startPageDrag } from "./tileDrag";
import { MAIN_ID } from "./threads";
import { afterVaultReady, bootMark } from "./bootTiming";
import { isSecondWindow } from "./windowKind";
import "./App.css";
import "./soft.css";

// The built-in modules mounted over either layout (src/places.ts place "overlay").
placeModule(NOTES_PLUGIN, () => notesPlugin);
placeModule(CONTEXT_PLUGIN, () => contextPlugin);
placeModule(ASK_PLUGIN, () => askPlugin);
placeModule(ELEVENLABS_VOICE_PLUGIN, () => elevenLabsVoicePlugin);
placeModule(DICTATION_PLUGIN, () => dictationPlugin);
// Every part's offers, headless (src/places.ts "offers"): reachable whatever the layout.
placeModule(TITLEBAR_PLUGIN, () => titlebarPlugin.offers, "offers");
placeModule(SETTINGS_PLUGIN, () => settingsPlugin.offers, "offers");
placeModule(VAULTS_PLUGIN, () => vaultsPlugin.offers, "offers");
placeModule(FILETREE_PLUGIN, () => fileTreePlugin.offers, "offers");
placeModule(VIEWER_PLUGIN, () => viewerPlugin.offers, "offers");
placeModule(CHATS_PLUGIN, () => chatsPlugin.offers, "offers");
placeModule(CHAT_PLUGIN, () => chatPlugin.offers, "offers");
placeModule(CHAT_ROWS_PLUGIN, () => chatRowsPlugin.offers, "offers");
placeModule(COMPOSER_PLUGIN, () => composerPlugin.offers, "offers");

export default function App() {
  const toggleMode = useStore((s) => s.toggleMode);
  const toggleLeft = useStore((s) => s.toggleLeft);
  const toggleRight = useStore((s) => s.toggleRight);
  const currentFile = useStore((s) => s.currentFile);
  const theme = useStore((s) => s.theme);
  const setTheme = useStore((s) => s.setTheme);
  const openNoteComposer = useStore((s) => s.openNoteComposer);
  const closeNoteComposer = useStore((s) => s.closeNoteComposer);
  const noteComposer = useStore((s) => s.noteComposer);
  const loadNotes = useStore((s) => s.loadNotes);
  const notesLoaded = useStore((s) => s.notesLoaded);
  const loadConversations = useStore((s) => s.loadConversations);
  const conversationsLoaded = useStore((s) => s.conversationsLoaded);
  const newConversation = useStore((s) => s.newConversation);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    applyHljsTheme(theme);
  }, [theme]);
  const look = useStore((s) => s.look);
  useLayoutEffect(() => showLook(look), [look]);

  // The shared context stream: the file open, the PDF page, selections and captures (src/activity.ts).
  useEffect(() => startActivityWatch(), []);
  // The live shared context plugins and the agent read (src/sharedContext.ts): its publisher runs only while one listens.
  useEffect(() => bindContextSource(), []);
  // A start opens with an empty viewer; the layout earlier builds saved is cleared (src/paneLayout.ts).
  useEffect(() => clearSavedLayouts(), []);
  // the viewer's tile tree kept in step with the store, chats draggable out of the chats lists.
  useEffect(() => startTiles(), []);
  useEffect(() => startChatRowDrag((id) => (id === MAIN_ID ? "Main" : useStore.getState().conversations.find((c) => c.id === id)?.title || "Chat")), []);
  useEffect(() => startDevDragHook(), []);
  // The docked chat drags out into the tiles by its header, and moves there (src/chatDock.ts).
  useEffect(() => startChatDockDrag(), []);
  useEffect(() => startPageDrag(), []);
  useEffect(() => watchDockedChat(), []);

  const setFiles = useStore((s) => s.setFiles);
  useEffect(() => {
    const saved = useStore.getState().vaultPath;
    if (!saved) return;
    let cancelled = false;
    (async () => {
      try {
        const listed = await invoke<FileEntry[]>("list_markdown_files", { vault: saved });
        if (!cancelled) setFiles(listed, saved);
        bootMark("tree", { files: listed.length });
        if (!isSecondWindow) gitInitIfNeeded(saved).catch(() => {});
      } catch {
        if (!cancelled) {
          localStorage.removeItem("vault_chat_last_vault");
          useStore.setState({ vaultPath: null });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setFiles]);
  const leftCollapsed = useStore((s) => s.leftCollapsed);
  const popoutOpen = useStore((s) => s.popoutOpen);
  const chatFullscreen = useStore((s) => s.chatFullscreen);
  // The docked chat panel (Ctrl+Shift+B); the chat list is the overlay at the right edge (Ctrl+Shift+C).
  const chatDocked = useStore((s) => !s.rightCollapsed && !s.popoutOpen);
  const files = useStore((s) => s.files);
  const vaultPath = useStore((s) => s.vaultPath);
  const fitWidth = useMemo(() => computeFitWidth(files), [files]);
  // both side panels (Files, Chats) stop at one cap: about 480 px, or a third of a narrower window.
  const panelMax = usePanelMax();
  const leftMax = panelMax;
  const layoutRef = useRef<AllotmentHandle>(null);
  // The tile area collapsed to 0 (Carl 11-26: the docked chat dragged all the way left takes the whole window): its
  // minimum drops to 0 and it is held at 0 (closing Files or a wider window does not bring a sliver back) except while
  // its edge is being dragged ("loose": it can be dragged back out). One path for the drag and the
  // agent's resize {chat} (src/layoutOps.ts resizeColumns): outer sizes with the tiles under TILES_SNAP collapse them.
  const [tiles, setTilesState] = useState({ collapsed: false, loose: false });
  const tilesRef = useRef(tiles);
  const pendingSizes = useRef<number[] | null>(null);
  const setTiles = (t: { collapsed: boolean; loose: boolean }, sizes: number[] | null = null) => {
    const c = tilesRef.current;
    if (c.collapsed === t.collapsed && c.loose === t.loose) {
      if (sizes) layoutRef.current?.resize(sizes);
      return;
    }
    tilesRef.current = t;
    pendingSizes.current = sizes;
    // Synchronously where it can (a pointer event: before Allotment's own handler reads the limits); the sizes go in
    // once the pane has its new limits either way (the layout effect below).
    try {
      flushSync(() => setTilesState(t));
    } catch {
      setTilesState(t);
    }
  };
  useLayoutEffect(() => {
    const sizes = pendingSizes.current;
    pendingSizes.current = null;
    if (sizes) layoutRef.current?.resize(sizes);
  }, [tiles]);
  // Collapsed only beside the docked chat: closing it (Ctrl+Shift+B, popping it out) brings the tiles back.
  const tilesGone = tiles.collapsed && chatDocked;
  const chatDockedRef = useRef(chatDocked);
  chatDockedRef.current = chatDocked;
  useEffect(() => {
    if (chatDocked || !tilesRef.current.collapsed) return;
    tilesRef.current = { collapsed: false, loose: false };
    setTilesState(tilesRef.current);
  }, [chatDocked]);
  const collapsedSizes = (s: number[]) => [s[0], 0, s.reduce((a, b) => a + b, 0) - s[0]];
  // a side panel's own edge dragged past half its minimum closes it (Files and Chats alike, mirrored), and
  // the store says so (Ctrl+B / Ctrl+Shift+B open it again). Not Allotment's snap: that also snapped the panel on the
  // far side when the near one hit its maximum (dragging Files' edge right closed Chats).
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const sash = (e.target as Element | null)?.closest?.(".sash");
      const outer = document.querySelector(".split-view-horizontal, .split-view");
      if (!sash || !outer || sash.parentElement?.parentElement !== outer) return;
      const all = [...sash.parentElement.children].filter((c) => c.classList.contains("sash") && (c as HTMLElement).offsetHeight > 0);
      const s = useStore.getState();
      // Which panel this edge is Files' or Chats' own: the leftmost visible edge with Files open, the rightmost with
      // Chats open.
      const isFiles = !s.leftCollapsed && all[0] === sash;
      const isChats = !s.rightCollapsed && !s.popoutOpen && all[all.length - 1] === sash && !(isFiles && all.length === 1);
      if (!isFiles && !isChats) return;
      const views = outer.querySelectorAll(":scope > .split-view-container > .split-view-view");
      const panel = (isFiles ? views[0] : views[views.length - 1])?.getBoundingClientRect();
      if (!panel) return;
      const min = isFiles ? (window.innerWidth < 900 ? 120 : 160) : 300;
      // Chats' edge is the tiles' right edge: dragged to under TILES_SNAP of them, they collapse to 0 and the chat takes
      // the whole window; back out past it, they come back (Carl 11-26).
      const tileBox = isChats ? views[1]?.getBoundingClientRect() : null;
      const widths = () => [...views].map((v) => Math.round(v.getBoundingClientRect().width));
      let snapped = tilesRef.current.collapsed;
      if (tileBox && snapped) setTiles({ collapsed: true, loose: true });
      const move = (ev: PointerEvent) => {
        if (tileBox) {
          const tileW = ev.clientX - tileBox.left;
          if (tileW < TILES_SNAP) {
            ev.stopPropagation();
            if (!snapped) {
              snapped = true;
              setTiles({ collapsed: true, loose: true }, collapsedSizes(widths()));
            }
            return;
          }
          if (snapped) {
            snapped = false;
            setTiles({ collapsed: false, loose: false });
          }
        }
        const width = isFiles ? ev.clientX - panel.left : panel.right - ev.clientX;
        if (width >= min / 2) return;
        stop();
        const st = useStore.getState();
        if (isFiles && !st.leftCollapsed) st.toggleLeft();
        if (isChats && !st.rightCollapsed) st.toggleRight();
      };
      const stop = () => {
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", stop, true);
        if (tilesRef.current.loose) setTiles({ collapsed: true, loose: false });
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", stop, true);
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, []);
  // A narrow window (snapped to half the screen: 768 px at 125% on a 1920 screen) gets smaller column minimums, so
  // the three columns fit inside the window instead of running off its right edge (160+340+320 = 820 px did).
  const narrow = useNarrowWindow();
  // The sashes' own resize, for box:workspace's resize (src/layoutOps.ts): what dragging them does.
  useEffect(
    () =>
      registerOuterResize((sizes) => {
        if (sizes[1]! < TILES_SNAP) return setTiles({ collapsed: true, loose: false }, collapsedSizes(sizes));
        setTiles({ collapsed: false, loose: false }, sizes);
        keepCols(sizes, true);
      }),
    [],
  );
  useEffect(() => {
    // preferredSize updates the library's preference, not its current width.
    // Refit through its native API without replacing the conversation owner.
    layoutRef.current?.reset();
    // Right after a core swap: the widths Carl had, not the fitted ones (src/coreSwap.ts).
    reapplyKeptColumns();
  }, [fitWidth]);

  // The side columns' widths as Carl left them (a sash dragged, the agent's resize, a panel opened, the fit after a
  // listing). A window resize (Windows Snap to half or a quarter and back, maximize / restore, a monitor of another
  // size) is Allotment's own relayout: the tiles (high priority) take every pixel gained and the side columns give up
  // every pixel lost, so a snap to half and back left Files and the chat at their minimums for good. Here a window
  // resize puts them back at these widths, shrunk only as far as the new window needs (layoutOps.ts fitColumns).
  const outerRef = useRef<HTMLDivElement | null>(null);
  const wantCols = useRef<{ left: number; chat: number } | null>(null);
  const fitWidthRef = useRef(fitWidth);
  fitWidthRef.current = fitWidth;
  const fitTotal = useRef(0); // the width the columns were last fitted to
  // Before any choice in this window: the columns as they were at the last width they were laid out for (a core swap's
  // kept widths, the ones the last window had), taken as the choice at the first window resize.
  const baseCols = useRef<number[] | null>(null);
  const defaultCols = () => {
    const b = baseCols.current;
    return { left: b && b[0]! > 0 ? b[0]! : Math.min(fitWidthRef.current, 480), chat: b && b[2]! > 0 ? b[2]! : 440 };
  };
  const applyingCols = useRef(false);
  const colLimits = () => ({ leftMin: window.innerWidth < 900 ? 120 : 160, chatMin: 300 });
  /** Widths chosen (a sash dragged, the agent's resize, the fit after a listing): kept. Allotment's own relayouts (a
   *  window resize, a column's limits changing with it) are not a choice and are not kept. */
  const keepCols = (sizes: number[], chosen: boolean) => {
    if (!chosen || applyingCols.current || tilesRef.current.collapsed || sizes.length < 3) return;
    const w = wantCols.current ?? defaultCols();
    if (sizes[0]! > 0) w.left = sizes[0]!;
    if (sizes[2]! > 0) w.chat = sizes[2]!;
    wantCols.current = w;
  };
  useEffect(() => {
    const el = outerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const fit = (tries = 0) => {
      raf = 0;
      const m = domMeasure().sizes;
      const total = Math.round(el.getBoundingClientRect().width);
      if (!m || total <= 0) return; // minimized: fitted when it is back
      const cur = [m.leftPanel, m.viewer, m.chat];
      // Allotment lays its columns out for the new width in its own observer: until it has, wait a frame.
      if (Math.abs(cur[0]! + cur[1]! + cur[2]! - total) > 2) {
        if (tries < 5) raf = requestAnimationFrame(() => fit(tries + 1));
        return;
      }
      if (!fitTotal.current) {
        fitTotal.current = total;
        return;
      }
      if (Math.abs(total - fitTotal.current) <= 1) return;
      fitTotal.current = total;
      if (tilesRef.current.collapsed) return; // the chat has the whole window: it keeps it
      const st = useStore.getState();
      const leftOpen = !st.leftCollapsed;
      const chatOpen = chatDockedRef.current;
      const want = (wantCols.current ??= defaultCols());
      const panelCap = Math.max(220, Math.min(480, Math.round(window.innerWidth / 3)));
      const next = fitColumns(total, { left: leftOpen ? want.left : 0, chat: chatOpen ? want.chat : 0 }, { ...colLimits(), leftMax: panelCap, tilesMin: 200 });
      if (next.every((v, i) => Math.abs(v - cur[i]!) <= 1)) return;
      applyingCols.current = true;
      try {
        layoutRef.current?.resize(next);
      } finally {
        applyingCols.current = false;
      }
    };
    const ro = new ResizeObserver(() => fit());
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  // Fullscreen chat has no viewer, so "Capture a region" (the + menu, the voice
  // typed reply) shows the open file over the chat with the marquee on, and
  // closes once the capture is taken (or Esc).
  const [captureOver, setCaptureOver] = useState(false);
  const capturePending = useStore((s) => s.chatPaneCapturePending || s.voiceCapturePending);
  useEffect(() => {
    const onCapture = () => setCaptureOver(true);
    window.addEventListener("vc-fullscreen-capture", onCapture);
    return () => window.removeEventListener("vc-fullscreen-capture", onCapture);
  }, []);
  useEffect(() => {
    if (!captureOver) return;
    // The viewer registers its marquee listener on mount; start it after.
    const id = setTimeout(() => window.dispatchEvent(new CustomEvent("vc-marquee-toggle")), 80);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      useStore.getState().setChatPaneCapturePending(false);
      useStore.getState().setVoiceCapturePending(false);
      setCaptureOver(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(id);
      window.removeEventListener("keydown", onKey);
    };
  }, [captureOver]);
  useEffect(() => {
    if (captureOver && !capturePending) setCaptureOver(false);
  }, [captureOver, capturePending]);
  useEffect(() => {
    if (!chatFullscreen) setCaptureOver(false);
  }, [chatFullscreen]);

  const lastThemeToggleRef = useRef(0);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Alt+L — theme toggle. We have to guard against three different
      // ways the same chord can fire twice: keyboard auto-repeat, a
      // synthetic re-emit from the OS menu-activation that Alt sometimes
      // triggers on Windows, and rapid back-to-back keydowns from the
      // user mashing the chord. e.repeat catches auto-repeat; the time
      // lockout absorbs the other two without affecting normal toggles.
      if (hit(e, "view.theme")) {
        e.preventDefault();
        if (e.repeat) return;
        const now = Date.now();
        if (now - lastThemeToggleRef.current < 250) return;
        lastThemeToggleRef.current = now;
        void setTheme(useStore.getState().theme === "light" ? "graphite" : "light").then((why) => why && console.warn("[theme] the box refused:", why));
        return;
      }
      const mod = isMod(e);
      if (!mod) return;
      // Ctrl+= / Ctrl+- / Ctrl+0: the focused tile's content zooms (src/tiles.ts zoomTile), never the whole app (the web
      // view's own page zoom is kept off: held keys repeat here too).
      const zoomKey = hit(e, "view.zoomIn") ? "in" : hit(e, "view.zoomOut") ? "out" : hit(e, "view.zoomReset") ? "reset" : null;
      if (zoomKey) {
        e.preventDefault();
        zoomTile(null, zoomKey);
        return;
      }
      // Holding a Ctrl-shortcut auto-repeats the keydown at the OS rate
      // (~30 Hz). Without this guard, Ctrl+B flickers the pane on/off,
      // Ctrl+J spawns a terminal per repeat, etc. One press = one fire.
      if (e.repeat) return;
      if (hit(e, "files.note")) {
        // Ctrl+N — open a fresh note composer for the current vault.
        // Intentionally also fires while focused in a Monaco editor
        // or a textarea — the user often wants to capture a thought
        // about what they're currently writing. Browser's native
        // "new window" was already suppressed by Tauri.
        const s = useStore.getState();
        if (!s.vaultPath) return;
        e.preventDefault();

        // Capture current context into the initial anchor:
        //   - Monaco editor selection (preferred when in edit mode —
        //     window.getSelection() doesn't see Monaco's selection)
        //   - window.getSelection() for text-layer viewers (markdown
        //     view, pdf text layer, html iframe where accessible)
        //   - lastCapture (marquee image + page anchor) if still fresh
        //     for the current file
        const cf = s.currentFile;
        const cap = s.lastCapture;
        const capFresh = cap && Date.now() - cap.timestamp < 2 * 60_000 && cap.path === cf;
        const editorSel = s.editorSelection;
        const editorSelActive =
          editorSel && cf && editorSel.path === cf && editorSel.text.trim().length > 0;
        const winSel = (window.getSelection?.()?.toString() ?? "").trim();
        const selection = editorSelActive ? editorSel!.text : winSel;
        // When the selection came from Monaco we can add a precise
        // line anchor "L42" or "L42-L58" to the note.
        const selectionAnchor = editorSelActive
          ? editorSel!.lineStart === editorSel!.lineEnd
            ? `L${editorSel!.lineStart}`
            : `L${editorSel!.lineStart}-L${editorSel!.lineEnd}`
          : null;
        if (cf) {
          const k = fileKind(cf).kind;
          const sourceKind: NoteAnchor["source_kind"] =
            k === "markdown" || k === "pdf" || k === "html" || k === "image" || k === "notebook"
              ? k
              : "code";
          const anchor: NoteAnchor = {
            source_path: cf,
            source_kind: sourceKind,
            source_anchor:
              selectionAnchor ?? (capFresh ? cap!.source_anchor : null),
            source_selection: selection || (capFresh ? cap!.selection : null) || null,
            image_data_url: capFresh ? cap!.imageDataUrl : null,
            primary: true,
          };
          openNoteComposer({ initialAnchors: [anchor] });
          if (capFresh) s.clearLastCapture();
        } else {
          openNoteComposer();
        }
        return;
      }
      if (hit(e, "edit.mode")) {
        if (!currentFile) return;
        e.preventDefault();
        // In split mode, Ctrl+E toggles only the active pane so users
        // can read one note while editing another. Falls back to the
        // global mode when there are no panes.
        const st = useStore.getState();
        if (st.activePaneId && st.panes.some((p) => p.id === st.activePaneId)) {
          st.togglePaneMode(st.activePaneId);
        } else {
          toggleMode();
        }
      } else if (hit(e, "view.files")) {
        e.preventDefault();
        toggleLeft();
      } else if (hit(e, "view.chat")) {
        // Ctrl+Shift+B shows or hides the docked chat panel, as before tiles (its chat dragged into a tile: the dock
        // opens on a new chat in the same place, src/chatDock.ts).
        e.preventDefault();
        toggleChatDock();
      } else if (hit(e, "view.chats")) {
        // Ctrl+Shift+C: only the chat list overlay; the docked chat panel stays as it is.
        e.preventDefault();
        toggleChatsList();
      } else if (hit(e, "chat.new")) {
        // Ctrl+T — back to Main (one main conversation: there are no new chats to start). The
        // webview's native "new tab" is already swallowed by Tauri.
        const s = useStore.getState();
        if (!s.vaultPath || !s.conversationsLoaded) return;
        e.preventDefault();
        void import("./projects").then((p) => p.openThread("main"));
        openChatDock();
      } else if (hit(e, "view.terminal") || hit(e, "view.terminalOther")) {
        // Ctrl+J: the terminal where the chat runs (the box for a box vault); Shift: the other one.
        e.preventDefault();
        openTerminal({ shift: e.shiftKey }).catch((err) => console.error("[terminal] failed:", err));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleMode, toggleLeft, toggleRight, currentFile, setTheme, openNoteComposer, newConversation]);

  // Lazy-load notes the first time a vault is active (or after a vault
  // switch, which resets notesLoaded).
  useEffect(() => {
    if (vaultPath && !notesLoaded) {
      loadNotes();
    }
  }, [vaultPath, notesLoaded, loadNotes]);

  // Same shape for the multi-chat conversations list — load lazily
  // per-vault, then store mirrors keep it in sync to disk.
  useEffect(() => {
    if (vaultPath && !conversationsLoaded) {
      void loadConversations().finally(() =>
        bootMark("chats", { chats: useStore.getState().conversations.length }),
      );
    }
  }, [vaultPath, conversationsLoaded, loadConversations]);


  // Vault auto-sync — multi-vault. A sync-enabled
  // vault syncs in the BACKGROUND for the whole session, so switching to a
  // different vault never strands the one you left (the old single-loop design
  // silently stopped syncing everything but the foreground vault). On launch,
  // start a loop for every tracked vault that has sync enabled. Loops are
  // torn down only on app unmount.
  useEffect(() => {
    // The vault's sync is the main window's (a New window, src/newWindow.ts, shows what it brings).
    if (isSecondWindow) return;
    void (async () => {
      const { shadowedByFolder } = await import("./master");
      for (const v of trackedVaults()) {
        try {
          // Moved into the vault-chat folder: the folder's copy syncs, this one stays on disk and never syncs again.
          if (await shadowedByFolder(v)) {
            untrackVault(v);
            continue;
          }
          const cfg = await readVaultSyncConfig(v);
          if (cfg.enabled) await ensureVaultSyncLoop(v);
        } catch {
          /* a vault we can't read config for just doesn't auto-start */
        }
      }
    })();
    // Every repo in the vault-chat folder (src/master.ts): what the box has and this laptop lacks is made here, and
    // each syncs; again every 5 minutes (a vault or project made on the box arrives on its own).
    const masterPass = () => void import("./master").then((m) => m.syncMasterFolder()).catch(() => {});
    void afterVaultReady().then(masterPass);
    const masterTimer = window.setInterval(masterPass, 5 * 60_000);
    return () => {
      window.clearInterval(masterTimer);
      stopVaultSyncLoop(); // stop ALL loops on app unmount
    };
  }, []);

  // Whenever a vault is opened, make sure its loop is running (a disabled vault
  // gets the cheap local-commit-only loop; an enabled one the full sync loop)
  // and point the status row at it.
  useEffect(() => {
    if (!vaultPath || isSecondWindow) return;
    void ensureVaultSyncLoop(vaultPath);
    focusVaultSync();
  }, [vaultPath]);

  // Cross-machine sync — daemon (server) or client (consumer) per the
  // user's mode setting in Settings. Also registers this vault with
  // the local daemon-state map (idempotent) so the daemon can serve
  // it by vault-id even if cross-sync is later enabled. The vault-id
  // file gets created on first read; auto-sync (item #6) propagates
  // it to other machines via git so both sides converge.
  useEffect(() => {
    if (!vaultPath || isSecondWindow) return;
    // Ensure the vault has a stable id file (vault identity).
    void (async () => {
      try {
        const { ensureVaultId } = await import("./vaultId");
        await ensureVaultId(vaultPath);
      } catch (e) {
        console.warn("[vault-id] ensure failed:", e);
      }
    })();
    // Pull any keys this machine is missing from the vault's encrypted
    // keystore (no-op unless a passphrase is set and keys.enc exists), so
    // a synced machine inherits credentials without re-entry.
    void (async () => {
      const { autoImportOnOpen } = await import("./keystore");
      await autoImportOnOpen(vaultPath).catch((e) =>
        console.warn("[keystore] auto-import failed:", e),
      );
    })();
    // Seed this vault's voice prompt (.vault-chat/agent/voice.md, which the box's
    // voice agent reads) from the bundled default if absent.
    void (async () => {
      const { ensureVaultVoicePrompt } = await import("./meta");
      await ensureVaultVoicePrompt(vaultPath).catch((e) =>
        console.warn("[agent-cfg] ensure voice prompt failed:", e),
      );
    })();
  }, [vaultPath]);

  // Sweep stale chat-pane captures on every vault activation. The
  // user's mental model is "captures are for this session" — once a
  // few hours pass, stick around past usefulness only as disk clutter.
  // Saved chat history still renders the bubbles from data URLs, so
  // pruning the disk copies only invalidates the path reference (used
  // when the agent is asked to embed the image in a markdown file).
  useEffect(() => {
    if (!vaultPath || isSecondWindow) return;
    const RETENTION_HOURS = 6;
    void invoke("cleanup_old_captures", {
      vault: vaultPath,
      olderThanHours: RETENTION_HOURS,
    }).catch((e) => console.warn("[captures] sweep failed:", e));
  }, [vaultPath]);

  // Suppress webview defaults that bleed through and make the app feel
  // like a browser tab: Ctrl+F (find bar), Ctrl+G (find-next), Ctrl+R /
  // F5 (reload), Ctrl+P (print), Ctrl+S (save-page), and the native
  // right-click context menu. Custom menus (file tree, PDF) install
  // their own contextmenu handlers that preventDefault locally.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = isMod(e);
      const k = e.key.toLowerCase();
      if (mod && (k === "f" || k === "g" || k === "r" || k === "p" || k === "s")) {
        e.preventDefault();
        return;
      }
      if (e.key === "F5") {
        e.preventDefault();
        return;
      }
    };
    const onContext = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      // Keep the browser's mature media menu (Play/Pause, Mute, etc.).
      // Suppressing it removes a native control path, especially with codecs
      // or platform media-control themes that cannot draw every button.
      if (e.target instanceof Element && e.target.closest("video,audio")) return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("contextmenu", onContext);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("contextmenu", onContext);
    };
  }, []);

  // Block stray file drops that miss our handlers — otherwise the webview
  // navigates to the dropped file's URL.
  useEffect(() => {
    const block = (e: DragEvent) => {
      if (!e.dataTransfer) return;
      if (!e.dataTransfer.types.includes("Files")) return;
      e.preventDefault();
    };
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, []);

  useGlobalAnchorClickHandler();

  // Speak out loud is on again after a load (an update too), where it was.
  useEffect(() => {
    if (vaultPath && conversationsLoaded) resumeAloud();
  }, [vaultPath, conversationsLoaded]);

  // Ctrl+D — the open chat spoken out loud, or not. Here rather than in the titlebar so it works
  // in fullscreen chat, which has no titlebar.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isSecondWindow) return;
      if (hit(e, "voice.toggle")) {
        e.preventDefault();
        const chat = useStore.getState().activeConversationId;
        if (!e.repeat && chat) pressAloud(chat, "ctrl+d"); // held down is one press
      }
      // Ctrl+Shift+M: mute / unmute a live call (the composer's Mute button). No call: the key is left alone.
      if (hit(e, "voice.mute") && !e.repeat && toggleVoiceMute()) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // What floats over either layout (the note composer, Notes, voice text,
  // the update banner). Fullscreen chat used to drop them all with the
  // titlebar, so Ctrl+N, Notes and voice did nothing there.
  const overlays = (
    <>
      <NotePopup
        open={noteComposer.open}
        initialDraft={noteComposer.initialDraft}
        initialAnchors={noteComposer.initialAnchors}
        initialTurns={noteComposer.initialTurns}
        onClose={closeNoteComposer}
      />
      {/* What src/places.ts mounts over either layout: the Notes panel
          (src/plugins/notes), the shared context (src/plugins/context: draws nothing) and the Ctrl+K box's
          offers (src/plugins/ask: draws nothing; each box is its `prompt` part, src/InlineEditPrompt.tsx, the editors' drawn here). */}
      <PlaceMount place="overlay" />
      <OpenAskBoxes />
      {/* The chat list's overlay, as before tiles: a plugin (src/plugins/chats), with a built-in fallback (src/ChatsPanel.tsx). */}
      <ChatsPanel />
      {/* A web link's choice: the browser or a tile (src/LinkChoice.tsx). */}
      <LinkChoice />
      <LargeImage />
      <PlaceMount place="offers" />
      {/* Voice: a plugin (src/plugins/voice): its text box here, its controls in the title bar and the composer. */}
      {/* Voice, the update notices and the change keeper are the main window's (one call, one card). */}
      {!isSecondWindow && <VoiceSlot />}
      {!isSecondWindow && <Notices />}
      {/* Changes reach Carl as lines in a chat (src/changeFlow.ts); this keeps what they stand on. Core, never a plugin. */}
      {!isSecondWindow && <ChangeKeeper />}
    </>
  );

  // Fullscreen chat mode (FullscreenChat.tsx): the chats sidebar and the chat,
  // no titlebar, no Allotment, no viewer. Same Ctrl+Shift+F exits. Skipped
  // when the chat is popped out (the popout window is the fullscreen chat).
  // The chat pane itself is ChatPaneHost's, at the same place in either layout: <ChatPane /> in a layout is a slot it
  // moves into (src/ChatPane.tsx), so switching layouts never rebuilds the transcript.
  // no full-screen chat and no chat panel: a chat is a tile (src/tiles.ts); full screen is one tile filling the
  // viewer (Ctrl+B / Ctrl+Shift+B close the panels; the title bar can auto-hide). The side panels: Files (left), Chats (right), Notes (its own).
  void chatFullscreen;
  void captureOver;
  const host = !popoutOpen && <ChatPaneHost />;
  return (
    <>
    <div className="relative h-full w-full bg-background flex flex-col">
      <AutoHideTitlebar><Titlebar /></AutoHideTitlebar>
      <div ref={outerRef} data-el="main-split" data-tiles-gone={tilesGone || undefined} className="flex-1 min-h-0">
        {/* Viewer navigation cannot replace the conversation's React owner.
            Refit file-tree widths through Allotment, not a React remount. A vault
            key here remounted ChatPane, discarded its draft and reader scroll,
            and rebuilt the entire historical transcript for a file operation. */}
        {/* No key: popping a chat out (or back) is a layout change, and a remount here would make every tile's
            web page load again (Carl 11-26). The panes are the same either way. */}
        <Allotment
          ref={layoutRef}
          proportionalLayout={false}
          onChange={(sizes) => {
            keepCols(sizes, !!outerRef.current?.querySelector(".split-view-sash-dragging"));
            // Not a window resize's relayout (that one reports the new width before the columns are fitted to it).
            if (!wantCols.current && (!fitTotal.current || Math.abs(sizes.reduce((a, b) => a + b, 0) - fitTotal.current) <= 2)) baseCols.current = sizes;
            sashMoved();
            // Collapsed tiles stay at 0 when space frees up (Files closed, a wider window), not only while dragged.
            const t = tilesRef.current;
            if (t.collapsed && !t.loose && chatDockedRef.current && sizes[1] > 0) queueMicrotask(() => layoutRef.current?.resize(collapsedSizes(sizes)));
          }}
        >
          <Allotment.Pane preferredSize={Math.min(fitWidth, panelMax)} minSize={narrow ? 120 : 160} maxSize={leftMax} visible={!leftCollapsed}>
            <div className="flex h-full flex-col">
              <div className="min-h-0 flex-1"><FileTree /></div>
              {look === "soft" ? (
                // No z-index: one here holds the menus that open from this row under a tile's or the chat's own layers.
                <div data-el="files-foot" className="relative shrink-0 flex items-center">
                  <AppsFoot />
                  <div ref={filesFootRef} className="ml-auto" />
                </div>
              ) : (
                <AppsFoot />
              )}
            </div>
          </Allotment.Pane>
          {/* The tiles: low enough that Files + tiles + Chats fit a narrow window side by side (the strip scrolls). */}
          <Allotment.Pane className="tiles-pane" minSize={tilesGone ? 0 : 200} priority={LayoutPriority.High}>
            <MarkdownArea />
          </Allotment.Pane>
          {/* The docked chat panel (Ctrl+Shift+B), as before tiles: the active chat and its
              composer, outside the tiles; the chat list is the overlay over it (Ctrl+Shift+C, its footer's Chats). */}
          <Allotment.Pane preferredSize={440} minSize={300} visible={chatDocked}>
            <div data-el="chat-dock" className="h-full w-full">
              <ChatPane />
            </div>
          </Allotment.Pane>
        </Allotment>
      </div>
      {overlays}
      {host}
    </div>
    </>
  );
}

/** Below 900 px the window is narrow (the docked layout's column minimums shrink), following its live width. */
/** The side panels' widest: 480 px, or a third of the window when that is less (live). */
function usePanelMax(): number {
  const now = () => (typeof window === "undefined" ? 480 : Math.max(220, Math.min(480, Math.round(window.innerWidth / 3))));
  const [max, setMax] = useState(now);
  useEffect(() => {
    const on = () => setMax(now());
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return max;
}

function useNarrowWindow(): boolean {
  const narrowNow = () => typeof window !== "undefined" && window.innerWidth < 900;
  const [narrow, setNarrow] = useState(narrowNow);
  useEffect(() => {
    const on = () => setNarrow(narrowNow());
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return narrow;
}

let measureCtx: CanvasRenderingContext2D | null | undefined;
function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (measureCtx !== undefined) return measureCtx;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (ctx) ctx.font = "12.5px ui-sans-serif, system-ui, sans-serif";
  measureCtx = ctx;
  return ctx;
}

function computeFitWidth(files: FileEntry[]): number {
  if (!files.length) return 180;
  const ctx = getMeasureCtx();
  let max = 0;
  for (const f of files) {
    if (f.hidden) continue;
    if (f.depth !== 0) continue;
    const label = f.is_dir ? f.name : f.name.replace(/\.md$/, "");
    const indent = 8;
    const iconAndGap = 22;
    const text = ctx ? ctx.measureText(label).width : label.length * 7;
    const right = 16;
    const w = indent + iconAndGap + text + right;
    if (w > max) max = w;
  }
  return Math.max(160, Math.min(320, Math.round(max)));
}
