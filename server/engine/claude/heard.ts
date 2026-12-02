// Heard-only record (Carl 12-01): when he cuts a spoken reply off, what he did not hear exists nowhere — not in the
// chat, not on the board, and not in the agent's own context. Claude Code's session file is what the model is given
// back on resume, so its last reply is rewritten to what was said; the session is then started again from it
// (backend.ts heardOnly).
import { readFileSync, writeFileSync } from "node:fs";

/** What the model reads where it was cut off. */
export const CUT_MARK = "[Carl cut in here: nothing after this was said, shown or drawn.]";

type Entry = { type?: string; uuid?: string; parentUuid?: string | null; isMeta?: boolean; isSidechain?: boolean; message?: { role?: string; content?: unknown } };

const blocks = (e: Entry): Record<string, unknown>[] => (Array.isArray(e.message?.content) ? (e.message!.content as Record<string, unknown>[]) : []);
const hasText = (e: Entry) => e.type === "assistant" && blocks(e).some((b) => b.type === "text");
const textOnly = (e: Entry) => e.type === "assistant" && blocks(e).length > 0 && blocks(e).every((b) => b.type === "text");

/**
 * The session's lines with its last reply cut to `heard` (the words said, as spoken). The reply is the assistant text
 * after the last user entry of the main chain (his line or a tool result): its first text block becomes what was heard
 * and the cut mark; every later text block of it goes (an entry that held only text is dropped, its child relinked to
 * its parent, so the chain holds). Null when there is no such reply (nothing to change).
 */
export function keepHeard(lines: string[], heard: string): string[] | null {
  const es: (Entry | null)[] = lines.map((l) => {
    try {
      return l.trim() ? (JSON.parse(l) as Entry) : null;
    } catch {
      return null;
    }
  });
  let from = -1;
  for (let i = es.length - 1; i >= 0; i--) {
    const e = es[i];
    if (e?.type === "user" && !e.isSidechain && !e.isMeta) {
      from = i;
      break;
    }
  }
  const idx: number[] = [];
  for (let i = from + 1; i < es.length; i++) if (es[i] && !es[i]!.isSidechain && hasText(es[i]!)) idx.push(i);
  if (!idx.length) return null;
  const said = heard.trim() ? `${heard.trim()} ${CUT_MARK}` : `${CUT_MARK.replace("here: nothing after this", "before any of this reply: none of it")}`;
  const drop = new Set<number>();
  idx.forEach((i, k) => {
    const e = es[i]!;
    const content = blocks(e);
    if (k === 0) {
      let first = true;
      e.message!.content = content.flatMap((b) => {
        if (b.type !== "text") return [b];
        if (!first) return [];
        first = false;
        return [{ ...b, text: said }];
      });
    } else if (textOnly(e)) drop.add(i);
    else e.message!.content = content.filter((b) => b.type !== "text");
  });
  // Relink the children of what is dropped to the nearest kept ancestor.
  const parentOf = new Map<string, string | null>();
  for (const i of drop) if (es[i]!.uuid) parentOf.set(es[i]!.uuid!, es[i]!.parentUuid ?? null);
  const up = (u: string | null | undefined): string | null | undefined => {
    let x = u;
    for (let n = 0; x && parentOf.has(x) && n < 1000; n++) x = parentOf.get(x);
    return x;
  };
  const out: string[] = [];
  es.forEach((e, i) => {
    if (drop.has(i)) return;
    let changed = idx.includes(i);
    if (e?.parentUuid && parentOf.has(e.parentUuid)) {
      e.parentUuid = up(e.parentUuid) ?? null;
      changed = true;
    }
    if (changed) out.push(JSON.stringify(e));
    else if (lines[i]!.trim()) out.push(lines[i]!);
  });
  return out;
}

/** Rewrite a session file in place (the same file: a process that appends to it by path keeps doing so). */
export function rewriteHeard(file: string, heard: string): boolean {
  const raw = readFileSync(file, "utf8");
  const lines = raw.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const out = keepHeard(lines, heard);
  if (!out) return false;
  writeFileSync(file, out.join("\n") + "\n");
  return true;
}
