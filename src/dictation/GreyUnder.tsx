// A text box shows its text in one colour: while words are being dictated into it, its text is drawn again over it, the
// heard words grey, and its own is transparent (its cursor and selection stay). The composer draws its own, with its chips.
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

const SAME = ["font", "letterSpacing", "lineHeight", "textAlign", "paddingTop", "paddingLeft", "paddingBottom", "paddingRight"] as const;

/** Beside the box, in the same parent. */
export function GreyUnder({ box, text, grey }: { box: RefObject<HTMLTextAreaElement | null>; text: string; grey: { from: number; to: number } | null }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const on = !!grey;
  useLayoutEffect(() => {
    const el = box.current;
    const d = ref.current;
    if (!el || !d) return;
    const s = getComputedStyle(el);
    for (const k of SAME) d.style[k] = s[k];
    Object.assign(d.style, { left: `${el.offsetLeft + el.clientLeft}px`, top: `${el.offsetTop + el.clientTop}px`, width: `${el.clientWidth}px`, height: `${el.clientHeight}px` });
    d.scrollTop = el.scrollTop;
  });
  useEffect(() => {
    const el = box.current;
    if (!el || !on) return;
    const sync = () => ref.current && (ref.current.scrollTop = el.scrollTop);
    el.addEventListener("scroll", sync);
    return () => el.removeEventListener("scroll", sync);
  }, [on]);
  useLayoutEffect(() => {
    box.current?.classList.toggle("dictated-into", on);
  });
  if (!grey) return null;
  return (
    <div ref={ref} aria-hidden className="dictated-under">
      {text.slice(0, grey.from)}
      <span className="dictated-grey">{text.slice(grey.from, grey.to)}</span>
      {text.slice(grey.to)}
      {"\u200b"}
    </div>
  );
}
