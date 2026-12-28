// Where in a reply's own markdown the voice is (server/speakAloud.ts): for each word given to say, how much of the text is
// said once that word has begun. The chat shows that much (src/readAlong.ts). Counted in characters that are not white space,
// over all the reply's text, so however the chat parts it into messages the place is the same.
import { PAGE_MARK, isCuePiece } from "./speakable";
import { spokenWords } from "./voiceBrain";

export const inked = (t: string): number => t.replace(/\s+/g, "").length;
const key = (w: string): string => w.replace(/\]\(.*$/s, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

type Token = { k: string; at: number; end: number };
const tokens = (raw: string, from: number, to: number): Token[] =>
  [...raw.slice(from, to).matchAll(/\S+/g)].map((m) => ({ k: key(m[0]), at: from + m.index!, end: from + m.index! + m[0].length })).filter((t) => t.k);

/** The words said that are these words of the text, in order (the longest such list). */
function match(said: string[], text: Token[]): (number | null)[] {
  const n = said.length;
  const m = text.length;
  const w = m + 1;
  const len = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) len[i * w + j] = said[i] === text[j]!.k ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
  const out: (number | null)[] = Array(n).fill(null);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (said[i] === text[j]!.k) out[i++] = j++;
    else if (len[(i + 1) * w + j]! >= len[i * w + j + 1]!) i++;
    else j++;
  }
  return out;
}

/** `raw`: a stretch of the reply; `pieces`: what was made of it to say or show (server/speakable.ts). `ends`: for each word
 *  said, the place in `raw` it brings the text to. What is shown and not said (a table, a block, an image) comes with the
 *  word before it; `first`: the place shown with no word, when it comes before any. A word that is not in the text as it is
 *  written (a formula in words) brings all up to the next that is. */
export function places(raw: string, pieces: string[]): { ends: number[]; first: number } {
  const ends: number[] = [];
  let first = 0;
  let at = 0;
  const upTo = (n: number) => {
    at = n;
    if (ends.length) ends[ends.length - 1] = n;
    else first = n;
  };
  /** Where the next block after piece `i` is written. */
  const block = (i: number): { at: number; end: number } | null => {
    const p = pieces.slice(i).find((x) => x.startsWith(PAGE_MARK))?.slice(PAGE_MARK.length);
    const h = p === undefined ? -1 : raw.indexOf(p.split("\n")[0]!, at);
    return h < 0 ? null : { at: h, end: raw.startsWith(p!, h) ? h + p!.length : raw.length };
  };
  for (let i = 0; i < pieces.length; ) {
    if (isCuePiece(pieces[i]!)) {
      const b = pieces[i]!.startsWith(PAGE_MARK) ? block(i) : null;
      if (b) upTo(b.end);
      i++;
      continue;
    }
    let j = i;
    while (j < pieces.length && !pieces[j]!.startsWith(PAGE_MARK)) j++;
    const to = block(j)?.at ?? raw.length;
    const words = pieces.slice(i, j).filter((p) => !isCuePiece(p)).flatMap(spokenWords).map(key);
    const text = tokens(raw, at, to);
    const found = match(words, text);
    const here: number[] = [];
    let next = to;
    for (let k = words.length - 1; k >= 0; k--) {
      const t = found[k] === null ? null : text[found[k]!]!;
      here[k] = t ? t.end : next;
      if (t) next = t.at;
    }
    ends.push(...here);
    at = here.at(-1) ?? at;
    i = j;
  }
  // What is left (white space, closing marks, a rule) comes with the last word.
  upTo(raw.length);
  return { ends, first };
}
