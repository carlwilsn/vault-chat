// A place on his screen written into a reply, right before the words that speak of it: ⟦{"page": 13, "area": [0, 0.1, 0.5, 0.2]}⟧.
// He never sees it or hears it: it is taken out of the text as it comes (engine/claude/translate.ts), and the voice shows the
// place when it gets to the words after it (speakAloud.ts). Written with the words, it needs no call and no plan before them.
const MARK = /⟦(\{[^⟦⟧]*\})⟧[ \t]?/g;
/** As long as one can be: what is open for longer is text. */
const MAX = 600;

export type InlinePlace = Record<string, unknown>;

/** Text with its places: each piece a stretch of text or a place, in order. */
export function splitPlaces(t: string): (string | InlinePlace)[] {
  const out: (string | InlinePlace)[] = [];
  let at = 0;
  for (const m of t.matchAll(MARK)) {
    let p: InlinePlace;
    try {
      p = JSON.parse(m[1]!);
    } catch {
      continue;
    }
    if (m.index! > at) out.push(t.slice(at, m.index));
    out.push(p);
    at = m.index! + m[0].length;
  }
  if (at < t.length) out.push(t.slice(at));
  return out;
}
export const withoutPlaces = (t: string): string => (t.includes("⟦") ? splitPlaces(t).filter((x) => typeof x === "string").join("") : t);

/** The same as it is written, piece by piece: what may be the start of a place waits for its end. */
export class PlaceStream {
  private held = "";
  push(delta: string): (string | InlinePlace)[] {
    const t = this.held + delta;
    const i = t.lastIndexOf("⟦");
    // Open still, or closed at the very end: the space after it may be to come.
    const wait = i >= 0 && t.length - i < MAX && (!t.includes("⟧", i) || t.endsWith("⟧"));
    this.held = wait ? t.slice(i) : "";
    return splitPlaces(wait ? t.slice(0, i) : t);
  }
  end(): (string | InlinePlace)[] {
    const t = this.held;
    this.held = "";
    return splitPlaces(t);
  }
}
