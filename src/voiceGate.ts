// A reply read aloud by a page (vc.speak.follow, src/liveBridge.ts) shows each fenced block in the chat no earlier than
// the page draws it: the page says how many of the reply's blocks it has drawn (op "chat-drawn"), and the chat hides
// the reply's later blocks until then. Seen 2026-12-01 (tutor-chat-v2.mp4): the chat showed the lesson's math and code
// while the voice was still sentences behind. No gate (no page reading that chat, or the voice was stopped): all shows.
import { useSyncExternalStore } from "react";
import { embedLines } from "./convlog/reduce";

/** chat id (or "active": a viewer page following whichever chat is open) -> blocks drawn of the reply being read. */
const gates = new Map<string, number>();
const subs = new Set<() => void>();
const drops = new Map<string, ReturnType<typeof setTimeout>>();
/** A page's frame drawn anew (its turn ended, the row was redrawn) says again within this: no flash of every block. */
const KEEP_MS = 2_000;

function changed(): void {
  for (const f of subs) f();
}

/** n: the blocks drawn so far (a number); null: no gate. */
export function setDrawn(chat: string, n: number | null): void {
  const d = drops.get(chat);
  if (d) {
    clearTimeout(d);
    drops.delete(chat);
  }
  if (n === null ? !gates.has(chat) : gates.get(chat) === n) return;
  if (n === null) gates.delete(chat);
  else gates.set(chat, Math.max(0, Math.floor(n)));
  changed();
}

/** The page that read it is gone: the gate goes too, unless a frame of it says again soon. */
export function dropDrawnSoon(chat: string): void {
  if (!gates.has(chat) || drops.has(chat)) return;
  drops.set(chat, setTimeout(() => {
    drops.delete(chat);
    setDrawn(chat, null);
  }, KEEP_MS));
}

export function drawnOf(chat: string | null, activeChat: string | null): number | null {
  if (!chat) return null;
  return gates.get(chat) ?? (chat === activeChat ? (gates.get("active") ?? null) : null);
}

export function useDrawn(chat: string | null, activeChat: string | null): number | null {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => void subs.delete(f);
    },
    () => drawnOf(chat, activeChat),
    () => drawnOf(chat, activeChat),
  );
}

const OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** src with its fenced blocks from the keep-th on (counting from `from`, the blocks before it in the reply) taken out;
 *  seen: the blocks it has (an unclosed one counts: the page draws it when it closes). */
export function gateFences(src: string, keep: number, from = 0): { text: string; seen: number } {
  const lines = src.split("\n");
  const out: string[] = [];
  let k = from;
  for (let i = 0; i < lines.length; i++) {
    const m = OPEN.exec(lines[i]!);
    if (!m) {
      out.push(lines[i]!);
      continue;
    }
    const close = new RegExp(`^ {0,3}${m[1]![0] === "~" ? "~" : "`"}{${m[1]!.length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j]!)) j++;
    if (k < keep) out.push(...lines.slice(i, j + 1));
    k++;
    i = j;
  }
  return { text: out.join("\n"), seen: k - from };
}

type Msg = { role: string; content?: unknown; display?: string; system?: boolean; mid?: string; caption?: unknown; thinking?: unknown; toolCalls?: unknown[] };

/** The chat as shown while a page reads its last reply: that reply's messages (after his last line) and the live text
 *  without the blocks the page has not drawn yet. Unchanged (the same objects) with no gate. */
export function gateReply<M extends Msg>(messages: readonly M[], live: string, drawn: number | null): { messages: readonly M[]; live: string } {
  if (drawn === null) return { messages, live };
  let i = messages.length;
  while (i > 0 && messages[i - 1]!.role !== "user") i--;
  let seen = 0;
  let out: M[] | null = null;
  for (let j = i; j < messages.length; j++) {
    const m = messages[j]!;
    if (m.role !== "assistant" || m.system) continue;
    const src = m.display ?? (typeof m.content === "string" ? m.content : "");
    if (!src) continue;
    const g = gateFences(src, drawn, seen);
    seen += g.seen;
    if (g.text !== src) (out ??= messages.slice())[j] = { ...m, display: g.text };
  }
  const l = live ? gateFences(live, drawn, seen).text : live;
  return { messages: out ?? messages, live: l };
}

/** What a voice has said of the reply now (the conversation's `saying`, server/engine said()). */
export type Saying = { text: string; at: number; ms: number; after: string | null; last?: string };

/** The captions shown at `now`: every piece before the last, and the last word by word as its sound goes (its first
 *  word when it starts; `seenAt`: when this piece reached the screen). */
export function captionAt(s: Saying, seenAt: number, now: number): string {
  const last = (s.last ?? "").trim();
  if (!last || !s.ms || !s.text.endsWith(last)) return s.text;
  const words = last.split(/\s+/);
  const k = Math.max(1, Math.min(words.length, Math.ceil((words.length * (now - seenAt)) / s.ms)));
  const head = s.text.slice(0, s.text.length - last.length).trim();
  return [head, words.slice(0, k).join(" ")].filter(Boolean).join(" ");
}

/**
 * The chat as captions while a voice says its reply (Carl 12-01: the chat shows only what was already said, never the
 * reply ahead of the voice, never a board's raw blocks). `voice`: a voice reads this chat (a call, or a page reading it
 * aloud). The reply's text messages give way to one caption (what was said so far); a reply already said shows its
 * record (its `caption` mark) as it is. Unchanged (the same objects) with no voice.
 */
export function captionReply<M extends Msg>(messages: readonly M[], live: string, saying: Saying | null | undefined, caption: string, voice: boolean): { messages: readonly M[]; live: string } {
  if (!saying && !voice) return { messages, live };
  let at = -1;
  if (saying?.after) for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === "user" && messages[i]!.mid === saying.after) { at = i; break; }
  if (at < 0) for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === "user" && !messages[i]!.system) { at = i; break; }
  let end = messages.length;
  for (let i = at + 1; i < messages.length; i++) if (messages[i]!.role === "user" && !messages[i]!.system) { end = i; break; }
  // The pages the reply shows stay (the board the voice draws on is one): only its words give way to the captions.
  const embeds: string[] = [];
  for (let i = at + 1; i < end; i++) {
    const m = messages[i]!;
    if (m.role === "assistant" && !m.system && !m.caption) for (const l of embedLines(typeof m.content === "string" ? m.content : "")) if (!embeds.includes(l)) embeds.push(l);
  }
  if (end === messages.length) for (const l of embedLines(live)) if (!embeds.includes(l)) embeds.push(l);
  const head = embeds.join("\n\n");
  caption = [head, caption].filter(Boolean).join("\n\n");
  const out: M[] = [];
  let placed = false;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const inReply = i > at && i < end && m.role === "assistant" && !m.system && !m.caption;
    if (!inReply) {
      out.push(m);
      continue;
    }
    const text = !placed ? caption : "";
    placed = true;
    // A message with reasoning or tool calls keeps them; its text is the caption (or nothing).
    if (text || m.thinking || (m.toolCalls && m.toolCalls.length)) out.push({ ...m, content: text, display: text });
  }
  // The reply is still only the live text: the captions stay there (the page it shows is not drawn anew when the
  // message lands).
  if (!placed && end === messages.length) return { messages: out, live: caption };
  if (!placed && caption) out.splice(out.findIndex((m) => m === messages[end]), 0, { role: "assistant", content: caption, display: caption, mid: "saying" } as unknown as M);
  return { messages: out, live: end === messages.length ? "" : live };
}
