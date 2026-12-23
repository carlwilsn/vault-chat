import { useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import { pressToDrag, tileDrag } from "./tileDrag";
import { webPageAct } from "./webPane";

// A web link clicked in the app (src/linkNav.ts tryOpenLink) asks where it goes (Carl 12-09): "Open in browser" (the
// agent's webPage {do: browser, url}), or "Open in vault-chat", which is dragged into a tile as "+ New chat" is
// (src/tileDrag.ts pressToDrag; the drop: src/TileArea.tsx, the agent's openInPane {url, spot}). Esc or a click away
// closes it.

type Choice = { url: string; x: number; y: number } | null;
const useChoice = create<{ at: Choice }>(() => ({ at: null }));
let mounted = 0;

/** Ask where `url` goes, at (x, y) (below the link). False when no popover is mounted (a chat popout: no tiles). */
export function askLinkChoice(url: string, x: number, y: number): boolean {
  if (!mounted) return false;
  useChoice.setState({ at: { url, x, y } });
  return true;
}
export const closeLinkChoice = () => useChoice.setState({ at: null });
export const linkChoiceNow = () => useChoice.getState().at;

const item = "block w-full text-left px-3 py-1.5 text-[12px] text-foreground hover:bg-accent/60";

export function LinkChoice() {
  const at = useChoice((s) => s.at);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    mounted++;
    return () => void mounted--;
  }, []);
  // Attached as the popover is drawn (a layout effect, in the same commit): an Esc or a click right after it shows is
  // never missed.
  useLayoutEffect(() => {
    if (!at) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && (e.preventDefault(), closeLinkChoice());
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && closeLinkChoice();
    // Its drag has begun: the popover goes, the pill carries the link.
    const off = tileDrag.subscribe(() => tileDrag.current()?.what.kind === "web" && closeLinkChoice());
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", away, true);
    return () => {
      off();
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerdown", away, true);
    };
  }, [at]);
  if (!at) return null;
  const left = Math.max(4, Math.min(at.x, (typeof innerWidth === "number" ? innerWidth : 1e4) - 170));
  // (a link at the foot of the window: the whole popover stays in sight)
  const top = Math.max(4, Math.min(at.y + 4, (typeof innerHeight === "number" ? innerHeight : 1e4) - 78));
  return (
    <div ref={ref} data-el="link-choice" className="fixed z-[1001] w-40 rounded-lg border border-border bg-card shadow-lg py-1" style={{ left, top }}>
      <button
        data-offer="box:workspace.webPage"
        data-el="link-browser"
        className={item}
        onClick={() => {
          closeLinkChoice();
          void webPageAct("browser", undefined, at.url).then((r) => r.ok || console.error("[link] browser:", r.error));
        }}
      >
        Open in browser
      </button>
      <div className="my-1 h-px bg-border" />
      <button
        data-offer="box:workspace.openInPane"
        data-el="link-vault-chat"
        className={`${item} cursor-grab`}
        onPointerDown={(e) => pressToDrag(e, { kind: "web", url: at.url, title: at.url.replace(/^https?:\/\/(www\.)?/i, "") }, e.currentTarget)}
      >
        Open in vault-chat
      </button>
    </div>
  );
}
