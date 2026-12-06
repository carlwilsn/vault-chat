// A note addressed to the agent wakes it (reports/21-design, Carl's decision 3): the phone is now only notifications
// and notes, so a note is how Carl reaches the agent from it. A new open note whose text starts by naming the agent
// ("@agent …", "agent: …", "claude, …") becomes an ask in the work ledger and starts a fresh short session with it,
// once. A note sent to a chat (its `to`: a chat's id, the phone editor's "Send to") is addressed to the agent in that
// chat, with or without the name, and may be only photos (image anchors: vault files). Other notes stay notes. Which notes were already seen is kept beside the ledger
// (<vault>/.vault-chat/local/notes-to-agent.json); the first look only marks what exists, so old notes never fire.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ADDRESSED = /^\s*(?:@agent|@claude|agent|claude|hey,?\s+(?:agent|claude))\b\s*[,:\-–—]?\s*/i;

export type NoteLike = {
  id: string;
  status: string;
  user_draft?: string | null;
  turns?: { content?: string }[];
  title?: string | null;
  timestamp?: string;
  to?: string | null;
  anchors?: { source_path?: string | null; source_kind?: string | null }[];
};

/** The photos a note carries: its image anchors' vault paths. */
export const notePhotos = (n: NoteLike): string[] =>
  (n.anchors ?? []).filter((a) => a?.source_kind === "image" && typeof a.source_path === "string" && a.source_path).map((a) => a.source_path as string);

/** What a note asks the agent: its words, the chat it was sent to (none: Main) and its photos. */
export type NoteAsk = { id: string; ask: string; to?: string; photos?: string[] };

/** The note's own words. */
export const noteWords = (n: NoteLike): string => (n.user_draft || (n.turns ?? []).map((t) => t.content ?? "").join(" ") || n.title || "").trim();

/** Whether a note speaks to the agent, and what it asks (the words after the name; a note sent to a chat: its words,
 *  which may be none when it carries photos). */
export function addressedAsk(n: NoteLike): string | null {
  if (n.status !== "open") return null;
  const w = noteWords(n);
  const m = ADDRESSED.exec(w);
  const ask = m ? w.slice(m[0].length).trim() : w;
  if (typeof n.to === "string" && n.to.trim()) return ask || notePhotos(n).length ? ask : null;
  if (!m) return null;
  return ask || (notePhotos(n).length ? "" : null);
}

const fileOf = (vault: string) => join(vault, ".vault-chat", "local", "notes-to-agent.json");

/** The notes that newly ask the agent something, marking every note seen. The first call only marks. */
export function newNotesForAgent(vault: string, notes: NoteLike[]): NoteAsk[] {
  let seen: Set<string> | null = null;
  try {
    seen = new Set((JSON.parse(readFileSync(fileOf(vault), "utf8")).seen ?? []) as string[]);
  } catch {
    seen = null;
  }
  const first = seen === null;
  const s = seen ?? new Set<string>();
  const out: NoteAsk[] = [];
  for (const n of notes) {
    if (s.has(n.id)) continue;
    s.add(n.id);
    const ask = first ? null : addressedAsk(n);
    if (ask === null) continue;
    const photos = notePhotos(n);
    const to = typeof n.to === "string" && n.to.trim() ? n.to.trim() : "";
    out.push({ id: n.id, ask, ...(to ? { to } : {}), ...(photos.length ? { photos } : {}) });
  }
  if (first || out.length || s.size !== (seen?.size ?? -1)) {
    mkdirSync(join(vault, ".vault-chat", "local"), { recursive: true });
    writeFileSync(fileOf(vault), JSON.stringify({ seen: [...s].slice(-2000) }));
  }
  return out;
}
