// What a cleaning may leave out (server/dictation.ts): a filler, a word stumbled over twice, a phrase he began and then
// began again, a word said again right, and what a correction replaced. Anything else missing is a word he said and would lose, so the heard words are kept instead. And what speech
// written as a formula or as code may look like: it stands for the words it is put in the place of, and only those. Pure.

type Word = { w: string; /** Punctuation (or an end) before it, after it. */ pre: boolean; post: boolean; /** First of its sentence. */ first: boolean; sentence: number; /** What is between it and the next word ends a sentence; "..." and a comma do not. */ stop: boolean; /** "..." comes after it. */ broke: boolean; /** Broken off, as the transcriber writes it: "produc- uh, just". */ cut: boolean };

export function spoken(text: string): Word[] {
  const s = text.toLowerCase().replace(/(^|[^\p{L}\p{N}])[’']cause\b/gu, "$1because").replace(/[’']/g, "");
  const out: Word[] = [];
  let end = 0;
  for (const m of s.matchAll(/\p{N}+(?:[.,:]\p{N}+)*|[\p{L}\p{N}]+/gu)) {
    const gap = s.slice(end, m.index);
    const prev = out[out.length - 1];
    const cut = /[^\s]/.test(gap);
    if (prev) [prev.post, prev.broke, prev.stop] = [cut, /\.\.|…/.test(gap), /[?!\n]|(^|[^.])\.(?!\.)/.test(gap)];
    const first = !prev || /[.?!…\n]/.test(gap);
    const broken = /^\p{L}+$/u.test(m[0]) && /^-(?!\s*(and|or)\b)(?=[\s,.…]|$)/.test(s.slice(m.index + m[0].length));
    out.push({ w: m[0] === "an" ? "a" : m[0], cut: broken, pre: !prev || cut, post: true, broke: false, stop: true, first, sentence: prev ? prev.sentence + (first ? 1 : 0) : 0 });
    end = m.index + m[0].length;
  }
  return out;
}

/** Whole words of one or two letters: "on- off" may be two words, "d- if" is not. */
const SHORT = new Set("a i ah am as at be by do go he hi if in is it me my no of oh ok on or so to up us we".split(" "));
const SOUND = /^(u+m+|u+h+|e+r+m*|a+h+|h+m+|m+h*m+|o+h+)$/;
/** Said between pauses these are fillers; elsewhere they are words. */
const ASIDE = new Set(["like", "okay", "ok"]);
const OPENER = new Set(["so", "okay", "ok"]);
const TURN = [["no"], ["wait"], ["sorry"], ["actually"], ["rather"], ["i", "mean"], ["scratch", "that"], ["make", "that"], ["correction"]];
const NUMBER = /^(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|point|percent|dollars?|first|second|third|\w+th|oclock|half|quarter)$/;
/** Dropped with a restart: "before the, um, before noon". */
const SMALL = new Set(["the", "a", "an", "to", "of", "in", "on", "at", "for", "and"]);
const PRONOUN = new Set(["it", "he", "she", "they", "them", "him", "her", "this", "that"]);
/** Words apart that still make a stumble ("we should, we should go"). */
const STUMBLE = 3;
/** A correction replaces a few words said just before it. More than this and it may be real words. */
const REPLACED_MAX = 3;
const REPLACED_BACK = 8;

/** Only fillers before it in its sentence. */
const opens = (S: Word[], i: number): boolean => {
  while (!S[i]!.first && SOUND.test(S[i - 1]!.w)) i--;
  return S[i]!.first;
};
/** It stands between a word and that word again. */
const between = (S: Word[], i: number): boolean => {
  const near = (from: number, to: number) => S.slice(Math.max(0, from), to).filter((x) => x.sentence === S[i]!.sentence).map((x) => x.w);
  const after = near(i + 1, i + 1 + STUMBLE);
  return near(i - 1, i).some((w) => after.includes(w));
};

/** A word he broke off: said again whole within the next words, or too short to be one. */
const brokenOff = (S: Word[], i: number): boolean => {
  const { w, cut } = S[i]!;
  if (!cut) return false;
  return (w.length <= 2 && !SHORT.has(w)) || S.slice(i + 1).filter((x) => !SOUND.test(x.w)).slice(0, STUMBLE).some((x) => x.w.length > w.length && x.w.startsWith(w));
};

/** What an unfinished phrase can break off on: nothing ends on these words. */
const DANGLES = new Set("the a to if whether i we he she they im thats its theres hes shes theyre".split(" "));
/** These can end one ("turn it on", "I like that"), so only before "...". */
const MAY_DANGLE = new Set("of for from with at that is are was were".split(" "));
/** Left behind in the middle of it they say nothing that the new start does not. */
const EMPTY = new Set([...DANGLES, "of", "for", "from", "with", "at", "that", "it"]);
const NOT = /^(not|never|no|cannot|(do|does|did|is|are|was|were|ca|wo|could|would|should|have|has|had)nt)$/;
/** Words he may put in at one place when he says it again ("nice if the, really nice if the page"). */
const PUT_IN_MAX = 1;

/** `D`, which was left out, is the start of what he then said (`next`): "did you figure out how to, did you figure out how
 *  to get it". Its first words are said again, and what follows them too, or it is where he broke off. Never a whole
 *  sentence, and never a word that is not said again and means something ("she likes apples, she likes pears"). */
function restarts(D: Word[], next: string[]): boolean {
  const end = D[D.length - 1]!;
  const words = D.filter((x) => !SOUND.test(x.w)).map((x) => x.w);
  if (!words.length || words[0] !== next[0] || D.slice(0, -1).some((x) => x.stop)) return false;
  const final = words[words.length - 1]!;
  // "The notes and, the notes from Tuesday"; not "what it was, and what it will be".
  const open = DANGLES.has(final) || (MAY_DANGLE.has(final) && end.broke) || (final === "and" && D.length > 1 && !D[D.length - 2]!.post);
  if (end.stop && !/^(the|a)$/.test(final)) return false;
  let j = 0;
  let whole = true;
  for (const [i, w] of words.entries()) {
    const near = next.slice(j, j + 1 + PUT_IN_MAX);
    const at = near.indexOf(w);
    if (at >= 0 && !near.slice(0, at).some((x) => NOT.test(x))) j += at + 1;
    else if (i < words.length - 1 ? EMPTY.has(w) : open) whole = false;
    else return false;
  }
  // (With no pause heard after it: "the right of the right one", "I am what I am".)
  return end.post ? whole || open : whole && words.length > STUMBLE;
}

/** A word as it sounds, roughly: its consonants ("wait" and "weight", "flour" and "flower"). */
const sound = (w: string) =>
  w.replace(/gh|[hwy]/g, "").replace(/ph/g, "f").replace(/[cq]/g, "k").replace(/z/g, "s").replace(/^[aeiou]+/, "a").replace(/(?!^)[aeiou]/g, "").replace(/(.)\1+/g, "$1");
/** How much of two words is the same letters, 0 to 1. */
function alike(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const was = row;
    row = [i];
    for (let j = 1; j <= b.length; j++) row.push(Math.min(was[j]! + 1, row[j - 1]! + 1, was[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
  }
  return 1 - row[b.length]! / Math.max(a.length, b.length);
}
/** One may have been heard, or said, for the other. */
const mistaken = (a: string, b: string) => a.length > 2 && b.length > 2 && ![a, b].some((w) => EMPTY.has(w) || MAY_DANGLE.has(w) || PRONOUN.has(w)) && (sound(a) === sound(b) || alike(a, b) >= 0.5);
/** Almost the same sound: enough to take a whole sentence for a wrong one. */
const sameSound = (a: string, b: string) => mistaken(a, b) && a.length > 3 && b.length > 3 && (sound(a) === sound(b) || (Math.min(a.length, b.length) > 4 && alike(a, b) > 0.6));
const SUBJECT = new Set("i you he she it we they its im hes shes theyre youre theres".split(" "));
const JOINS = new Set(["and", "or", "nor", "but"]);
/** "Turn it on, turn it off": two things to do. */
const WAYS = new Set(["on", "off", "up", "down", "in", "out"]);
/** A phrase longer than this, said again with a word changed, is a thought of its own. */
const SWAP_MAX = 5;

/** `D`, which was left out, is said again right after it with a word changed: "drag the cloud bookmark. Claude bookmark."
 *  `before` and `next`: the words that stayed around it. Never one of a list, a contrast, or a whole sentence (unless
 *  the changed word sounds the same). */
function saidRight(D: Word[], before: Word[], next: Word[]): boolean {
  const old = D.filter((x) => !SOUND.test(x.w));
  const now = next.slice(0, old.length);
  const end = old[old.length - 1];
  if (!end?.post || old.length > SWAP_MAX || now.length < old.length) return false;
  if (old.slice(0, -1).some((x) => x.stop) || now.slice(0, -1).some((x) => x.stop)) return false;
  const changed = old.flatMap((x, i) => (x.w === now[i]!.w ? [] : [[x.w, now[i]!.w] as const]));
  const same = old.length - changed.length;
  if (!changed.length || changed.flat().some((w) => NOT.test(w) || JOINS.has(w))) return false;
  const misheard = changed.every(([a, b]) => mistaken(a, b));
  // Nothing of it said again: only a word that sounds like it.
  if (!misheard && (!same || changed.length > 1)) return false;
  const last = now[now.length - 1]!;
  const prev = before[before.length - 1];
  const then = next[now.length];
  // "Not the left door. The right door."
  if (prev && NOT.test(prev.w)) return false;
  // One of a list: "the red pen, the blue pen, and the ruler"; "more time. More money. More people."
  if (then && JOINS.has(then.w) && !end.stop) return false;
  const shape = (o: Word[]) => o.length === old.length && same > 0 && o.every((x, i) => x.w === old[i]!.w || old[i]!.w !== now[i]!.w);
  if (shape(next.slice(old.length, 2 * old.length)) || shape(before.slice(-old.length))) return false;
  if (changed.every(([a, b]) => sameSound(a, b))) return true;
  if (old[0]!.first || SUBJECT.has(old[0]!.w) || (prev && JOINS.has(prev.w))) return false;
  if (changed.some(([a, b]) => WAYS.has(a) && WAYS.has(b)) && old[old.length - 1]!.w !== last.w) return false;
  // "On the laptop, on the big screen": it goes on past the changed word.
  return last.post;
}

/** The words of `said` that `cleaned` lost for no good reason; empty: nothing lost. */
export function lostWords(said: string, cleaned: string): string[] {
  const S = spoken(said);
  const C = spoken(cleaned);
  const lost = lostOf(S, C, cleaned, align(S, C).map((c) => c >= 0), false);
  if (!lost.length) return lost;
  // Of what he said twice, the last is the one that stayed.
  const late = align([...S].reverse(), [...C].reverse()).map((c) => c >= 0).reverse();
  return lostOf(S, C, cleaned, late, true).length ? lost : [];
}

function lostOf(S: Word[], C: Word[], cleaned: string, kept: boolean[], again: boolean): string[] {
  // A word moved by a correction ("200 copies, make that 300" to "300 copies") is not lost.
  const spare = new Map<string, number>();
  for (const c of C) spare.set(c.w, (spare.get(c.w) ?? 0) + 1);
  S.forEach((x, i) => kept[i] && spare.set(x.w, spare.get(x.w)! - 1));
  S.forEach((x, i) => {
    if (kept[i] || !((spare.get(x.w) ?? 0) > 0)) return;
    kept[i] = true;
    spare.set(x.w, spare.get(x.w)! - 1);
  });
  const digits = C.some((c) => /\d/.test(c.w) && !S.some((x) => x.w === c.w)) || /[%$€£]/.test(cleaned);

  const turn = S.map(() => false);
  for (const t of TURN) for (let i = 0; i + t.length <= S.length; i++) if (t.every((w, k) => S[i + k]!.w === w)) t.forEach((_, k) => (turn[i + k] = true));

  // Where each word stands among the real ones: a stumble's "uh" and broken word do not set its two halves apart.
  const at: number[] = [];
  S.forEach((x, i) => at.push((at[i - 1] ?? 0) + (SOUND.test(x.w) || brokenOff(S, i) ? 0 : 1)));
  const why = S.map((x, i): "kept" | "fine" | "turn" | null => {
    if (kept[i]) return "kept";
    if (SOUND.test(x.w) || brokenOff(S, i) || (x.pre && x.post && ASIDE.has(x.w)) || ((OPENER.has(x.w) || (x.w === "and" && x.pre && x.post)) && opens(S, i))) return "fine";
    if (x.w === "you" && x.pre && S[i + 1]?.w === "know" && S[i + 1]!.post && !kept[i + 1]) return "fine";
    if (x.w === "know" && x.post && S[i - 1]?.w === "you" && S[i - 1]!.pre && !kept[i - 1]) return "fine";
    if (digits && NUMBER.test(x.w)) return "fine";
    // "As like a browser tile": one of the two says it.
    if ((x.w === "like" && S[i - 1]?.w === "as" && kept[i - 1]) || (x.w === "as" && S[i + 1]?.w === "like" && kept[i + 1])) return "fine";
    if (/^(that|there|what|where|who)$/.test(x.w) && S[i + 1]?.w === `${x.w}s` && kept[i + 1] && !x.post) return "fine"; // "that that's"
    for (let k = 0; k < S.length; k++) if (k !== i && Math.abs(at[k]! - at[i]!) <= STUMBLE && kept[k] && S[k]!.w === x.w && S[k]!.sentence === x.sentence) return "fine";
    if (SMALL.has(x.w) && between(S, i)) return "fine";
    return turn[i] ? "turn" : null;
  });
  // Begun again, once or more: each start is one of what stayed.
  if (again)
    for (let b = S.length - 2; b >= 0; b--) {
      if (kept[b] || !kept[b + 1]) continue;
      const next = S.filter((_, k) => k > b && kept[k]).map((x) => x.w);
      for (let end = b, a = b; a >= 0 && !kept[a]; a--) {
        if (restarts(S.slice(a, end + 1), next)) {
          for (let k = a; k <= end; k++) why[k] = "fine";
          end = a - 1;
        } else if (a === end && (SOUND.test(S[a]!.w) || (S[a]!.pre && S[a]!.post && ASIDE.has(S[a]!.w)))) end--;
      }
    }
  // Said again with a word changed.
  if (again) {
    const stays = (k: number) => kept[k] || (digits && NUMBER.test(S[k]!.w));
    for (let b = S.length - 2; b >= 0; b--) {
      if (kept[b] || !stays(b + 1)) continue;
      const next = S.filter((_, k) => k > b && stays(k));
      for (let a = b; a >= 0 && !kept[a]; a--) {
        if (!saidRight(S.slice(a, b + 1), S.filter((_, k) => k < a && kept[k]), next)) continue;
        for (let k = a; k <= b; k++) why[k] = "fine";
        break;
      }
    }
  }
  // A correction: words lost, then its turn ("no, wait") lost, then what replaces them.
  const used = S.map(() => false);
  for (let i = 0; i < S.length; i++) {
    // (Where more is let go, "the more we wait the more we pay" must not be a "wait".)
    if (why[i] !== "turn" || (again && !S[i]!.pre)) continue;
    let end = i;
    while (end + 1 < S.length && (why[end + 1] === "turn" || why[end + 1] === "fine")) end++;
    const back: number[] = [];
    for (let k = i - 1; k >= 0 && k >= i - REPLACED_BACK && why[k] !== "turn"; k--) if (why[k] === null) back.push(k);
    if (back.length && back.length <= REPLACED_MAX && kept.slice(end + 1, end + 6).some(Boolean)) {
      for (const k of back) why[k] = "fine";
      for (let k = i; k <= end; k++) used[k] = true;
      // "The function returns null. I mean, it returns undefined": what it says again of the sentence it corrects.
      for (let k = end + 1; k < S.length && S[k]!.sentence === S[end]!.sentence; k++) if (why[k] === null && (PRONOUN.has(S[k]!.w) || S.some((x, q) => q < i && kept[q] && x.w === S[k]!.w))) why[k] = "fine";
    }
    i = end;
  }
  return S.filter((_, i) => why[i] === null || (why[i] === "turn" && !used[i])).map((x) => x.w);
}

/** Where each of S is in C, in order (longest common subsequence); -1: it is not. */
function align(S: Word[], C: Word[]): number[] {
  const L = Array.from({ length: S.length + 1 }, () => new Uint16Array(C.length + 1));
  for (let i = S.length - 1; i >= 0; i--) for (let j = C.length - 1; j >= 0; j--) L[i]![j] = S[i]!.w === C[j]!.w ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const at = S.map(() => -1);
  let i = 0;
  let j = 0;
  while (i < S.length && j < C.length) {
    if (S[i]!.w === C[j]!.w) at[i++] = j++;
    else if (L[i + 1]![j]! >= L[i]![j + 1]!) i++;
    else j++;
  }
  return at;
}

/** The words in names and commands: read csv, fit model and hat in "read_csv", "fitModel" and "\\hat". */
const pieces = (code: string): string[] =>
  code
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .match(/\p{L}+|\p{N}+/gu) ?? [];

/** What makes `code` no writing of the words `said`, or null. It may leave out words its symbols stand for ("equals", "open
 *  paren", "over"), and add few of its own. `near`: the text around it, whose names it may use. */
function unlike(said: string, code: string, near = ""): string | null {
  const heard = spoken(said).filter((x) => !SOUND.test(x.w));
  if (!heard.length || !code.trim()) return "it dropped words";
  const out = pieces(code);
  // Also a word inside a name written as one ("dataframe").
  const run = out.join("");
  const digits = /\d/.test(code);
  // ("Bracket" and "quote" are said for each one.)
  const missing = new Set(heard.map((x) => x.w).filter((w) => !(digits && NUMBER.test(w)) && !out.includes(w) && !(w.length > 2 && run.includes(w)))).size;
  const known = [...pieces(said), ...pieces(near), ...(code.match(/\\\p{L}+/gu) ?? []).map((c) => c.slice(1).toLowerCase())].join(" ");
  const unsaid = out.filter((w) => w.length > 1 && !/^\d/.test(w) && !known.includes(w)).length;
  if (unsaid > 2 + heard.length / 2) return "it added words";
  const symbols = code.match(/[^\p{L}\p{N}\s]/gu)?.length ?? 0;
  const turned = TURN.some((t) => heard.some((_, i) => t.every((w, k) => heard[i + k]?.w === w)));
  // (A formula's symbols say more: "the integral from zero to infinity of".)
  const room = /\\|\$/.test(code) ? 3 + 2 * symbols : 1 + symbols;
  return missing > room + (turned ? REPLACED_BACK : 0) ? "it dropped words" : null;
}

/** Where each word of `spoken(text)` stands in `text`. */
const places = (text: string) => [...text.matchAll(/\p{N}+(?:[.,:]\p{N}+)*|[\p{L}\p{N}]+(?:[’'][\p{L}\p{N}]+)*/gu)].map((m) => ({ from: m.index, to: m.index + m[0].length }));
/** Only what announces a correction: "no, wait". */
const onlyTurn = (S: Word[]): boolean => S.every((x) => SOUND.test(x.w) || TURN.some((t) => t.includes(x.w)));

/** The words of `said` that a piece of code in a sentence stands for: each one is in it, or is one of its symbols. "The lm
 *  function" is not all `lm`: the words around the name stay. `near`: the document. Null: it does not fit. */
function named(said: Word[], code: string, near: string): Word[] | null {
  // Words joined into a name in a document that has no such name: ordinary words, taken for one.
  if (near && !/[^\p{L}\p{N}\s_]/u.test(code.slice(1, -1)) && !near.includes(code.slice(1, -1))) return null;
  // Only the same words, set apart: no code was said.
  if (!/[^\p{L}\p{N}\s]/u.test(code.slice(1, -1)) && spoken(code).map((x) => x.w).join(" ") === said.filter((x) => !SOUND.test(x.w)).map((x) => x.w).join(" ")) return null;
  const out = pieces(code);
  const has = (x: Word) => out.includes(x.w) || (x.w.length > 2 && out.join("").includes(x.w));
  const symbols = code.slice(1, -1).match(/[^\p{L}\p{N}\s_]/gu)?.length ?? 0;
  let s = said;
  while (s.length && s.filter((x) => !has(x) && !SOUND.test(x.w)).length > symbols) {
    if (!has(s[s.length - 1]!)) s = s.slice(0, -1);
    else if (!has(s[0]!)) s = s.slice(1);
    else return null;
  }
  return s.length ? s : null;
}

/** It is a formula, and not a letter or a word set apart, and its letters were said ("x", "x i", "dx"), or most of them. */
function lettersSaid(said: string, formula: string): boolean {
  if (!/[^\p{L}\p{N}\s$]/u.test(formula) || !/\P{L}/u.test(said.trim().replace(/\d+$/, ""))) return false;
  const words = spoken(said).map((x) => x.w);
  const commands = (formula.match(/\\\p{L}+/gu) ?? []).map((c) => c.slice(1).toLowerCase());
  const spelled = commands.some((c) => words.some((w) => w === c || (c.length > 3 && w.slice(0, 3) === c.slice(0, 3))));
  const short = words.filter((w) => w.length <= 2).join("");
  const letters = formula.toLowerCase().replace(/\\(?:text|mathrm|operatorname)\{[^}]*\}|\\\p{L}+/gu, " ").match(/\p{L}+/gu) ?? [];
  const were = letters.filter((run) => words.includes(run) || [...run].every((l) => short.includes(l)));
  return letters.length ? were.length >= letters.length / 2 : spelled || /\d/.test(formula);
}

/** Words a formula begins or ends with though nothing in it is spelled like them. */
const BEGINS = /^(absolute|square|root|minus|negative|plus|open|left|not|there|for|exists)$/;
const ENDS = /^(squared|cubed|factorial|inverse|transpose|transposed|prime|paren|parenthesis|bracket|close|closed|complement|root|absolute|value|degrees|percent|infinity|star|tilde)$/;
/** The words of `said` that a formula stands for. "The estimator is lambda hat" is not all lambda hat: words before and after
 *  what the formula spells stay. */
function read(said: Word[], formula: string): Word[] {
  const out = pieces(formula);
  const has = (w: string) => out.includes(w) || NUMBER.test(w) || (w.length > 1 && out.join("").includes(w)) || out.some((p) => p.length > 2 && p.slice(0, 3) === w.slice(0, 3)) || (w.length > 3 && formula.includes(w[0]!.toUpperCase()));
  let a = said.findIndex((x) => has(x.w) || BEGINS.test(x.w));
  if (a < 0) return [];
  if (a === 1 && said[0]!.w === "the") a = 0;
  let b = said.length;
  while (b > a && !has(said[b - 1]!.w) && !ENDS.test(said[b - 1]!.w)) b--;
  return said.slice(a, b);
}

const NOTATION = /^(?:\$[^$]+\$|`[^`]+`|\\texttt\{.+\})$/;
/** `cleaned` (of `before` and `heard`) with the formulas and code in it written as such. `lines`: "the heard words => the
 *  notation" each, or "the heard words => the formula before => what it is corrected to". `near`: the text around it in the document. A line that does not fit the
 *  words is left out: they stay words. */
export function withNotation(before: string, heard: string, cleaned: string, lines: string, near = ""): string {
  const all = `${before} ${heard}`;
  const S = spoken(all);
  const B = spoken(before).length;
  const C = spoken(cleaned);
  const at = align(S, C);
  const where = places(cleaned);
  if (where.length !== C.length) return cleaned;
  const edits: { from: number; to: number; text: string }[] = [];
  let next = B;
  for (const line of lines.split("\n")) {
    const part = line.split(" => ").map((x) => x.trim());
    const text = part[part.length - 1]!;
    if (part.length < 2 || part.length > 3 || !NOTATION.test(text) || unlike(part[0]!, text, part[1])) continue;
    const said = (text.startsWith("$") ? lettersSaid(part.slice(0, -1).join(" "), text) && read(spoken(part[0]!), text) : named(spoken(part[0]!), text, near)) || [];
    // (An "uh" in the middle of it may be in the line or not.)
    const real = said.filter((x) => !SOUND.test(x.w));
    if (!real.length) continue;
    const ends = (from: number): number => {
      let k = from;
      for (const x of real) {
        while (k > from && k < S.length && SOUND.test(S[k]!.w)) k++;
        if (S[k++]?.w !== x.w) return -1;
      }
      return k;
    };
    let i = next;
    while (i < S.length && ends(i) < 0) i++;
    if (i >= S.length) continue;
    // In the cleaned words: all that is between the words kept on either side.
    const last = ends(i);
    let a = i - 1;
    while (a >= 0 && at[a]! < 0) a--;
    let b = last;
    while (b < S.length && at[b]! < 0) b++;
    const from = a < 0 ? 0 : at[a]! + 1;
    const to = b < S.length ? at[b]! : C.length;
    if (part.length === 3) {
      const old = before.lastIndexOf(part[1]!);
      // Nothing but the correction was said.
      if (old < 0 || !onlyTurn(S.slice(B, i)) || !onlyTurn(S.slice(last))) continue;
      return before.slice(0, old) + text + before.slice(old + part[1]!.length);
    }
    if (from >= to) continue;
    edits.push({ from: where[from]!.from, to: where[to - 1]!.to, text });
    next = last;
  }
  let out = cleaned;
  for (const e of edits.reverse()) out = out.slice(0, e.from) + e.text + out.slice(e.to);
  return out;
}

/** The letters of `w` stand in `text` in that order ("sqft" in "square feet"). */
const within = (w: string, text: string): boolean => {
  let i = 0;
  for (const c of text) if (c === w[i]) i++;
  return i === w.length;
};
/** A name of the document stands where he said another one. */
function otherName(said: string, code: string, near: string): boolean {
  const heard = pieces(said).join("");
  const there = new Set(pieces(near));
  return pieces(code).some((w) => w.length > 2 && !/\d/.test(w) && there.has(w) && !within(w, heard));
}

/** Words that say a symbol or a layout, or only join others: code need not hold them. */
const SAYS_SYMBOL = new Set(
  "equals equal is gets get arrow assign assigned assignment dollar sign dot point period comma colon semicolon open opening close closed closing end left right paren parens parenthesis parentheses bracket brackets brace braces curly angle square squared cubed quote quotes quoted string single double triple tilde plus minus negative times multiplied star asterisk over divided by slash backslash percent pipe hash hashtag underscore dash hyphen caret ampersand bang exclamation question mark at greater more less than not and or to the a of for in with as from then so new next line space indent tab power root value function call called define let set all same sub mod modulo be it that this go goes if do through until formatted f".split(" "),
);
/** A name or a word he said that is nowhere in the code, not even shortened ("len", "sd"). */
function lostName(said: string, code: string): boolean {
  const out = pieces(code);
  const all = out.join("");
  const short = (w: string) => out.some((p) => (p.length > 1 && within(p, w)) || (p.length > 1 && p.length < 5 && p.includes(w[0]!)));
  const heard = spoken(said);
  if (TURN.some((t) => heard.some((_, i) => t.every((w, k) => heard[i + k]?.w === w)))) return false;
  return heard.some(({ w }) => w.length > 1 && !SOUND.test(w) && !NUMBER.test(w) && !/\d/.test(w) && !SAYS_SYMBOL.has(w) && !all.includes(w) && !short(w));
}

/** The brackets `code` leaves open, as what closes them (")]"); null: one is closed by another kind. Strings aside. */
function leftOpen(code: string): string | null {
  const open: string[] = [];
  for (const c of code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, "")) {
    if (c === "(") open.unshift(")");
    else if (c === "[") open.unshift("]");
    else if ((c === ")" || c === "]") && open.length && open.shift() !== c) return null;
  }
  return open.join("");
}

const REMARK = /^\s*(?:#+|\/\/+|--|%+|\/\*+|\*|<!--|"""|\'\'\')\s*/;
/** What was typed into code or a formula, from the model's `answer`: the new text (with `before`, which it may correct),
 *  and what is wrong with it. `line`: the text of the line before that, which has to stand. */
export function codeAsSaid(line: string, before: string, heard: string, answer: string, near: string): { text: string; why: string | null } {
  let out = answer.replace(/^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/, "$1").trimEnd();
  const start = line.trim();
  if (out.startsWith(line)) out = out.slice(line.length);
  else if (!start) out = out.trimStart();
  else if (out.trimStart().startsWith(start)) out = out.trimStart().slice(start.length).replace(/^[ \t]+/, "");
  else return { text: out, why: "it changed the line" };
  const kept = out.startsWith(before);
  const said = kept ? heard : `${before} ${heard}`;
  const code = kept ? out.slice(before.length) : out;
  // A remark keeps every word but those that announced it ("comment", "add a comment").
  const lines = code.split("\n").filter((l) => l.trim());
  if (lines.length && lines.every((l) => REMARK.test(l))) {
    const lost = lostWords(said, lines.map((l) => l.replace(REMARK, "")).join(" "));
    const first = spoken(said).slice(0, lost.length).map((x) => x.w);
    return { text: out, why: lost.length > 3 || lost.join(" ") !== first.join(" ") ? "it dropped words" : null };
  }
  // The transcriber's period.
  if (/\.\s*$/.test(heard)) out = out.replace(/\.$/, "");
  const words = spoken(said).map((x) => x.w);
  if (!/\\\p{L}/u.test(code)) {
    const open = leftOpen(code);
    if (open === null) return { text: out, why: "its brackets do not match" };
    // A bracket he did not open himself, in code that does not go on, is closed.
    if (open && !words.includes("open") && !/[,=+*\/<>|&~:([{-]\s*$/.test(code)) out += open;
  }
  if (words.length > 2 && !/[^\p{L}\p{N}\s.,?!'’-]/u.test(code) && spoken(code).map((x) => x.w).join(" ") === words.join(" ")) return { text: out, why: "it is still words" };
  return { text: out, why: unlike(said, code, near) ?? (otherName(said, code, near) ? "it put another name" : !/\\\p{L}/u.test(code) && lostName(said, code) ? "it dropped words" : null) };
}
