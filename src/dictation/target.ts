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
  close(): void;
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
