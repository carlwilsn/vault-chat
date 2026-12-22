// A living note's pure part (src/livenote/blocks.ts, paths.ts): its blocks, which saved result belongs to which block, what is
// out of date, and how a folder shows as one file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { collapseVc, isVc, knows, matchResults, noteStyle, pageSignatures, parseResults, placeOf, pythonBlocks, vcRoot, vcText } from "../../src/livenote/blocks.ts";
import { vcResolve } from "../../src/livenote/paths.ts";

const code = (t: string) => pythonBlocks(t).map((b) => b.code);

test("blocks: only a closed python fence that says run, with its offsets", () => {
  const t = "a\n```python run\nx = 1\n```\n~~~py run\ny\n~~~\n```js run\nz\n```\n```python\nplain\n```\n````md\n```python run\nno\n```\n````\n```python run\nopen";
  assert.deepEqual(code(t), ["x = 1", "y"]);
  for (const b of pythonBlocks(t)) assert.equal(t.slice(b.from, b.to).split("\n").slice(1, -1).join("\n"), b.code);
  assert.deepEqual(code("```python run\n```\n"), [""]);
  assert.deepEqual(code("```python run\r\nx\r\n```\r\n"), ["x"]);
  assert.deepEqual(code("```python running\nx\n```\n```python title=run\nx\n```\n```pythonrun\nx\n```"), [], "nothing else counts as asking");
  assert.deepEqual(code("- item\n  ```python run\n  if x:\n    y\n  ```\n> ```py run\n> z\n> ```"), ["if x:\n  y", "z"], "in a list or a quote, without its marks");
});

test("where a thing stands: a side or the middle, and a width; any other title stays a title", () => {
  assert.deepEqual(placeOf("right 45%"), { side: "right", width: 45 });
  assert.deepEqual(placeOf("left"), { side: "left" });
  assert.deepEqual(placeOf("center 60 height=300"), { side: "center", width: 60 });
  for (const t of ["", null, "height=480", "The right way", "left behind", "rightmost"]) assert.equal(placeOf(t), null);
  assert.deepEqual(pythonBlocks("```python run right 45%\nx\n```")[0]!.place, { side: "right", width: 45 });
});

test("the page's look is one comment at a line's start; other comments are only comments", () => {
  const t = "# A\n\n<!-- style\npage { background: #fff }\n-->\nwords";
  const s = noteStyle(t)!;
  assert.equal(t.slice(s.from, s.to), "<!-- style\npage { background: #fff }\n-->");
  for (const x of ["<!-- styles are nice -->", "<!-- todo -->", "text <!-- style page{} -->", "<!-- style page{}"]) assert.equal(noteStyle(x), null, x);
});

test("results left behind by a move are known by the code they came from", () => {
  assert.equal(knows(["a=1", "b=2", " "], [{ code: "a=1" }, { code: "b=2\n" }]), 1);
  assert.equal(knows(["a=1", "c"], [{ code: "a=1" }]), 0.5);
  assert.equal(knows([], [{ code: "" }]), 0);
  assert.equal(knows(["import pandas as pd\n# load"], [{ code: "import pandas as pd\n# load" }]), 0, "imports are anyone's");
});

test("results follow their block: by code, then by place; never to another block", () => {
  const r = ["a=1", "b=a", "c=b"].map((c, n) => ({ code: c, n }));
  assert.deepEqual(matchResults(["a=1", "b=a", "c=b"], r), [0, 1, 2]);
  assert.deepEqual(matchResults(["a=1", "b=a+1", "c=b"], r), [0, 1, 2], "an edited block keeps its result");
  assert.deepEqual(matchResults(["a=1", "new", "b=a", "c=b"], r), [0, -1, 1, 2], "a new block has none");
  assert.deepEqual(matchResults(["a=1", "c=b"], r), [0, 2], "a deleted block's result goes nowhere");
  assert.deepEqual(matchResults(["c=b", "a=1", "b=a"], r), [2, 0, 1], "moved blocks keep theirs");
  assert.deepEqual(matchResults(["x", "x"], [{ code: "x", n: 0 }, { code: "x", n: 1 }]), [0, 1], "twins in order");
});

test("out of date: what reads a changed name, through others; undoing makes it current again", () => {
  const B = (a: string) => [
    { code: a, defs: ["a"], uses: [] }, { code: "b=a", defs: ["b"], uses: ["a"] }, { code: "print(b)", defs: [], uses: ["b"] }, { code: "z=1", defs: ["z"], uses: [] },
  ];
  const one = pageSignatures(B("a=1")).sigs, two = pageSignatures(B("a=2")).sigs;
  assert.deepEqual(one.map((s, i) => s === two[i]), [false, false, false, true]);
  assert.deepEqual(pageSignatures(B("a=1")).sigs, one);
});

test("a note's own Name.files is not a row; any other folder of that name is", () => {
  const f = (path: string, is_dir = false) => ({ path, name: path.split("/").pop()!, is_dir, depth: path.split("/").length - 2 });
  const l = [f("/v/A.files", true), f("/v/A.files/results.jsonl"), f("/v/A.files/results", true), f("/v/A.files/results/x.png"), f("/v/B.files", true), f("/v/B.files/a.txt"), f("/v/C.files", true), f("/v/C.files/results.jsonl"), f("/v/A.md"), f("/v/B.md")];
  assert.deepEqual(collapseVc(l).map((x) => x.path), ["/v/B.files", "/v/B.files/a.txt", "/v/C.files", "/v/C.files/results.jsonl", "/v/A.md", "/v/B.md"]);
});

test("a .vc folder is one row, opening its words; a plain folder and half a .vc stay as they are", () => {
  const f = (path: string, is_dir = false) => ({ path, name: path.split("/").pop()!, is_dir, depth: path.split("/").length - 2 });
  const l = collapseVc([f("/v/A.vc", true), f("/v/A.vc/assets", true), f("/v/A.vc/assets/p.png"), f("/v/A.vc/note.md"), f("/v/A.vc/results.jsonl"), f("/v/half.vc", true), f("/v/half.vc/x.txt"), f("/v/z", true), f("/v/z/B.vc", true), f("/v/z/B.vc/note.md"), f("/v/b.md")]);
  assert.deepEqual(l.map((x) => x.path), ["/v/half.vc", "/v/half.vc/x.txt", "/v/z", "/v/z/B.vc/note.md", "/v/A.vc/note.md", "/v/b.md"]);
  assert.deepEqual(l.filter((x) => isVc(x.path)).map((x) => [x.name, x.is_dir]), [["B.vc", false], ["A.vc", false]]);
  const same = [f("/v/b.md")];
  assert.equal(collapseVc(same), same, "a vault with none is not even copied");
  assert.equal(vcRoot("/v/A.vc/note.md"), "/v/A.vc");
  assert.equal(vcText("/v/A.vc"), "/v/A.vc/note.md");
  assert.ok(!isVc("/v/note.md") && !isVc("/v/.vc/note.md"));
});

test("names in a note point beside it; its own images inside it", () => {
  const n = "/v/work/A.vc/note.md";
  assert.equal(vcResolve(n, "data/x.csv", "/v"), "/v/work/data/x.csv");
  assert.equal(vcResolve(n, "assets/p.png", "/v"), "/v/work/A.vc/assets/p.png");
  assert.equal(vcResolve(n, "../x.csv", "/v"), "/v/work/x.csv");
  assert.equal(vcResolve(n, "/x.csv", "/v"), "/v/x.csv");
  assert.equal(vcResolve(n, "./x.csv", "/v"), "/v/work/x.csv");
});

test("saved results survive a bad line and a merge's marks", () => {
  const line = (id: string) => JSON.stringify({ id, code: "x", n: 0 });
  assert.deepEqual(parseResults(`<<<<<<< ours\n${line("a")}\n=======\n${line("b")}\n>>>>>>> theirs\n{"id":\n${line("a")}`).map((r) => r.id), ["a", "b"]);
});
