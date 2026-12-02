// The board (UI): one canvas page every vault already has, so a spoken lesson needs no page written before its first
// word. The agent puts it in its reply (![](LESSON_PAGE), the first line) and talks; the page reads the reply aloud as
// it streams and puts each fenced block (math, svg, text, code) on the canvas when the voice reaches it, written on as
// it is said; a call's voice cues the same page (server/voiceBrain.ts). Carl draws, writes and erases on it too, and
// all of it is the page's state the agent reads (server/lessonPage.html).
// Measured 2026-12-01 on the test box: a lesson whose page was written first spoke its first word 30-77 s after his
// message.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import LESSON_HTML from "./lessonPage.html?raw";
import KATEX from "vc:katex-inline";

export const LESSON_PAGE = ".vault-chat/local/pages/lesson.html";
/** Bumped when the page changes: an older copy in a vault is replaced. */
export const LESSON_VERSION = "3";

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

/** How the agent uses the board: one text for a call's rules and the base prompt (said once each). */
export const BOARD_RULES = `The board (${LESSON_PAGE}) is a canvas he sees and you share: each fenced block of your reply goes on it the moment your voice reaches it, written on as you say it (text and math at speaking pace, code line by line, drawings stroke by stroke), so put each visual in its own block right before the sentence about it, open with one, and keep visuals and code on the board, never in your words: \`\`\`math (LaTeX, a line each), \`\`\`text (words, $math$ inline), \`\`\`svg (drawn in currentColor, on black), or code in its language. After the language: #name to point at it later, and where it goes ("right of #name", "below #name"; else under the last). A \`\`\`board block changes the board, one command a line: view all (step back to everything), view #name (zoom to it), zoom in / zoom out, pan left|right|up|down, mark #name circle|box|underline|highlight, arrow #a #b, move #name right of #b, edit #name <new text>, erase #name, clear. Carl writes, draws and erases on it too: before judging his work, read it (PluginRead {plugin: "${LESSON_PAGE}"}: state.scene.items, his are by: "carl"; state.sel is what he pointed at).`;
