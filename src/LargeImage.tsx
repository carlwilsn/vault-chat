import { useEffect, useRef } from "react";
import { create } from "zustand";
import { inlineChanged } from "./inlineFrames";

// A chat's image, large over the whole window (Carl 12-31): a click on it (src/plugins/chat-rows/rows.tsx ChatImage) or
// the agent's app/chat-rows inline {action: "larger"}. Esc or a click closes it, and the focus goes back where it was.

type Shown = {
  /** The image's id among the chat's inline things (src/inlineFrames.ts). */
  id: string;
  url: string;
  alt?: string;
  /** What had the focus before. */
  from: Element | null;
  /** Its row went while it was large (a reply that finished streaming is drawn anew): forgotten once it closes. */
  gone?: () => void;
};
const useLarge = create<{ at: Shown | null }>(() => ({ at: null }));

export const largeImageId = () => useLarge.getState().at?.id ?? null;
export function openLargeImage(image: Omit<Shown, "gone">): void {
  closeLargeImage();
  useLarge.setState({ at: image });
  inlineChanged();
}
export function closeLargeImage(): void {
  const at = useLarge.getState().at;
  if (!at) return;
  useLarge.setState({ at: null });
  at.gone?.();
  (at.from as HTMLElement | null)?.focus?.({ preventScroll: true });
  inlineChanged();
}
/** An image's row is gone: `forget` it now, or when it closes if it is the large one. */
export function largeImageGone(id: string, forget: () => void): void {
  const at = useLarge.getState().at;
  if (at?.id === id) at.gone = forget;
  else forget();
}

export function LargeImage() {
  const at = useLarge((s) => s.at);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus({ preventScroll: true }), [at]);
  useEffect(() => {
    // The press of Esc that closed it, still held: its repeats would reach the composer and stop the reply.
    let held = false;
    const key = (e: KeyboardEvent) => {
      held = e.key === "Escape" && (!!useLarge.getState().at || (held && e.repeat));
      if (!held) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeLargeImage();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  if (!at) return null;
  return (
    // (The second click of a double click that opened it does not close it.)
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={at.alt || "Image"} data-offer="app/chat-rows.inline" data-el="large-image" className="fixed inset-0 z-[90] bg-background cursor-zoom-out outline-none" onClick={(e) => void (e.detail > 1 || closeLargeImage())}>
      <img src={at.url} alt={at.alt} className="h-full w-full object-contain" />
    </div>
  );
}
