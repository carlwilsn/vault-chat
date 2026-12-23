// {{name:.2f}} and {{Note.name}}: how a value in a sentence is written (values.ts shows it).
export const VALUE = /\{\{\s*((?:[^{}:|\n]+\.)?[A-Za-z_]\w*)\s*(?::([^{}\n]*))?\}\}/g;

/** Python's own format words that a sentence needs: , .2f % e g and nothing (a number as it is, to six figures). */
export function format(v: unknown, f = ""): string {
  if (typeof v !== "number") return typeof v === "string" ? v : JSON.stringify(v);
  const m = /^(\+)?(,)?(?:\.(\d+))?([f%eg])?$/.exec(f.trim());
  if (!m) return `${v} (cannot read “${f}”)`;
  const [, plus, comma, dec, kind] = m, d = dec === undefined ? undefined : Math.min(20, Number(dec));
  const n = kind === "%" ? v * 100 : v, fixed = kind === "f" || kind === "%";
  let s = kind === "e" ? n.toExponential(d ?? 6).replace(/e([+-])(\d)$/, "e$10$2") : fixed ? n.toFixed(d ?? 6) : String(Number(n.toPrecision(d || 6)));
  if (comma) s = s.replace(/^(-?\d+)/, (x) => x.replace(/\B(?=(\d{3})+$)/g, ","));
  return `${plus && v >= 0 ? "+" : ""}${s.replace(/^-/, "−")}${kind === "%" ? "%" : ""}`;
}
