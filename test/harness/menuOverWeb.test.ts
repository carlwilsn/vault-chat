// A web page is drawn by Windows above the whole app, so no z-index puts a menu over it: src/webView.ts measure() hides
// the page while something marked role="menu" (or "listbox") lies over it. A small popup without the mark is cut off at
// the page's edge (Carl 12-24: the apps menu).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("every small popup menu is marked as a menu, so a web page makes way for it", () => {
  const src = path.resolve(import.meta.dirname, "../../src"), bare: string[] = [];
  let seen = 0;
  for (const f of fs.readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!f.endsWith(".tsx")) continue;
    const text = fs.readFileSync(path.join(src, f), "utf8");
    // The opening tag of each floating card with a menu's padding, or the apps grid's.
    for (const m of text.matchAll(/["`]fixed z-[^"`]*["`]/g)) {
      if (!/\bshadow-lg\b/.test(m[0]) || !/ (py-1|p-\[7px\])[ "`]/.test(m[0])) continue;
      seen++;
      const from = text.lastIndexOf("<div", m.index), end = text.indexOf("\n", m.index + 400);
      const tag = text.slice(from, end).split(/<(?:button|Entries)\b/)[0];
      if (!/role="(menu|listbox)"/.test(tag)) bare.push(`${f}: ${m[0].slice(0, 60)}`);
    }
  }
  assert.ok(seen >= 4, `found ${seen}`);
  assert.deepEqual(bare, []);
});
