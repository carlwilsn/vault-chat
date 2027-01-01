// Every keyboard shortcut of the laptop app, in one place. The handlers read
// their chords from here (`hit(e, id)`, `cmKey(id)`, `monacoKeys(id)`), and
// app/settings' state `shortcuts` lists exactly this table (Carl asks the agent;
// there is no sheet on screen), so the list cannot go stale. test/harness/shortcuts.test.ts greps the key handlers
// in src/ and fails on a key that is handled in code but missing here.
//
// Chord syntax: modifiers then the key, joined by "+". "Mod" is the platform's
// mod key (`isMod`): Ctrl on Windows/Linux (ctrlKey || metaKey, as always), Cmd
// on a Mac (metaKey only: Ctrl+A/E/K/N/B… stay the Mac's own text keys in every
// field). "Ctrl" is the Ctrl key only on Windows/Linux and Cmd on a Mac too:
// every app shortcut that is Ctrl+X there is Cmd+X on a Mac. Labels and hints
// come from `chordText` / `shortcutHint` (⌘ on a Mac, "Ctrl+" elsewhere). A
// shortcut with several chords lists them all.
// `files`: where it is handled (the registry test checks each one).

export type ShortcutGroup =
  | "Chat & composer"
  | "Voice"
  | "Views & windows"
  | "Editing"
  | "Files"
  | "Box & diagnostics";

/** The sheet's order (two balanced columns: Chat and Editing on the left). */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  "Chat & composer",
  "Editing",
  "Views & windows",
  "Voice",
  "Files",
  "Box & diagnostics",
];

export type Shortcut = {
  id: string;
  /** One or more chords, e.g. ["Mod+Shift+F"]. */
  keys: readonly string[];
  /** 2–4 words: what the sheet shows. */
  label: string;
  group: ShortcutGroup;
  /** Where it applies (anywhere, the composer, an editor, a popover …). */
  where: string;
  files: readonly string[];
};

export const SHORTCUTS = [
  // ---- Chat & composer
  { id: "chat.new", keys: ["Mod+T"], label: "Go to Main", group: "Chat & composer", where: "anywhere", files: ["src/App.tsx", "src/ChatWindow.tsx"] },
  { id: "chat.send", keys: ["Enter"], label: "Send / steer", group: "Chat & composer", where: "the composer, Ctrl+K, a note, voice text", files: ["src/plugins/composer/Composer.tsx", "src/ComposerPanel.tsx", "src/plugins/ask/Prompt.tsx", "src/NotePopup.tsx", "src/plugins/voice/TextPanel.tsx"] },
  { id: "chat.newline", keys: ["Shift+Enter"], label: "New line", group: "Chat & composer", where: "the composer", files: ["src/plugins/composer/Composer.tsx"] },
  { id: "chat.queue", keys: ["Tab"], label: "Queue a follow-up", group: "Chat & composer", where: "the composer, while the agent works", files: ["src/plugins/composer/Composer.tsx"] },
  { id: "chat.stop", keys: ["Esc"], label: "Stop the agent", group: "Chat & composer", where: "the composer, while the agent works or speaks", files: ["src/plugins/composer/Composer.tsx", "src/ComposerPanel.tsx", "src/plugins/ask/Prompt.tsx", "src/speakAloud.ts"] },
  { id: "chat.menuMove", keys: ["ArrowUp", "ArrowDown"], label: "Move in menus", group: "Chat & composer", where: "@file and /command menus", files: ["src/plugins/composer/Composer.tsx", "src/plugins/ask/Prompt.tsx", "src/NotePopup.tsx"] },
  { id: "chat.menuPick", keys: ["Tab", "Enter"], label: "Pick from menu", group: "Chat & composer", where: "@file and /command menus", files: ["src/plugins/composer/Composer.tsx", "src/plugins/ask/Prompt.tsx", "src/NotePopup.tsx"] },
  { id: "chat.chipDelete", keys: ["Backspace", "Delete"], label: "Delete file chip", group: "Chat & composer", where: "next to a file chip in the composer (it goes whole)", files: ["src/plugins/composer/chips.ts"] },
  { id: "chat.chipStep", keys: ["ArrowLeft", "ArrowRight"], label: "Skip a file chip", group: "Chat & composer", where: "next to a file chip in the composer", files: ["src/plugins/composer/chips.ts"] },
  { id: "chat.chipOpen", keys: ["Enter"], label: "Open a file chip", group: "Chat & composer", where: "a file chip in a message, focused", files: ["src/fileChip.tsx"] },

  // ---- Voice
  { id: "voice.toggle", keys: ["Ctrl+D"], label: "Speak out loud", group: "Voice", where: "anywhere (the open chat)", files: ["src/App.tsx", "src/ChatWindow.tsx"] },
  { id: "voice.mute", keys: ["Ctrl+Shift+M"], label: "Mute / unmute", group: "Voice", where: "during a call", files: ["src/App.tsx"] },

  { id: "voice.dictate", keys: ["Alt+Space"], label: "Hold to talk", group: "Voice", where: "anywhere: on or off; on, Space held dictates wherever he types: a note being edited, a code or text file, a chat's composer, the Ctrl+K box, a note in the Notes panel (tapped, it types a space)", files: ["src/dictation/hold.ts", "src/dictation/keys.ts"] },
  { id: "voice.handsFree", keys: ["Space"], label: "Hands-free (tap twice)", group: "Voice", where: "where hold to talk dictates, while it is on: two quick taps listen with nothing held, one more ends it", files: ["src/dictation/hold.ts"] },
  { id: "voice.dictateUndo", keys: ["Mod+Z"], label: "Undo the dictated sentence", group: "Voice", where: "a chat's composer, the Ctrl+K box or the Notes panel, right after dictating (an editor's own undo does it there)", files: ["src/plugins/composer/Composer.tsx", "src/plugins/ask/Prompt.tsx", "src/NotePopup.tsx", "src/plugins/notes/NotesPanel.tsx"] },

  // ---- Views & windows
  { id: "view.files", keys: ["Mod+B"], label: "Files panel", group: "Views & windows", where: "anywhere", files: ["src/App.tsx", "src/ChatWindow.tsx"] },
  { id: "view.chat", keys: ["Mod+Shift+B"], label: "Chat panel", group: "Views & windows", where: "the main window (its chat dragged into a tile: a new chat in the same place)", files: ["src/App.tsx"] },
  { id: "view.chats", keys: ["Mod+Shift+C"], label: "Chats list", group: "Views & windows", where: "the main window (the chat list's overlay at the right edge; the docked chat panel stays as it is)", files: ["src/App.tsx"] },
  { id: "view.zoomIn", keys: ["Mod+=", "Mod+Shift+="], label: "Zoom the tile in", group: "Views & windows", where: "the focused tile (its content, not the app)", files: ["src/App.tsx"] },
  { id: "view.zoomOut", keys: ["Mod+-"], label: "Zoom the tile out", group: "Views & windows", where: "the focused tile", files: ["src/App.tsx"] },
  { id: "view.zoomReset", keys: ["Mod+0"], label: "Reset tile zoom", group: "Views & windows", where: "the focused tile", files: ["src/App.tsx"] },
  { id: "view.terminal", keys: ["Mod+J"], label: "Terminal", group: "Views & windows", where: "anywhere (the box's, for a box vault)", files: ["src/App.tsx"] },
  { id: "view.terminalOther", keys: ["Mod+Shift+J"], label: "Laptop terminal", group: "Views & windows", where: "anywhere", files: ["src/App.tsx"] },
  { id: "view.theme", keys: ["Alt+L"], label: "Light / dark", group: "Views & windows", where: "anywhere", files: ["src/App.tsx"] },
  { id: "view.vaultActionMove", keys: ["ArrowDown", "ArrowUp", "Home", "End"], label: "Move between actions", group: "Views & windows", where: "the vault picker's folder-action menu", files: ["src/plugins/vaults/Picker.tsx"] },
  { id: "view.menuMove", keys: ["ArrowDown", "ArrowUp"], label: "Move in a menu", group: "Views & windows", where: "a right-click menu (the title bar's, the chats list's)", files: ["src/ui.tsx"] },
  { id: "view.vaultActionLeave", keys: ["Tab", "Shift+Tab"], label: "Leave folder actions", group: "Views & windows", where: "the vault picker's folder-action menu; normal tabbing continues", files: ["src/plugins/vaults/Picker.tsx"] },
  {
    id: "view.close",
    keys: ["Esc"],
    label: "Close / cancel",
    group: "Views & windows",
    where: "popovers, panels, dialogs, a capture, the open background-tasks list",
    files: [
      "src/regionCapture.ts",
      "src/fileChip.tsx",
      "src/LinkChoice.tsx",
      "src/LargeImage.tsx",
      "src/App.tsx",
      "src/ChatsPanel.tsx",
      "src/plugins/chats/ChatsList.tsx",
      "src/NewProjectForm.tsx",
      "src/plugins/vaults/Picker.tsx",
      "src/plugins/notes/NotesPanel.tsx",
      "src/NotePopup.tsx",
      "src/plugins/titlebar/Bar.tsx",
      "src/plugins/chat/Header.tsx",
      "src/plugins/filetree/Tree.tsx",
      "src/plugins/ask/Prompt.tsx",
      "src/plugins/voice/TextPanel.tsx",
      "src/ProjectChip.tsx",
      "src/plugins/settings/Pane.tsx",
      "src/SearchPicker.tsx",
      "src/ChatModelPicker.tsx",
      "src/UsagePopover.tsx",
      "src/plugins/composer/Composer.tsx",
      "src/PdfView.tsx",
      "src/HtmlView.tsx",
      "src/ImageView.tsx",
      "src/TileArea.tsx",
      "src/tileDrag.ts",
      "src/ui.tsx",
      "src/apps/AppMenu.tsx",
      "src/apps/MenuBox.tsx",
      "src/apps/base.ts",
    ],
  },

  // ---- Editing
  { id: "web.address", keys: ["Enter", "Esc"], label: "Go / revert address", group: "Editing", where: "a web pane's address bar", files: ["src/plugins/viewer/WebPane.tsx"] },
  { id: "web.select", keys: ["Esc"], label: "Stop selecting", group: "Editing", where: "a web pane while Select is on", files: ["src/plugins/viewer/WebPane.tsx", "src/webDrive.ts"] },
  { id: "edit.inline", keys: ["Mod+K"], label: "Ask or edit", group: "Editing", where: "anywhere", files: ["src/InlineEditPrompt.tsx", "src/LiveEditor.tsx", "src/MonacoEditor.tsx", "src/plugins/viewer/Pane.tsx"] },
  { id: "code.out", keys: ["Mod+Enter"], label: "Write on below", group: "Editing", where: "a note's code block (Enter on its second empty last line does it too)", files: ["src/codeBlocks.ts"] },
  { id: "code.keys", keys: ["Enter", "Backspace", "Delete", "Mod+A"], label: "Edit code", group: "Editing", where: "a note's code block: new line, join lines (Backspace at its very start: the box goes, the words stay), select the code", files: ["src/codeBlocks.ts"] },
  { id: "list.keys", keys: ["Enter", "Shift+Enter", "Tab", "Shift+Tab", "Backspace", "Delete", "ArrowLeft"], label: "Edit list or quote", group: "Editing", where: "a note's list item or quote: next item, line in it, in / out a level, join", files: ["src/liveLists.ts"] },
  { id: "list.move", keys: ["Alt+ArrowUp", "Alt+ArrowDown"], label: "Move item or row", group: "Editing", where: "a note's list or table", files: ["src/liveLists.ts", "src/liveKeys.ts"] },
  { id: "list.tick", keys: ["Mod+Enter"], label: "Tick or make box", group: "Editing", where: "a note's line", files: ["src/liveLists.ts"] },
  { id: "note.undo", keys: ["Mod+Z", "Mod+Y", "Mod+Shift+Z"], label: "Undo / redo", group: "Editing", where: "a note", files: ["src/liveLists.ts"] },
  { id: "table.keys", keys: ["Enter", "Tab", "Shift+Tab", "Backspace"], label: "Next row / cell", group: "Editing", where: "a note's table; Enter and Backspace in $$ too", files: ["src/liveKeys.ts"] },
  { id: "code.language", keys: ["Enter", "Esc"], label: "Set / keep language", group: "Editing", where: "a code block's language box", files: ["src/codeBlocks.ts"] },
  { id: "app.ask", keys: ["Mod+K"], label: "Ask this app", group: "Editing", where: "inside an app", files: ["src/apps/base.ts"] },
  { id: "app.undo", keys: ["Mod+Z"], label: "Undo in this app", group: "Editing", where: "inside an app, no field with the cursor", files: ["src/apps/base.ts"] },
  { id: "app.send", keys: ["Enter", "Mod+Enter"], label: "Send a form", group: "Editing", where: "inside an app: a field, the question box (Mod+Enter in a field of several lines)", files: ["src/apps/base.ts"] },
  { id: "edit.mode", keys: ["Mod+E"], label: "Edit / view", group: "Editing", where: "an open file", files: ["src/App.tsx"] },
  { id: "edit.marquee", keys: ["Mod+M"], label: "Capture a region", group: "Editing", where: "a PDF, HTML page or image", files: ["src/plugins/viewer/Pane.tsx"] },
  { id: "edit.confirm", keys: ["Enter"], label: "Confirm a name", group: "Editing", where: "rename, new project, a key", files: ["src/plugins/filetree/Tree.tsx", "src/plugins/chats/ChatsList.tsx", "src/NewProjectForm.tsx", "src/plugins/vaults/Picker.tsx", "src/ProjectChip.tsx", "src/plugins/settings/Pane.tsx", "src/SearchPicker.tsx", "src/ClaudeCodeSignIn.tsx"] },

  // ---- A video (the app's own player, src/VideoPlayer.tsx)
  { id: "video.play", keys: [" "], label: "Play / pause", group: "Views & windows", where: "a video with focus", files: ["src/VideoPlayer.tsx"] },
  { id: "video.back", keys: ["ArrowLeft"], label: "Back 5 seconds", group: "Views & windows", where: "a video with focus", files: ["src/VideoPlayer.tsx"] },
  { id: "video.forward", keys: ["ArrowRight"], label: "Forward 5 seconds", group: "Views & windows", where: "a video with focus", files: ["src/VideoPlayer.tsx"] },
  { id: "video.mute", keys: ["M"], label: "Mute video", group: "Views & windows", where: "a video with focus", files: ["src/VideoPlayer.tsx"] },
  { id: "video.full", keys: ["F"], label: "Video full screen", group: "Views & windows", where: "a video with focus", files: ["src/VideoPlayer.tsx"] },
  { id: "change.undo", keys: ["Mod+Alt+Z"], label: "Undo last change", group: "Views & windows", where: "anywhere: the app's shell undoes it, even when a change broke the screen", files: ["src/changeSafety.ts", "src-tauri/src/safety.rs"] },

  // ---- Files
  { id: "files.note", keys: ["Mod+N"], label: "New note", group: "Files", where: "anywhere, with a vault", files: ["src/App.tsx"] },

  // ---- Box & diagnostics
  { id: "box.diag", keys: ["Mod+Shift+D"], label: "Diagnostics bundle", group: "Box & diagnostics", where: "the main window", files: ["src/diag.ts"] },
] as const satisfies readonly Shortcut[];

export type ShortcutId = (typeof SHORTCUTS)[number]["id"];

/** Keys the webview would act on that the app turns off (find bar, reload,
 *  print, save page). Not shortcuts: the sheet does not list them. */
export const SUPPRESSED_KEYS = { keys: ["Mod+F", "Mod+G", "Mod+R", "Mod+P", "Mod+S", "F5"], files: ["src/App.tsx", "src/ChatWindow.tsx"] } as const;

export function shortcut(id: ShortcutId): Shortcut {
  return SHORTCUTS.find((s) => s.id === id)!;
}

type KeyLike = { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean };

/** The chord's modifiers and key. */
export function parseChord(chord: string): { mod: boolean; ctrl: boolean; shift: boolean; alt: boolean; key: string } {
  const parts = chord.split("+");
  const key = parts.pop()!;
  return { mod: parts.includes("Mod"), ctrl: parts.includes("Ctrl"), shift: parts.includes("Shift"), alt: parts.includes("Alt"), key };
}

function keyIs(e: KeyLike, key: string): boolean {
  if (key === "Esc") return e.key === "Escape";
  if (key === "/") return e.key === "/" || e.code === "Slash";
  // "=" is also "+" (Shift+=, the keypad's), "-" the keypad's too: the zoom keys.
  if (key === "=") return e.key === "=" || e.key === "+" || e.code === "Equal" || e.code === "NumpadAdd";
  if (key === "-") return e.key === "-" || e.key === "_" || e.code === "Minus" || e.code === "NumpadSubtract";
  if (key.length === 1) {
    if (e.key.toLowerCase() === key.toLowerCase()) return true;
    // Option+L on a Mac types "¬": the physical key decides there.
    return e.altKey && /^[a-z]$/i.test(key) && e.code === `Key${key.toUpperCase()}`;
  }
  return e.key === key;
}

export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

/** Whether the platform's mod key is down: Cmd on a Mac, Ctrl (or the Windows/Super key, as always) elsewhere. */
export function isMod(e: { ctrlKey: boolean; metaKey: boolean }, mac = IS_MAC): boolean {
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey;
}

/** Whether the event is exactly this chord (modifiers included). On a Mac both Mod and Ctrl are Cmd. */
export function chordMatches(e: KeyLike, chord: string, mac = IS_MAC): boolean {
  const c = parseChord(chord);
  if (mac) {
    if ((c.mod || c.ctrl) !== (e.metaKey && !e.ctrlKey) || (!c.mod && !c.ctrl && e.ctrlKey)) return false;
  } else if (c.mod) {
    if (!e.ctrlKey && !e.metaKey) return false;
  } else if (e.ctrlKey !== c.ctrl || e.metaKey) return false;
  if (e.shiftKey !== c.shift || e.altKey !== c.alt) return false;
  return keyIs(e, c.key);
}

/** Whether the event is one of the shortcut's chords. */
export function hit(e: KeyLike, id: ShortcutId, mac = IS_MAC): boolean {
  return shortcut(id).keys.some((k) => chordMatches(e, k, mac));
}

/** The shortcut's first chord as CodeMirror writes it ("Mod-k"; CodeMirror's Mod is Cmd on a Mac). */
export function cmKey(id: ShortcutId, mac = IS_MAC): string {
  const c = parseChord(shortcut(id).keys[0]!);
  return [(c.mod || (mac && c.ctrl)) && "Mod", !mac && c.ctrl && "Ctrl", c.alt && "Alt", c.shift && "Shift", c.key.toLowerCase()].filter(Boolean).join("-");
}

/** The shortcut's first chord as Monaco's keybinding number. Letters only. */
export function monacoKeys(id: ShortcutId, m: { KeyMod: { CtrlCmd: number; WinCtrl: number; Shift: number; Alt: number }; KeyCode: Record<string, unknown> }, mac = IS_MAC): number {
  const c = parseChord(shortcut(id).keys[0]!);
  const code = m.KeyCode[`Key${c.key.toUpperCase()}`] as number;
  return (c.mod || (mac && c.ctrl) ? m.KeyMod.CtrlCmd : 0) | (c.ctrl && !mac ? m.KeyMod.WinCtrl : 0) | (c.shift ? m.KeyMod.Shift : 0) | (c.alt ? m.KeyMod.Alt : 0) | code;
}

const KEY_NAMES: Record<string, string> = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", " ": "Space", Enter: "Enter", Esc: "Esc", Tab: "Tab" };

/** A chord as key caps for this platform: ["Ctrl", "Shift", "F"] or ["⌘", "⇧", "F"]. */
export function chordLabel(chord: string, mac = IS_MAC): string[] {
  const c = parseChord(chord);
  const caps: string[] = [];
  if (c.ctrl || c.mod) caps.push(mac ? "⌘" : "Ctrl");
  if (c.alt) caps.push(mac ? "⌥" : "Alt");
  if (c.shift) caps.push(mac ? "⇧" : "Shift");
  caps.push(KEY_NAMES[c.key] ?? (c.key.length === 1 ? c.key.toUpperCase() : c.key));
  return caps;
}

/** The chord as one string, for tooltips and hints: "Ctrl+Shift+F" / "⌘⇧F". */
export function chordText(chord: string, mac = IS_MAC): string {
  return chordLabel(chord, mac).join(mac ? "" : "+");
}

/** A shortcut's first chord as a hint for this platform: shortcutHint("view.files") is "Ctrl+B" / "⌘B". */
export function shortcutHint(id: ShortcutId, mac = IS_MAC): string {
  return chordText(shortcut(id).keys[0]!, mac);
}
