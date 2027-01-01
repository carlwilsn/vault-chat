// A file read aloud (server/reading.ts): every part of it is said or named, in order; what is not plain text goes to the agent.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../shims/domStubs";
import { makePdf } from "./pdfgen";

vi.mock("pdfjs-dist", () => import("pdfjs-dist/legacy/build/pdf.mjs"));
const v = vi.hoisted(() => ({ said: [] as any[], left: 0 as number | null, unread: null as (() => string | null) | null, written: null as ((json: string) => void) | null, cut: undefined as any, turn: 1 as number | null }));
vi.mock("../speakAloud", () => ({ sayFile: (_c: string, _p: string, lines: any[]) => void v.said.push(...lines), voiceLeftFor: () => v.left, answering: () => v.turn, whenUnread: (_c: string, f: any) => void (v.unread = f), leftAt: () => { const c = v.cut; v.cut = undefined; return c; }, whenWritten: (_c: string, f: any) => void (v.written = f) }));
const { readAloud } = await import("../reading");
const { pdfRead } = await import("../engine/extraTools");

let dir = "";
beforeAll(() => (mkdirSync(join((dir = mkdtempSync(join(tmpdir(), "vc-reading-"))), ".vault-chat")), undefined));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => void ((v.said = []), (v.left = 0), (v.unread = null)));
let n = 0;
const file = (name: string, body: string | Uint8Array) => (writeFileSync(join(dir, name), body), join(dir, name));
const read = (path: string, o: object = {}, conv = `c${n}`) => readAloud({ vault: dir, conv, name: path, file: path, attached: [], ...o });
const fresh = () => void n++;
const page = (lines: string[], drawn = "") => `${drawn}BT /F1 12 Tf 20 700 Td ${lines.map((l) => `(${l}) Tj 0 -20 Td`).join(" ")} ET`;
const PICTURE = "0.5 g 100 100 300 200 re f 0 g ";
const texts = () => v.said.map((s) => s.text);

it("a PDF: plain pages by themselves, one with a picture by the agent, an empty one named; what it leaves out comes back", async () => {
  fresh();
  const p = file("deck.pdf", makePdf([page(["The first page is only a line of text."]), page(["The mill stands on the river bank.", "Its wheel turns with the tide."], PICTURE), page([]), page(["Here the last page ends it all."])]));
  const a = await read(p);
  expect(texts()).toEqual(["The first page is only a line of text."]);
  expect(a.text).toMatch(/page 2 of 4.*\[page 2: something drawn/s);
  expect(a.resources?.[0]?.mimeType).toBe("application/pdf");
  expect(v.unread!()).toBe("I stopped before page 2 of 4.");
  const half = { part: 2, lines: [{ text: "The mill stands on the river bank." }] };
  await expect(read(p, { told: [{ part: 4, lines: [{ text: "x" }] }] })).rejects.toThrow(/page 4 is not one/);
  expect(v.said).toHaveLength(1);
  // What he has is said at once; what is missing comes next.
  const b = await read(p, { told: [half] });
  expect(texts()).toHaveLength(2);
  expect(b.text).toMatch(/Not in what you gave for page 2: "Its wheel turns with the tide\."/);
  const c = await read(p, { told: [{ part: 2, lines: [{ text: "Its wheel turns with the tide." }, { text: "The picture shows the mill from the east.", area: [0.1, 0.6, 0.5, 0.3] }] }] });
  expect(texts().slice(1)).toEqual(["The mill stands on the river bank.", "Its wheel turns with the tide.", "The picture shows the mill from the east.", "Page 3 is empty.", "Here the last page ends it all."]);
  expect(v.said.slice(1, 4).map((s) => s.at)).toEqual([{ page: 2, text: "The mill stands on the river bank." }, { page: 2, text: "Its wheel turns with the tide." }, { page: 2, area: [0.1, 0.6, 0.5, 0.3] }]);
  expect(c.text).toMatch(/one short line that fits there/);
  expect(v.unread).toBeNull();
  // He cut in: from the words he has not heard, as they were given.
  v.said = [];
  await read(p, { from: "The picture shows the mill" });
  expect(texts()).toEqual(["The picture shows the mill from the east.", "Page 3 is empty.", "Here the last page ends it all."]);
});

it("left out on purpose: he hears it; from and to: a page, or words", async () => {
  fresh();
  const p = file("two.pdf", makePdf([page(["One is a page with a sentence.", "And another sentence is here."]), page(["A list of names stands on this page."], PICTURE), page(["Three."])]));
  await read(p, { from: "And another", to: { page: 2 } });
  const r = await read(p, { told: [{ part: 2, lines: [], left_out: "a list of names" }] });
  expect(texts()).toEqual(["And another sentence is here.", "I leave out a list of names."]);
  expect(r.text).toMatch(/That is all/);
  await expect(read(p, { from: "page 9" })).rejects.toThrow(/3 pages, no page 9/);
});

it("the next parts are handed over while there is still enough to say, several once it is known how long they take", async () => {
  fresh();
  const p = file("long.pdf", makePdf(Array.from({ length: 6 }, (_, i) => page([`This is what stands on page ${i + 1} of it.`], PICTURE))));
  const told = (...ns: number[]) => ({ told: ns.map((part) => ({ part, lines: [{ text: `This is what stands on page ${part} of it.` }] })) });
  expect((await read(p)).text).toMatch(/Now you: page 1 of 6/);
  v.left = 60;
  let done = false;
  const next = read(p, told(1)).then((r) => ((done = true), r));
  await new Promise((f) => setTimeout(f, 500));
  expect([done, texts()]).toEqual([false, ["This is what stands on page 1 of it."]]);
  v.left = 1;
  expect((await next).text).toMatch(/Now you: page 2, 3, 4 of 6/);
  v.left = null;
  expect((await read(p, told(2, 3, 4))).text).toMatch(/cut in.*page 5/);
});

it("code: a walk through all of it, each stretch by its lines", async () => {
  fresh();
  const p = file("a.py", Array.from({ length: 30 }, (_, i) => `def f${i}(x):\n    y = x + ${i}\n\n    return y\n`).join("\n"));
  const a = await read(p);
  expect(a.text).toMatch(/part 1 of 3.*\n1 def f0\(x\):/s);
  const last = Number([...a.text.matchAll(/^(\d+) /gm)].at(-1)![1]);
  const b = await read(p, { told: [{ part: 1, lines: [{ text: "The first two add a number.", line: 1, endLine: 9 }] }] });
  expect(b.text).toMatch(/lines 11-12, 14, 16-17/);
  // It goes on without them: he is told.
  await read(p, { told: [{ part: 2, lines: [{ text: "The same.", line: 1, endLine: 200 }] }] });
  expect(texts()[1]).toMatch(/^Not read on part 1: lines 11-12/);
  fresh();
  v.said = [];
  await read(p);
  await read(p, { told: [{ part: 1, lines: [{ text: "Each adds its own number.", line: 1, endLine: last }] }] });
  expect(v.said[0].at).toEqual({ line: 1, endLine: last });
});

it("a notebook: its text by itself, a cell of code by the agent with its output and picture", async () => {
  fresh();
  const p = file("n.ipynb", JSON.stringify({ cells: [{ cell_type: "markdown", source: ["# Tides\n", "They rise."] }, { cell_type: "code", source: "plot(x)", outputs: [{ data: { "image/png": "QUJD", "text/plain": "<Figure>" } }, { text: ["42\n"] }] }, { cell_type: "markdown", source: "The end." }] }));
  const a = await read(p);
  expect(texts()).toEqual(["Tides", "They rise."].map((t, i) => (i ? t : "# Tides")));
  expect(a.text).toMatch(/\[cell 2: code\]\nplot\(x\)\n--- its output:\n<Figure>\n42/);
  expect(a.images).toEqual([{ data: "QUJD", mimeType: "image/png" }]);
  await read(p, { told: [{ part: 2, lines: [{ text: "It draws the tide." }] }] });
  expect(v.said.slice(2).map((s) => [s.text, s.at ?? s.cell])).toEqual([["It draws the tide.", { cell: 2 }], ["The end.", 3]]);
});

it("a note: its text by itself, a table, code and a picture beside it by the agent, each marked at its first lines", async () => {
  fresh();
  file("mill.png", Buffer.from("abc"));
  const p = file("n.md", "# Mill\nIt turns.\n\n| tide | power |\n|---|---|\n| high | 9 |\n\nThen this.\n\n![the mill](mill.png)\n\n![](https://x.org/a.png)\n\n```js\nrun()\n```\n");
  const a = await read(p);
  expect(texts()).toEqual(["# Mill", "It turns."]);
  expect(a.text).toMatch(/part 2 of 6.*\[part 2: a table\]\nafter "It turns\."\n\| tide \| power/s);
  const b = await read(p, { told: [{ part: 2, lines: [{ text: "At high tide the power is nine." }] }] });
  expect(v.said.at(-2).at).toEqual({ text: "| tide | power |\n|---|---|\n| high | 9 |" });
  expect(b.text).toMatch(/part 4, 6 of 6/);
  expect(b.images).toEqual([{ data: "YWJj", mimeType: "image/png" }]);
});

it("of several given at once the first is not whole: the others wait for what is missing in it", async () => {
  fresh();
  const p = file("four.pdf", makePdf([1, 2, 3, 4].map((i) => page([`This is what stands on page ${i} of it.`, `${["Rivers", "Mountains", "Oceans", "Deserts"][i - 1]} come second and are drawn below.`], PICTURE))));
  const all = (i: number) => ({ part: i, lines: [{ text: `This is what stands on page ${i} of it.` }, { text: `${["Rivers", "Mountains", "Oceans", "Deserts"][i - 1]} come second and are drawn below.` }] });
  await read(p);
  await read(p, { told: [all(1)] });
  const r = await read(p, { told: [{ part: 2, lines: [{ text: "This is what stands on page 2 of it." }] }, all(3), all(4)] });
  expect(r.text).toMatch(/for page 2: .*Now you: page 2 of 4/s);
  await read(p, { told: [{ part: 2, lines: [{ text: "Mountains come second and are drawn below." }] }] });
  expect(texts().slice(2)).toEqual([2, 3, 4].flatMap((i) => all(i).lines.map((l) => l.text)));
});

it("a PDF's text by itself says which pages have more on them than it", async () => {
  const p = file("bare.pdf", makePdf([page(["Only a line of text stands here."]), page(["Look at the figure."], PICTURE), page([])]));
  (await import("../commands/registry")).registerAll((await import("../commands/fs")).fsCommands);
  const text = await pdfRead(dir, { path: p, pages: "1-3" });
  expect(text).toContain("Look at the figure.");
  expect(text).toMatch(/not all there is on page 2 \(something drawn\)\. PdfPages/);
});

it("what it gives is said as it is written, each line once; a part with something missing waits for the whole of it", async () => {
  fresh();
  const SEAS = ["Rivers", "Mountains", "Oceans", "Deserts"];
  const p = file("stream.pdf", makePdf(SEAS.map((x) => page([`${x} come first and are drawn below.`], PICTURE))));
  await read(p);
  const line = (n: number, more: string) => ({ text: n ? `${SEAS[n - 1]} come first and are drawn below.` : more });
  const call = (told: object[]) => JSON.stringify({ plugin: "box:voice", action: "say", args: { path: p, told } });
  const whole = call([{ part: "page 1", lines: [line(1, ""), line(0, "A grey box."), line(0, "And {so} on.")] }]);
  for (let i = 1; i < whole.length; i++) v.written!(whole.slice(0, i));
  expect(texts()).toEqual(["Rivers come first and are drawn below.", "A grey box."]);
  const next = await read(p, { told: JSON.parse(whole).args.told });
  expect(texts()).toEqual(["Rivers come first and are drawn below.", "A grey box.", "And {so} on."]);
  expect(next.text).toMatch(/Now you: page 2, 3, 4 of 4/);
  // Page 3 is not whole: nothing after it is said before that comes back to it.
  const three = call([{ part: 2, lines: [line(2, "")] }, { part: 3, lines: [line(0, "Another box.")] }, { part: 4, lines: [line(4, "")] }]);
  for (let i = 1; i < three.length; i++) v.written!(three.slice(0, i));
  expect(texts().slice(3)).toEqual(["Mountains come first and are drawn below."]);
  const open = await read(p, { told: JSON.parse(three).args.told });
  expect(texts().slice(4)).toEqual(["Another box."]);
  expect(open.text).toMatch(/Not in what you gave for page 3: "Oceans come first/);
  const end = await read(p, { told: [{ part: 3, lines: [line(3, "")] }] });
  expect(texts().slice(5)).toEqual(["Oceans come first and are drawn below.", "Deserts come first and are drawn below."]);
  expect(end.text).toMatch(/all of what was to be read/);
});

it("he cut in, and it goes on with what comes next: what he had not heard is said first, nothing twice and nothing lost", async () => {
  fresh();
  const p = file("cut.pdf", makePdf(["Rivers", "Mountains", "Oceans"].map((x) => page([`${x} come first and are drawn below.`], PICTURE))));
  const one = [{ text: "Rivers come first and are drawn below." }, { text: "A grey box." }];
  await read(p);
  await read(p, { told: [{ part: 1, lines: one }] });
  // Of page 2 one line was said as it was written; he had heard it all but the box of page 1.
  const two = [{ text: "Mountains come first and are drawn below." }, { text: "A second box." }];
  const json = JSON.stringify({ action: "say", args: { path: p, told: [{ part: 2, lines: two }] } });
  v.written!(json.slice(0, json.indexOf("A second")));
  expect(texts()).toEqual([...one.map((l) => l.text), two[0]!.text]);
  v.cut = v.said[1];
  v.said = [];
  await read(p, { told: [{ part: 2, lines: two }] });
  expect(texts()).toEqual(["A grey box.", two[0]!.text, "A second box."]);
});

it("he cut in, and it goes on from the words he had not heard: what was given is said with nothing written again, then the next part is handed over", async () => {
  fresh();
  const p = file("kept.pdf", makePdf(["Rivers", "Mountains"].map((x) => page([`${x} come first and are drawn below.`], PICTURE))));
  await read(p);
  await read(p, { told: [{ part: 1, lines: [{ text: "Rivers come first and are drawn below." }, { text: "A grey box." }] }] });
  v.cut = v.said[1];
  v.said = [];
  const r = await read(p, { from: "A grey box." });
  expect(texts()).toEqual(["A grey box."]);
  expect(r.text).toMatch(/Now you: page 2 of 2/);
});

it("a page that begins in the middle of a sentence: read from that page on, the sentence is said whole; from the page before, once", async () => {
  fresh();
  const p = file("over.pdf", makePdf([page(["The river rises in spring.", "It is fed by snow that melts on the high"]), page(["slopes above the town. The mill stands below."])]));
  await read(p, { from: 2 });
  expect(texts()).toEqual(["It is fed by snow that melts on the high slopes above the town.", "The mill stands below."]);
  fresh();
  v.said = [];
  await read(p);
  expect(texts()).toEqual(["The river rises in spring.", "It is fed by snow that melts on the high slopes above the town.", "The mill stands below."]);
});

it("code from a line on: what stands before it is not asked for", async () => {
  fresh();
  const p = file("half.py", Array.from({ length: 20 }, (_, i) => `x${i + 1} = ${i + 1}`).join("\n"));
  await read(p, { from: "x11 = 11" });
  const r = await read(p, { told: [{ part: 1, lines: [{ text: "Ten more.", line: 11, endLine: 20 }] }] });
  expect(r.text).toMatch(/all of what was to be read/);
});

it("he cut in while it waited for its turn: nothing of it is said under what he is answered", async () => {
  fresh();
  const p = file("under.pdf", makePdf(["Rivers", "Mountains"].map((x) => page([`${x} come first and are drawn below.`], PICTURE))));
  await read(p);
  v.left = 1000;
  const waits = read(p, { told: [{ part: 1, lines: [{ text: "Rivers come first and are drawn below." }] }] });
  await new Promise((f) => setTimeout(f, 300));
  v.turn = 2;
  expect((await waits).text).toMatch(/he cut in/);
  v.turn = 1;
  // Given once more: what he had heard of it is not said twice.
  const r = await read(p, { told: [{ part: 1, lines: [{ text: "Rivers, again." }] }] }).catch((e) => e);
  expect(r.text).toMatch(/page 1 was given before/);
  expect(texts()).toEqual(["Rivers come first and are drawn below."]);
});
