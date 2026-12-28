// A note's image whose file is not there yet (the sync brought the note first) shows once the file lands: the box
// sync's merge names it (refreshOpenFiles merged_paths -> src/changedFiles.ts), and every image of that file, in the
// live editor (livePreview ImageWidget) and the viewer, reads it again. No reopening, no polling.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseHTML } from "linkedom";
import { EditorSelection, EditorState } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { installFakeTauri, makeTempVault } from "./fakes.ts";

const G = globalThis as any;
const { document } = parseHTML("<!doctype html><html><body></body></html>");
G.document ??= document;

const vault = makeTempVault("vc-img-arrives-");
const fake = installFakeTauri(vault);
const reads: string[] = [];
fake.setHandler("read_binary_file", ({ path: p }) => {
  reads.push(p);
  return [...fs.readFileSync(p)];
});

const { buildDecorations, currentFileField } = await import("../../src/livePreview.ts");
const { refreshOpenFiles } = await import("../../src/liveReload.ts");
const { useStore } = await import("../../src/store.ts");

const NOTE = `${vault}/notes/grid.md`;
const SVG = `${vault}/notes/assets/grid-method.svg`;
fs.mkdirSync(path.dirname(NOTE), { recursive: true });
fs.writeFileSync(NOTE, "# Grid\n\n![grid](assets/grid-method.svg)\n");
useStore.setState({ vaultPath: vault } as any);

const tick = () => new Promise((r) => setTimeout(r, 20));

function imageWidget(doc: string) {
  const state = EditorState.create({ doc, selection: EditorSelection.cursor(0), extensions: [markdown(), currentFileField.init(() => NOTE)] });
  const tree = ensureSyntaxTree(state, state.doc.length, 10_000)!;
  let w: any = null;
  buildDecorations(state, tree).between(0, doc.length, (_f, _t, v) => {
    const x = (v.spec as any).widget;
    if (x?.constructor.name === "ImageWidget") w = x;
  });
  assert.ok(w, "the image is a widget");
  return w;
}

test("an image the note synced ahead of shows when the merge brings its file, and follows later changes", async () => {
  const w = imageWidget(fs.readFileSync(NOTE, "utf8"));
  const dom: HTMLElement = w.toDOM({ requestMeasure() {} } as any);
  await tick();
  assert.match(dom.textContent ?? "", /image not found/, "not there yet: the not-found mark");

  // A sync merge that brings something else: still missing, no read of the image.
  const before = reads.length;
  await refreshOpenFiles({ vault, paths: ["notes/other.md"] });
  await tick();
  assert.equal(reads.length, before);

  // The merge brings the SVG: the same widget (the note not reopened) shows it.
  fs.mkdirSync(path.dirname(SVG), { recursive: true });
  fs.writeFileSync(SVG, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await refreshOpenFiles({ vault, paths: ["notes/assets/grid-method.svg"] });
  await tick();
  const img = dom.querySelector("img");
  assert.ok(img, "the image is drawn");
  assert.match(img!.getAttribute("src") ?? "", /^blob:/);
  assert.doesNotMatch(dom.textContent ?? "", /image not found/);
  const first = img!.getAttribute("src");

  // A rebuild (cursor move) draws from the cache: no read.
  const n = reads.length;
  const again: HTMLElement = imageWidget(fs.readFileSync(NOTE, "utf8")).toDOM({ requestMeasure() {} } as any);
  await tick();
  assert.equal(reads.length, n, "cached");
  assert.equal(again.querySelector("img")?.getAttribute("src"), first);

  // The file changes later: read again, new picture in place.
  fs.writeFileSync(SVG, '<svg xmlns="http://www.w3.org/2000/svg" width="2"/>');
  await refreshOpenFiles({ vault, paths: ["notes/assets/grid-method.svg"] });
  await tick();
  assert.notEqual(dom.querySelector("img")?.getAttribute("src"), first);

  // A widget CodeMirror dropped stops following its file.
  w.destroy(dom);
  const shown = dom.querySelector("img")?.getAttribute("src");
  fs.writeFileSync(SVG, '<svg xmlns="http://www.w3.org/2000/svg" width="3"/>');
  await refreshOpenFiles({ vault, paths: ["notes/assets/grid-method.svg"] });
  await tick();
  assert.equal(dom.querySelector("img")?.getAttribute("src"), shown);
});
