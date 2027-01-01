// The words of a file, to be said aloud (server/speakAloud.ts sayFile): its sentences in order, a PDF's with their page.
// Controls, page numbers and the line repeated on every page are left out; a table, a figure or code is only named (shown).
import { existsSync, readFileSync } from "node:fs";
import { norm, likeness } from "../src/scrollTarget";
import { pdfToText } from "./engine/lookup";
import type { ViewTarget } from "../src/viewTarget";
import { toSpeech } from "./speakable";
import { speakMath } from "./speakMath";

export type Sentence = { text: string; page?: number; /** the pages it stands on */ on?: number[]; cell?: number; /** where it is marked, when that is not at its words */ at?: ViewTarget; /** something to be seen stands here: the agent tells it */ thing?: Thing; /** as it is said, when that is not its text */ say?: string; /** a hidden page of it begins here, seen once it is turned to */ turn?: boolean };

/** What stands in the text to be seen, not read: what it is, and what is written in it or known of it; a picture's file. */
export type Thing = { what: string; text: string; src?: string };
/** Said where something stands that is seen, not read. */
const shown = (what: string): string => `There is ${what} here.`;
export const isShown = (s: string): boolean => /^There is (a table|a figure|a figure or a table|a piece of code) here\.$/.test(s);

/** Its place in the text while that is taken apart. */
const MARK = /\u0003(\d+)\u0003/;
/** A link's words in the text while that is taken apart: where it leads ("#": on this page), "^" before that when it is raised. */
const LINK = /\u0004([^\u0006]*)\u0006([^\u0005]*)\u0005/g;
export const linked = (words: string, to: string, raised: boolean): string => `\u0004${raised ? "^" : ""}${to.replace(/\s/g, "%20")}\u0006${words}\u0005`;
/**
 * Of a page's paragraphs: a link that only points (a footnote's number, a copy's "a", "edit") is no word of the sentence. It has no
 * letter or digit; or it stands apart (in brackets by itself, or raised) and its words do not say where it leads: the same words lead
 * elsewhere too, or it is a number ("equation (3)" is read) or a raised word to a place on this page. It is left between \u0004 and
 * \u0005: seen, not said.
 */
function pointers(paragraphs: string[]): string[] {
  const bare = (w: string) => w.replace(/[\s()[\]]/g, "");
  const to = new Map<string, Set<string>>();
  for (const p of paragraphs) for (const [, at, w] of p.matchAll(LINK)) to.set(bare(w!), (to.get(bare(w!)) ?? new Set()).add(at!.replace("^", "")));
  const only = (at: string, w: string, square: boolean) => !/[\p{L}\p{N}]/u.test(w) || (/\p{L}/u.test(w) ? at.startsWith("^#") : square || at[0] === "^") || to.get(bare(w))!.size > 1;
  const plain = (t: string) => t.replace(LINK, "$2");
  // A bracket of nothing but links, brackets of such in it too: numbers go with a pointer beside them ("(a, 2 (a))").
  const L = "\\u0004[^\\u0005]*\\u0005", sep = "[\\s,;]*";
  const inner = `[(\\[]${sep}${L}(?:${sep}${L})*${sep}[)\\]]`;
  const apart = new RegExp(`[(\\[]${sep}(?:${L}|${inner})(?:${sep}(?:${L}|${inner}))*${sep}[)\\]]|${L}`, "g");
  return paragraphs.map((p) => p.replace(apart, (run) => {
    const links = [...run.matchAll(LINK)];
    const alone = run.startsWith("\u0004");
    const words = links[0]![2]!.trim();
    const stands = !alone || links[0]![1]!.startsWith("^") || /^[(\[].*[)\]]$/.test(words) || !/[\p{L}\p{N}]/u.test(words);
    const square = (alone ? words : run).startsWith("[");
    const points = links.map(([, at, w]) => only(at!, w!, square));
    return stands && points.some(Boolean) && links.every(([, , w], i) => points[i] || !/\p{L}/u.test(w!)) ? `\u0004${plain(run)}\u0005` : plain(run);
  }));
}
/** A sentence with pointers in it: as it stands, and as it is said. */
function said(s: Sentence): Sentence[] {
  if (!s.text.includes("\u0004")) return [s];
  const text = s.text.replace(/[\u0004\u0005]/g, "");
  const say = s.text.replace(/\s*\u0004[^\u0005]*\u0005/g, "").trim();
  return /[\p{L}\p{N}]/u.test(say) ? [{ ...s, text, say: speakMath(say) }] : [];
}

/** A paragraph's sentences; a thing's, by itself. Of a picture no more is known than its words: that is said. */
function withThings(paragraph: string, things: Thing[]): Sentence[] {
  const m = MARK.exec(paragraph);
  if (!m) return sentencesOf(paragraph).map((text) => ({ text }));
  const t = things[Number(m[1])]!;
  const words = t.text.replace(/\s+/g, " ").trim();
  const it: Sentence = t.what === "a figure" && !t.src ? { text: words ? `There is a figure here: ${words.replace(/[.!?]*$/, ".")}` : shown(t.what) } : { text: shown(t.what), ...(words || t.src ? { thing: t } : {}) };
  return [...withThings(paragraph.slice(0, m.index), things), it, ...withThings(paragraph.slice(m.index + m[0].length), things)];
}

/** Between sentences: a stop, white space, a new one's first letter; not after a short form or an initial. */
const END = /[.!?]["'\u2019\u201d)\]]*(?:\s*\u0004[^\u0005]*\u0005)*\s+(?=[A-Z0-9"'\u2018\u201c($\\])/g;
const SHORT = /(?:^|[\s(])(?:[A-Z]|Dr|Mr|Mrs|Ms|Prof|St|vs|etc|e\.g|i\.e|cf|Fig|Eq|No|Ch|pp?)\.$/;
export function sentencesOf(paragraph: string): string[] {
  const t = paragraph.replace(/\s+/g, " ").trim();
  const out: string[] = [];
  let from = 0;
  for (const m of t.matchAll(END)) {
    if (SHORT.test(t.slice(from, m.index + 1))) continue;
    out.push(t.slice(from, m.index + m[0].length).trim());
    from = m.index + m[0].length;
  }
  return [...out, t.slice(from)].filter((s) => /[\p{L}\p{N}]/u.test(s));
}

/** Of pages of a PDF that follow each other, the first of them number `first`: their lines. */
export function ofPdf(pages: string[][], first = 1): Sentence[] {
  pages = pages.map((p) => p.map((l) => l.trim()).filter(Boolean));
  const same = new Map<string, number>();
  const key = (l: string) => l.replace(/\d+/g, "").trim();
  for (const p of pages) for (const k of new Set([p[0], p.at(-1)].filter(Boolean).map((l) => key(l!)))) same.set(k, (same.get(k) ?? 0) + 1);
  // The line at the top or foot of the pages: with the page's number in it, or on (nearly) all of them. A slide's title that comes
  // again on the next ones is no such line.
  const filled = pages.filter((p) => p.length).length;
  const frame = (l: string) => !key(l) || (same.get(key(l))! > 2 && (/\d/.test(l) || same.get(key(l))! >= filled * 0.9));
  // One run of text over all pages, each paragraph's words with their page.
  const full = pages.flat().map((l) => l.length).sort((a, b) => b - a)[Math.floor(pages.flat().length / 4)] ?? 0;
  const out: Sentence[] = [];
  let cur = "";
  let starts: { at: number; page: number }[] = [];
  const done = () => {
    let at = 0;
    for (const s of sentencesOf(cur)) {
      at = cur.indexOf(s, at);
      const end = at + s.length;
      const on = starts.filter((x, i) => x.at < end && (starts[i + 1]?.at ?? Infinity) > at).map((x) => x.page);
      out.push({ text: s, page: on[0]!, on });
      at = end;
    }
    cur = "";
    starts = [];
  };
  const bodies = pages.map((lines) => lines.filter((l, i) => !((i === 0 || i === lines.length - 1) && frame(l))));
  for (const body of bodies) {
    // Short pieces in a row, no sentence among them: the labels of a figure, the cells of a table.
    const label = (l?: string) => !!l && l.length < full * 0.5 && !/[.!?:;,]["'\u2019\u201d)]*$/.test(l) && l !== shown("a figure or a table");
    for (let i = 0; i < body.length; i++) {
      let k = i;
      while (label(body[k])) k++;
      if (k - i >= 4) body.splice(i, k - i, shown("a figure or a table"));
    }
  }
  bodies.forEach((body, n) => {
    const after = bodies.slice(n + 1).find((b) => b.length)?.[0];
    body.forEach((l, i) => {
      const cut = /\p{Ll}-$/u.test(cur) && /^\p{Ll}/u.test(l);
      cur = cut ? cur.slice(0, -1) : cur && `${cur} `;
      if (!starts.length || starts.at(-1)!.page !== n + first) starts.push({ at: cur.length, page: n + first });
      cur += l.replace(/\s+/g, " ");
      const next = body[i + 1] ?? after ?? "";
      // A line that stops short, and a new beginning after it: a heading, or a paragraph's last line.
      // Or a list's next point; what is only named; the next page, unless a sentence plainly runs on to it.
      if ((i === body.length - 1 && !/^\p{Ll}/u.test(next)) || (l.length < full * 0.75 && /^[^\p{Ll}]/u.test(next)) || /^[\u2022\u25aa\u2023\u25e6\u25cf\u25a0\u2013\u2014-]\s/.test(next) || isShown(next) || isShown(l)) done();
    });
  });
  if (cur) done();
  return out;
}

const SKIP = "title,script,style,noscript,template,nav,button,select,textarea,input,[hidden],[role=navigation],[role=menu],[role=dialog],[role=toolbar],a[rel~=next],a[rel~=prev]";
const BLOCK = "p,li,h1,h2,h3,h4,h5,h6,blockquote,dt,dd,figcaption,div,section,article,main,header,footer,summary,br";
/** Hidden until it is turned to: a page of a book, beside others like it. */
const turned = (e: Element): boolean => e.matches("section[hidden],article[hidden],div[hidden]") && [...(e.parentElement?.children ?? [])].some((x) => x !== e && x.tagName === e.tagName && x.className === e.className);
async function ofHtml(html: string): Promise<Sentence[]> {
  const things: Thing[] = [];
  const { parseHTML } = await import("linkedom");
  const { document } = parseHTML(/<body[\s>]/i.test(html) ? html : `<html><body>${html}</body></html>`);
  const drawn = [...document.querySelectorAll("script")].some((s) => !!s.textContent?.trim() || s.getAttribute("src"));
  for (const k of document.querySelectorAll(".katex")) k.replaceWith(`$${k.querySelector("annotation")?.textContent?.trim() ?? ""}$`);
  for (const e of document.querySelectorAll(SKIP)) turned(e) ? e.prepend("\u0001\u0002") : e.remove();
  for (const [sel, what] of [["table", "a table"], ["pre", "a piece of code"], ["img,svg,canvas,video,iframe,object", "a figure"]] as const)
    for (const e of document.querySelectorAll(sel)) {
      const src = e.getAttribute("src") ?? "";
      const text = what === "a table" ? [...e.querySelectorAll("tr")].map((r) => [...r.children].map((c) => c.textContent!.replace(/\s+/g, " ").trim()).join(" | ")).join("\n") : what === "a figure" ? (e.getAttribute("alt") ?? e.getAttribute("aria-label") ?? [...e.querySelectorAll("title,text")].map((x) => x.textContent).join(", ")) : e.textContent!;
      e.replaceWith(`\u0001\u0003${things.push({ what, text, ...(e.tagName === "IMG" && !/^https?:/i.test(src) && src ? { src } : {}) }) - 1}\u0003\u0001`);
    }
  for (const a of document.querySelectorAll("a[href]")) if (!a.querySelector(BLOCK) && !a.textContent!.includes("\u0001")) a.textContent = linked(a.textContent!, a.getAttribute("href")!, !!a.closest("sup"));
  for (const e of document.querySelectorAll(BLOCK)) (e.before("\u0001"), e.after("\u0001"));
  let turn = false;
  const lines: Sentence[] = [];
  for (const p of pointers((document.body?.textContent ?? "").split("\u0001"))) {
    turn ||= p.includes("\u0002");
    for (const l of withThings(p.replace("\u0002", ""), things).flatMap(said)) (lines.push({ ...l, ...(turn ? { turn } : {}) }), (turn = false));
  }
  if (!lines.length) throw new Error(drawn ? "its text is drawn by its own script, so the file has none to say: read the page (box:workspace webPage {do: \"read\"}) and say it yourself" : "there is no text in it");
  return lines;
}

/** Of a web page's paragraphs (server/show.ts pageParts). */
export function pageSentences(parts: (string | Thing)[]): Sentence[] {
  const things = parts.filter((p): p is Thing => typeof p !== "string");
  let n = 0;
  const out = pointers(parts.map((p) => (typeof p === "string" ? p : `\u0003${n++}\u0003`))).flatMap((p) => withThings(p, things)).flatMap(said);
  if (!out.length) throw new Error("there is no text on it to say");
  return out;
}

/** Of a note, as it is said. */
export function noteSentences(text: string): Sentence[] {
  const things: Thing[] = [];
  const put = (t: Thing) => `\n\n\u0003${things.push(t) - 1}\u0003\n\n`;
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .replace(/^\s*(```|~~~)[^\n]*\n([\s\S]*?)^\s*\1.*$/gm, (_, _f, code: string) => put({ what: "a piece of code", text: code }))
    .replace(/^\s*\|.*(\n\s*\|.*)+/gm, (t) => put({ what: "a table", text: t.trim() }))
    .replace(/!\[([^\]]*)\]\(<?([^)>]*)>?\)/g, (_, alt: string, src: string) => put({ what: "a figure", text: alt, ...(/^https?:/i.test(src) ? {} : { src }) }))
    .replace(/!\[\[([^\]|]*)[^\]]*\]\]/g, (_, src: string) => put({ what: "a figure", text: "", src }))
    .replace(/\$\$([\s\S]*?)\$\$/g, (_, m: string) => `$${m.replace(/\s+/g, " ").trim()}$`)
    .split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+\.|#+)\s)|(?<=^#+ .*)\n/m).flatMap((p) => withThings(p, things)).map((s) => ({ ...s, say: toSpeech(s.text) })).filter((x) => x.say);
}

/** Every sentence of the file at `path`. */
export async function sourceText(path: string): Promise<Sentence[]> {
  if (!existsSync(path)) throw new Error("there is no such file");
  let out: Sentence[];
  if (/\.pdf$/i.test(path)) out = ofPdf((await pdfToText(path)).split(/^\[page \d+\]$/m).slice(1).map((p) => p.split("\n")));
  else {
    const text = readFileSync(path, "utf8");
    if (text.includes("\0")) throw new Error("it is not a text, a page or a PDF");
    if (/\.html?$/i.test(path)) out = await ofHtml(text);
    else if (/\.(md|markdown)$/i.test(path)) out = noteSentences(text);
    else out = text.split(/\n\s*\n/).flatMap(sentencesOf).map((t) => ({ text: t }));
  }
  if (!out.length) throw new Error("there is no text in it");
  return out;
}

/** The sentence a place names: its page (a PDF), or its words: exactly, within, else the likest. `last`: the last one there. */
export function placeIn(all: Sentence[], place: unknown, last = false): number {
  const at = (ok: (s: Sentence) => boolean) => (last ? all.map(ok).lastIndexOf(true) : all.findIndex(ok));
  if (typeof place === "number" || /^\s*\d+\s*$/.test(String(place))) {
    const i = at((s) => s.page === Number(place));
    if (i >= 0) return i;
    throw new Error(all[0]?.page ? `page ${place} has no text; it has pages ${all[0].page} to ${all.at(-1)!.page}` : "only a PDF has pages: give the words instead");
  }
  const q = norm(String(place));
  const t = all.map((s) => norm(s.text));
  const same = t.indexOf(q);
  if (same >= 0) return same;
  // Within one, or over the end of one.
  const run = t.join(" ");
  const pos = q ? (last ? run.lastIndexOf(q) + q.length - 1 : run.indexOf(q)) : -1;
  if (q && run.includes(q)) for (let i = 0, end = 0; i < t.length; i++) if (pos < (end += t[i]!.length + 1)) return i;
  const part = at((s) => norm(s.text).length > 12 && q.includes(norm(s.text)));
  if (part >= 0) return part;
  const best = t.map((l, i) => ({ i, s: likeness(l, q) })).sort((a, b) => b.s - a.s)[0];
  if (best && best.s > 0.5) return best.i;
  throw new Error(`no sentence in it reads "${String(place).slice(0, 120)}"`);
}
