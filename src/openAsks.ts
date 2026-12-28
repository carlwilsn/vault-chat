// The open Ctrl+K boxes of the editors, one per file (src/InlineEditPrompt.tsx draws them, the editors open them). A box
// belongs to its file, not to the editor or the tile drawn now (opening another file makes a new tile in its place): with
// its file off screen it waits out of sight, its ask still on its way, its edit not drawn and not written anywhere, and
// the editor that shows the file again takes it back. It goes when he closes it, or closes the file's tile.
import type { InlineEditRequest } from "./plugins/ask/view";
import type { AskSurface } from "./plugins/ask/surface";

type File = string | null | undefined;
/** `surface`: the editor showing its file now (none: it waits). */
export type OpenAsk = { id: number; file: File; request: InlineEditRequest; surface?: AskSurface; /** Opened over something with no text to draw in (a PDF, a rendered note, the chat): no editor is its own. */ over?: boolean; /** Where the keyboard was then. */ back?: HTMLElement | null };

/** A box's draft in another file than the one it was opened in. */
export type AskVisit = {
  /** The editor showing that file now (none: it is rendered, or off screen). */
  surface(): AskSurface | undefined;
  off(): void;
};
type Guest = { surface?: AskSurface; /** The editor came, or went. */ moved(): void; /** He closed the file. */ gone(): void };

let seq = 0;

/** The keyboard is somewhere he types outside the box (the chat, a page): a box that closes leaves it there. */
const typingElsewhere = (): boolean => {
  const el = typeof document === "undefined" ? null : document.activeElement;
  return !!el?.matches("input, textarea, [contenteditable=true], iframe") && !el.closest(".vc-ask");
};

export class OpenAsks {
  private list: readonly OpenAsk[] = [];
  private fns = new Set<() => void>();
  /** How each editor on screen gives a surface, and the boxes drawing in a file that is not theirs. */
  private makers = new Map<File, () => AskSurface>();
  private guests = new Map<File, Guest>();
  /** What he opened from a box: the keyboard goes there when the box closes, not back to where he asked. */
  private next: File = null;
  readonly all = () => this.list;
  readonly on = (fn: () => void) => (this.fns.add(fn), () => void this.fns.delete(fn));
  private set(list: readonly OpenAsk[]) {
    this.list = list;
    for (const fn of [...this.fns]) fn();
  }

  /** The box opened elsewhere draws in `file` too. Null: the file's own box, or another's draft, is in it. */
  visit(file: string, on: { moved(): void; gone(): void }, own?: InlineEditRequest): AskVisit | null {
    if (this.guests.has(file) || this.list.some((a) => a.file === file && a.request !== own)) return null;
    const g: Guest = { ...on, surface: this.makers.get(file)?.() };
    this.guests.set(file, g);
    return {
      surface: () => g.surface,
      off: () => {
        if (this.guests.get(file) !== g) return;
        this.guests.delete(file);
        g.surface?.leave();
        g.surface = undefined;
      },
    };
  }
  /** Another box's draft is in this file: Ctrl+K here goes to that box. */
  visited(file: File): boolean {
    return this.guests.has(file);
  }

  /** Ctrl+K in `file`: a new box, in the place of the one it had. */
  open(file: File, request: InlineEditRequest, surface?: AskSurface): void {
    for (const a of this.list) if (a.file === file) a.surface?.leave();
    this.set([...this.list.filter((a) => a.file !== file), { id: ++seq, file, request, surface, ...(surface ? {} : { over: true, back: (typeof document === "undefined" ? null : document.activeElement) as HTMLElement | null }) }]);
  }

  /** An editor shows `file` now: its box, if it has one, is in it. Returns its off: it no longer shows the file. */
  sit(file: File, make: () => AskSurface): () => void {
    this.makers.set(file, make);
    const off = () => void (this.makers.get(file) === make && this.makers.delete(file));
    const g = this.guests.get(file);
    if (g) {
      g.surface?.leave();
      g.surface = make();
      g.moved();
      return off;
    }
    // (A box opened on the rendered note has no text here: it only sat over it.)
    const a = this.list.find((x) => x.file === file && !x.over);
    if (!a) return off;
    a.surface?.leave();
    this.set(this.list.map((x) => (x === a ? { ...a, surface: make() } : x)));
    return off;
  }

  /** The editor goes to another file, or away. */
  leave(surface: AskSurface | null): void {
    for (const g of surface ? this.guests.values() : [])
      if (g.surface === surface) {
        surface!.leave();
        g.surface = undefined;
        return g.moved();
      }
    const a = surface && this.list.find((x) => x.surface === surface);
    if (!a) return;
    a.surface!.leave();
    this.set(this.list.map((x) => (x === a ? { ...a, surface: undefined } : x)));
  }

  goTo(file: File): void {
    this.next = file;
  }

  close(id: number): void {
    const a = this.list.find((x) => x.id === id);
    if (!a) return;
    const away = typingElsewhere();
    a.surface?.leave();
    this.set(this.list.filter((x) => x !== a));
    const next = this.next;
    this.next = null;
    if (away) return;
    if (next && next !== a.file) {
      const s = this.makers.get(next)?.();
      if (!s) return void (document.activeElement as HTMLElement | null)?.blur();
      s.focus();
      return s.leave();
    }
    a.surface ? a.surface.focus() : a.back?.focus?.({ preventScroll: true });
  }

  /** He closed the file. */
  drop(file: File): void {
    this.guests.get(file)?.gone();
    if (this.list.some((a) => a.file === file)) this.set(this.list.filter((a) => a.file !== file));
  }
}

export const openAsks = new OpenAsks();
