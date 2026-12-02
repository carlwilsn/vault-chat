// A voice saying a reply (server/engine/engine.ts said()): what it has said, and what he heard when he cut it off.

export type Saying<L = unknown> = { text: string; after: string | null; live: L | null; timer: NodeJS.Timeout | null; last: { piece: string; at: number; ms: number } | null };

/** Spoken words per second, when a piece's length is not known (150 wpm). */
export const WORDS_PER_S = 2.5;

/** What he heard of a reply cut now: every piece that started, the last only as far as it got (its words, by time). */
export function heardSoFar(s: Pick<Saying, "text" | "last">, now = Date.now()): string {
  if (!s.last) return s.text;
  const words = s.last.piece.split(/\s+/).filter(Boolean);
  const ms = s.last.ms > 0 ? s.last.ms : (words.length / WORDS_PER_S) * 1000;
  const n = Math.min(words.length, Math.max(0, Math.floor((words.length * (now - s.last.at)) / Math.max(1, ms))));
  if (n >= words.length) return s.text;
  const head = s.text.slice(0, Math.max(0, s.text.length - s.last.piece.length)).trim();
  return [head, words.slice(0, n).join(" ")].filter(Boolean).join(" ");
}

