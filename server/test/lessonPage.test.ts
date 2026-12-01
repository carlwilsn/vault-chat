import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLessonPage, LESSON_PAGE, LESSON_VERSION } from "../lessonPage";

describe("the lesson page", () => {
  it("is in the vault before a reply shows it, KaTeX inline, and replaced only when older", () => {
    const v = mkdtempSync(join(tmpdir(), "lesson-"));
    ensureLessonPage(v);
    const file = join(v, LESSON_PAGE);
    const html = readFileSync(file, "utf8");
    expect(html).toContain(`<meta name="vc-lesson" content="${LESSON_VERSION}">`);
    expect(html).toContain("vc.speak.follow");
    expect(html).not.toContain("__KATEX_JS__");
    const at = statSync(file).mtimeMs;
    ensureLessonPage(v);
    expect(statSync(file).mtimeMs).toBe(at);
    writeFileSync(file, "<!doctype html><title>old</title>");
    ensureLessonPage(v);
    expect(readFileSync(file, "utf8")).toContain("vc-lesson");
  });
});
