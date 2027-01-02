// A system line as the chat words it: what it is (its icon) and its text, with no emoji. The lines are kept as the box
// wrote them (some with an emoji in front, src/convlog/view.ts engineLine), so old and new ones read alike.
import type { ChatMessage } from "../../store";

/** check: done; x: failed; clock: a reminder or another wake; handoff: work another chat handed here. */
export type NoticeIcon = "check" | "x" | "clock" | "handoff";

const MARK = /^\s*(⏰|↻|↗|⚠|❌|✅)\uFE0F?\s*/u;

/** `icon` null: a notice of the chat's own (a voice call's end, a failed request), not of the box's work. */
export function noticeLook(m: Pick<ChatMessage, "role" | "content" | "failed">): { icon: NoticeIcon | null; text: string } {
  const mark = MARK.exec(m.content)?.[1] ?? "";
  const text = m.content.replace(MARK, "").replace(/^Wake: /, "").trim();
  // A ship that runs where Carl uses it now (server/engine/engine.ts tickLandings).
  if (/^Shipped: /.test(text)) return { icon: "check", text };
  if (m.role !== "user" && mark !== "⏰" && mark !== "↻") return { icon: null, text };
  if (mark === "↗") return { icon: "handoff", text };
  if (/^Shipped to main: /.test(text)) return { icon: "check", text };
  if (/^(Ship failed|Shipped to main, but)/.test(text)) return { icon: "x", text };
  // Lines from before the box said how a ship ended: only its name is there.
  const ship = /^Ship result for (.+?)( is in|: none after the wait)$/.exec(text);
  if (ship) return { icon: "clock", text: ship[2] === " is in" ? `Ship result: ${ship[1]}` : `No ship result: ${ship[1]}` };
  if (m.failed || /^Worker (failed|NOT finished)\b/.test(text)) return { icon: "x", text };
  if (/^Worker finished\b/.test(text)) return { icon: "check", text };
  return { icon: "clock", text };
}
