// The words of a file as they are said (server/sourceText.ts), and the place an agent names in them.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../shims/domStubs";
import { makePdf } from "./pdfgen";
import { placeIn, sourceText } from "../sourceText";

const page = (lines: string[]) => `BT /F1 12 Tf 20 700 Td ${lines.map((l) => `(${l}) Tj 0 -20 Td`).join(" ")} ET`;

// As the server is built (server/build.mjs).
vi.mock("pdfjs-dist", () => import("pdfjs-dist/legacy/build/pdf.mjs"));

let dir = "";
const put = (name: string, body: string | Uint8Array) => (writeFileSync(join(dir, name), body), join(dir, name));
const said = async (p: string) => (await sourceText(p)).map((s) => s.say ?? s.text);
beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "vc-source-"))));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("a page: every sentence once, hidden pages too, none of its controls; one drawn by its script says so", async () => {
  const p = put("b.html", '<title>x</title><nav>Contents</nav><section><h1>Tides</h1><p>The sea <b>rises</b> twice a day. Dr. Moon asked why, e.g. at noon.</p></section><section style="display:none"><p>Page two. It says "so." Then it ends</p><ul><li>One</li><li>Two items</li></ul></section><table><tr><td>1</td></tr></table><button>Next</button><a rel="next" href="c.html">Next chapter</a><script>1</script>');
  expect(await said(p)).toEqual(["Tides", "The sea rises twice a day.", "Dr. Moon asked why, e.g. at noon.", "Page two.", 'It says "so."', "Then it ends", "One", "Two items", "There is a table here."]);
  await expect(sourceText(put("e.html", "<div id=a></div><script>a.textContent='hi'</script>"))).rejects.toThrow(/drawn by its own script/);
});

it("a note: as it is said, code and a table named, an equation in words, no front matter", async () => {
  expect(await said(put("n.md", "---\na: b\n---\n# Limits\nA **limit** is near. It holds.\n\n```js\nx\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n$$\nx = 2\n$$\n\n- one\n- two\n"))).toEqual(["Limits.", "A limit is near.", "It holds.", "There is a piece of code here.", "There is a table here.", "x equals 2", "one.", "two."]);
});

it("a PDF: sentences over line and page ends, their page, no page numbers; places by page and by words", async () => {
  const pages = [["Tides", "The sea rises twice a day because the moon pulls on it and the", "earth turns under the bulge of water, which is very won-", "derful. It then falls. The second half of this long sentence", "1"], ["is on the next page of the book, where the text runs on and on.", "The end.", "2"]];
  const all = await sourceText(put("t.pdf", makePdf(pages.map(page))));
  expect(all.map((s) => [s.page, s.text.slice(0, 24)])).toEqual([[1, "Tides"], [1, "The sea rises twice a da"], [1, "It then falls."], [1, "The second half of this "], [2, "The end."]]);
  expect(all[1]!.text).toMatch(/very wonderful\.$/);
  expect([placeIn(all, 2), placeIn(all, 1, true), placeIn(all, "it then falls"), placeIn(all, "the moon pulls on it")]).toEqual([4, 3, 2, 1]);
  const two = [{ text: "Hello!" }, { text: "I always wish that tools came with data." }, { text: "So I asked." }];
  expect([placeIn(two, "Hello! I always wish"), placeIn(two, "with data. So I asked", true), placeIn(two, "wish that")]).toEqual([0, 2, 1]);
  expect(() => placeIn(all, 9)).toThrow(/pages 1 to 2/);
  expect(() => placeIn(all, "nothing like this at all")).toThrow(/no sentence/);
});

it("a PDF's figure: its labels are not read out, it is named", async () => {
  const lines = ["Figure 3 shows the whole of the mill from the side at low tide.", "the pond", "the sluice gate", "the race", "the wheel", "The pond stores the high tide and the wheel takes its push."];
  expect(await said(put("f.pdf", makePdf([page(lines)])))).toEqual([lines[0], "There is a figure or a table here.", lines[5]]);
});

it("a book whose other pages are hidden: all of it, and where the hidden ones begin", async () => {
  const p = put("book.html", '<section class="p"><h2>One</h2><p>First.</p></section><section class="p" hidden><h2>Two</h2><p>Second.</p></section><p hidden>Never.</p>');
  expect(await sourceText(p)).toEqual([{ text: "One" }, { text: "First." }, { text: "Two", turn: true }, { text: "Second." }]);
});

it("a page's links: one that only points is not said, and the sentence still stands as it is on the page; one that says something is", async () => {
  const a = (to: string, w: string) => `<a href="${to}">${w}</a>`;
  const p = put("l.html", `<h2>Sleep ${a("#sleep", "#")}</h2>
    <p>Use ${a("https://x.org/1", "this trick")} (${a("https://p.cc/1", "a")}) to read it.<sup>${a("#n1", "[1]")}</sup> Walker (${a("https://p.cc/2", "a")}, ${a("https://p.cc/3", "b")}) wrote it. See ${a("https://x.org/b", "a")} friend.</p>
    <p>The health service (${a("https://nih.gov", "NIH")}) agrees [${a("#r4", "4")}]. By equation (${a("#e3", "3")}), x is ${a("#two", "2")} [${a("https://x.org/q", "b")}]. He became (${a("https://p.cc/4", "a")}, ${a("https://x.org/2", "2")} (${a("https://p.cc/5", "a")})) a doctor.</p>`);
  const s = await sourceText(p);
  expect(s.map((x) => x.say ?? x.text)).toEqual(["Sleep", "Use this trick to read it.", "Walker wrote it.", "See a friend.", "The health service (NIH) agrees.", "By equation (3), x is 2.", "He became a doctor."]);
  expect(s[1]!.text).toBe("Use this trick (a) to read it.[1]");
});
