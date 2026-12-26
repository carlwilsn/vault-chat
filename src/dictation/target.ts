// Where dictated words go: a note's editor (./note.ts) or a composer's text box (./composerText.ts). The words being heard
// are only drawn (grey) at the place dictation began; the text itself, what is saved, synced and sent, gets a sentence
// once it is finished.

export type Target = {
  /** Draw the words being heard. "" draws nothing. */
  grey(text: string): void;
  /** Put a finished sentence in the text at the place, as one undo step. */
  put(text: string): void;
  /** The last sentence put there, when it still reads as it did and the place is right after it. */
  last(): string | null;
  /** Put `text` in place of the last sentence, as one undo step. */
  replaceLast(text: string): void;
  /** The last sentence as it was put there, when he has edited it since. */
  edited(): string | null;
  /** In that edited sentence, put `now` in place of the words `was`, as one undo step. False: they are not there
   *  once, as dictated; nothing changed. */
  fixEdited(was: string, now: string): boolean;
  close(): void;
  /** The place is moving (a chat put on screen or taken off it): resolves when it can be written to again. */
  ready?(): Promise<void>;
};
export type Heard = {
  /** The place is going (the note closed, or its editor opened another file): listen no more. `put` still works. */
  gone(): void;
  /** He deleted the grey words. */
  dropped(): void;
};

/** Somewhere the cursor is that takes dictation: a note's path, or the chat whose composer it is (null: the panel's). */
export type Place = { kind: "note" | "composer"; where: string | null; open(on: Heard): Target };

/** `text` with the space it needs between what is on either side. */
export function spaced(text: string, before: string, after: string): string {
  const lead = before && !/[\s([{“"'‘/-]$/.test(before) && !/^[,.;:!?)\]}”’]/.test(text) ? " " : "";
  const tail = after && /^[\p{L}\p{N}([{“]/u.test(after) && !/\s$/.test(text) ? " " : "";
  return `${lead}${text}${tail}`;
}

const tokens = (s: string) => s.split(/\s+/).filter(Boolean);
const bare = (s: string) => s.replace(/[.,;:!?…]+$/, "");
/** What a correction did to a sentence: the words it replaced (`was`, `now`) and what comes after the sentence
 *  (`rest`). Null: more than one place changed, or none that can be told. */
export function correction(before: string, after: string): { was: string; now: string; rest: string } | null {
  const O = tokens(before);
  const N = tokens(after);
  let a = 0;
  while (a < O.length && a < N.length && O[a] === N[a]) a++;
  if (a === O.length || a === N.length) return null;
  const said = (was: string[], now: string[], rest: string[]) => {
    const w = bare(was.join(" "));
    const n = bare(now.join(" "));
    return w && n && w !== n ? { was: w, now: n, rest: rest.join(" ") } : null;
  };
  // The sentence goes on as it was after the replaced words.
  for (let len = 1; a + len < O.length; len++) {
    const tail = O.slice(a + len);
    for (let p = a + 1; p + tail.length <= N.length; p++) if (tail.every((t, i) => N[p + i] === t)) return said(O.slice(a, a + len), N.slice(a, p), N.slice(p + tail.length));
  }
  // It was the sentence's end.
  let end = a;
  while (end < N.length - 1 && !/[.?!]$/.test(N[end]!)) end++;
  return said(O.slice(a), N.slice(a, end + 1), N.slice(end + 1));
}
/** Where `was` stands in `text`, when it is there once and as whole words; else -1. */
export function onlyPlace(text: string, was: string): number {
  const at = text.indexOf(was);
  if (at < 0 || text.indexOf(was, at + 1) >= 0) return -1;
  return /[\p{L}\p{N}]$/u.test(text.slice(0, at)) || /^[\p{L}\p{N}]/u.test(text.slice(at + was.length)) ? -1 : at;
}
/** Only the start of a correction ("No, wait."): what it corrects to is still to be said. */
export const turnOnly = (text: string): boolean => /^(?:(?:no|wait|sorry|actually|i mean|scratch that|make that|hold on|um+|uh+)[\s,.!…-]*)+$/i.test(text) && !/^(?:(?:um+|uh+)[\s,.!…-]*)+$/i.test(text);

const finders = new Set<() => Place | null>();
/** A place that can take dictation says so: `find` answers when the cursor is in it. */
export function registerPlace(find: () => Place | null): () => void {
  finders.add(find);
  return () => void finders.delete(find);
}
export function placeWithCursor(): Place | null {
  for (const f of finders) {
    const p = f();
    if (p) return p;
  }
  return null;
}
