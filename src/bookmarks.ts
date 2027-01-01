// Carl's bookmarks: web pages he saved, in the vault's `.apps/.bookmarks.json` (server/bookmarks.ts keeps them; box:apps
// has their actions). What the box and the window share: which address is one, and when two are the same page.

/** `title` is always something to show. `icon`: the site's own, a data: address, for an <img> only. */
export type Bookmark = { url: string; title: string; icon?: string; at: number };

/** The page an address is, whatever #part of it and with or without a last slash. Null: not one to save (http and https
 *  only, and never one with a name or password in it). */
export function bookmarkKey(url: unknown): string | null {
  let u: URL;
  try { u = new URL(String(url).trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.href.length > 4000) return null;
  return u.origin + u.pathname.replace(/\/$/, "") + u.search;
}
