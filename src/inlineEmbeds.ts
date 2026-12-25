// One live copy of a page file in the chat feed (src/InlineHtmlFrame.tsx): when the same file is embedded in several
// messages, only the newest embed (last in the feed) is live; the older ones fold to a quiet static row. The registry
// is the mounted embeds' wrapper elements per file; "newest" is document order in the embed's own feed: the same chat can
// be in a tile and in the docked panel at once, and each shows its own. A feed not on screen (the closed panel keeps its
// chat mounted) gives way to one that is: it took the page from the tile Carl was looking at (12-25).
const embeds = new Map<string, Set<HTMLElement>>();
const listeners = new Set<() => void>();
const norm = (p: string) => p.replace(/\\/g, "/");

const notify = () => listeners.forEach((f) => f());

const feedOf = (el: HTMLElement) => el.closest<HTMLElement>('[data-el="chat-scroll"]');
// Each feed with an embed: whether it has a width now, and how many embeds it holds.
const feeds = new Map<HTMLElement, { shown: boolean; n: number }>();
const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((all) => {
  let turned = false;
  for (const { target } of all) {
    const f = feeds.get(target as HTMLElement), shown = (target as HTMLElement).clientWidth > 0;
    if (f && f.shown !== shown) (f.shown = shown), (turned = true);
  }
  if (turned) notify();
});

export function subscribeEmbeds(f: () => void): () => void {
  listeners.add(f);
  return () => void listeners.delete(f);
}

/** Add `el` as an embed of `file`; the returned function removes it. */
export function registerEmbed(file: string, el: HTMLElement): () => void {
  const k = norm(file);
  let set = embeds.get(k);
  if (!set) embeds.set(k, (set = new Set()));
  set.add(el);
  const feed = feedOf(el);
  if (feed) {
    const f = feeds.get(feed);
    if (f) f.n++;
    else feeds.set(feed, { shown: feed.clientWidth > 0, n: 1 }), sizes?.observe(feed);
  }
  notify();
  return () => {
    const f = feed && feeds.get(feed);
    if (f && !--f.n) feeds.delete(feed), sizes?.unobserve(feed);
    set!.delete(el);
    if (!set!.size) embeds.delete(k);
    notify();
  };
}

/** The embed of `file` last in the feed `of` is in (null when none is mounted there). */
export function newestEmbed(file: string, of: HTMLElement): HTMLElement | null {
  const feed = feedOf(of);
  let best: HTMLElement | null = null;
  for (const el of embeds.get(norm(file)) ?? []) {
    if (!el.isConnected || feedOf(el) !== feed) continue;
    if (!best || best.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) best = el;
  }
  return best;
}

/** Whether `el` is the live embed of `file`: the newest in its feed (or the only one, also when not registered yet), and no feed on screen has it while this one is hidden. */
export function isNewestEmbed(file: string, el: HTMLElement | null): boolean {
  if (!el) return true;
  const n = newestEmbed(file, el);
  if (n && n !== el) return false;
  const shown = (e: HTMLElement) => {
    const feed = feedOf(e);
    return !feed || feeds.get(feed)?.shown !== false;
  };
  return shown(el) || ![...(embeds.get(norm(file)) ?? [])].some((e) => e.isConnected && shown(e));
}
