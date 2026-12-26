// What of a call's transcript is Carl talking: not a listener's sound ("mm-hmm"), not the transcriber's marks for noise,
// and not the voice's own words back through his microphone. Pure (test/harness/callWords.test.ts).

export const tokens = (t: string): string[] => t.toLowerCase().replace(/[’]/g, "'").replace(/[^\p{L}\p{N}\s']/gu, " ").split(/\s+/).filter(Boolean);

/** The transcriber's marks for what is no word: "(coughs)", "[noise]", and the hum it half hears in noise, "Mm-hmm ..." */
export const withoutNoise = (t: string): string =>
  t
    .replace(/\([^)]*\)|\[[^\]]*\]|\*[^*]*\*/g, " ")
    .replace(/(^|[\s\-–—])(?:mm-?hmm|mhm|hmm)[,.]?\s*(?:\.\.\.|…)\s*/gi, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();

// The same lists as the call that takes turns by itself (voice-pipeline/bot.py listener_sound).
const LISTENING = new Set("mm hmm mhm mmhmm uh huh um ah oh yeah yep yes ok okay right sure cool got it i see fine good nice great alright gotcha true exactly totally makes sense".split(" "));
const TAKES_TURN = new Set("stop wait no nope hold hang pause sorry what why how where which who when excuse".split(" "));
const HUM = /^(?:m+|h?m+h*m*|m+h+m+|u+h*m*|u+h+u+h*|h+u+m+p?h?|hu+h+|a+h+|o+h+|e+h+|hm+p?)$/;

/** Only a hum or a grunt. */
export const onlyHums = (t: string): boolean => {
  const w = tokens(t);
  return w.length > 0 && w.every((x) => HUM.test(x));
};
/** While the reply plays: "listening" for "mm-hmm", "yeah", "okay, right"; "one" for a single other word, which may be a
 *  cough heard as a word (the next one tells); "talking": he is. */
export function overReply(t: string): "listening" | "one" | "talking" | null {
  const w = tokens(t);
  if (!w.length) return null;
  const asks = t.includes("?");
  if (w.length <= 3 && !asks && w.every((x) => LISTENING.has(x) || HUM.test(x))) return "listening";
  if (w.length === 1 && !asks && !TAKES_TURN.has(w[0]!)) return "one";
  return "talking";
}

/** How many words of a reply just said are looked through for an echo. */
const TAIL = 60;
/** `heard` without its beginning that is the voice's own (`said`: what it has said so far). `loud`: something louder than
 *  the echo the browser leaves was heard, so only a longer stretch of the voice's words counts as its echo. */
export function withoutEcho(heard: string, said: string, loud: boolean): string {
  const h = tokens(heard);
  const s = tokens(said).slice(-TAIL);
  if (!h.length || !s.length) return heard;
  let best = 0;
  for (let j = 0; j < s.length; j++) {
    let same = 0;
    let missed = 0;
    let end = 0;
    for (let i = 0, k = j; i < h.length && k < s.length; i++, k++) {
      // (The last word may be only its beginning.)
      if (h[i] === s[k] || (i === h.length - 1 && i > 0 && h[i]!.length > 2 && s[k]!.startsWith(h[i]!))) {
        same++;
        end = i + 1;
        continue;
      }
      if (++missed > 1 + same / 4) break;
      // One of the two has a word the other lacks.
      if (h[i + 1] === s[k]) k--;
      else if (h[i] === s[k + 1]) i--;
    }
    if (same / Math.max(1, end) >= 0.7 && end > best) best = end;
  }
  if (best < (loud ? 4 : h.length === 1 ? 1 : 2)) return heard;
  if (best >= h.length) return "";
  // Cut at the same word in the text as written.
  const parts = heard.split(/\s+/);
  let n = 0;
  let p = 0;
  while (p < parts.length && n < best) n += tokens(parts[p++]!).length;
  return parts.slice(p).join(" ");
}
