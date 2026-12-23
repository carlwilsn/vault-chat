// What `![label](…)` shows in a note besides an image: a YouTube video, a PDF, a video or sound file, a table file,
// a live HTML page, another note, any text file. The same element in the editor and in the view, used the same way in
// both: scrolling a PDF or pressing Play never needs a mode. Each loads when it comes near the screen.
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { onFileChanged } from "../changedFiles";
import { localPathFromUrl, safeUrl } from "../mdPipeline";
import { useStore } from "../store";
import { placeOf, pythonBlocks, vcText } from "./blocks";
import type { Drawn } from "./guests";
import { applyPlace } from "./place";
import { appsKnown, openerOf } from "../apps/client";
import { vcResolve } from "./paths";
import { mountResult, tableNode } from "./resultView";
import { holdSession } from "./session";

export type EmbedKind = "youtube" | "pdf" | "video" | "audio" | "table" | "page" | "note" | "image" | "web" | "text" | "app";
const EXT: Record<string, EmbedKind> = {
  pdf: "pdf", mp4: "video", webm: "video", mov: "video", m4v: "video", mp3: "audio", wav: "audio", m4a: "audio", ogg: "audio", flac: "audio",
  csv: "table", tsv: "table", html: "page", htm: "page", md: "note", markdown: "note", vc: "note",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image", bmp: "image", ico: "image",
};
const MIME: Record<string, string> = { svg: "image/svg+xml", jpg: "image/jpeg", ico: "image/x-icon" };

/** A YouTube video's id and start, from the addresses people paste; null for anything else. */
export function youtube(src: string): { id: string; start: number } | null {
  if (!/youtu/i.test(src)) return null; // (asked for every image on every key)
  let u: URL;
  try {
    u = new URL(src);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  const id = host === "youtu.be" ? u.pathname.slice(1) : /^youtube(-nocookie)?\.com$/.test(host) ? u.searchParams.get("v") ?? /^\/(?:embed|shorts|live)\/([^/]+)/.exec(u.pathname)?.[1] : null;
  if (u.protocol !== "https:" || !id || !/^[\w-]{11}$/.test(id)) return null;
  const t = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(u.searchParams.get("t") ?? u.searchParams.get("start") ?? "");
  return { id, start: t ? Number(t[1] ?? 0) * 3600 + Number(t[2] ?? 0) * 60 + Number(t[3] ?? 0) : 0 };
}
export function embedKind(src: string): EmbedKind {
  if (youtube(src)) return "youtube";
  if (/^(data|blob):/i.test(src)) return "image";
  if (/^app:/i.test(src)) return "app";
  const path = src.replace(/[?#].*$/, "");
  if (!/^https?:/i.test(src) && openerOf(path)) return "app";
  const kind = EXT[/\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ""];
  if (/^https?:/i.test(src)) return kind === "image" ? "image" : "web";
  return kind ?? "text";
}
/** `"height=640"` or `"640"` in the title. */
const wanted = (title: string | undefined, d: number) => Math.min(1600, Math.max(80, Number(/(?:^|height=)(\d{2,4})(?:px)?\b(?!%)/.exec(title ?? "")?.[1]) || d));
export const embedHeight = (kind: EmbedKind, title?: string): number => (kind === "image" ? 260 : kind === "audio" ? 56 : kind === "youtube" ? 409 : wanted(title, kind === "pdf" ? 560 : kind === "table" ? 300 : 360));

const node = (tag: string, cls: string, text?: string) => {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/** Alive: it would start again if its element left the page (guests.ts). */
export const isAlive = (kind: EmbedKind): boolean => kind === "app" || kind === "page" || kind === "youtube" || kind === "video" || kind === "audio" || kind === "pdf";
/** The embed as a guest: placed by its seat, not by itself. */
export const embedGuest = (o: { src: string; alt: string; title?: string; file: string }) => (el: HTMLElement): Drawn => {
  const host = el.appendChild(document.createElement("span")), own = { ...o };
  const end = mountEmbed(host, own, undefined, false);
  return { end, show: (alt, title) => (alt !== own.alt || title !== own.title) && ((own.alt = alt), (own.title = title), again.get(host)?.()) };
};
export const guestKey = (o: { src: string; file: string }): string => `${o.file}|${o.src}`;
const again = new WeakMap<HTMLElement, () => void>();

/** Draw the embed into `host`; returns its end. */
export function mountEmbed(host: HTMLElement, o: { src: string; alt: string; title?: string; file: string }, resized: () => void = () => {}, placed = true): () => void {
  let kind = embedKind(o.src);
  const offs: (() => void)[] = [];
  let gone = false;
  host.classList.add("ln-embed", `ln-embed-${kind}`);
  host.dataset.src = o.src;
  if (placed) applyPlace(host, placeOf(o.title));
  if (kind !== "image") host.style.minHeight = `${embedHeight(kind, o.title)}px`;
  const vault = useStore.getState().vaultPath;
  const [clean, frag] = (() => {
    const i = o.src.indexOf("#");
    return i > 0 && !/^https?:/i.test(o.src) ? [o.src.slice(0, i), o.src.slice(i + 1)] : [o.src, ""];
  })();
  const path = vcResolve(o.file, localPathFromUrl(clean), vault);
  const missing = () => {
    host.style.minHeight = "";
    host.replaceChildren(node("span", "ln-note ln-missing", `Not found: ${o.src}`));
    resized();
  };
  const react = async (make: () => Promise<import("react").ReactNode>) => {
    const [{ createRoot }, el] = await Promise.all([import("react-dom/client"), make()]);
    if (gone) return;
    const root = createRoot(host);
    root.render(el);
    again.set(host, () => {
      if (host.style.minHeight) host.style.minHeight = `${embedHeight(kind, o.title)}px`;
      void make().then((next) => gone || root.render(next));
    });
    offs.push(() => queueMicrotask(() => root.unmount()));
  };
  const show = async (): Promise<void> => {
    if (kind === "text") (await appsKnown(), (kind = embedKind(o.src)));
    if (gone) return;
    if (kind === "app") {
      host.style.minHeight = "";
      return react(async () => (await import("../apps/AppFrame")).appEmbed(/^app:/i.test(o.src) ? { app: decodeURIComponent(o.src.slice(4)) } : { file: path }, o.title));
    }
    if (kind === "youtube") {
      const y = youtube(o.src)!;
      // YouTube's own player in a frame of its own origin: it cannot reach the app or the vault, and this address, built
      // here from the video's id, is the only outside page a note ever frames.
      const f = document.createElement("iframe");
      f.src = `https://www.youtube-nocookie.com/embed/${y.id}?rel=0${y.start ? `&start=${y.start}` : ""}`;
      f.title = o.alt || "YouTube video";
      f.allow = "fullscreen; encrypted-media; picture-in-picture";
      f.allowFullscreen = true;
      f.referrerPolicy = "strict-origin-when-cross-origin";
      f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-presentation allow-popups");
      host.replaceChildren(f);
    } else if (kind === "web") {
      const a = node("a", "ln-link", o.alt || o.src) as HTMLAnchorElement;
      a.href = safeUrl(o.src, "href") ?? "#";
      host.style.minHeight = "";
      host.replaceChildren(a);
    } else if (kind === "image") {
      const img = node("img", "") as HTMLImageElement;
      img.alt = o.alt;
      img.dataset.src = o.src;
      img.onload = resized;
      let url = "";
      const load = async () => {
        if (/^(https?|data|blob):/i.test(o.src)) {
          const ok = safeUrl(o.src, "src");
          if (!ok) return missing();
          img.src = ok;
          return host.replaceChildren(img);
        }
        try {
          const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "png";
          const bytes = await invoke<number[]>("read_binary_file", { path });
          if (gone) return;
          const next = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: MIME[ext] ?? `image/${ext}` }));
          if (url) URL.revokeObjectURL(url);
          img.src = url = next;
          host.replaceChildren(img);
        } catch {
          missing();
        }
      };
      offs.push(onFileChanged(path, () => void load()), () => url && URL.revokeObjectURL(url));
      await load();
    } else if (kind === "video") {
      await react(async () => {
        const [{ createElement }, { VideoPlayer }] = await Promise.all([import("react"), import("../VideoPlayer")]);
        return createElement(VideoPlayer, { src: convertFileSrc(path), title: o.alt, stateId: path });
      });
    } else if (kind === "audio") {
      const a = document.createElement("audio");
      a.controls = true;
      a.src = convertFileSrc(path);
      host.replaceChildren(a);
    } else if (kind === "pdf") {
      if (!(await exists(path))) return missing();
      await react(async () => {
        const [{ createElement }, { PdfView }] = await Promise.all([import("react"), import("../PdfView")]);
        return createElement("div", { className: "ln-pdf", style: { height: wanted(o.title, 560) } }, createElement(PdfView, { path, relPath: o.alt || path.split("/").pop() }));
      });
      const page = /(?:^|&)page=(\d+)/.exec(frag)?.[1];
      if (page) useStore.getState().requestScrollAnchor(path, `page=${page}`);
    } else if (kind === "page") {
      const { mountNotePage } = await import("../InlineHtmlFrame");
      if (gone) return;
      const size = () => (placeOf(o.title) ? /height=\d+/.exec(o.title!)?.[0] : o.title);
      const r = mountNotePage(host, path, o.alt, size());
      again.set(host, () => r.show(path, o.alt, size()));
      offs.push(() => queueMicrotask(() => r.unmount()));
    } else if (kind === "note") {
      const draw = async () => {
        try {
          const [{ markdownHtml }, text] = await Promise.all([import("../mdHtml"), invoke<string>("read_text_file", { path: vcText(path) })]);
          if (gone) return;
          const box = node("div", "ln-note-embed prose-md");
          box.style.maxHeight = `${wanted(o.title, 360)}px`;
          box.innerHTML = markdownHtml(text.replace(/^---\n[\s\S]*?\n---\n/, ""), "note"); // the viewer's own sanitised pipeline
          host.style.minHeight = "";
          host.replaceChildren(box);
          // What its code gave, as saved: the numbers and charts without the code. It runs there, not here.
          const blocks = pythonBlocks(text);
          if (blocks.length) {
            held?.release();
            for (const v of views.splice(0)) v.destroy();
            const h = (held = holdSession(vcText(path)));
            h.session.setCodes(blocks.map((b) => b.code));
            box.querySelectorAll("pre:has(> code.ln-run-code)").forEach((pre, i) => {
              const at = document.createElement("div");
              pre.replaceWith(at);
              views.push(mountResult(at, h.session, () => i, resized));
            });
          }
          resized();
        } catch {
          missing();
        }
      };
      let held: ReturnType<typeof holdSession> | null = null;
      const views: { destroy(): void }[] = [];
      offs.push(() => (held?.release(), views.forEach((v) => v.destroy())));
      offs.push(onFileChanged(vcText(path), () => void draw()));
      await draw();
    } else {
      const draw = async () => {
        try {
          const text = await invoke<string>("read_text_file", { path });
          if (gone) return;
          host.style.minHeight = "";
          if (kind === "table") {
            const t = tableNode(parseTable(text, /\.tsv$/i.test(path) ? "\t" : undefined));
            (t.firstChild as HTMLElement).style.maxHeight = `${wanted(o.title, 300)}px`;
            host.replaceChildren(t);
          } else {
            const pre = node("pre", "ln-text", text.length > 50_000 ? `${text.slice(0, 50_000)}\n…` : text);
            host.replaceChildren(node("div", "ln-note", path.split("/").pop()), pre);
          }
          resized();
        } catch {
          missing();
        }
      };
      offs.push(onFileChanged(path, () => void draw()));
      await draw();
    }
  };
  const start = () => void show().then(resized, (e) => (console.warn("[note] embed failed:", o.src, e), missing()));
  if (typeof IntersectionObserver === "undefined") start();
  else {
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && (io.disconnect(), start()), { rootMargin: "500px 0px" });
    io.observe(host);
    offs.push(() => io.disconnect());
  }
  return () => {
    gone = true;
    for (const f of offs) f();
  };
}
const exists = (path: string) => invoke<boolean>("path_exists", { path }).catch(() => true);

/** A small CSV reader (quotes, commas or tabs or semicolons), enough to look at a file: the first 200 rows. */
export function parseTable(text: string, sep?: string): Parameters<typeof tableNode>[0] {
  const s = text.replace(/^\uFEFF/, "");
  const first = s.slice(0, s.indexOf("\n") + 1 || s.length);
  const by = sep ?? ([",", "\t", ";"].map((c) => [c, first.split(c).length] as const).sort((a, b) => b[1] - a[1])[0]![0]);
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false, total = 0;
  for (let i = 0; i <= s.length; i++) {
    const c = s[i];
    if (q && c !== undefined) {
      if (c === '"' && s[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === by) (row.push(cell), (cell = ""));
    else if (c === "\n" || c === undefined) {
      row.push(cell.replace(/\r$/, ""));
      if (row.length > 1 || row[0] !== "") {
        total++;
        if (rows.length <= 200) rows.push(row);
      }
      row = [];
      cell = "";
    } else cell += c;
  }
  const columns = rows.shift() ?? [];
  const num = columns.map((_, i) => rows.length > 0 && rows.every((r) => !r[i] || !Number.isNaN(Number(r[i]))));
  return { type: "table", columns, index: null, rows: rows.slice(0, 200), num, shape: [Math.max(0, total - 1), columns.length] };
}
