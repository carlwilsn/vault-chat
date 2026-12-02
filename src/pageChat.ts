// A page follows the chat it is shown with (vc.chat.subscribe, src/liveBridge.ts): Carl's new lines and the agent's
// reply as it streams, so a page can speak and draw the reply while it is still being written, and stop when he sends
// something new. The events come from what the chat itself shows (the app's store; a test host's own view of the
// box's log), never a second stream:
//   {type: "user", id, text}                     Carl's new message (shown the moment he sends it)
//   {type: "reply", text, delta, reset?, initial?, ended?} the reply of the running turn so far; `delta` is what is
//                                                new (reset: the text was rewritten, `text` is the whole of it; initial:
//                                                what was already written when the page subscribed; ended: that reply's
//                                                turn is over)
//   {type: "done", text}                         the turn ended; `text` its whole reply
//   {type: "call", on}                           a voice call speaks this chat (on), or no longer
//   {type: "cue", k}                             the call's voice reached the k-th fenced data block of the reply
//   {type: "chat", id}                           which chat it follows (first, and again when the open chat changes)
// Shared by the app and its tests: no imports.

export type ChatSnapshot = {
  /** The chat's messages in order (role and text), as shown. */
  messages: readonly { id?: string; role: string; content?: unknown }[];
  /** The running turn's live text (not yet a message). */
  live: string;
  running: boolean;
  /** A voice call speaks this chat (the call is the voice: a page draws, it does not speak too). */
  call?: boolean;
  /** The call's voice reached the k-th page block of the reply now playing. */
  cue?: { k: number; at: number };
  /** A voice is still saying the reply (its captions run): on a call it plays on well after the turn has ended. */
  saying?: boolean;
};

export type PageChatEvent =
  | { type: "user"; id: string; text: string }
  | { type: "reply"; text: string; delta: string; reset?: boolean; initial?: boolean; ended?: boolean }
  | { type: "done"; text: string }
  | { type: "call"; on: boolean }
  | { type: "cue"; k: number }
  | { type: "chat"; id: string };

const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("") : "";

/** The reply since Carl's last message (or since his line `since`: nothing until it is in the chat, as a line sent while
 *  a turn runs waits in the queue, and the text streaming then is the old reply's): the agent's messages after it, then
 *  the live text. */
export function replyOf(s: ChatSnapshot, since?: { id: string; text: string }): string {
  let i = s.messages.length;
  while (i > 0 && s.messages[i - 1]!.role !== "user") i--;
  if (since) {
    let at = s.messages.length - 1;
    while (at >= 0 && !(s.messages[at]!.role === "user" && (s.messages[at]!.id === since.id || textOf(s.messages[at]!.content).trim() === since.text.trim()))) at--;
    if (at < 0) return "";
    i = at + 1;
    while (i < s.messages.length && s.messages[i]!.role === "user") i++;
  }
  // What the agent said: its replies, and the text beside its tool calls even when the chat folds it under Thought.
  // A reply already said (its record is its captions: src/convlog/reduce.ts saidReply) is never read again.
  const parts = s.messages.slice(i).filter((m) => m.role === "assistant" && !(m as { system?: boolean }).system && !(m as { caption?: unknown }).caption).map((m) => (textOf(m.content) || ((m as { said?: boolean }).said ? String((m as { thinking?: unknown }).thinking ?? "") : "")).trim());
  if (s.live.trim()) parts.push(s.live.trim());
  return parts.filter(Boolean).join("\n\n");
}

/** Feed it each snapshot of the chat; it says what is new since the last one. The first snapshot only sets the start
 *  (a page that subscribes mid-reply gets that reply so far as one `reply` event). */
export function chatFollower(emit: (e: PageChatEvent) => void): { update(s: ChatSnapshot): void } {
  let seen: Set<string> | null = null;
  let text = "";
  let running = false;
  let since: { id: string; text: string } | undefined;
  /** The reply that was streaming when he sent his line: its rest is not the answer to it. */
  let stale = "";
  /** The live text when he sent it (the old reply still streaming). */
  let staleLive = "";
  let call = false;
  let cueAt = 0;
  return {
    update(s) {
      if (!!s.call !== call) {
        call = !!s.call;
        emit({ type: "call", on: call });
      }
      if (s.cue && s.cue.at > cueAt) {
        const first = cueAt === 0 && !seen;
        cueAt = s.cue.at;
        if (!first) emit({ type: "cue", k: s.cue.k });
      }
      const users = s.messages.filter((m) => m.role === "user");
      if (!seen) {
        seen = new Set(users.map((m, i) => m.id ?? `#${i}`));
        running = s.running;
        text = replyOf(s);
        // The reply so far (initial), or the last one, ended (a page drawn again just after its turn ended goes on with it).
        // On a call the reply is still playing while the voice says it, though its turn may be over.
        const playing = running || (call && !!s.saying);
        if (text) emit({ type: "reply", text, delta: text, initial: true, ...(playing ? {} : { ended: true }) });
        // A board that comes up mid-reply on a call (shown at the voice's first block): the blocks the voice has reached.
        if (text && playing && call && s.cue) emit({ type: "cue", k: s.cue.k });
        return;
      }
      for (const [i, m] of users.entries()) {
        const id = m.id ?? `#${i}`;
        if (seen.has(id)) continue;
        seen.add(id);
        // A new line from him: the reply that follows is a new one.
        stale = replyOf(s) || text;
        staleLive = s.live.trim();
        text = "";
        since = { id, text: textOf(m.content) };
        emit({ type: "user", id, text: since.text });
      }
      let now = replyOf(s, since);
      // His line is answered before the chat shows it delivered (it waited in the queue while the old turn ended):
      // new live text that is not the old reply's is the answer.
      const live = s.live.trim();
      if (!now && since && s.running && live && !(staleLive && live.startsWith(staleLive.slice(0, 40))) && !stale.includes(live.slice(0, 40))) now = live;
      if (stale && now && (stale.startsWith(now.slice(0, 40)) || now.startsWith(stale.slice(0, 40)))) now = "";
      else if (now) stale = "";
      if (now !== text && (s.running || now.length > text.length || !now.startsWith(text))) {
        if (now.startsWith(text)) emit({ type: "reply", text: now, delta: now.slice(text.length) });
        else emit({ type: "reply", text: now, delta: now, reset: true });
        text = now;
      }
      if (running && !s.running) emit({ type: "done", text: now });
      running = s.running;
    },
  };
}
