// A file read aloud from one place to another, nothing on it passed over in silence (box:voice say, server/model/voice.ts).
// It is in parts: a PDF's pages, a notebook's cells, stretches of code; a page, a note or a text is one part. A part whose text
// is all there is to it is said as it stands. Any other (a picture, a formula, handwriting, code) is handed to the agent to look
// at, and it gives what is said for it; what it gives is held against the text that is known to be there, so what it left out
// comes back to it, or is told to him. The next parts are handed over while the ones before are still being said.
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { lettersIn } from "../src/voiceMark";
import type { ViewTarget } from "../src/viewTarget";
import { pdfPagesAnswer } from "./engine/extraTools";
import { pageLines } from "./engine/lookup";
import { soFar } from "./engine/partialJson";
import type { ActResult } from "./model/index";
import { beside } from "./pdfSure";
import { isShown, noteSentences, ofPdf, pageSentences, placeIn, sentencesOf, sourceText, type Sentence, type Thing } from "./sourceText";
import { answering, type Attached, leftAt, sayFile, voiceLeftFor, whenUnread, whenWritten } from "./speakAloud";

type Part = {
  /** Said as it stands; null: the agent looks at it. */
  said: Sentence[] | null;
  /** Sentences before its own first one: one that runs on to it. */
  lead?: number;
  /** Why it has to be looked at. */
  why?: string;
  /** What is known to be written there: its sentences, or its lines from `line` on. */
  has?: string[];
  line?: number;
  /** Where it is marked. */
  at?: ViewTarget;
  /** For the agent, beside the page itself. */
  text?: string;
  images?: { data: string; mimeType: string }[];
};
type Parts = { word: "page" | "cell" | "part"; count: number; get: (n: number, /** it is read from here on */ first?: boolean) => Promise<Part>; /** The part a place names, and where in it. */ at: (place: string | number, last: boolean) => Spot | Promise<Spot>; close?: () => void };
/** What the agent gives for a part. */
type Told = { part: number; lines: { text: string; area?: number[]; line?: number; endLine?: number }[]; left_out?: string };
/** A place: its part, the sentence in it, and the words it was named by (and the line they are on). */
type Spot = { n: number; i: number; words?: { text: string; line: number } };
type Reading = { path: string; stamp: string; parts: Parts; next: number; to: number; /** Of its first and last part, from and up to this sentence. */ from: Spot; upTo: { n: number; i: number }; /** Of the last part given, what was not in it: he gets it next, or hears that it is left out. */ open: { n: number; what: string } | null; /** Given already, for parts after that one. */ held: Map<number, Told>; /** Handed over, and when. */ asked: number[]; askedAt: number; /** The longest it took to give what is said for a part, in seconds. */ took: number; /** Lines of part `next` that are said already: as they were written, or before he cut in. */ given: Told["lines"]; /** So a part is heard from its first line on. */ flows: boolean; /** What had been said of the file when it was handed over. */ had: number; said: (Sentence & { part: number })[] };
/** Each chat's last one: said on from where he cut in, with what was given for it. */
const readings = new Map<string, Reading>();

const words = (t: string): string[] => t.normalize("NFKC").toLowerCase().match(/\p{L}{3,}/gu) ?? [];
const pathStamp = (file: string): string => (/^https?:/i.test(file) ? "" : ((s) => `${s.size} ${s.mtimeMs}`)(statSync(file)));

// ---------------------------------------------------------------- a file's parts

/** Pages on each side of one that are read with it: what runs on from page to page, and what stands on all of them. */
const NEAR = 6;
async function pdfParts(file: string): Promise<Parts> {
  const pdfjs: any = await import("pdfjs-dist");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(file)), verbosity: 0 }).promise;
  const count: number = doc.numPages;
  const lines = new Map<number, Promise<string[]>>();
  const linesOf = (n: number) => lines.get(n) ?? lines.set(n, doc.getPage(n).then(pageLines)).get(n)!;
  const near = async (n: number) => {
    const first = Math.max(1, n - NEAR);
    return ofPdf(await Promise.all(Array.from({ length: Math.min(count, n + NEAR) - first + 1 }, (_, i) => linesOf(first + i))), first);
  };
  return {
    word: "page",
    count,
    get: async (n, first) => {
      const all = await near(n);
      const before = all.find((s) => s.page! < n && s.on!.includes(n));
      // The page it begins with: a sentence that runs on to it is said whole there, nobody has said it yet.
      const said = [...(first && before ? [{ ...before, page: n }] : []), ...all.filter((s) => s.page === n)];
      const page = await doc.getPage(n);
      const why = (await beside(page, pdfjs.OPS)) || (said.some((s) => isShown(s.text)) ? "short pieces of text, a table or a figure's labels" : "");
      page.cleanup();
      if (!why) return { lead: first && before ? 1 : 0, said: said.length || before ? said : [{ text: `Page ${n} is empty.`, page: n }] };
      const over = said.at(-1);
      return { said: null, why, has: said.map((s) => s.text).filter((s) => !isShown(s)), text: [before ? `it begins with the end of a sentence of page ${before.page}, ${first ? "say it whole" : "already said"}: "${before.text.slice(first ? -600 : -300)}"` : "", over && over.on!.length > 1 ? `its last sentence ends on page ${over.on!.at(-1)}, say it whole: "${over.text.slice(0, 600)}"` : ""].filter(Boolean).join("; ") };
    },
    at: async (place, last) => {
      if (typeof place === "number") return { n: place, i: last ? Infinity : 0 };
      // The page those words are on (or begin on), then the sentence.
      let n = 0;
      let had = "";
      for (let k = 1; k <= count && (last || !n); k++) {
        const here = (await linesOf(k)).join("\n");
        if (lettersIn(here, place)) n = k;
        else if (!n && had && lettersIn(`${had}\n${here}`, place)) n = k - 1;
        had = here;
      }
      if (!n) throw new Error(`no page of it has "${place.slice(0, 120)}"`);
      const all = await near(n);
      const s = all[placeIn(all.filter((x) => x.page! <= n), place, last)]!;
      return { n: s.page!, i: all.filter((x) => x.page === s.page).indexOf(s), words: { text: place, line: 0 } };
    },
    close: () => void doc.destroy(),
  };
}

const joined = (s: unknown): string => [s ?? ""].flat().join("");
function notebookParts(raw: string): Parts {
  const cells = JSON.parse(raw).cells as any[];
  if (!Array.isArray(cells) || !cells.length) throw new Error("there is no cell in it");
  return {
    word: "cell",
    count: cells.length,
    get: async (n) => {
      const c = cells[n - 1];
      const source = joined(c.source);
      if (!source.trim() && !c.outputs?.length) return { said: [] };
      const said = c.cell_type === "markdown" ? noteSentences(source).map((s) => ({ ...s, cell: n })) : null;
      if (said && !said.some((s) => isShown(s.text))) return { said };
      const out = (c.outputs ?? []) as any[];
      const texts = out.map((o) => joined(o.text ?? o.data?.["text/plain"] ?? (o.ename ? `${o.ename}: ${o.evalue}` : ""))).filter(Boolean).join("\n");
      return { said: null, why: said ? "a table, a figure or code in its text" : "code", has: said?.map((s) => s.text).filter((s) => !isShown(s)), text: `${source.slice(0, 8000)}${texts ? `\n--- its output:\n${texts.slice(0, 3000)}` : ""}`, images: out.filter((o) => o.data?.["image/png"]).slice(0, 4).map((o) => ({ data: joined(o.data["image/png"]).replace(/\s/g, ""), mimeType: "image/png" })) };
    },
    at: (place, last) => {
      if (typeof place === "number") return { n: place, i: last ? Infinity : 0 };
      const has = cells.map((c) => !!lettersIn(joined(c.source), place));
      const n = (last ? has.lastIndexOf(true) : has.indexOf(true)) + 1;
      if (!n) throw new Error(`no cell in it has "${place.slice(0, 120)}"`);
      return { n, i: last ? Infinity : 0 };
    },
  };
}

/** Of code: stretches of it, each ending where a new piece begins (the least indented line after an empty one). */
const STRETCH = 60;
function codeParts(raw: string): Parts {
  const lines = raw.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  const starts = [0];
  while (lines.length - starts.at(-1)! > STRETCH) {
    const from = starts.at(-1)!;
    let best = from + STRETCH;
    let least = Infinity;
    for (let i = from + STRETCH; i > from + STRETCH / 3; i--) {
      const deep = lines[i]!.trim() && !lines[i - 1]!.trim() ? lines[i]!.search(/\S/) : Infinity;
      if (deep < least) (least = deep), (best = i);
    }
    starts.push(best);
  }
  const end = (n: number) => starts[n] ?? lines.length;
  return {
    word: "part",
    count: starts.length,
    get: async (n) => ({ said: null, why: "code", line: starts[n - 1]! + 1, has: lines.slice(starts[n - 1]!, end(n)), text: lines.slice(starts[n - 1]!, end(n)).map((l, i) => `${starts[n - 1]! + i + 1} ${l.slice(0, 400)}`).join("\n") }),
    at: (place, last) => {
      const byLine = typeof place === "number";
      const span = byLine ? null : lettersIn(raw, place);
      if (!byLine && !span) throw new Error(`"${place.slice(0, 120)}" is not in it`);
      const line = typeof place === "number" ? place : raw.slice(0, span![0]).split("\n").length;
      return { n: Math.max(1, starts.filter((s) => s < line).length), i: last ? Infinity : 0, words: { text: String(place), line } };
    },
  };
}

/** Of a page or a note: its text, and each thing in it that is to be seen. */
function textParts(all: Sentence[], dir: string, vault = dir): Parts {
  const runs: Sentence[][] = [[]];
  for (const s of all) s.thing ? runs.push([s], []) : runs.at(-1)!.push(s);
  const parts = runs.filter((r) => r.length);
  return {
    word: "part",
    count: parts.length,
    get: async (n) => {
      const t = parts[n - 1]![0]!.thing;
      if (!t) return { said: parts[n - 1]! };
      const image = t.src ? pictureAt(dir, vault, t.src) : null;
      if (!image && !t.text.trim()) return { said: parts[n - 1]! };
      // Marked at its first lines: as many as make the place sure.
      const line = t.text.split("\n").reduce((to, l) => (to.replace(/[^\p{L}\p{N}]/gu, "").length < 40 ? `${to}\n${l}` : to), "").trim();
      return { said: null, why: t.what, text: `${n > 1 ? `after "${parts[n - 2]!.at(-1)!.text.slice(-160)}"\n` : ""}${t.text.slice(0, 6000)}`, at: /[\p{L}\p{N}]{2}/u.test(line) ? { text: line.slice(0, 300) } : undefined, ...(image ? { images: [image] } : {}) };
    },
    at: (place, last) => {
      const i = all.findIndex((s) => s.thing && lettersIn(s.thing.text, String(place)));
      let s: Sentence;
      try {
        s = all[placeIn(all, place, last)]!;
      } catch (e) {
        if (i < 0) throw e;
        s = all[i]!;
      }
      const n = parts.findIndex((p) => p.includes(s));
      return { n: n + 1, i: parts[n]!.indexOf(s) };
    },
  };
}
const PICTURE: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
/** A picture in the text: written in it, or a file beside it. */
function pictureAt(dir: string, vault: string, src: string): { data: string; mimeType: string } | null {
  const own = /^data:(image\/(?:png|jpeg|webp|gif));base64,([\s\S]+)$/.exec(src);
  if (own) return own[2]!.length < MAX_PICTURE ? { mimeType: own[1]!, data: own[2]! } : null;
  const type = PICTURE[/\.(\w+)$/.exec(src)?.[1]?.toLowerCase() ?? ""];
  try {
    const file = resolve(dir, decodeURI(src));
    if (!type || !file.startsWith(vault + sep)) return null;
    const data = readFileSync(file).toString("base64");
    return data.length < MAX_PICTURE ? { data, mimeType: type } : null;
  } catch {
    return null;
  }
}
/** The most a picture may weigh (base64), the API's own limit. */
const MAX_PICTURE = 5 * 1024 * 1024;

export async function partsOf(file: string, vault?: string): Promise<Parts> {
  if (/\.pdf$/i.test(file)) return pdfParts(file);
  if (/\.(html?|md|markdown|txt|text)$/i.test(file)) return textParts(await sourceText(file), dirname(file), vault && file.startsWith(vault + sep) ? vault : undefined);
  const raw = readFileSync(file, "utf8");
  if (raw.includes("\0")) throw new Error("it is not a text, a page or a PDF");
  if (!raw.trim()) throw new Error("there is no text in it");
  return /\.ipynb$/i.test(file) ? notebookParts(raw) : codeParts(raw);
}

// ---------------------------------------------------------------- what the agent gives

/** What of the part is not in what it gave; "": nothing. */
export function leftOut(p: Pick<Part, "has" | "line">, lines: Told["lines"]): string {
  if (p.line !== undefined) {
    const open = p.has!.map((l, i) => ({ l, n: p.line! + i })).filter((x) => /[\p{L}\p{N}]/u.test(x.l) && !lines.some((y) => y.line !== undefined && x.n >= y.line && x.n <= (y.endLine ?? y.line)));
    return open.length ? `lines ${open.reduce<[number, number][]>((r, x) => (r.at(-1)?.[1] === x.n - 1 ? (r.at(-1)![1] = x.n) : r.push([x.n, x.n]), r), []).map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(", ")}` : "";
  }
  const given = new Set(words(lines.map((l) => l.text).join(" ")));
  return (p.has ?? []).filter((s) => ((w) => w.length > 2 && w.filter((x) => !given.has(x)).length > w.length / 2)(words(s))).map((s) => `"${s.slice(0, 160)}"`).join(", ");
}

/** As it is said and marked: words that stand there are underlined where they stand, any other text by its place. */
function sentencesFor(parts: Parts, n: number, p: Part, t: Told): Sentence[] {
  const there = (p.has ?? []).join(" ");
  const out = t.lines.flatMap((l) => {
    const at: ViewTarget = parts.word === "page" ? { page: n } : parts.word === "cell" ? { cell: n } : l.line ? { line: l.line, ...(l.endLine ? { endLine: l.endLine } : {}) } : (p.at ?? {});
    const area = parts.word === "page" && l.area?.length === 4 ? { area: l.area } : {};
    return sentencesOf(l.text).map((text): Sentence => ({ text, at: parts.word === "page" && words(text).length > 1 && lettersIn(there, text) ? { ...at, ...area, text } : { ...at, ...area } }));
  });
  const name = parts.word === "page" ? { page: n } : parts.word === "cell" ? { cell: n } : (p.at ?? { line: p.line });
  return t.left_out?.trim() ? [...out, { text: `I leave out ${t.left_out.trim().replace(/[.!?]*$/, ".")}`, at: name }] : out;
}

// ---------------------------------------------------------------- the reading

/** Of what it gives, each line is said as soon as it is written, while it writes the next: as far as nothing is missing. */
function asWritten(a: Ask, r: Reading, handed: Map<number, Part>, json: string): void {
  const call = soFar(json) as { action?: string; args?: { told?: Told[] } } | null;
  const told = call?.action === "say" && Array.isArray(call.args?.told) ? call.args.told : [];
  for (const [i, t] of told.entries()) {
    const n = numberOf(t.part);
    if (n < r.next) continue;
    const p = handed.get(n);
    if (!p || n !== r.next || r.open || !Array.isArray(t.lines)) return;
    // (The last one is still being written.)
    const whole = i < told.length - 1;
    if (t.lines.slice(0, whole ? undefined : -1).some((l) => typeof l?.text !== "string")) return;
    const lines = notSaid(r, whole ? t.lines : t.lines.slice(0, -1));
    if (whole && t.left_out === undefined && leftOut(asked(r, n, p), [...r.given, ...lines])) return;
    const out = sentencesFor(r.parts, n, p, { ...t, lines, ...(whole ? {} : { left_out: undefined }) });
    if (out.length) put(a, r, out.map((l) => ({ ...l, part: n })), [], true);
    if (out.length && r.askedAt) (r.took = r.flows ? Math.max(r.took, sinceAsked(r)) : sinceAsked(r)), (r.flows = true), (r.askedAt = 0);
    if (!whole) return void r.given.push(...lines);
    r.next++;
    r.given = [];
  }
}
/** Of these lines of part `next`, the ones that are not said yet. */
function notSaid(r: Reading, lines: Told["lines"]): Told["lines"] {
  const had = r.given.map((l) => l.text);
  return lines.filter((l) => {
    const i = had.indexOf(l.text);
    if (i >= 0) had.splice(i, 1);
    return i < 0;
  });
}
/** Of the part it begins in, what is asked: from that place on. */
function asked(r: Reading, n: number, p: Part): Part {
  const i = n === r.from.n && p.has && r.from.words ? (p.line !== undefined ? r.from.words.line - p.line : p.has.findIndex((s) => lettersIn(s, r.from.words!.text) || lettersIn(r.from.words!.text, s))) : 0;
  return i > 0 ? { ...p, has: p.has!.slice(i), ...(p.line === undefined ? {} : { line: p.line + i }) } : p;
}
const partOf = (r: Reading, n: number): Promise<Part> => r.parts.get(n, n === r.from.n && !r.from.words);
const sinceAsked = (r: Reading): number => (Date.now() - r.askedAt) / 1000;
const numberOf = (part: unknown): number => Number(/\d+/.exec(String(part))?.[0]);

/** The voice has less to say than it takes to give the next `count` parts (as long as each took so far, and half again); false: he cut in. */
async function soon(a: Ask, r: Reading, count: number): Promise<boolean> {
  for (;;) {
    const left = voiceLeftFor(a.conv);
    if (left === null || answering(a.conv) !== a.turn) return false;
    if (left <= Math.max(r.took, 1) * (r.flows ? 1 : count) * 1.5) return true;
    await new Promise((f) => setTimeout(f, 200));
  }
}
/** Handed over in one go once the first is given: pages, or more of what is short. */
const AT_ONCE = 3;
const SHORT = 6_000;

export type Ask = { vault: string; conv: string; /** As the agent named it. */ name: string; /** A web page's paragraphs. */ web?: (string | Thing)[]; file: string; from?: string | number; to?: string | number; told?: Told[]; attached: Attached[]; /** The answer it is part of. */ turn?: number | null };

/** A place as the agent names it: 8, "8", "page 8", {page: 8}, or words. */
function placeOf(x: unknown): string | number | undefined {
  const s = x && typeof x === "object" ? Object.values(x)[0] : x;
  if (s === undefined || s === null || s === "") return undefined;
  const n = /^\s*(?:page|cell|line|part)?\s*(\d+)\s*$/i.exec(String(s));
  return n ? Number(n[1]) : String(s);
}

export async function readAloud(a: Ask): Promise<ActResult> {
  a = { ...a, from: placeOf(a.from), to: placeOf(a.to), turn: answering(a.conv) };
  const stamp = pathStamp(a.file);
  let r = readings.get(a.conv);
  if (r && (r.path !== a.file || r.stamp !== stamp)) r = undefined;
  const told = new Map((a.told ?? []).map((t) => [numberOf(t.part), t]));
  let again = "";
  if (a.told?.length) {
    if (!r) throw new Error("told is for the parts you were handed of this file: say it first");
    for (const [n, t] of told) {
      if (n < r.next && n !== r.open?.n) told.delete(n), (again += `${r.parts.word} ${n} was given before: what he had not heard of it is said as it was given. `);
      else if (!r.asked.includes(n) && n !== r.open?.n) throw new Error(`${r.parts.word} ${n} is not one you were handed now (${r.asked.join(", ") || "none"})`);
      else if (!Array.isArray(t.lines) || t.lines.some((l) => typeof l?.text !== "string") || (!t.lines.length && !t.left_out?.trim() && n !== r.open?.n)) throw new Error(`${r.parts.word} ${n}: lines is a list of {text}`);
    }
  }
  // On from words he has not heard, given before: as they were given.
  const cutTo = leftAt(a.conv);
  const onFrom = r && a.from !== undefined && a.to === undefined ? againFrom(r, a.from) : -1;
  if (r && a.told?.length) {
    if (r.askedAt) r.took = Math.max(r.took, sinceAsked(r) / Math.max(1, r.asked.length));
    r.askedAt = 0;
    const rest = r.said.splice(onFrom >= 0 ? onFrom : cutTo ? r.said.indexOf(cutTo as (typeof r.said)[number]) >>> 0 : r.said.length);
    if (rest.length) put(a, r, rest, [], true), (r.had = r.said.length);
  } else {
    if (r && onFrom >= 0) {
      put(a, r, r.said.splice(onFrom), a.attached);
      a.attached = [];
    } else {
      r?.parts.close?.();
      const parts = a.web ? textParts(pageSentences(a.web), "") : await partsOf(a.file, a.vault);
      const spot = async (place: string | number | undefined, last: boolean) => {
        const at = place === undefined ? { n: last ? parts.count : 1, i: last ? Infinity : 0 } : await parts.at(place, last);
        if (at.n < 1 || at.n > parts.count) throw new Error(`it has ${parts.count} ${parts.word}${parts.count === 1 ? "" : "s"}, no ${parts.word} ${at.n}`);
        return at;
      };
      const from = await spot(a.from, false), upTo = await spot(a.to, true);
      if (upTo.n < from.n || (upTo.n === from.n && upTo.i < from.i)) throw new Error(`"${a.to}" comes before "${a.from}" in it`);
      readings.set(a.conv, (r = { path: a.file, stamp, parts, next: from.n, to: upTo.n, from, upTo, open: null, held: new Map(), asked: [], askedAt: 0, took: 0, given: [], flows: false, had: 0, said: [] }));
    }
  }
  const { parts } = r;
  const missed = r.open;
  r.open = null;
  for (const [n, t] of r.held) if (!told.has(n)) told.set(n, t);
  r.held = new Map();
  if (missed) {
    const t = told.get(missed.n);
    put(a, r, (t ? sentencesFor(parts, missed.n, await partOf(r, missed.n), t) : [{ text: `Not read on ${parts.word} ${missed.n}: ${missed.what.slice(0, 300)}.`, at: {} }]).map((l) => ({ ...l, part: missed.n })), a.attached, true);
    a.attached = [];
    told.delete(missed.n);
  }
  const begun = r.next;
  const count = told.size ? r.had : r.said.length;
  const ask: { n: number; p: Part }[] = [];
  let here = "";
  for (; r.next <= r.to; r.next++) {
    const n = r.next;
    const p = await partOf(r, n);
    const t = told.get(n);
    if (!p.said && !t) break;
    if (n > begun && !t && !(await soon(a, r, AT_ONCE))) return cutOff(r);
    const now = p.said ? [] : notSaid(r, t!.lines);
    const all = [...r.given, ...now];
    let lines = p.said ?? sentencesFor(parts, n, p, { ...t!, lines: now });
    if (p.said && n === r.upTo.n) lines = lines.slice(0, r.upTo.i + 1 + (p.lead ?? 0));
    if (p.said && n === r.from.n && !r.said.length) lines = lines.slice(r.from.i);
    r.given = [];
    if (p.said && !lines.length) continue;
    put(a, r, lines.map((l) => ({ ...l, part: n })), a.attached, all.length > now.length || parts.count > 1);
    a.attached = [];
    // What he has is said; what is missing comes right after it, never a silence while it is put right.
    const gone = p.said || t!.left_out !== undefined ? "" : leftOut(asked(r, n, p), all);
    if (gone) {
      r.open = { n, what: gone };
      r.next++;
      r.held = new Map([...told].filter(([k]) => k >= r.next));
      break;
    }
    if (parts.word === "part" && p.said) here += named(lines);
  }
  const what = r.said.length - count;
  const done = again + (what ? `it is said by itself: ${what} sentences, from "${r.said[count]!.text.slice(0, 160)}" to "${r.said.at(-1)!.text.slice(-160)}"` : "");
  if (r.next > r.to && !r.open) {
    whenUnread(a.conv, null);
    whenWritten(a.conv, null);
    r.asked = [];
    return { ok: true, text: `${done || "all of it was given"}. That is all of what was to be read. What you write now he hears after its last words: one short line that fits there${here}` };
  }
  whenUnread(a.conv, () => (r!.open ? `Not read on ${parts.word} ${r!.open.n}: ${r!.open.what.slice(0, 300)}.` : r!.next <= r!.to ? `I stopped before ${parts.word} ${r!.next}${r!.to > r!.next ? ` of ${r!.to}` : ""}.` : null));
  // The first alone, so that he soon hears it; then several.
  let most = told.size && parts.word === "page" ? AT_ONCE : 1;
  let size = 0;
  for (let n = r.next; n <= r.to && ask.length < most && n < r.next + 12; n++) {
    const p = await partOf(r, n);
    if (p.said || r.held.has(n)) continue;
    ask.push({ n, p });
    if (parts.word !== "page" && told.size && (size += p.text?.length ?? 0) + 3_000 * (p.images?.length ?? 0) < SHORT) most = ask.length + 1;
  }
  r.asked = ask.map((x) => x.n);
  const pages = parts.word === "page" && ask.length ? await pdfPagesAnswer(a.vault, { path: a.file, pages: r.asked.join(",") }) : null;
  if (told.size && !r.open && !(await soon(a, r, ask.length))) return cutOff(r);
  r.askedAt = Date.now();
  r.had = r.said.length;
  const handed = new Map(ask.map((x) => [x.n, x.p]));
  whenWritten(a.conv, (json) => asWritten(a, r!, handed, json));
  const left = Math.round(voiceLeftFor(a.conv) ?? 0);
  return {
    ok: true,
    text: [
      `${done ? `${done}.\n` : ""}${r.open ? `Not in what you gave for ${parts.word} ${r.open.n}: ${r.open.what.slice(0, 1500)}. Give that first, as told for ${parts.word} ${r.open.n} once more (only what is missing), or left_out: what you leave out on purpose ("": it does not stand there); else he is told that it was not read.\n` : ""}Now you: ${parts.word} ${[...(r.open ? [r.open.n] : []), ...r.asked].join(", ")} of ${r.to}. ${left > 1 ? `The voice has ${left} s left to say, then it is silent` : "The voice is silent until you do"}: at once, with no word before it, box:voice say {path, told: ${shapeOf(parts, ask[0]?.p)}}${ask.length + (r.open ? 1 : 0) > 1 ? ", all of them in one call" : ""}; the answer has what comes next.${told.size ? "" : `\n${HOW}`}`,
      ...ask.map((x) => `[${parts.word} ${x.n}: ${x.p.why}${x.n === r!.next && r!.given.length ? `; he has it up to "${r!.given.at(-1)!.text.slice(-200)}": give the rest` : ""}${x.p.text && parts.word === "page" ? `; ${x.p.text}` : ""}]${x.p.text && parts.word !== "page" ? `\n${x.p.text}` : ""}`),
      ...(pages ? [pages.text] : []),
    ].join("\n"),
    images: ask.flatMap((x) => x.p.images ?? []),
    ...(pages?.resources ? { resources: pages.resources } : {}),
  };
}
const shapeOf = (parts: Parts, p?: Part): string => `[{part, lines: [{text${parts.word === "page" ? ", area" : p?.line !== undefined ? ", line, endLine" : ""}}, ...]}]`;
/** How a part is told, with the first one. */
const HOW = "lines: what he hears, a few sentences each, all that stands there from top to bottom, none of it summed up: what is written in its own words (a formula as one says it), and each figure, picture and table where it comes: what it shows, and what to see in it, short. Of code: what each piece does, in your words, every line within some line's range. area: where that is on the page, [left, top, width, height] in fractions of it, for what is not printed text (a figure, handwriting, a formula). Something left out on purpose: left_out beside lines, what it is in a few words; he hears that.";
const cutOff = (r: Reading): ActResult => ({ ok: true, text: `he cut in, or the voice is off: ${r.parts.word} ${r.next} and on is not said` });

function put(a: Ask, r: Reading, lines: Reading["said"], attached: Attached[], later = false): void {
  if (answering(a.conv) !== a.turn) throw new Error("he has cut in: this is not said");
  sayFile(a.conv, a.name, lines, attached, later);
  r.said.push(...lines);
}
function againFrom(r: Reading, from: string | number): number {
  if (typeof from === "number") return r.parts.word === "part" ? -1 : r.said.findIndex((s) => s.part === from);
  try {
    return placeIn(r.said, from);
  } catch {
    return -1;
  }
}

/** Of a page or a note: what is only named, and its pages that have to be turned to. */
function named(lines: Sentence[]): string {
  const seen = lines.flatMap((l, i) => (isShown(l.text) ? [`"${l.text}" after "${lines[i - 1]?.text.slice(-80) ?? "its start"}"`] : []));
  const turns = lines.slice(1).flatMap((l) => (l.turn ? [`"${l.text.slice(0, 80)}"`] : []));
  return `${turns.length ? `. The view follows by itself only on the page that is shown; the others are hidden until they are turned to. Turn them for him, now, in one call: box:voice at, do: one for each of ${turns.join(", ")}: {at: those words, tool: "PluginAct", input: {plugin: "box:workspace", action: "webPage", args: {do: "click", text: what its button says}}}` : ""}${seen.length ? `. Only named, not told: ${seen.join("; ")}` : ""}`;
}
