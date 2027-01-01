// Carl's bookmarks on the box (src/bookmarks.ts says what one is): one list per vault, a file of the vault, so it syncs and
// is backed up with it. The window's menu and the agent change it by the same two calls (box:apps addBookmark,
// removeBookmark). A page's icon, and its title when none was given, are looked up once and kept with the box's state.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bookmarkKey, type Bookmark } from "../src/bookmarks";

export const BOOKMARKS = ".apps/.bookmarks.json";
export type PageLook = { title: string; icon: string | null };
type Row = { url: string; title?: string; at?: number };
const clean = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 300);

export class Bookmarks {
  private fns = new Set<() => void>();
  private asked = new Set<string>();
  /** `file`: where the list is. `cache`: the folder of what was looked up. `look`: reads a page for its title and icon
   *  (none: nothing is fetched). */
  constructor(private o: { file: () => string; cache: string; wrote: () => void; look?: (url: string) => Promise<PageLook> }) {}
  watch(fn: () => void): () => void { this.fns.add(fn); return () => void this.fns.delete(fn); }
  changed(): void { for (const f of [...this.fns]) f(); }

  /** As the file has them. One that can't be read is said, never written over. */
  private rows(): Row[] {
    const f = this.o.file();
    if (!existsSync(f)) return [];
    let v: unknown;
    try { v = JSON.parse(readFileSync(f, "utf8")); } catch { /* said below */ }
    if (!Array.isArray(v)) throw new Error(`the bookmarks could not be read (${BOOKMARKS} is not a list)`);
    return v as Row[];
  }
  private write(rows: Row[]): void {
    const f = this.o.file();
    mkdirSync(dirname(f), { recursive: true });
    // (one to a line: two machines' additions merge)
    writeFileSync(`${f}.tmp`, rows.length ? `[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]\n` : "[]\n");
    renameSync(`${f}.tmp`, f);
    this.o.wrote();
    this.changed();
  }
  private kept(key: string): string { return join(this.o.cache, `${createHash("sha1").update(key).digest("hex")}.json`); }
  private facts(url: string, key: string): Partial<PageLook> {
    try { return JSON.parse(readFileSync(this.kept(key), "utf8")) as PageLook; } catch { /* not looked up yet */ }
    if (this.o.look && !this.asked.has(key)) {
      this.asked.add(key);
      void this.o.look(url).then((p) => {
        if (!this.rows().some((r) => bookmarkKey(r?.url) === key)) return; // (removed meanwhile)
        mkdirSync(this.o.cache, { recursive: true });
        writeFileSync(this.kept(key), JSON.stringify(p));
        this.changed();
      }).catch(() => { /* no icon: the plain one; asked again after the box's next start */ });
    }
    return {};
  }

  list(): Bookmark[] {
    return this.rows().flatMap((r) => {
      const key = bookmarkKey(r?.url);
      if (!key) return [];
      const p = this.facts(r.url, key);
      return [{ url: r.url, title: clean(r.title) || clean(p.title) || key.replace(/^https?:\/\/(www\.)?/, ""), ...(p.icon ? { icon: p.icon } : {}), at: Number(r.at) || 0 }];
    });
  }
  /** Saved already: it stays where it is, with the title given now. */
  add(url: unknown, title?: unknown): Bookmark {
    const key = bookmarkKey(url), name = clean(title);
    if (!key) throw new Error("a bookmark is an http or https address, with no name or password in it");
    const rows = this.rows(), had = rows.find((r) => bookmarkKey(r?.url) === key);
    if (!had) rows.push({ url: new URL(String(url).trim()).href, ...(name ? { title: name } : {}), at: Date.now() });
    else if (name) had.title = name;
    if (!had || name) this.write(rows);
    return this.find(url);
  }
  remove(url: unknown): Bookmark {
    const was = this.find(url), key = bookmarkKey(url)!;
    this.write(this.rows().filter((r) => bookmarkKey(r?.url) !== key));
    rmSync(this.kept(key), { force: true });
    this.asked.delete(key);
    return was;
  }
  find(url: unknown): Bookmark {
    const key = bookmarkKey(url), b = key && this.list().find((x) => bookmarkKey(x.url) === key);
    if (!b) throw new Error("that page is not bookmarked");
    return b;
  }
}
