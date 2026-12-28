// The ongoing-work line: one quiet line above the composer of a conversation
// that is blocked, or done with the verifier's verdict ("Blocked · $1.20").
// Built only from the conversation's meta fields (`state`, `verdict`,
// `costUsd`). A chat waiting on a reminder the agent set itself, or on a ship,
// shows nothing (Carl, 12-25: no background work in the chat); a wait he needs
// to know of (the usage limit, a retry) has its own line in the chat.
import type { Conversation } from "./conversations";

export type OngoingTone = "waiting" | "blocked" | "done";
export type Ongoing = { tone: OngoingTone; label: string; cost?: string };

export function formatCost(usd: number | undefined): string | undefined {
  if (typeof usd !== "number" || !(usd > 0)) return undefined;
  return usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`;
}

/** Null when there is nothing to say. `verdict`: a finished
 *  conversation's Done verdict shows here too (one of Carl's open choices). */
export function ongoingWork(
  c: Pick<Conversation, "state" | "costUsd"> & { verdict?: Conversation["verdict"] },
  verdict = false,
): Ongoing | null {
  const cost = formatCost(c.costUsd);
  switch (c.state) {
    case "done": {
      const v = verdict ? c.verdict : undefined;
      if (!v) return null;
      const note = (v.notes ?? []).find((n) => n && n.trim());
      const word = v.verdict === "pass" ? "verifier passed" : v.verdict === "fail" ? "verifier failed" : "verifier unsure";
      return { tone: v.verdict === "pass" ? "done" : v.verdict === "fail" ? "blocked" : "waiting", label: `Done · ${word}${note ? ` — ${note.trim()}` : ""}`, cost };
    }
    // A running turn already shows in the chat itself (the streaming reply):
    // no separate "Working" line.
    case "blocked":
      return { tone: "blocked", label: "Blocked", cost };
    default:
      return null;
  }
}

/** The line as plain text: "Blocked · $1.20". */
export function ongoingText(o: Ongoing): string {
  return [o.label, o.cost].filter(Boolean).join(" · ");
}
