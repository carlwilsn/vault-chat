// Where a chart, an image or any embed stands: left or right with the words beside it, or in the middle, and how wide.
// The same classes in the editor and the view (livenote.css).
import type { Place } from "./blocks";

export function applyPlace(el: HTMLElement, place: Place | null): void {
  el.classList.remove("ln-left", "ln-right", "ln-center");
  el.style.width = "";
  if (!place) return;
  el.classList.add(`ln-${place.side}`);
  if (place.width || place.side !== "center") el.style.width = `${place.width ?? 50}%`;
}
export const beside = (p: Place | null | undefined): boolean => p?.side === "left" || p?.side === "right";
