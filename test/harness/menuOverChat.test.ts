// What opens from the left panel (the apps menu, the files' + menu, a file's right-click menu) lies over the tiles and
// the docked chat. All three panes share one stacking context, so a box around those menus that starts its own traps them
// under whatever in a chat has the same z-index or more: the composer's + was drawn through the apps menu (Carl 12-31;
// the files' foot row was z-10). So nothing around them may start one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
/** Classes and CSS that start a stacking context. */
const TRAPS = /(^|[\s"'`:])(-?z-(?!auto)\S+|isolate|fixed|sticky|opacity-(?!100)\S+|-?(translate|rotate|scale|skew)-\S+|transform|will-change-\S+|(backdrop-)?(blur|filter)\S*|mix-blend-\S+|contain-\S+)(?=[\s"'`]|$)/;
const CSS_TRAPS = /(^|[;\s])(z-index|isolation|transform|translate|scale|rotate|opacity|filter|backdrop-filter|will-change|mix-blend-mode|contain|container-type|perspective|clip-path|mask)\s*:/;

/** The opening tags around `hit` in a file, innermost first. */
function around(file: string, hit: (n: ts.JsxOpeningLikeElement) => boolean): string[][] {
  const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[][] = [];
  const visit = (n: ts.Node, over: string[]): void => {
    if (ts.isJsxOpeningLikeElement(n) && hit(n)) out.push(over);
    const mine = ts.isJsxElement(n) ? [n.openingElement.getText(), ...over] : over;
    // (an element's own opening tag is not inside it)
    n.forEachChild((c) => visit(c, ts.isJsxElement(n) && c === n.openingElement ? over : mine));
  };
  visit(tree, []);
  return out;
}

test("nothing around the left panel's menus starts a stacking context", () => {
  const has = (s: string) => (n: ts.JsxOpeningLikeElement) => n.getText().includes(s);
  const places = {
    "the apps menu's button": around("src/App.tsx", (n) => n.tagName.getText() === "AppsFoot"),
    "the files' + (Soft)": around("src/App.tsx", has("ref={filesFootRef}")),
    "the file tree": around("src/App.tsx", (n) => n.tagName.getText() === "FileTree"),
    "the apps menu": around("src/apps/AppMenu.tsx", has('data-el="app-grid"')),
    "a file's menu": around("src/plugins/filetree/Tree.tsx", has('role="menu"')),
  };
  for (const [what, all] of Object.entries(places)) {
    assert.ok(all.length, `${what} was found`);
    for (const tag of all.flat()) assert.doesNotMatch(tag, TRAPS, `around ${what}`);
  }
  assert.match('<div className="relative z-10 flex">', TRAPS);
});

test("nor does a style rule for those boxes", () => {
  for (const file of ["src/soft.css", "src/App.css"]) {
    const css = read(file).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g))
      if (sel!.split(",").some((s) => /\[data-el="(files-foot|apps-foot|file-tree)"\]$/.test(s.trim()))) assert.doesNotMatch(body!, CSS_TRAPS, `${file}: ${sel!.trim()}`);
  }
});
