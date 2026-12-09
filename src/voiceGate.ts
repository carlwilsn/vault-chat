// A reply read aloud by a page (vc.speak.follow, src/liveBridge.ts) shows each fenced block in the chat no earlier than
// the page draws it: the page says how many of the reply's blocks it has drawn (op "chat-drawn"), and the chat hides
// the reply's later blocks until then. Seen 2026-12-01: the chat showed a reply's math and code while the voice was
// still sentences behind. No gate (no page reading that chat, or the voice was stopped): all shows.
import { useSyncExternalStore } from "react";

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
