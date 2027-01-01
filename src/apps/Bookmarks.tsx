// Carl's bookmarks on screen: the list (under the apps in their menu; it stands by itself, so it can open from anywhere)
// and the button in a web page tile's row that saves the page or takes it away.
import { useState, useSyncExternalStore } from "react";
import { Bookmark as Mark } from "lucide-react";
import { bookmarkKey, type Bookmark } from "../bookmarks";
import { cn } from "../lib/utils";
import { useStore } from "../store";
import { boxDevUrl } from "../webPane";
import { bookmarksNow, subscribeBookmarks } from "./client";
import { MenuBox, menuItem } from "./MenuBox";
import { pressToDrag } from "../tileDrag";
import { bookmarkTab, openBookmark, setBookmark } from "./open";

export const useBookmarks = () => useSyncExternalStore(subscribeBookmarks, bookmarksNow, bookmarksNow);
const words = (e: unknown) => String((e as Error)?.message ?? e).replace(/^./, (c) => c.toUpperCase()) + ".";

function Icon({ src }: { src?: string }) {
  const [bad, setBad] = useState<string | null>(null);
  return src && src !== bad ? <img src={src} alt="" draggable={false} onError={() => setBad(src)} className="site-icon h-4 w-4 shrink-0 object-contain" /> : <Mark className="h-4 w-4 shrink-0 opacity-70" strokeWidth={1.75} />;
}

/** One row each, clicked or dragged to a spot in the viewer as an app is; nothing at all without any. `opened`: one was opened (what holds the list closes). `say`: why not. */
export function BookmarkList({ opened, say, className }: { opened?: () => void; say: (t: string) => void; className?: string }) {
  const list = useBookmarks();
  const [menu, setMenu] = useState<{ b: Bookmark; x: number; y: number } | null>(null);
  if (!list.length) return null;
  const open = (b: Bookmark) => (openBookmark(b.url) ? opened?.() : say("No room: four tiles are open. Close one first."));
  return (
    <div data-el="bookmarks" className={cn("flex w-[226px] flex-col text-[12.5px] text-foreground", className)}>
      <div className="min-h-0 max-h-[320px] overflow-y-auto overscroll-contain">
        {list.map((b) => (
          <button type="button" key={b.url} data-offer="box:apps.openBookmark" data-bookmark={b.url} title={b.title} onClick={() => open(b)}
            // (open already: by the address its tile has, so that tile moves)
            onPointerDown={(e) => pressToDrag(e, { kind: "web", url: bookmarkTab(b.url)?.url ?? b.url, title: b.title, ...(b.icon ? { icon: b.icon } : {}) }, e.currentTarget)}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setMenu({ b, x: e.clientX, y: e.clientY }); }}
            className="flex w-full select-none items-center gap-[9px] rounded-md px-2 py-1.5 text-left hover:bg-accent/60">
            <Icon src={b.icon} />
            <span className="truncate">{b.title}</span>
          </button>
        ))}
      </div>
      {menu && (
        <MenuBox x={menu.x} y={menu.y} close={() => setMenu(null)}>
          <button type="button" data-offer="box:apps.openBookmark" className={menuItem} onClick={() => (setMenu(null), open(menu.b))}>Open</button>
          <button type="button" data-offer="box:apps.removeBookmark" className={menuItem} onClick={() => (setMenu(null), void setBookmark(menu.b.url, false).catch((e) => say(words(e))))}>Remove</button>
        </MenuBox>
      )}
    </div>
  );
}

/** Filled: this page is saved. Nothing on a page that is not one to save (a dev server's). */
export function BookmarkButton({ url, className }: { url: string; className?: string }) {
  const key = bookmarkKey(url), saved = useBookmarks().some((b) => bookmarkKey(b.url) === key);
  const [wrong, setWrong] = useState("");
  if (!key || boxDevUrl(url)) return null;
  const label = saved ? "Remove bookmark" : "Bookmark this page";
  const press = () => void setBookmark(url, !saved, useStore.getState().webTitles[url]).then(() => setWrong(""), (e) => setWrong(words(e)));
  return (
    <button type="button" data-offer="box:apps.addBookmark" data-el="web-pane-bookmark" aria-pressed={saved} aria-label={label} title={wrong || label} onClick={press} className={cn(className, saved && "text-foreground", wrong && "text-destructive")}>
      <Mark className="h-3.5 w-3.5" fill={saved ? "currentColor" : "none"} />
    </button>
  );
}
