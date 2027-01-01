// The right-click menu of what stands in the apps menu (an app, a bookmark): drawn inside it, so a press in this one does
// not close that one.
import { useEffect, useRef, useState, type ReactNode } from "react";

export const menuItem = "block w-full text-left px-3 py-1 hover:bg-accent/60 whitespace-nowrap";

/** `size`: changes when what is in it does (it is kept inside the window). */
export function MenuBox({ x, y, close, size, children }: { x: number; y: number; close: () => void; size?: unknown; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [at, setAt] = useState({ left: x, top: y });
  useEffect(() => {
    const r = ref.current!.getBoundingClientRect();
    setAt({ left: Math.min(x, innerWidth - r.width - 8), top: Math.min(y, innerHeight - r.height - 8) });
  }, [x, y, size]);
  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && close();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", close);
    return () => (window.removeEventListener("pointerdown", down, true), window.removeEventListener("keydown", key), window.removeEventListener("blur", close));
  }, [close]);
  return <div ref={ref} role="menu" className="fixed z-50 min-w-44 rounded-md border border-border bg-card py-1 text-[12.5px] text-foreground shadow-lg" style={at}>{children}</div>;
}
