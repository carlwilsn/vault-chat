// A file he asked for finds no free spot in the viewer: the open Ctrl+K box asks him which tile makes way (./Prompt.tsx).
// Here only the word between the two, so what opens files (src/showOnLaptop.ts) and the box on the server can share it.

/** What would open: `target`: the place in it, as the viewers take one (src/viewTarget.ts encodeTarget). */
export type NoRoom = { file: string; text: string; target?: string };
/** The laptop's answer to a Show that waits for his pick. */
export const VIEWER_FULL = "the viewer is full: the box asks him which tile makes way";

const asks: ((what: NoRoom) => void)[] = [];
/** A box that is working now hears of it. */
export function onNoRoom(fn: (what: NoRoom) => void): () => void {
  asks.push(fn);
  return () => void (asks.includes(fn) && asks.splice(asks.indexOf(fn), 1));
}
/** False: no box is there to ask him. */
export function noRoom(what: NoRoom): boolean {
  const ask = asks[asks.length - 1];
  ask?.(what);
  return !!ask;
}
