// The lesson page (UI): one page every vault already has, so a spoken lesson needs no page written before its first
// word. The agent puts it in its reply (![](LESSON_PAGE), the first line) and talks; the page reads the reply aloud as
// it streams and draws each fenced block (math, svg, text, code) when the voice reaches it (server/lessonPage.html).
// Measured 2026-12-01 on the test box: a lesson whose page was written first spoke its first word 30-77 s after his
// message.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import LESSON_HTML from "./lessonPage.html?raw";
import KATEX from "vc:katex-inline";

export const LESSON_PAGE = ".vault-chat/local/pages/lesson.html";
/** Bumped when the page changes: an older copy in a vault is replaced. */
export const LESSON_VERSION = "1";

export function lessonHtml(): string {
  return LESSON_HTML.replace("/*__KATEX_CSS__*/", () => KATEX.css).replace("/*__KATEX_JS__*/", () => KATEX.js).replace("__LESSON_VERSION__", LESSON_VERSION);
}

/** The lesson page in the vault, written when it is missing or older. Never throws (a read-only vault keeps none). */
export function ensureLessonPage(vault: string): void {
  const file = join(vault, LESSON_PAGE);
  try {
    const have = existsSync(file) ? readFileSync(file, "utf8").slice(0, 300) : "";
    if (have.includes(`<meta name="vc-lesson" content="${LESSON_VERSION}">`)) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, lessonHtml());
  } catch {
    /* no lesson page here: the agent can still write one */
  }
}
