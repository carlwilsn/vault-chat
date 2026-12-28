// The keyboard shortcut registry (src/shortcuts.ts) is the one source of truth:
// - every key the app's handlers act on is in it (grepped from src/);
// - every entry names files that really handle it;
// - there is no shortcut sheet (Carl asks the agent): app/settings' state lists every entry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { SHORTCUTS, SUPPRESSED_KEYS, parseChord, hit, chordMatches, cmKey, chordLabel, chordText, isMod, monacoKeys, shortcutHint, type Shortcut } from "../../src/shortcuts.ts";

const root = join(import.meta.dirname, "..", "..");
const all = SHORTCUTS as readonly Shortcut[];

// Not key bindings: clientEvents.ts names every keyboard event as a chord for
// the activity log (it reacts to any key, binds none); driveSteps.ts synthesizes
// key presses for the laptop driver (it sends keys, binds none); src/lib is
// vendored UI; the registry itself; pageInput.ts records the keys Carl presses inside a page (it binds none:
// typing keys are told apart from the rest, for the record).
const NOT_HANDLERS = new Set(["src/clientEvents.ts", "src/driveSteps.ts", "src/shortcuts.ts", "src/pageInput.ts"]);

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, d.name);
    if (d.isDirectory()) {
      if (d.name !== "lib") out.push(...sources(p));
    } else if (/\.tsx?$/.test(d.name)) out.push(p);
  }
  return out;
}

const NAMED = /^(Escape|Enter|Tab|Arrow(Up|Down|Left|Right)|F\d{1,2}|Backspace|Delete|Home|End|PageUp|PageDown|Space| )$/;
const norm = (k: string) => (k === "Escape" ? "Esc" : k.length === 1 ? k.toUpperCase() : k);

/** Every key a handler in src/ compares against: [file, key]. */
function handledKeys(): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  for (const abs of sources(join(root, "src"))) {
    const file = relative(root, abs).replace(/\\/g, "/");
    if (NOT_HANDLERS.has(file)) continue;
    const src = readFileSync(abs, "utf8");
    // e.key === "Escape", k === "b", key !== "l", e.key.toLowerCase() === "d"
    for (const m of src.matchAll(/\b(?:\w+\.key|k|key)(?:\.toLowerCase\(\))?\s*[!=]==\s*"([^"]*)"/g)) {
      const lit = m[1]!;
      if (lit.length === 1 || NAMED.test(lit)) found.push([file, norm(lit)]);
    }
    // CodeMirror keymaps: key: "Mod-k"
    for (const m of src.matchAll(/\bkey:\s*"((?:Mod|Ctrl|Alt|Shift|Cmd)-[^"]+)"/g)) found.push([file, norm(m[1]!.split("-").pop()!)]);
    // Monaco: KeyCode.KeyK
    for (const m of src.matchAll(/KeyCode\.Key([A-Z])\b/g)) found.push([file, m[1]!]);
    // e.code === "KeyK" / "Slash"
    for (const m of src.matchAll(/\.code\s*[!=]==\s*"([^"]+)"/g)) found.push([file, m[1]!.replace(/^Key/, "")]);
  }
  return found;
}

test("every key handled in src/ is in the shortcut registry", () => {
  const entries = [...all.map((s) => ({ keys: s.keys, files: s.files })), SUPPRESSED_KEYS];
  const found = handledKeys();
  assert.ok(found.length > 30, `the grep finds the handlers (${found.length})`);
  const missing = found.filter(
    ([file, key]) => !entries.some((e) => (e.files as readonly string[]).includes(file) && e.keys.some((c) => norm(parseChord(c).key) === key)),
  );
  assert.deepEqual(
    [...new Set(missing.map(([f, k]) => `${f}: ${k}`))],
    [],
    "add these to src/shortcuts.ts (with the file in `files`), or bind them through hit()",
  );
});

test("every registry entry names files that handle it", () => {
  const ids = new Set<string>();
  for (const s of all) {
    assert.ok(!ids.has(s.id), `duplicate id ${s.id}`);
    ids.add(s.id);
    assert.ok(s.label.split(/\s+/).length <= 4, `${s.id}: a short label`);
    for (const f of s.files) {
      assert.ok(existsSync(join(root, f)), `${s.id}: ${f} exists`);
      const src = readFileSync(join(root, f), "utf8");
      const lits = s.keys.map((c) => parseChord(c).key).flatMap((k) => (k === "Esc" ? ["\"Escape\""] : [`"${k}"`, `"${k.toLowerCase()}"`, `Key${k.toUpperCase()}`]));
      const uses = src.includes(`"${s.id}"`) || lits.some((l) => src.includes(l)) || s.id === "chat.newline";
      assert.ok(uses, `${s.id}: ${f} reads it from the registry or handles its key`);
    }
  }
});

const ev = (key: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}, code?: string) => ({
  key,
  code,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

test("no shortcut sheet: Ctrl+/ is bound to nothing, nothing mounts or opens a sheet", () => {
  assert.ok(!all.some((s) => s.keys.includes("Mod+/")), "Ctrl+/ is bound to nothing (the sheet was dropped)");
  assert.ok(!all.some((s) => s.keys.includes("Mod+H")), "Ctrl+H is bound to nothing (History was dropped)");
  assert.equal(existsSync(join(root, "src/ShortcutSheet.tsx")), false);
  for (const f of ["src/App.tsx", "src/ChatWindow.tsx", "src/SettingsPane.tsx", "src/plugins/settings/Pane.tsx", "src/plugins/settings/index.tsx"])
    assert.doesNotMatch(readFileSync(join(root, f), "utf8"), /ShortcutSheet|openShortcuts|settings-shortcuts/, f);
});

test("chords match exactly, and translate for the editors and the Mac", () => {
  assert.equal(chordMatches(ev("F", { ctrlKey: true, shiftKey: true }), "Mod+Shift+F"), true);
  assert.equal(chordMatches(ev("f", { ctrlKey: true }), "Mod+Shift+F"), false);
  assert.equal(chordMatches(ev("d", { metaKey: true }), "Ctrl+D", false), false, "off a Mac, Ctrl is the Ctrl key, not the Windows key");
  assert.equal(hit(ev("j", { ctrlKey: true, shiftKey: true }), "view.terminalOther"), true);
  assert.equal(hit(ev("Escape"), "view.close"), true);
  assert.equal(cmKey("edit.inline"), "Mod-k");
  assert.deepEqual(chordLabel("Mod+Shift+F", false), ["Ctrl", "Shift", "F"]);
  assert.deepEqual(chordLabel("Mod+Shift+F", true), ["⌘", "⇧", "F"]);
  assert.deepEqual(chordLabel("Ctrl+D", true), ["⌘", "D"], "every Ctrl+X is Cmd+X on a Mac");
  assert.equal(chordText("Mod+Shift+F", false), "Ctrl+Shift+F");
  assert.equal(chordText("Mod+Shift+F", true), "⌘⇧F");
  assert.equal(shortcutHint("view.files", false), "Ctrl+B");
  assert.equal(shortcutHint("voice.toggle", true), "⌘D");
});

test("on a Mac every app shortcut is Cmd: Ctrl+letter stays the Mac's own text key; elsewhere nothing changes", () => {
  const mac = true;
  // Cmd fires the app's shortcuts, Mod and Ctrl chords alike.
  assert.equal(hit(ev("k", { metaKey: true }), "edit.inline", mac), true);
  assert.equal(hit(ev("B", { metaKey: true, shiftKey: true }), "view.chat", mac), true);
  assert.equal(hit(ev("d", { metaKey: true }), "voice.toggle", mac), true);
  assert.equal(hit(ev("M", { metaKey: true, shiftKey: true }), "voice.mute", mac), true);
  // Ctrl is not: Ctrl+K/E/B/N/T/D are kill-line, end, back, next line, transpose, delete in every Mac text field.
  for (const [k, id] of [["k", "edit.inline"], ["e", "edit.mode"], ["b", "view.files"], ["n", "files.note"], ["t", "chat.new"], ["d", "voice.toggle"]] as const) {
    assert.equal(hit(ev(k, { ctrlKey: true }), id, mac), false, `Ctrl+${k} on a Mac`);
    assert.equal(hit(ev(k, { ctrlKey: true, metaKey: true }), id, mac), false, `Ctrl+Cmd+${k} on a Mac`);
  }
  assert.equal(hit(ev("Escape", { metaKey: true }), "view.close", mac), false);
  assert.equal(hit(ev("Escape"), "view.close", mac), true);
  // Option+L types "¬" on a Mac: the physical key decides.
  assert.equal(hit({ ...ev("¬", { altKey: true }), code: "KeyL" }, "view.theme", mac), true);
  assert.equal(isMod(ev("k", { metaKey: true }), true), true);
  assert.equal(isMod(ev("k", { ctrlKey: true }), true), false);
  // Windows/Linux: exactly as before (Ctrl, or the Windows/Super key for Mod chords).
  assert.equal(hit(ev("k", { ctrlKey: true }), "edit.inline", false), true);
  assert.equal(hit(ev("k", { metaKey: true }), "edit.inline", false), true);
  assert.equal(hit(ev("d", { ctrlKey: true }), "voice.toggle", false), true);
  assert.equal(isMod(ev("k", { ctrlKey: true }), false), true);
  // The editors: CodeMirror's Mod and Monaco's CtrlCmd are Cmd on a Mac already; a Ctrl chord becomes them there.
  assert.equal(cmKey("edit.inline", true), "Mod-k");
  const monaco = { KeyMod: { CtrlCmd: 2048, WinCtrl: 256, Shift: 1024, Alt: 512 }, KeyCode: { KeyK: 41, KeyD: 34 } };
  assert.equal(monacoKeys("edit.inline", monaco, true), 2048 | 41);
  assert.equal(monacoKeys("edit.inline", monaco, false), 2048 | 41);
});

test("one key asks everywhere: Ctrl+K in the editors and the viewers, and nothing answers to Ctrl+L", () => {
  const ask = SHORTCUTS.filter((s) => s.label === "Ask or edit");
  assert.deepEqual(ask.map((s) => s.keys), [["Mod+K"]]);
  assert.deepEqual([...ask[0]!.files], ["src/InlineEditPrompt.tsx", "src/LiveEditor.tsx", "src/MonacoEditor.tsx", "src/plugins/viewer/Pane.tsx"]);
  assert.deepEqual(SHORTCUTS.filter((s) => (s.keys as readonly string[]).some((k) => /^(Mod|Ctrl)\+L$/.test(k))), []);
});

test("on-screen hints name the platform's keys: no \"Ctrl+\" typed into a label", () => {
  // Tooltips and visible text get their chord from shortcutHint / chordText (⌘ on a Mac). Words the agent reads
  // (offer descriptions, prompts, activity lines) may say Ctrl+K: they describe Carl's Windows laptop.
  const offenders: string[] = [];
  for (const abs of sources(join(root, "src"))) {
    const file = relative(root, abs).replace(/\\/g, "/");
    if (!file.endsWith(".tsx") && file !== "src/terminal.ts") continue;
    readFileSync(abs, "utf8").split("\n").forEach((line, i) => {
      const code = line.trim();
      if (/^(\/\/|\*|\/\*|\{\/\*|")/.test(code) || /description:|throw new Error/.test(code)) return;
      if (/(title|placeholder|aria-label|label)=\{?["`][^"`]*Ctrl\+/.test(code) || /["`>][^"`<]*\bCtrl\+[A-Z/][^"`<]*["`<]/.test(code)) offenders.push(`${file}:${i + 1}: ${code.slice(0, 120)}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("app/settings' state shortcuts lists every registry entry", async () => {
  const src = readFileSync(join(root, "src/plugins/settings/index.tsx"), "utf8");
  assert.match(src, /shortcuts: \{[\s\S]*?read: \(\) => SHORTCUTS\.map/, "the state reads the registry itself");
});
