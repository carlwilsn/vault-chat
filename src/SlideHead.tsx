// A tile's top row that is out of the way: the page under it has the whole tile, and the row slides in over it when the
// pointer touches the tile's top edge, and goes when the pointer leaves it. It stays while its address is typed in, its
// menu is open or it is dragged. An app's tile (src/plugins/viewer/Pane.tsx) and a web page's (WebPane.tsx) have it.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { tileDrag } from "./tileDrag";
import { cn } from "./lib/utils";

const TOUCH_MS = 40, LEAVE_MS = 300;

/** `native`: a public web page is the shell's own view (WebView2 on Windows), which nothing of the app's draws over: there the
 *  row stands in the layout while it shows, with a strip of its own to touch. `busy`: a menu of the row's is open. */
export function SlideHead({ native = false, busy = false, children }: { native?: boolean; busy?: boolean; children: ReactNode }) {
  const [peek, setPeek] = useState(false);
  const zone = useRef<HTMLDivElement | null>(null);
  const timer = useRef(0), held = useRef(busy);
  held.current = busy;
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = (ms: number) => (clearTimeout(timer.current), (timer.current = window.setTimeout(() => setPeek(true), ms)));
  const hide = () => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(function look() {
      const z = zone.current, at = document.activeElement;
      if (held.current || tileDrag.current() || z?.matches(":hover") || (z?.contains(at) && at?.matches("input"))) timer.current = window.setTimeout(look, LEAVE_MS);
      else setPeek(false);
    }, LEAVE_MS);
  };
  const strip = <div className="h-1.5 w-full pointer-events-auto" data-el="tile-head-edge" />;
  return (
    <div
      ref={zone}
      data-el="tile-head-zone"
      data-peek={peek ? "true" : "false"}
      className={native ? "relative shrink-0" : "absolute inset-x-0 top-0 z-20 h-10 overflow-hidden pointer-events-none"}
      onPointerEnter={() => show(TOUCH_MS)}
      onPointerLeave={hide}
      onFocus={() => show(0)}
      onBlur={hide}
    >
      {native ? (peek ? children : strip) : (
        <>
          <div className="absolute inset-x-0 top-0">{strip}</div>
          <div className={cn("bg-background transition-transform duration-150 ease-out", peek ? "pointer-events-auto shadow-[0_4px_14px_-4px_rgb(0_0_0/0.3)]" : "-translate-y-full")}>{children}</div>
        </>
      )}
    </div>
  );
}
