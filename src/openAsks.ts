// The open Ctrl+K boxes of the editors, one per file (src/InlineEditPrompt.tsx draws them, the editors open them). A box
// belongs to its file, not to the editor or the tile drawn now (opening another file makes a new tile in its place): with
// its file off screen it waits out of sight, its ask still on its way, its edit not drawn and not written anywhere, and
// the editor that shows the file again takes it back. It goes when he closes it, or closes the file's tile.
import type { InlineEditRequest } from "./plugins/ask/view";
import type { AskSurface } from "./plugins/ask/surface";

type File = string | null | undefined;
/** `surface`: the editor showing its file now (none: it waits). */
export type OpenAsk = { id: number; file: File; request: InlineEditRequest; surface?: AskSurface };

let seq = 0;

/** The keyboard is somewhere he types outside the box (the chat, a page): a box that closes leaves it there. */
const typingElsewhere = (): boolean => {
  const el = typeof document === "undefined" ? null : document.activeElement;
  return !!el?.matches("input, textarea, [contenteditable=true], iframe") && !el.closest(".vc-ask");
};

export class OpenAsks {
  private list: readonly OpenAsk[] = [];
  private fns = new Set<() => void>();
  readonly all = () => this.list;
  readonly on = (fn: () => void) => (this.fns.add(fn), () => void this.fns.delete(fn));
  private set(list: readonly OpenAsk[]) {
    this.list = list;
    for (const fn of [...this.fns]) fn();
  }

  /** Ctrl+K in `file`: a new box, in the place of the one it had. */
  open(file: File, request: InlineEditRequest, surface: AskSurface): void {
    for (const a of this.list) if (a.file === file) a.surface?.leave();
    this.set([...this.list.filter((a) => a.file !== file), { id: ++seq, file, request, surface }]);
  }

  /** An editor shows `file` now: its box, if it has one, is in it. */
  sit(file: File, make: () => AskSurface): void {
    const a = this.list.find((x) => x.file === file);
    if (!a) return;
    a.surface?.leave();
    this.set(this.list.map((x) => (x === a ? { ...a, surface: make() } : x)));
  }

  /** The editor goes to another file, or away. */
  leave(surface: AskSurface | null): void {
    const a = surface && this.list.find((x) => x.surface === surface);
    if (!a) return;
    a.surface!.leave();
    this.set(this.list.map((x) => (x === a ? { ...a, surface: undefined } : x)));
  }

  close(id: number): void {
    const a = this.list.find((x) => x.id === id);
    if (!a) return;
    const away = typingElsewhere();
    a.surface?.leave();
    this.set(this.list.filter((x) => x !== a));
    if (!away) a.surface?.focus();
  }

  /** He closed the file. */
  drop(file: File): void {
    if (this.list.some((a) => a.file === file)) this.set(this.list.filter((a) => a.file !== file));
  }
}

export const openAsks = new OpenAsks();
