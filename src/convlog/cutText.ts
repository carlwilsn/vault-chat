// A reply shown up to a word: in time with the voice (src/readAlong.ts), and for good where he cut in (./reduce.ts).

/** Where `n` characters that are not white space end in `t`. */
function after(t: string, n: number): number {
  let i = 0;
  for (; i < t.length && n > 0; i++) if (/\S/.test(t[i]!)) n--;
  return i;
}
/** The text up to there, its open marks closed: a word said in bold is bold before the last bold word is. */
export function cutText(t: string, n: number): string {
  const at = after(t, n);
  if (at >= t.trimEnd().length) return t;
  const head = t.slice(0, at);
  const from = head.lastIndexOf("\n") + 1;
  let line = head.slice(from);
  // A block, a table or a formula of its own shows whole or not at all; only prose is cut.
  if ((head.match(/^ {0,3}(?:`{3,}|~{3,})/gm)?.length ?? 0) % 2) return head;
  // A link not said to its end is its words.
  line = line.replace(/\[([^\][]*)$/, "$1");
  const bare = line.replace(/`[^`]*`/g, "").replace(/\$[^$]*\$/g, "");
  if (bare.includes("`")) return head.slice(0, from) + line + "`";
  const marks: string[] = [];
  for (const m of bare.replace(/^\s*[*+-]\s+/, "").matchAll(/\*\*|__|~~|(?<![\p{L}\p{N}])[*_](?=\S)|(?<=\S)[*_](?![\p{L}\p{N}])/gu)) {
    const open = marks.lastIndexOf(m[0]);
    if (open >= 0) marks.splice(open);
    else if (/\S/.test(bare.replace(/^\s*[*+-]\s+/, "")[m.index! + m[0].length] ?? "")) marks.push(m[0]);
  }
  return head.slice(0, from) + line + marks.reverse().join("");
}
