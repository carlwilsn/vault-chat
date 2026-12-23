// The mockup's Browser shows real sites in a page of its own; the app's own policy stays shut (preview/plugin.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-expect-error plain JS
import { webWrapper } from "../../preview/plugin.mjs";

test("only the app itself opens a real site, https only, its address written as text", () => {
  assert.match(webWrapper('https://example.com/?a="><script>', "same-origin"), /src="https:\/\/example\.com\/\?a=[^"<>]*" sandbox/);
  for (const site of ["cross-site", "same-site", "none", undefined]) assert.equal(webWrapper("https://example.com/", site), null, String(site));
  for (const u of ["http://example.com/", "javascript:alert(1)", "file:///etc/passwd", "", null]) assert.equal(webWrapper(u, "same-origin"), null, String(u));
});
test("the page's own policy frames no outside site: an app or a note's page could carry data out in its address", () => {
  const src = readFileSync(new URL("../../preview/plugin.mjs", import.meta.url), "utf8"), own = src.slice(src.indexOf("const CSP = ["), src.indexOf('].join("; ")'));
  assert.doesNotMatch(own, /https:(?!\/\/)/);
});
