// What a cleaning may leave out (server/dictation.ts): a filler, a word stumbled over twice, and what a correction
// replaced. Anything else missing is a word he said and would lose, so the heard words are kept instead. Pure.

type Word = { w: string; /** Punctuation (or an end) before it, after it. */ pre: boolean; post: boolean; /** First of its sentence. */ first: boolean; sentence: number; /** Broken off, as the transcriber writes it: "produc- uh, just". */ cut: boolean };

export function spoken(text: string): Word[] {
  const s = text.toLowerCase().replace(/(^|[^\p{L}\p{N}])[’']cause\b/gu, "$1because").replace(/[’']/g, "");
  const out: Word[] = [];
  let end = 0;
  for (const m of s.matchAll(/\p{N}+(?:[.,:]\p{N}+)*|[\p{L}\p{N}]+/gu)) {
    const gap = s.slice(end, m.index);
    const prev = out[out.length - 1];
    const cut = /[^\s]/.test(gap);
    if (prev) prev.post = cut;
    const first = !prev || /[.?!…\n]/.test(gap);
    const broken = /^\p{L}+$/u.test(m[0]) && /^-(?!\s*(and|or)\b)(?=[\s,.…]|$)/.test(s.slice(m.index + m[0].length));
    out.push({ w: m[0] === "an" ? "a" : m[0], cut: broken, pre: !prev || cut, post: true, first, sentence: prev ? prev.sentence + (first ? 1 : 0) : 0 });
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

/** The words of `said` that `cleaned` lost for no good reason; empty: nothing lost. */
export function lostWords(said: string, cleaned: string): string[] {
  const S = spoken(said);
  const C = spoken(cleaned);
  const kept = align(S, C);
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
    if (/^(that|there|what|where|who)$/.test(x.w) && S[i + 1]?.w === `${x.w}s` && kept[i + 1] && !x.post) return "fine"; // "that that's"
    for (let k = 0; k < S.length; k++) if (k !== i && Math.abs(at[k]! - at[i]!) <= STUMBLE && kept[k] && S[k]!.w === x.w && S[k]!.sentence === x.sentence) return "fine";
    if (SMALL.has(x.w) && between(S, i)) return "fine";
    return turn[i] ? "turn" : null;
  });
  // A correction: words lost, then its turn ("no, wait") lost, then what replaces them.
  const used = S.map(() => false);
  for (let i = 0; i < S.length; i++) {
    if (why[i] !== "turn") continue;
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

/** Which of S are in C, in order (longest common subsequence). */
function align(S: Word[], C: Word[]): boolean[] {
  const L = Array.from({ length: S.length + 1 }, () => new Uint16Array(C.length + 1));
  for (let i = S.length - 1; i >= 0; i--) for (let j = C.length - 1; j >= 0; j--) L[i]![j] = S[i]!.w === C[j]!.w ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const kept = S.map(() => false);
  let i = 0;
  let j = 0;
  while (i < S.length && j < C.length) {
    if (S[i]!.w === C[j]!.w) {
      kept[i++] = true;
      j++;
    } else if (L[i + 1]![j]! >= L[i]![j + 1]!) i++;
    else j++;
  }
  return kept;
}
