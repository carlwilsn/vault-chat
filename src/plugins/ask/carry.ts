// Ctrl+K again where the last box was: the new box goes on from it. It is the same thread, so "even shorter" right after
// Accept means the text just accepted, and "ok fix it" after a closed answer means what that answer was about. Only in
// the same file and chat, on the same spot, with the text as the box left it, and not long after; anywhere else a box
// starts afresh.
import type { Doc } from "./review";

/** One question and its answer as the thread is told it (an edit: what it changed), and the words of it alone. */
export type Said = { ask: string; reply: string; text: string };
type Place = { vaultPath: string | null; currentFile: string | null; convId: string | null };
export type Carry = {
  /** None: he stopped it mid-answer; the new box starts a thread that is told what was said. */
  side: string | null;
  said: Said[];
  /** How many of them the chat has (Continue in chat). */
  moved?: number;
  /** The file as the box left it, and what it was about in it (none: a box with no text of its own). */
  doc?: Doc;
  /** His selection (or cursor) where that box was opened. */
  at?: { from: number; to: number };
  /** He accepted its edit: where each change ends, and where Accept left his cursor. The cursor there goes on from it. */
  ends?: number[];
  cursor?: number | null;
  since: string;
  stale: boolean;
  /** Pictures the thread has. */
  given: { images: string[]; pictures: Set<string>; texts?: Map<string, string> };
};

const SOON = 10 * 60_000;
const LATELY = 2 * 60_000;
let last: { place: Place; carry: Carry; at: number } | null = null;

let kept: { place: Place; words: string; at: number } | null = null;
const samePlace = (a: Place, b: Place) => a.vaultPath === b.vaultPath && a.currentFile === b.currentFile && a.convId === b.convId;

/** The words a box had not had an answer to when it closed, for the next box in the same file and chat ("": none). */
export function keepWords(place: Place, words: string): void {
  kept = words ? { place, words, at: Date.now() } : null;
}
export const keptWords = (place: Place, now = Date.now()): string => (kept && now - kept.at <= SOON && samePlace(kept.place, place) ? kept.words : "");

/** What was said last in a box closed a moment ago, wherever it was: "put the PDF next to it" may be about that. */
export const lately = (now = Date.now()): Said | null => (last && now - last.at <= LATELY ? (last.carry.said[last.carry.said.length - 1] ?? null) : null);

export function carryOn(place: Place, carry: Carry): void {
  last = { place, carry, at: Date.now() };
}

/** What a box opened at `doc` goes on from, or null. */
export function carried(place: Place, doc: Doc | undefined, now = Date.now()): Carry | null {
  if (!last || now - last.at > SOON) return null;
  const { carry: c } = last;
  if (!samePlace(last.place, place) || c.doc?.text !== doc?.text) return null;
  if (!doc) return c;
  const same = doc.from === c.at?.from && doc.to === c.at.to;
  // (Right after what changed, or where Accept left it: just past the table or code that is in. Not a line further on.)
  const after = doc.from === doc.to && !!c.ends?.some((e) => doc.from === c.cursor || (doc.from >= e && /^[ \t]*$/.test(doc.text.slice(e, doc.from))));
  return same || after ? c : null;
}
