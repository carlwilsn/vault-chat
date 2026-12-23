// How far a page's words can be trusted, kept by the app and not by whoever writes: it survives every rewrite.
//   [$127](guess "one motel room")   a guess, in the words.     motel = 127  # guess   one in the code
//   a link                           opened, or only seen in a search: the app's own record, Name.files/sources.json
//   {{when level=0.95}}              these words were written for these shared values: says so once they are others
//   [21](https://… "disagrees")     a source that says otherwise: shown as such, and it stays until it is settled
//   a number typed from a result     says so once no result gives it any more (Result.was)
export const GUESS = /\[([^\]\n]+)\]\(guess(?:\s+"([^"\n]*)")?\)/g;
export const WHEN = /\{\{\s*when\s+([^{}\n]+)\}\}/g;
const FENCED = /^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[ \t]*$/gm;
const SAID = /guess|estimate|assum/i, HASH = /#.*\b(?:guess|estimate|assum)/i;

export const urlKey = (u: string): string => u.trim().replace(/#.*$/, "").replace(/\/+$/, "");
/** The web links in a text, not those in its code. */
export const linksIn = (t: string): string[] => [...new Set([...t.replace(FENCED, "").matchAll(/https?:\/\/[^\s<>"'`|\]]+/g)].map((m) => {
  let u = m[0].replace(/[.,;:!?*]+$/, "");
  while (u.endsWith(")") && u.split(")").length > u.split("(").length) u = u.slice(0, -1);
  return urlKey(u);
}))];

const NUM = /(?<![\w.,])[-−]?\d[\d,]*(?:\.\d+)?(?![\w]|[.,]\d)/g;
const bare = (s: string) => s.replace(/[,−-]/g, "");
/** Does the line say this number, whole? */
const says = (line: string, n: string) => [...line.replace(/\$/g, " ").matchAll(NUM)].some((m) => bare(m[0]) === n);
type Named = { name: string; value: string; line: string };
const guessedNames = (code: string): Named[] => code.split("\n").flatMap((l) => {
  const m = /^\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*=(?!=)\s*([^#]*)#/.exec(l);
  return m && HASH.test(l) ? m[1]!.split(",").map((n) => ({ name: n.trim(), value: m[2]!.trim(), line: l })) : [];
});
const codesOf = (t: string) => (t.match(FENCED) ?? []).join("\n");

/** Guesses of the old text that the new one states as if they were known. */
export function lostGuesses(was: string, now: string): string[] {
  const out: string[] = [], prose = now.replace(FENCED, "").split("\n"), code = codesOf(now).split("\n");
  for (const m of was.replace(FENCED, "").matchAll(GUESS)) for (const x of m[1]!.replace(/\$/g, " ").matchAll(NUM)) {
    const n = bare(x[0]);
    if (n.replace(".", "").length < 2) continue;
    const bad = prose.find((l) => says(l, n) && !SAID.test(l) && !/https?:/.test(l)) ?? code.find((l) => says(l.replace(/#.*/, ""), n) && !HASH.test(l) && !/#.*https?:/.test(l));
    if (bad) out.push(`${m[1]} was a guess: "${bad.trim().slice(0, 90)}"`);
  }
  for (const g of guessedNames(codesOf(was))) {
    const l = code.find((l) => new RegExp(`^\\s*(?:\\w+\\s*,\\s*)*${g.name}\\s*(?:,\\s*\\w+\\s*)*=(?!=)`).test(l));
    if (l && !HASH.test(l) && !/#.*https?:/.test(l)) out.push(`${g.name} was marked # guess: "${l.trim().slice(0, 90)}"`);
  }
  return [...new Set(out)];
}

/** The plain numbers a note's code sets by name, as they stand on the page (the last one of a name): room = 90  # guess */
export function setNumbers(codes: string[]): Map<string, { value: number; guess: boolean; why: string }> {
  const out = new Map<string, { value: number; guess: boolean; why: string }>();
  for (const l of codes.join("\n").split("\n")) {
    const m = /^([A-Za-z_]\w*)\s*=(?!=)\s*([^#]*?)\s*(?:#\s*(.*))?$/.exec(l);
    if (!m) continue;
    if (/^-?\d[\d_]*(?:\.\d+)?$/.test(m[2]!)) out.set(m[1]!, { value: Number(m[2]!.replace(/_/g, "")), guess: SAID.test(m[3] ?? ""), why: (m[3] ?? "").replace(/^\s*(?:a )?guess\s*[:,]?\s*/i, "") });
    else out.delete(m[1]!); // worked out from others: only share() can say it
  }
  return out;
}
/** Guesses typed into the words that the code holds too: two places for one number drift apart. */
export function twice(now: string, codes: string[]): string[] {
  const held = [...setNumbers(codes)].filter(([, v]) => v.guess), out: string[] = [];
  for (const m of now.replace(FENCED, "").matchAll(GUESS)) for (const x of m[1]!.replace(/\$/g, " ").matchAll(NUM)) {
    const h = held.find(([, v]) => v.value >= 10 && v.value === Number(bare(x[0])));
    if (h) out.push(`${m[0]} is ${h[0]} in the code: write {{${h[0]}}} there`);
  }
  return [...new Set(out)];
}
const CLASH = /\]\((https?:\/\/[^\s"]+)\s+"disagrees"\)/g;
/** Sources marked as disagreeing that the new text leaves out. */
export const lostClashes = (was: string, now: string): string[] => { const left = new Set(linksIn(now)); return [...was.matchAll(CLASH)].map((m) => urlKey(m[1]!)).filter((u) => !left.has(u)); };
const words = (s: string) => new Set((s.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !/^(?:the|and|for|per|one|with|each|both|from|about|included|whole|total|cost|price|guess|night|nights|day|days|week|month|year)$/.test(w)).map((w) => w.replace(/s$/, "")));
/** Guesses in the code that a sourced number in the new text may answer, and the text leaves standing. */
export function answered(now: string, codes: string[]): string[] {
  const lines = now.replace(FENCED, "").split("\n").filter((l) => /https?:/.test(l) && /\d/.test(l.replace(/\(https?:[^)]*\)/g, ""))), said = words(now.replace(/\(https?:[^)]*\)/g, "").replace(FENCED, ""));
  if (!lines.length) return [];
  return [...setNumbers(codes)].filter(([n, v]) => v.guess && !new RegExp(`^${n}\\s*=`, "m").test(codesOf(now)) && !now.includes(`{{${n}`) && [...words(n.replace(/_/g, " "))].some((w) => said.has(w))).map(([n, v]) => `${n} = ${v.value}${v.why ? ` (${v.why})` : ""}`);
}

/** The guesses each block's results stand on: its own, and those of names made above from a guess. Read line by line, so a
 *  name set to something else later still counts: it may name one too many, never one that is not on the page. */
export function guessesOf(codes: string[]): string[][] {
  const from = new Map<string, Set<string>>();
  return codes.map((code) => {
    const here = new Set<string>();
    const made = new Map(guessedNames(code).map((g) => [g.line, true]));
    for (const l of code.split("\n")) {
      const text = l.replace(/(["'])(?:\\.|(?!\1).)*\1/g, "").replace(/#.*/, ""), all = new Set<string>();
      for (const w of text.match(/[A-Za-z_]\w*/g) ?? []) for (const g of from.get(w) ?? []) all.add(g);
      const left = /^\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*[-+*/]?=(?!=)/.exec(text)?.[1]?.split(",").map((x) => x.trim()) ?? [];
      if (made.has(l)) for (const n of left) from.set(n, new Set([n])), here.add(n);
      else {
        for (const g of all) here.add(g);
        if (all.size) for (const n of left) from.set(n, new Set([...(from.get(n) ?? []), ...all]));
      }
    }
    return [...here];
  });
}

/** The numbers a result says, as it says them. */
export const numbersIn = (texts: string[]): string[] => [...new Set(texts.flatMap((t) => [...t.matchAll(NUM)].map((m) => bare(m[0]))))];
/** A number worth following in the words: three figures or more, and not a year. */
export const telling = (n: string): boolean => {
  const b = bare(n), f = b.includes(".") ? b.replace(".", "").replace(/^0+/, "") : b.replace(/0+$/, "");
  return f.length >= 3 && !/^(19|20)\d\d$/.test(b);
};
/** Would one of these, rounded as the words round it, read as `said`? */
export const given = (said: string, by: string[]): boolean => {
  const b = bare(said), d = b.split(".")[1]?.length ?? 0;
  return by.some((x) => x === b || ((x.split(".")[1]?.length ?? 0) > d && Number(x).toFixed(d) === Number(b).toFixed(d)));
};
export const proseNumbers = (t: string): RegExpExecArray[] => [...t.matchAll(NUM)].filter((m) => telling(m[0]));

/** "level=0.95, B=2000" against what is shared now: null while it holds, else what changed. */
export function unheld(said: string, vals: Record<string, unknown> | null): string | null {
  const off: string[] = [];
  for (const p of said.split(",")) {
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*(.+?)\s*$/.exec(p);
    if (!m) return `cannot read "${p.trim()}"`;
    const v = vals?.[m[1]!], want = m[2]!.replace(/^["']|["']$/g, "");
    if (v === undefined) off.push(`${m[1]} is not shared`);
    else if (typeof v === "number" ? v !== Number(want) : String(v) !== want) off.push(`${m[1]} is ${v} now, not ${want}`);
  }
  return off.length ? off.join(", ") : null;
}
