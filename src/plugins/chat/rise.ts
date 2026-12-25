// A message Carl just sent rises into its place (0.28 s). Only that one: never the messages of a chat that opens, that
// scroll back in or that come from elsewhere. The box's own copy of it, a moment later, may be another element: it goes
// on from where the first was.
import type { ChatMessage } from "../../store";

const RISE = 280;
const sent = new Set<string>();
let going: { from: number; el: Element | null; text: string } | null = null;

export function riseSent(scroller: Element, messages: readonly ChatMessage[]): void {
  const now = performance.now();
  if (going && now - going.from >= RISE) going = null;
  let m: ChatMessage | undefined;
  for (let i = messages.length - 1; i >= 0 && i >= messages.length - 4; i--) if (messages[i]!.role === "user" && !messages[i]!.system && !messages[i]!.hidden) { m = messages[i]; break; }
  if (!m?.mid) return;
  if (m.boxPending && !sent.has(m.mid)) {
    sent.add(m.mid);
    going = { from: now, el: null, text: m.content };
  }
  if (!going || m.content !== going.text) return;
  const el = scroller.querySelector(`[data-message-id="${CSS.escape(m.mid)}"]`);
  if (!el || el === going.el || !el.animate || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  going.el = el;
  el.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: RISE, easing: "cubic-bezier(.2,.7,.2,1)" }).currentTime = now - going.from;
}
