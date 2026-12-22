// Whether the transcript follows the newest message (./Transcript.tsx), as plain functions the tests run too,
// and where a reader is, to put him back after a move or a load (src/ChatPane.tsx, src/coreSwap.ts).

/** The scroller's place: how far down it is, and the furthest it can go. */
export type Place = { top: number; max: number };

/** At the bottom, give or take this many pixels. */
export const NEAR_BOTTOM = 40;

/** Follow the newest after the scroller went from `was` to `now`? The reader moving up lets go at once, however little
 *  (a stream's next words must not take his first wheel tick back). Only moving down to the end takes hold again:
 *  content that shrank under him (the live thinking folding into its row) can leave him at the end without his asking. */
export function follows(pinned: boolean, was: Place, now: Place): boolean {
  const left = now.max - now.top;
  if (now.top > was.top + 0.5) return pinned || left < NEAR_BOTTOM;
  if (now.top > was.top - 0.5 || left < 1) return pinned;
  return pinned && now.max < was.max - 1 && left < NEAR_BOTTOM;
}

/** Where a chat view is: `atBottom` (following), or `row` (its message index) `dy` pixels under the view's top; `top` is
 *  the plain offset, for a view whose rows can't be found. The offset alone lands elsewhere (often at the very end) when
 *  the rows drawn or their width changed meanwhile. */
export type ChatPlace = { top: number; atBottom: boolean; row?: { index: number; dy: number } };

export function chatPlaceOf(el: HTMLElement): ChatPlace {
  // The transcript says whether it follows (data-follow, ./Transcript.tsx pin); before it has, the offset does.
  const follow = el.getAttribute("data-follow");
  const at: ChatPlace = { top: el.scrollTop, atBottom: follow ? follow === "1" : el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM };
  if (typeof el.getBoundingClientRect !== "function") return at;
  const y = el.getBoundingClientRect().top;
  for (const r of el.querySelectorAll<HTMLElement>("[data-row]")) {
    const b = r.getBoundingClientRect();
    if (b.height > 0 && b.bottom > y) return { ...at, row: { index: Number(r.getAttribute("data-row")), dy: Math.round(b.top - y) } };
  }
  return at;
}

/** Put the view's row back where it was; false: that row is not drawn. */
export function scrollToPlace(el: HTMLElement, at: ChatPlace): boolean {
  const row = at.row && el.querySelector<HTMLElement>(`[data-row="${at.row.index}"]`);
  if (!row) return false;
  el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - at.row!.dy;
  return true;
}
