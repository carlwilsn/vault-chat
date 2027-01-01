// One reply, two renderings: pi writes normal markdown; the screen renders it as
// markdown and the voice reads THE SAME TEXT aloud, the way a person reads
// markdown — deterministically, no model in between (Carl: "As a human I would
// read it fluently, so why are things separated? It should be deterministic.").
//
// The rule, block by block:
//   paragraph, quote     its text
//   heading              its text, as a sentence
//   list item            its text, as a sentence (bullets and numbers are not said)
//   **bold**, _em_, `x`  the words (markers are not said)
//   [text](url)          the text; a bare URL: "a link to <host>"
//   [text](vault file)   the text, and OPEN_MARK + the file at its first word (a call opens it as the voice says it)
//   ![alt](src)          nothing said: PAGE_MARK + the image in its place (a call shows it as the voice reaches it)
//   math                 in words (server/speakMath.ts: Speech Rule Engine, ClearSpeak)
//   ``` any block ```    nothing said: PAGE_MARK + the block in its place
//   | table |            nothing said: PAGE_MARK + the table in its place
//   ---, html tags, emoji  nothing
//
// A call's chat shows exactly these words as the voice says them (captions), and each marked piece (a block, a
// table, an image) at the word that introduces it, never sooner (server/voiceBrain.ts captionSpan).
//
// Streaming (Speakable) cuts the same rendering into sentences as pi's text
// arrives, never inside math, a code block or a table: what is spoken while
// streaming is exactly toSpeech(whole reply), in order (tested).
import { speakMath } from "./speakMath";

/** Something shown, not said (a fenced block, a table, an image): this mark, then its markdown; a cue in its place. */
export const PAGE_MARK = "\u0000page\u0000";
/** A vault file the reply points at (a link to it): this mark, then the link's target, at the link's first word. */
export const OPEN_MARK = "\u0000open\u0000";
/** A piece the voice does not say but marks where it falls (PAGE_MARK, OPEN_MARK). */
export const isCuePiece = (p: string): boolean => p.startsWith("\u0000");

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}]/gu;

/** One line of prose (no block structure left) → speech: inline markdown off, math in words. */
function inline(t: string): string {
  const s = t
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt.trim() ? ` an image: ${alt.trim()} ` : " "))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<https?:\/\/([^/>\s]+)[^>\s]*>/g, "a link to $1")
    .replace(/(?<![\w(])https?:\/\/([^/\s)]+)[^\s)]*/g, "a link to $1")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\w*\\])\*(?=\S)([^*\n]+?)(?<=\S)\*(?!\w)/g, "$1")
    .replace(/(?<![\w\\])_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(EMOJI, "");
  return speakMath(s);
}

/** A sentence ends with punctuation (a heading or a list item becomes one). */
const sentence = (t: string): string => {
  const x = t.trim();
  if (!x) return "";
  return /[.!?:;…]["'’”)\]]*$/.test(x) ? x : `${x}.`;
};

/** An image, or a link (its text, its target). */
const VISUAL = /!\[[^\]\n]*\]\([^)\s]+(?:\s+"[^"\n]*")?\)|(?<!!)\[([^\]\n]+)\]\(([^)\s]+)\)/g;
/** A link's target in the vault (a path), not a web address, a mail link or an anchor. */
const inVault = (t: string): boolean => !/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(t);

/** Prose → pieces: its speech; an image is shown in its place (PAGE_MARK), a link to a vault file opens at its first
 *  word (OPEN_MARK). Without either, one piece: inline(t). */
function prose(t: string): string[] {
  const out: string[] = [];
  let at = 0;
  let text = "";
  const said = () => {
    if (text.trim()) out.push(inline(text));
    text = "";
  };
  for (const m of t.matchAll(VISUAL)) {
    const image = m[0].startsWith("!");
    if (!image && !inVault(m[2]!)) continue;
    text += t.slice(at, m.index);
    at = m.index! + m[0].length;
    if (image) {
      // Punctuation right after it ends the words before it ("…and ![x](y)." is "…and.", then the image).
      const tail = /^[.,;:!?…"'’”)]+/.exec(t.slice(at));
      if (tail) {
        text += tail[0];
        at += tail[0].length;
      }
      said();
      out.push(PAGE_MARK + m[0]);
      continue;
    }
    const words = m[1]!.trim().split(/\s+/);
    text += ` ${words[0]}`;
    said();
    out.push(OPEN_MARK + m[2]);
    text = ` ${words.slice(1).join(" ")}`;
  }
  text += t.slice(at);
  said();
  return out.length ? out : [inline(t)];
}

/** The last spoken piece ends as a sentence (a heading or a list item). */
function endSentence(ps: string[]): string[] {
  for (let i = ps.length - 1; i >= 0; i--) if (!isCuePiece(ps[i]!) && ps[i]!.trim()) return ps.map((p, k) => (k === i ? sentence(p) : p));
  return ps;
}

/** One complete line of markdown (outside code and tables) → speech pieces. */
function line(l: string): string[] {
  if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(l)) return []; // a rule
  const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(l);
  if (h) return endSentence(prose(h[1]!));
  const li = /^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(l);
  if (li) return endSentence(prose(li[1]!));
  const q = /^\s{0,3}(?:>\s?)+(.*)$/.exec(l);
  if (q) return prose(q[1]!);
  return prose(l);
}

const fold = (t: string): string => t.replace(/\s+/g, " ").replace(/\s+([.,!?;:])/g, "$1").trim();
const isTableLine = (l: string): boolean => /^\s*\|/.test(l);
const fenceOf = (l: string): RegExpExecArray | null => /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(l);

/** The whole reply, as spoken (a fenced block says nothing). */
export function toSpeech(md: string): string {
  return fold(blocks(md.replace(/\r\n?/g, "\n").split("\n"), true).out.filter((p) => !isCuePiece(p)).join(" "));
}

/** A spoken piece folded to one line; a page's block keeps its lines. */
const foldPiece = (p: string): string => (isCuePiece(p) ? p : fold(p));

/**
 * Lines → speech, block by block. `final`: the text is complete (an open code block or table ends here);
 * otherwise the trailing block that may still grow is left unread and its first line index returned.
 */
function blocks(lines: string[], final: boolean, equations = true): { out: string[]; rest: number } {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i]!;
    const f = fenceOf(l);
    if (f) {
      let j = i + 1;
      while (j < lines.length && !new RegExp(`^\\s{0,3}${f[1]![0]}{${f[1]!.length},}\\s*$`).test(lines[j]!)) j++;
      if (j >= lines.length && !final) return { out, rest: i };
      // Shown, not said: a cue in its place (the chat shows it when the voice reaches it).
      const fence = lines.slice(i, Math.min(j + 1, lines.length));
      if (j >= lines.length) fence.push(f[1]!);
      out.push(PAGE_MARK + fence.join("\n"));
      i = j + 1;
      continue;
    }
    if (isTableLine(l)) {
      let j = i;
      while (j < lines.length && isTableLine(lines[j]!)) j++;
      if (j >= lines.length && !final) return { out, rest: i };
      out.push(PAGE_MARK + lines.slice(i, j).join("\n"));
      i = j;
      continue;
    }
    // Display math over several lines ($$ … $$, \[ … \]) is one piece.
    if (/^\s*(\$\$|\\\[)/.test(l) && !/(\$\$|\\\])\s*$/.test(l.replace(/^\s*(\$\$|\\\[)/, ""))) {
      const close = l.trim().startsWith("$$") ? /\$\$\s*$/ : /\\\]\s*$/;
      let j = i + 1;
      while (j < lines.length && !close.test(lines[j]!)) j++;
      if (j >= lines.length && !final) return { out, rest: i };
      out.push(equations ? speakMath(lines.slice(i, j + 1).join("\n")) : PAGE_MARK + lines.slice(i, j + 1).join("\n"));
      i = j + 1;
      continue;
    }
    if (!equations && /^\s*(?:\$\$.*\$\$|\\\[.*\\\])[.,;]?\s*$/.test(l)) out.push(PAGE_MARK + l);
    else out.push(...line(l));
    i++;
  }
  return { out, rest: lines.length };
}

/** A line read as prose (not the start of a code block, a table or display math). */
const isProse = (l: string): boolean => !fenceOf(l) && !isTableLine(l) && !/^\s*(\$\$|\\\[)/.test(l);

/** The rest of a line whose first `skip` characters were spoken: as line() would end it (a heading or item ends as a sentence). */
function lineTail(l: string, skip: number): string[] {
  const r = prose(l.slice(skip));
  return /^\s{0,3}#{1,6}\s|^\s*(?:[-*+]|\d{1,3}[.)])\s/.test(l) ? endSentence(r) : r;
}

/** A partial line ends inside a link or an image (a cut must not split it). */
function openLink(t: string): boolean {
  return (t.match(/\[/g)?.length ?? 0) > (t.match(/\]/g)?.length ?? 0) || /\]\([^)]*$/.test(t);
}

/** Where an open inline math span is in a partial line (a cut must not split it). */
function openMath(t: string): boolean {
  const dollars = t.replace(/\\\$/g, "").match(/\$/g)?.length ?? 0;
  if (dollars % 2 === 1) return true;
  return (t.match(/\\\[|\\\(/g)?.length ?? 0) > (t.match(/\\\]|\\\)/g)?.length ?? 0);
}

/**
 * Streaming: push() each delta and get back the speech now complete; flush() at the end. Complete lines are read
 * block by block (toSpeech's rules); inside the line still being written, a sentence that has ended (". " outside
 * math) is read at once, so the voice starts on the first sentence, not the first paragraph.
 */
/** The first piece may end at a clause only after this many characters (shorter: wait for more). */
export const FIRST_CLAUSE_MIN = 16;

export class Speakable {
  private buf = "";
  /** Characters of the current (unfinished) line already spoken. */
  private spokenInLine = 0;
  /** Something of this reply was said already (only the first piece may end at a clause). */
  private said = false;

  /** `equations` false: one on lines of its own is shown, not said (as a table is). */
  constructor(private readonly equations = true) {}

  /** What was pushed and not read yet. */
  unread(): string {
    return this.buf.slice(this.spokenInLine);
  }

  /** `still`: nothing has come after it for a moment, so a sentence that stands complete at its end is one. */
  push(delta: string, still = false): string[] {
    this.buf = this.buf + delta.replace(/\r\n?/g, "\n");
    const out: string[] = [];
    const nl = this.buf.lastIndexOf("\n");
    if (nl >= 0) {
      const lines = this.buf.slice(0, nl).split("\n");
      // The first line was partly spoken already (mid-line): only the rest of it now.
      const tail = this.spokenInLine && isProse(lines[0]!) ? lineTail(lines[0]!, this.spokenInLine) : null;
      const from = tail ? 1 : 0;
      const { out: said, rest } = blocks(lines.slice(from), false, this.equations);
      if (tail || rest > 0) {
        out.push(...(tail ?? []), ...said);
        this.buf = (from + rest < lines.length ? lines.slice(from + rest).join("\n") + "\n" : "") + this.buf.slice(nl + 1);
        this.spokenInLine = 0;
      }
    }
    // Mid-line: the current line's finished sentences (not inside a block that waits for its end).
    const cur = this.buf.includes("\n") ? "" : this.buf;
    if (cur && !fenceOf(cur) && !isTableLine(cur) && !/^\s*(\$\$|\\\[)/.test(cur)) {
      // The reply's very first piece may end at a clause (", " "; " ": " "—") once it has some length: the voice starts
      // on it instead of waiting for the whole first sentence. Not in a heading or a list item (they end as sentences).
      const clause = !this.said && !/^\s{0,3}#|^\s*(?:[-*+]|\d{1,3}[.)])\s/.test(cur);
      const re = still ? /(?<=\p{L}{2})[.!?](?=\s|$)/gu : clause ? /[.!?,;:—–](?=\s)/g : /[.!?](?=\s)/g;
      let m: RegExpExecArray | null;
      let cut = -1;
      while ((m = re.exec(cur))) {
        const end = m.index + 1;
        if (end <= this.spokenInLine) continue;
        if (!/[.!?]/.test(m[0]) && end < FIRST_CLAUSE_MIN) continue;
        const head = cur.slice(0, end);
        if (/(?:\be\.g|\bi\.e|\bvs|\bDr|\bMr|\bMs|\bSt|\bFig|\bEq|^\s*\d{1,3})\.$/i.test(head)) continue;
        if (openMath(head) || openLink(head)) continue;
        cut = end;
      }
      if (cut > this.spokenInLine) {
        out.push(...(this.spokenInLine === 0 ? line(cur.slice(0, cut)) : prose(cur.slice(this.spokenInLine, cut))));
        this.spokenInLine = cut;
      }
    }
    const said = out.map(foldPiece).filter(Boolean);
    if (said.some((p) => !isCuePiece(p))) this.said = true;
    return said;
  }

  flush(): string[] {
    const rest = this.buf;
    const skip = this.spokenInLine;
    this.buf = "";
    this.spokenInLine = 0;
    if (!rest.trim()) return [];
    const lines = rest.split("\n");
    if (skip && isProse(lines[0]!)) return [...lineTail(lines[0]!, skip), ...blocks(lines.slice(1), true, this.equations).out].map(foldPiece).filter(Boolean);
    return blocks(lines, true, this.equations).out.map(foldPiece).filter(Boolean);
  }
}
