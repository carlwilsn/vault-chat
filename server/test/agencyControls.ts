// The controls on screen, read from the UI source (server/test/agencyCoverage.test.ts, test/harness/offerParity.test.ts):
// every button, input, select, textarea and clickable element, with the offer it is reached through
// (`data-offer="<part>.<action>"`) or its exemption (`data-offer-exempt="<why>"`), or neither.
//
// Every UI file counts (report 35: the scan had skipped phone/src/shell and controls built in plain .ts, 38 phone
// controls unchecked): each .tsx under src/ and phone/src/, and in .ts files there the controls made in DOM code
// (a click handler: `.onclick =`, addEventListener("click"); a field: createElement("input" | "select" | "textarea")). A DOM control
// names its offer in a `data-offer="…"` / `data-offer-exempt="…"` on its own line or the line above (a comment).
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

export type Control = { file: string; tag: string; offer: string | null; exempt: string | null };

// A tag runs to its first ">" that is not an arrow's "=>" (an onClick={() => …} inside it).
const CTRL = /<(?:button|input|select|textarea)\b(?:=>|[^>])*>|<[A-Za-z][\w.]*\b(?=(?:=>|[^>])*\bonClick=)(?:=>|[^>])*>/gs;
// A control made in DOM code; window/document-wide click listeners (a drag's swallow, a link router) are not controls.
const DOM_CTRL = /createElement\(\s*["'](?:input|select|textarea)["']|\.onclick\s*=|(?<!window|document)\.addEventListener\(\s*["']click["']/;

const isTest = (f: string) => /\.test\.tsx?$/.test(f) || f.includes("/test/");

function walk(root: string, dir: string, out: string[]): void {
  if (!existsSync(join(root, dir))) return;
  for (const f of readdirSync(join(root, dir))) {
    const p = `${dir}/${f}`;
    if (statSync(join(root, p)).isDirectory()) walk(root, p, out);
    else if (/\.tsx?$/.test(f) && !/\.d\.ts$/.test(f) && !isTest(p)) out.push(p);
  }
}

/** The UI source files whose controls count: every .tsx and .ts under src/ and phone/src/. */
export function uiControlFiles(root: string): string[] {
  const out: string[] = [];
  walk(root, "src", out);
  walk(root, "phone/src", out);
  return out.sort();
}

const attr = (s: string, name: string) => new RegExp(`\\b${name}="([^"]+)"`).exec(s)?.[1] ?? null;

export function controlsIn(root: string, file: string): Control[] {
  const s = readFileSync(join(root, file), "utf8");
  if (file.endsWith(".tsx")) {
    return (s.match(CTRL) ?? []).map((tag) => ({ file, tag: tag.replace(/\s+/g, " ").slice(0, 120), offer: attr(tag, "data-offer"), exempt: attr(tag, "data-offer-exempt") }));
  }
  // Plain .ts: DOM controls, one per line, named on that line or the one above. A string of page script (a page's own
  // injected code, e.g. src/pageInput.ts) is no control of the app's: it lives in the page.
  if (file === "src/apps/base.ts") return []; // (page script from first line to last: an app's own runtime)
  const lines = s.split("\n");
  const out: Control[] = [];
  lines.forEach((line, i) => {
    if (!DOM_CTRL.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
    const near = `${lines[i - 1] ?? ""}\n${line}`;
    out.push({ file: `${file}:${i + 1}`, tag: line.trim().slice(0, 120), offer: attr(near, "data-offer"), exempt: attr(near, "data-offer-exempt") });
  });
  return out;
}
