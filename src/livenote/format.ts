// {{name:.2f}} and {{Note.name}}: how a value in a sentence is written (values.ts shows it).
export const VALUE = /\{\{\s*((?:[^{}:|\n]+\.)?[A-Za-z_]\w*)\s*(?::([^{}\n]*))?\}\}/g;

/** Python's own format words that a sentence needs: , .2f % e g and nothing (a number as it is, to six figures). */
/** toFixed, but an exact half goes to the even digit, as Python does it: 70.5 is 70 in both. */
const fix = (n: number, d: number) => { const x = Math.abs(n) * 10 ** d; return Number.isInteger(n * 2 ** (d + 1)) && x % 1 === 0.5 ? ((Math.sign(n) * (Math.floor(x) + (Math.floor(x) % 2))) / 10 ** d).toFixed(d) : n.toFixed(d); };
export function format(v: unknown, f = ""): string {
  if (typeof v !== "number") return typeof v === "string" ? v : JSON.stringify(v);
  const m = /^(\+)?(,)?(?:\.(\d+))?([f%eg])?$/.exec(f.trim());
  if (!m) return `${v} (cannot read “${f}”)`;
  const [, plus, comma, dec, kind] = m, d = dec === undefined ? undefined : Math.min(20, Number(dec));
  const n = kind === "%" ? v * 100 : v, fixed = kind === "f" || kind === "%";
  let s = kind === "e" ? n.toExponential(d ?? 6).replace(/e([+-])(\d)$/, "e$10$2") : fixed ? fix(n, d ?? 6) : String(Number(n.toPrecision(d || 6)));
  if (comma) s = s.replace(/^(-?\d+)/, (x) => x.replace(/\B(?=(\d{3})+$)/g, ","));
  return `${plus && v >= 0 ? "+" : ""}${s.replace(/^-/, "−")}${kind === "%" ? "%" : ""}`;
}
