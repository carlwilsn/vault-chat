// A web page is drawn by Windows above the whole app, so no z-index puts a menu over it: src/webView.ts measure() hides
// the page while something marked role="menu" (or "listbox"; data-over-web on what is no menu) lies over it. A floating box without the mark can be cut
// off at the page's edge (Carl 12-24: the apps menu). So everything in src/ that floats is marked, or is named below
// with why no page cuts it. (That a marked one does hide the page: webTileDrawn.test.ts.)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

// (join(…, "src"): how the gate knows a test that looks at all of the interface.)
const SRC = path.join(import.meta.dirname, "../..", "src");

const PART = "a part of the tiles or the title bar, not something that opens";
const INSIDE = "opens inside its own panel, tile or dialog, which no page is in";
const WIDE = "hangs from the title bar over the page's top edge, wider than the gaps between the points measure() looks at";
/** Hiding the whole page is all that can be done for a small box, and too much for a line that goes by itself in a few
 *  seconds with nothing to press: a page can cover it. (So are two boxes made without JSX, not seen here: the toast,
 *  src/hostBackend.ts notify, and the recording badge, src/liveBridge.ts, which would keep the page hidden as long as
 *  the recording runs.) */
const PASSING = "its cards are marked (NoticeCard); the \"Updated\" line is not, it only passes by";
/** By file and the box's data-el, or the component that draws it. */
const UNMARKED: Record<string, string> = {
  "AutoHideTitlebar.tsx titlebar-slot": PART,
  "TileArea.tsx tile-divider": PART,
  "TileArea.tsx tile-divider-joint": PART,
  "TileBar.tsx web-pane-barzone": PART,
  "voiceParts.tsx voice-plain": PART,
  "plugins/voice/Controls.tsx VoiceCockpit": PART,
  "plugins/voice/Controls.tsx voice-signin": PART,
  "ChatModelPicker.tsx Menu": INSIDE,
  "ProjectChip.tsx ProjectChip": INSIDE,
  "SearchPicker.tsx Picker": INSIDE,
  "UsagePopover.tsx usage-popover": INSIDE,
  "plugins/chat/Header.tsx chat-menu": INSIDE,
  "plugins/chat/Transcript.tsx Transcript": INSIDE,
  "plugins/chat-rows/tail.tsx live-thinking": INSIDE,
  "plugins/chats/ChatsList.tsx chat-menu": INSIDE,
  "plugins/chats/ChatsList.tsx project-menu-list": INSIDE,
  "plugins/composer/Composer.tsx Composer": INSIDE,
  "plugins/composer/Composer.tsx composer-plus-menu": INSIDE,
  "plugins/filetree/Tree.tsx Tree": INSIDE,
  "VaultPicker.tsx vault-picker-menu": WIDE,
  "plugins/vaults/Picker.tsx vault-picker-menu": WIDE,
  "plugins/titlebar/Bar.tsx SyncChip": WIDE,
  "UpdateBanner.tsx Notices": PASSING,
};

type Box = { key: string; line: number; marked: boolean };

/** Every element drawn over the others: `fixed`, `absolute` with a z-index, or put in a portal. Not one the pointer
 *  goes through, nor one that covers everything (inset-0, inset-3): the page is always hidden under that. `names`: the class
 *  lists kept as a constant (src/ui.tsx MENU_PANEL), by name. */
function floating(file: string, text: string, names: Map<string, string>): Box[] {
  const out: Box[] = [];
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visit = (n: ts.Node, component: string, portal: boolean): void => {
    if ((ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n)) && n.name && ts.isIdentifier(n.name) && /^[A-Z][A-Za-z0-9]*[a-z]/.test(n.name.text)) component = n.name.text;
    if (ts.isJsxOpeningLikeElement(n) && /^[a-z]/.test(n.tagName.getText())) {
      const at = new Map(n.attributes.properties.flatMap((p) => (ts.isJsxAttribute(p) ? [[p.name.getText(), p.initializer?.getText() ?? ""] as const] : [])));
      const cls = (at.get("className") ?? "").replace(/\b[A-Z][A-Z_]{3,}\b/g, (w) => names.get(w) ?? w);
      const look = cls + " " + (at.get("style") ?? "");
      const has = (c: string) => new RegExp(`(^|[\\s"'\`])${c}(?=[\\s"'\`]|$)`).test(cls);
      const placed = (p: string) => has(p) || new RegExp(`position:\\s*["']${p}["']`).test(look);
      const over = placed("fixed") || (placed("absolute") && (has("-?z-\\S+") || /zIndex/.test(look)));
      if ((over || portal) && !has("pointer-events-none") && !has("inset-\\d+"))
        out.push({ key: `${file} ${/^"(.+)"$/.exec(at.get("data-el") ?? "")?.[1] ?? component}`, line: tree.getLineAndCharacterOfPosition(n.getStart()).line + 1, marked: at.has("data-over-web") || /["'](menu|listbox)["']/.test(at.get("role") ?? "") });
    }
    // What a portal is given to draw: its outermost element.
    if (ts.isCallExpression(n) && /(^|\.)createPortal$/.test(n.expression.getText()) && n.arguments[0]) {
      let root: ts.Node = n.arguments[0];
      while (ts.isParenthesizedExpression(root)) root = root.expression;
      tops.add(ts.isJsxElement(root) ? root.openingElement : root);
    }
    ts.forEachChild(n, (c) => visit(c, component, tops.has(c)));
  };
  const tops = new Set<ts.Node>();
  visit(tree, "", false);
  return out;
}

const texts = fs.readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f)).map((f) => [f.replace(/\\/g, "/"), fs.readFileSync(path.join(SRC, f), "utf8")] as const);
const names = new Map(texts.flatMap(([, t]) => [...t.matchAll(/^(?:export )?const ([A-Z][A-Z_]{3,}) =\s*["`]([^"`]*)["`]/gm)].map((m) => [m[1]!, m[2]!] as const)));

test("everything that floats over the tiles is marked for a web page to make way, or is known not to be cut off by a web page", () => {
  // (Only the files that can hold one are parsed.)
  const kept = [...names].filter(([, c]) => /\bfixed\b|\babsolute\b|\bz-/.test(c)).map(([n]) => n);
  const may = (t: string) => /\bfixed\b|createPortal/.test(t) || (/\babsolute\b/.test(t) && /\bz-|zIndex/.test(t)) || kept.some((n) => t.includes(n));
  const all = texts.filter(([f, t]) => f.endsWith(".tsx") && may(t)).flatMap(([f, t]) => floating(f, t, names));
  assert.ok(all.filter((b) => b.marked).length >= 6, `found ${all.length}`);
  const bare = all.filter((b) => !b.marked && !UNMARKED[b.key]).map((b) => `src/${b.key} (line ${b.line})`);
  assert.deepEqual(bare, [], 'give a menu role="menu" (or use ContextMenu, src/ui.tsx), another box data-over-web, so a web page makes way for it');
});

test("a floating box is found however it is written", () => {
  const found = (jsx: string) => floating("X.tsx", `function Thing() { return ${jsx}; }`, names).map((b) => b.marked);
  assert.deepEqual(found(`<div className="fixed z-50 p-1" />`), [false]);
  assert.deepEqual(found(`<div role="menu" className="fixed z-50 p-1" />`), [true]);
  assert.deepEqual(found(`<div data-over-web className="fixed z-50 p-1" />`), [true]);
  assert.deepEqual(found(`<div className={cn("absolute z-30", MENU_PANEL)} />`), [false]);
  assert.deepEqual(found(`<div className="p-1" style={{ position: "fixed", left: 3 }} />`), [false]);
  assert.deepEqual(found(`<>{open && createPortal((<ul className="menu"><li className="row" /></ul>), document.body)}</>`), [false]);
  assert.deepEqual(found(`<div className="absolute left-0 fixed-width" />`), []);
  assert.deepEqual(found(`<div className="fixed inset-0 z-50"><p /></div>`), []);
});
