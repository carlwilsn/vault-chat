// A note as a PDF: the app sends the page as it draws it (src/livenote/paper.ts: words, results, look, everything inline),
// the box's headless browser prints it on paper, beside the note. The page loads nothing: it is a file with no network.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { openPage } from "../headless";
import { putFile } from "./within";

export async function printNote(note: string, html: string, o: { footer: boolean }): Promise<{ pdf: string; pages: number; bytes: number }> {
  const dir = mkdtempSync(join(tmpdir(), "note-pdf-")), src = join(dir, "page.html"), out = note.replace(/\.md$/i, ".pdf");
  writeFileSync(src, html);
  const page = await openPage(816, 1056);
  try {
    await page.call("Page.enable");
    await page.call("Runtime.enable");
    await page.call("Page.navigate", { url: pathToFileURL(src).href });
    await page.call("Runtime.evaluate", { expression: `new Promise(async r=>{while(document.readyState!=="complete"||location.protocol!=="file:")await new Promise(x=>setTimeout(x,30));await document.fonts.ready;await Promise.all([...document.images].map(i=>i.decode().catch(()=>0)));r(1)})`, awaitPromise: true });
    const r = await page.call("Page.printToPDF", {
      printBackground: true, preferCSSPageSize: true, displayHeaderFooter: o.footer, headerTemplate: "<span></span>",
      footerTemplate: `<div style="width:100%;text-align:center;font:9px serif;color:#555"><span class="pageNumber"></span></div>`,
    });
    const b = Buffer.from(r.data, "base64");
    putFile(out, b);
    return { pdf: basename(out), pages: (b.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length, bytes: b.length };
  } finally {
    page.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
