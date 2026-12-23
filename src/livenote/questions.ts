// A note that asks before it tells, written in plain markdown (drawn by Questions.tsx, in the reading view):
//
//   ```ask y9                     a question named y9. Its words (markdown) come first, then how it is answered:
//   What is $y_9$?
//   number: 12                    a number (`number: 0.61 +- 0.02`), or
//   formula: y*eta - exp(eta)     a formula, right when it gives the same values (`free: y` leaves out what holds only y), or
//   - 12 => why not               a choice (`* 12 => why` is the right one), or
//   line: a good answer           his own words, which he holds against a good answer himself
//   if 7: that is day 2           what an answer like this one gets wrong (a number, `60..80`, or a formula)
//   else: …      right: …         any other answer; the right one
//   idea: what one row is         what a right answer shows that he knows
//   ```
//   <!-- open after y9 -->        what follows stays shut until y9 is answered (y9:right, y9:wrong: how; `a and b`, `a or b`), up to
//   <!-- open -->                 the next such comment; this one opens again
//   <!-- answers in Name.json --> the file beside the note that holds the answers (else `Note answers.json`)
//
// The file is his to read and change: the note follows it. Pure: no React, nothing of the app.

export type Told = { idea?: string; shown: boolean; asked: string; answer: string; at: string; tries?: string[]; by?: "him" };
export type Answers = Record<string, Told>;
export type Slip = { when: string; say: string };
export type Ask = { id: string; text: string; kind: "number" | "formula" | "pick" | "line"; is: string; free: string[]; options: { text: string; say: string; right: boolean }[]; slips: Slip[]; other: string; right: string; idea: string };

export function parseAsk(id: string, body: string): Ask {
  const a: Ask = { id: id.trim(), text: "", kind: "line", is: "", free: [], options: [], slips: [], other: "", right: "", idea: "" };
  const words: string[] = [], parts: { k: string; v: string }[] = [];
  let open = false;
  for (const l of body.split("\n")) {
    const m = /^(number|formula|free|line|else|right|idea|if [^:]+):\s?(.*)$/.exec(l), o = /^([-*]) (.*)$/.exec(l);
    if (m) parts.push({ k: m[1]!, v: m[2]! }), (open = true);
    else if (o && / => /.test(l)) parts.push({ k: o[1]!, v: o[2]! }), (open = true);
    else if (open) parts[parts.length - 1]!.v += `\n${l}`;
    else words.push(l);
  }
  a.text = words.join("\n").trim();
  for (const { k, v: raw } of parts) {
    const v = raw.trim();
    if (k === "-" || k === "*") {
      const i = v.indexOf(" => ");
      a.kind = "pick";
      a.options.push({ text: v.slice(0, i), say: v.slice(i + 4), right: k === "*" });
    } else if (k === "number" || k === "formula" || k === "line") (a.kind = k), (a.is = v);
    else if (k === "free") a.free = v.split(/[\s,]+/);
    else if (k === "else") a.other = v;
    else if (k === "right") a.right = v;
    else if (k === "idea") a.idea = v;
    else a.slips.push({ when: k.slice(3).trim(), say: v });
  }
  return a;
}

/** A number as people type one: 12, .61, 2.7x, 1/3, −0.2, 95%. */
export function readNumber(s: string): number | null {
  const t = s.trim().replace(/[−–]/g, "-").replace(/,(?=\d{3}\b)/g, "").replace(/^(?:[^=]*=)?\s*(?:about|around|~|≈)?\s*/i, ""), m = /^(-?(?:\d+\.?\d*|\.\d+))\s*(?:\/\s*(\d+\.?\d*))?\s*(?:%|x|×|times|patients?|of them|weeks?)?\s*$/i.exec(t);
  return m ? Number(m[1]) / (m[2] ? Number(m[2]) : 1) : null;
}

// ---------------------------------------------------------------- formulas

type Fn = (x: Record<string, number>) => number;
const NAMES: Record<string, string> = { λ: "lambda", η: "eta", β: "beta", θ: "theta", μ: "mu", Σ: "sum", lam: "lambda", b: "beta" };
/** What he typed as a function of its letters; null: it cannot be read. `y η − e^η`, `y*eta - exp(eta)`, `(y-λ)u` alike. */
export function readFormula(src: string): { f: Fn; names: string[] } | null {
  let s = src.replace(/^[^=]*=/, "").replace(/²/g, "^2").replace(/\\(?:cdot|times)/g, "*").replace(/\\(?:left|right|,|;)/g, "").replace(/\\([a-zA-Z]+)/g, " $1 ").replace(/[−–]/g, "-").replace(/[·×]/g, "*").replace(/[{[]/g, "(").replace(/[}\]]/g, ")").replace(/_\(?[a-zA-Z0-9]\)?/g, " ").replace(/[ᵣ]/g, " ");
  s = s.replace(/[λημβθ]/g, (c) => ` ${NAMES[c]} `);
  const toks = s.match(/\d+\.?\d*|\.\d+|[a-zA-Z]+|[-+*/^()]|\S/g) ?? [], names = new Set<string>();
  let i = 0;
  const known = ["lambda", "eta", "beta", "theta", "mu", "exp", "log", "ln", "sqrt", "sum"];
  // Letters written together are a product (yu), unless they are a name.
  const t = toks.flatMap((x) => (/^[a-zA-Z]{2,}$/.test(x) && !known.includes(x) && !NAMES[x] ? x.split("") : [NAMES[x] ?? x]));
  const fail = () => { throw new Error("unread"); };
  const sum = (): Fn => { let a = term(); while (t[i] === "+" || t[i] === "-") { const op = t[i++], l = a, r = term(); a = op === "+" ? (x) => l(x) + r(x) : (x) => l(x) - r(x); } return a; };
  const starts = () => t[i] !== undefined && /^(?:[\d.]|[a-zA-Z(])/.test(t[i]!);
  const term = (): Fn => { let a = sign(); for (;;) { if (t[i] === "*") { i++; const l = a, r = sign(); a = (x) => l(x) * r(x); } else if (t[i] === "/") { i++; const l = a, r = sign(); a = (x) => l(x) / r(x); } else if (starts()) { const l = a, r = power(); a = (x) => l(x) * r(x); } else return a; } };
  const sign = (): Fn => { if (t[i] === "-") { i++; const r = sign(); return (x) => -r(x); } if (t[i] === "+") i++; return power(); };
  const power = (): Fn => { const a = atom(); if (t[i] !== "^") return a; i++; const e = sign(); return (x) => a(x) ** e(x); };
  const atom = (): Fn => {
    const k = t[i++];
    if (k === undefined) return fail();
    if (/^[\d.]/.test(k)) return () => Number(k);
    if (k === "(") { const a = sum(); if (t[i++] !== ")") fail(); return a; }
    if (k === "exp" || k === "log" || k === "ln" || k === "sqrt") { const a = t[i] === "(" ? atom() : power(), g = k === "exp" ? Math.exp : k === "sqrt" ? Math.sqrt : Math.log; return (x) => g(a(x)); }
    if (k === "e") return () => Math.E;
    if (/^[a-zA-Z]+$/.test(k) && k !== "sum") { names.add(k); return (x) => (k in x ? x[k]! : NaN); }
    return fail();
  };
  try { const f = sum(); return i === t.length ? { f, names: [...names] } : null; } catch { return null; }
}
/** Do two formulas give the same values? `free`: letters whose own terms do not count (log y! in a likelihood). λ and e^η
 *  are the same thing when only one side says it. */
export function sameFormula(a: string, b: string, free: string[] = []): boolean {
  const A = readFormula(a), B = readFormula(b);
  if (!A || !B) return false;
  const at = (seed: number, keep?: Record<string, number>) => {
    const x: Record<string, number> = {}, names = new Set([...A.names, ...B.names, "eta", "beta", "M", "E", "u", "v"]);
    let k = seed;
    for (const n of [...names].sort()) (k = (k * 16807) % 2147483647), (x[n] = 0.3 + (k / 2147483647) * 1.4);
    x.lambda = Math.exp((x.eta = x.beta! + x.M! * x.u! + x.E! * x.v!));
    return Object.assign(x, keep);
  };
  for (let s = 1; s < 8; s++) {
    const p = at(s * 7919), q = at(s * 104729, Object.fromEntries(free.map((n) => [n, p[n] ?? 1]))), d = free.length ? A.f(p) - B.f(p) - (A.f(q) - B.f(q)) : A.f(p) - B.f(p);
    if (!(Math.abs(d) < 1e-7 * (1 + Math.abs(B.f(p))))) return false;
  }
  return true;
}

// ---------------------------------------------------------------- judging

export type Verdict = { right: boolean; say: string } | { unread: string };
export function judge(a: Ask, said: string): Verdict {
  const t = said.trim();
  if (a.kind === "pick") { const o = a.options.find((x) => x.text === t); return o ? { right: o.right, say: o.say } : { unread: "Pick one." }; }
  if (a.kind === "line") return t.length < 3 ? { unread: "Write a line first." } : { right: false, say: a.is };
  if (a.kind === "number") {
    const x = readNumber(t);
    if (x === null) return { unread: "I can't read that as a number." };
    const [want, tol] = a.is.split("+-").map(Number) as [number, number?];
    if (Math.abs(x - want) <= (tol ?? 1e-9)) return { right: true, say: a.right };
    const s = a.slips.find(({ when }) => { const [lo, hi] = when.split("..").map(Number) as [number, number?]; return hi === undefined ? Math.abs(x - lo) <= Math.max(1e-9, (tol ?? 0) / 2) : x >= lo && x <= hi; });
    return { right: false, say: s?.say ?? a.other };
  }
  const f = readFormula(t);
  if (!f) return { unread: "I can't read that as a formula. Write it like `y*eta - exp(eta)`." };
  if (sameFormula(t, a.is, a.free)) return { right: true, say: a.right };
  return { right: false, say: a.slips.find((s) => s.when.split(" or ").some((w) => sameFormula(t, w, a.free)))?.say ?? a.other };
}

/** Is this part open? "y9", "y9:right and u10:wrong", "y9:right or y33". */
export function opens(when: string, a: Answers): boolean {
  return when.split(/\s+or\s+/).some((any) => any.split(/\s+and\s+/).filter(Boolean).every((w) => { const [id, how] = w.trim().split(":") as [string, string?], t = a[id]; return !!t && (how === "right" ? t.shown : how === "wrong" ? !t.shown : true); }));
}
export const GATE = /^<!--\s*open(?:\s+after\s+([^>]*?))?\s*-->$/;
export const answersFile = (note: string, text: string): string => {
  const named = /^<!--\s*answers in ([^\\/<>:*?"|\n]+\.json)\s*-->$/m.exec(text)?.[1]?.trim(), p = note.replace(/\\/g, "/");
  return named ? `${p.slice(0, p.lastIndexOf("/") + 1)}${named}` : `${p.replace(/\.(md|markdown)$/i, "")} answers.json`;
};
/** The file as he wrote it, or null: not JSON just now (he is in the middle of changing it). */
export function readAnswers(text: string): Answers | null {
  if (!text.trim()) return {};
  try { const o = JSON.parse(text); return o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).filter(([, v]) => v && typeof v === "object" && typeof (v as Told).shown === "boolean")) as Answers : null; } catch { return null; }
}
