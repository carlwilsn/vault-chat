// A `.vc` note's pure part (src/livenote/blocks.ts, paths.ts): its blocks, which saved result belongs to which block, what is
// out of date, and how a folder shows as one file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { collapseVc, isVc, matchResults, pageSignatures, parseResults, pythonBlocks, vcRoot, vcText } from "../../src/livenote/blocks.ts";
import { vcResolve } from "../../src/livenote/paths.ts";

const code = (t: string) => pythonBlocks(t).map((b) => b.code);

test("blocks: closed python fences only, with their offsets", () => {
  const t = "a\n```python\nx = 1\n```\n~~~py\ny\n~~~\n```js\nz\n```\n````md\n```python\nno\n```\n````\n```python\nopen";
  assert.deepEqual(code(t), ["x = 1", "y"]);
  for (const b of pythonBlocks(t)) assert.equal(t.slice(b.codeFrom, b.codeTo), b.code);
  assert.deepEqual(code("```python\n```\n"), [""]);
  assert.deepEqual(code("```python\r\nx\r\n```\r\n"), ["x"]);
  assert.deepEqual(code("```python title\nx\n```"), ["x"]);
  assert.deepEqual(code("```pythonista\nx\n```"), []);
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
