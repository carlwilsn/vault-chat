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
/** Guesses in the code that a sourced number in the new text surely speaks of (its name and one more of its words, on such a
 *  line), and the text leaves standing. */
export function answered(now: string, codes: string[]): string[] {
  const lines = now.replace(FENCED, "").split("\n").filter((l) => /https?:/.test(l) && /\d/.test(l.replace(/\(https?:[^)]*\)/g, ""))), near = words(lines.join(" ").replace(/\(https?:[^)]*\)/g, ""));
  if (!lines.length) return [];
  return [...setNumbers(codes)].filter(([n, v]) => v.guess && !new RegExp(`^${n}\\s*=`, "m").test(codesOf(now)) && !now.includes(`{{${n}`) && [...words(n.replace(/_/g, " "))].some((w) => near.has(w)) && [...words(`${n.replace(/_/g, " ")} ${v.why}`)].filter((w) => near.has(w)).length >= 2).map(([n, v]) => `${n} = ${v.value}${v.why ? ` (${v.why})` : ""}`);
}

/** Statements, each on one line: brackets closed, comments kept apart (a guess is said in one). */
function statements(code: string): { text: string; guess: boolean }[] {
  const out: { text: string; guess: boolean }[] = [];
  let text = "", deep = 0, guess = false;
  for (const l of code.split("\n")) {
    // (what an f-string works out is code: its words stay, the other strings go)
    const t = l.replace(/\bf(["'])((?:\\.|(?!\1).)*)\1/g, (_m, _q, b: string) => ` ${[...b.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!.replace(/:[^:]*$/, "")).join(" ")} `).replace(/(["'])(?:\\.|(?!\1).)*\1/g, " ").replace(/#.*/, "");
    if (!deep) guess = HASH.test(l);
    text += (deep ? " " : "") + t;
    deep = Math.max(0, deep + (t.match(/[([{]/g)?.length ?? 0) - (t.match(/[)\]}]/g)?.length ?? 0));
    if (!deep) out.push({ text, guess }), (text = "");
  }
  if (text) out.push({ text, guess });
  return out;
}
/** The guesses each block's results stand on, and each name's and each shared value's: its own, and those of names made
 *  above from a guess. Read, not run: a name set to something else later still counts, so it may name one too many. */
function stand(codes: string[]): { blocks: string[][]; names: Map<string, Set<string>> } {
  const from = new Map<string, Set<string>>(), shared = new Map<string, Set<string>>();
  const in_ = (t: string) => { const all = new Set<string>(); for (const w of t.match(/[A-Za-z_]\w*/g) ?? []) for (const g of from.get(w) ?? []) all.add(g); return all; };
  const blocks = codes.map((code) => {
    const here = new Set<string>();
    for (const { text, guess } of statements(code)) {
      const left = /^\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*[-+*/]?=(?!=)/.exec(text)?.[1]?.split(",").map((x) => x.trim()) ?? [];
      const loop = /^\s*for\s+(.+?)\s+in\s+(.+)$/.exec(text), all = in_(text);
      if (guess && left.length) for (const n of left) from.set(n, new Set([n])), here.add(n);
      else {
        for (const g of all) here.add(g);
        const to = loop ? loop[1]!.match(/[A-Za-z_]\w*/g) ?? [] : left;
        if (all.size) for (const n of to) from.set(n, new Set([...(from.get(n) ?? []), ...all]));
        const sh = /\bshare\s*\((.*)\)/s.exec(text)?.[1];
        if (sh) {
          let deep = 0, part = "";
          const parts: string[] = [];
          for (const c of sh) { if (/[([{]/.test(c)) deep++; if (/[)\]}]/.test(c)) deep--; if (c === "," && !deep) parts.push(part), (part = ""); else part += c; }
          for (const p of [...parts, part]) { const m = /^\s*([A-Za-z_]\w*)\s*=(.*)$/s.exec(p); if (m) shared.set(m[1]!, in_(m[2]!)); }
        }
      }
    }
    return [...here];
  });
  return { blocks, names: new Map([...from, ...shared]) };
}
export const guessesOf = (codes: string[]): string[][] => stand(codes).blocks;
/** What the value of this name stands on: none, itself (a guess), or others (an estimate). */
export const guessesUnder = (name: string, codes: string[]): string[] => [...(stand(codes).names.get(name) ?? [])];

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

/** Lines new in an edit that say nothing was found, which no search on this note had a word of: nobody looked. */
export function unsearched(was: string, now: string, searches: string[]): string[] {
  const words = (s: string) => new Set(s.toLowerCase().match(/[a-z]{4,}/g) ?? []), plain = words("figure number found find nothing could with from data source that this there about line looked have been"), asked = searches.map(words);
  return now.split("\n").filter((l) => /\b(?:no|nothing|none)\b[^.|\n]{0,40}\bfound\b|\bfound\s+(?:no|nothing|none)\b|\b(?:could\s*n[o']t|can\s*n[o']t|didn't|did not)\s+find\b|\bnot\s+found\b/i.test(l) && !was.includes(l.trim()) && ![...words(l)].some((w) => !plain.has(w) && asked.some((q) => q.has(w)))).map((l) => l.trim().slice(0, 160));
}

const letters = (s: string) => s.replace(/\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, "]").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** The page's lines of words (not code, tables' rules, or blank), as they stand. */
const wordLines = (t: string) => t.replace(/^[ \t>]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t>]*\1[ \t]*$|(?![\s\S]))/gm, "").split("\n").filter((l) => letters(l).length > 2);
const sentences = (l: string) => l.split(/(?<=[.!?])\s+/).map(letters).filter((s) => s.length > 2);
/** Who wrote what on a page, kept beside it. lines: the answers' own. kept: the person's sentences that an answer's line now
 *  holds. unsure: lines that stood there when the list began on a page answers had already worked on: anybody's. */
export type Hands = { lines: string[]; kept: string[]; unsure: string[] };
/** The list of a page that has none yet. A page with an answer's marks on it had answers before the list was kept. */
export const newHands = (page: string, answered: boolean): Hands => ({ lines: [], kept: [], unsure: answered || /\]\(guess\b|\{\{/.test(page) ? wordLines(page).map(letters) : [] });
/** The person's lines of which a sentence is gone from the page (words may be added, or the line may move), and lines gone that may have been theirs. */
export function lostWords(before: string, after: string, h: Hands): { theirs: string[]; unsure: string[] } {
  const now = ` ${letters(after)} `, was = ` ${letters(before)} `, own = new Set(h.lines), un = new Set(h.unsure), out = { theirs: [] as string[], unsure: [] as string[] };
  for (const l of wordLines(before)) if (!own.has(letters(l)) && sentences(l).some((s) => !now.includes(` ${s} `))) out[un.has(letters(l)) ? "unsure" : "theirs"].push(l.trim());
  for (const s of h.kept) if (was.includes(` ${s} `) && !now.includes(` ${s} `)) out.theirs.push(s);
  return out;
}
/** The list after an edit: its new lines are the answer's, and the person's sentences inside them stay theirs. */
export function handsAfter(before: string, put: string, h: Hands): Hands {
  const own = new Set(h.lines), un = new Set(h.unsure), mine = wordLines(before).filter((l) => !own.has(letters(l)) && !un.has(letters(l))), whole = new Set(mine.map(letters));
  const fresh = wordLines(put).map(letters).filter((l) => !whole.has(l) && !un.has(l)), held = mine.flatMap(sentences).filter((s) => fresh.some((l) => ` ${l} `.includes(` ${s} `)));
  const add = (a: string[], b: string[]) => [...new Set([...a, ...b])].slice(-2000);
  return { lines: add(h.lines, fresh), kept: add(h.kept, held), unsure: h.unsure };
}
