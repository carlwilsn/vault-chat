// Every vault page frame (the viewer and its tiles: src/HtmlView.tsx; inline in a chat: src/InlineHtmlFrame.tsx) may go
// fullscreen, so a <video>'s own fullscreen button works (Carl 12-02: it did nothing), and its sandbox stays scripts-only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { PAGE_FRAME_ALLOW } from "../../src/pageTheme.ts";

test("the page frame policy allows fullscreen and autoplay", () => {
  const feats = PAGE_FRAME_ALLOW.split(";").map((f) => f.trim());
  assert.ok(feats.includes("fullscreen"));
  assert.ok(feats.includes("autoplay"));
});

test("every iframe that hosts a vault page uses that policy, allowFullScreen and the scripts-only sandbox", () => {
  const files: string[] = [];
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx$/.test(n)) files.push(p); } };
  walk("src");
  let frames = 0;
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/<iframe\b[\s\S]*?\/>/g)) {
      if (!m[0].includes("PAGE_FRAME_ATTR")) continue; // web panes and other frames have their own policy
      frames++;
      assert.match(m[0], /allow=\{PAGE_FRAME_ALLOW\}/, `${f}: page frame allow`);
      assert.match(m[0], /\ballowFullScreen\b/, `${f}: page frame allowFullScreen`);
      assert.match(m[0], /sandbox="allow-scripts"/, `${f}: sandbox unchanged`);
    }
  }
  assert.ok(frames >= 2, `found the viewer and inline page frames (${frames})`);
});
