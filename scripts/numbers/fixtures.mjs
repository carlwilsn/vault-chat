// Files the benchmark puts into its own copy of the main vault, for skills Carl's files there no longer exercise
// (the vault has no PDF and no plugin since his course files moved). Never written outside the copy.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** A one-page PDF with a text layer, a line each. */
export function pdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, "\\$&");
  const text = `BT /F1 12 Tf 72 720 Td 18 TL ${lines.map((l) => `(${esc(l)}) Tj T*`).join(" ")} ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const at = objs.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const hw = (n, due, problems) => pdf([`Real 320-1, Fall 2026: Homework ${n}`, `Due ${due}, at 11:59 PM`, "", ...problems]);
const plugin = (title, body) => `<!doctype html>\n<html><head><meta charset="utf-8"><title>${title}</title>\n<meta name="vc-capabilities" content="state"></head>\n<body>${body}</body></html>\n`;

export const FIXTURES = {
  "Real 320-1/Homework/hw1/HW1.pdf": hw(1, "Friday, October 2", ["1. Prove that the square root of 3 is irrational.", "2. Show that a bounded monotone sequence converges."]),
  "Real 320-1/Homework/hw2/HW2.pdf": hw(2, "Friday, October 9", ["1. Show that every Cauchy sequence is bounded.", "2. Find the limsup and liminf of (-1)^n (1 + 1/n)."]),
  "tools/unit-converter.html": plugin("Unit converter", "<input id=\"km\" type=\"number\"> km = <output id=\"mi\"></output> miles"),
  "tools/reading-timer.html": plugin("Reading timer", "<button id=\"go\">Start</button> <output id=\"left\">25:00</output>"),
};

export function addFixtures(vault) {
  for (const [rel, data] of Object.entries(FIXTURES)) {
    const p = join(vault, rel);
    if (existsSync(p)) continue;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }
}
