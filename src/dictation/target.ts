// Where dictated words go: a note's editor (./note.ts), a code or text file's (./codeFile.ts), or a text box: a composer's,
// the Ctrl+K box's, a note's in the Notes panel (./composerText.ts). The words being heard
// are only drawn (grey) at the place dictation began; the text itself, what is saved, synced and sent, gets a sentence
// once it is finished.

import type { Around } from "./around";

export type Target = {
  /** Draw the words being heard. "" draws nothing. */
  grey(text: string): void;
  /** Put a finished sentence in the text at the place, as one undo step, with the spaces it needs; `exact`: as it is. */
  put(text: string, exact?: boolean): void;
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
  /** What is at the place: code, the inside of a formula or words, and the text on either side (left out: a message). */
  around?(): Around;
  /** The place is moving (a chat put on screen or taken off it): resolves when it can be written to again. */
  ready?(): Promise<void>;
};
export type Heard = {
  /** The place is going (the note closed, or its editor opened another file): listen no more. `put` still works. */
  gone(): void;
  /** He deleted the grey words. */
  dropped(): void;
};

/** Somewhere the cursor is that takes dictation. note: a note being edited; file: a code or text file (where: its path);
 *  composer: a chat's (where: the chat, null: the panel's); ask: the Ctrl+K box (where: the file it was opened on); notes: the
 *  Notes panel's box for a new note, or one being edited (where: that note's id, null: a new one). `key`: its text box. `type`: as if typed at the cursor. */
export type Place = { kind: "note" | "file" | "composer" | "ask" | "notes"; where: string | null; key?: string; open(on: Heard): Target; type(text: string): void };

/** A composer's name among the places that show voice: its chat tile's chat, or null: the chat panel's. Not the chat's
 *  id: a tile and the panel can show one chat, each with its own text. */
export const composerBox = (tile: string | null): string => `composer:${tile ?? ""}`;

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

/** The dictation going on (./session.ts sets it). */
export const running: { now: { place: Place; stop(): Promise<void>; cancel(): void } | null } = { now: null };
/** The dictation into the text box `key`: is there one, end it (resolves with its last words in the text), drop it. */
export const dictatingIn = (key: string): boolean => running.now?.place.key === key;
export const finishIn = (key: string): Promise<void> => (dictatingIn(key) ? running.now!.stop() : Promise.resolve());
export const dropIn = (key: string): void => (dictatingIn(key) ? running.now!.cancel() : undefined);
