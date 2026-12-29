// What an editor gives the Ctrl+K box so an edit shows in the text itself (src/noteReview.ts for notes, src/codeReview.ts
// for code): the changes drawn in place before he accepts, on a copy laid over the editor. The editor's own text is
// not touched until accept(), so autosave, sync and the file never see an edit he has not taken.
import type { InlineEditAnchor } from "./view";
import type { Change } from "./review";

export type SurfaceEvents = {
  /** It scrolled or was resized. */
  moved(): void;
  /** A picture in the edit got its size. */
  grew(): void;
  /** The text under it changed (the file on disk, the agent's typing). */
  changed(): void;
  /** He clicked change `i`. */
  pick(i: number): void;
  /** He clicked in the text with no edit showing. */
  press(): void;
};

export type AskSurface = {
  /** Changes in prose (words, paragraphs) rather than code (lines). */
  prose: boolean;
  /** The file its editor writes. */
  file?: string | null;
  /** The text now, or null when the editor is gone or shows another file. */
  text(): string | null;
  /** Where he asked: his selection's lines on screen. */
  anchor(): InlineEditAnchor | null;
  bounds(): { left: number; top: number; right: number; bottom: number };
  /** Draw the changes in place; `now`: the one he is on; `fresh`: those that appear with a motion. */
  show(changes: Change[], now: number, fresh: number[]): void;
  /** Bring changes `i` to `end` into view, with `room` for the box under them; `tail`: of more than fits, its end. */
  reveal(i: number, end: number, smooth: boolean, room: number, tail: boolean): void;
  /** Where change `i` is on screen; `left`: where the tint of the one he is on begins. */
  at(i: number): { left: number; top: number; bottom: number } | null;
  /** Put in the changes, as one undo step. Where his cursor is then (null: nothing was put in). */
  accept(): number | null;
  /** Back to the text as it is. */
  clear(): void;
  /** While the box is open: what he asked about (offsets of text()) stays tinted. The off takes everything away. */
  open(on: SurfaceEvents, asked: { from: number; to: number }): () => void;
  /** That off, at once: the editor goes to another file. It is not used again. */
  leave(): void;
  /** How long ago (ms) he pressed a key in it, or null: the keyboard is not in it. */
  idle(): number | null;
  focus(): void;
};
