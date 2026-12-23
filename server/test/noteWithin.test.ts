import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ownDir, putFile, within } from "../livenote/within";
import { noteAt } from "../livenote/routes";

test("a link left in the vault leads nowhere: not to read, not to write", () => {
  const d = mkdtempSync(join(tmpdir(), "within-")), v = join(d, "vault"), out = join(d, "secret");
  mkdirSync(v), mkdirSync(out), writeFileSync(join(out, "x.md"), "secret"), writeFileSync(join(v, "A.md"), "a");
  symlinkSync("../secret/x.md", join(v, "file.md")), symlinkSync("../secret", join(v, "dir")), symlinkSync("../nothing", join(v, "dead")), symlinkSync("A.md", join(v, "B.md"));
  expect(["A.md", "B.md", "new/deep.md", "file.md", "dir/x.md", "dir/new.md", "dead", "../secret/x.md"].map((p) => within(v, join(v, p)))).toEqual([true, true, true, false, false, false, false, false]);
  expect([noteAt(v, "A.md"), noteAt(v, "file.md"), noteAt(v, "dir/x.md")]).toEqual([join(v, "A.md"), null, null]);
  putFile(join(v, "file.md"), "mine");
  ownDir(join(v, "dir"));
  expect([readFileSync(join(out, "x.md"), "utf8"), readFileSync(join(v, "file.md"), "utf8"), lstatSync(join(v, "dir")).isDirectory(), existsSync(out)]).toEqual(["secret", "mine", true, true]);
});
