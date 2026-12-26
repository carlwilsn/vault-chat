// Captions of a call (Carl 12-09: "like closed captions on a show"; "I never want to read ahead of the voice"): while a
// voice says a reply, the chat shows only the words said so far, and only those: the reply's text gives way to the
// conversation's `saying` (server/engine said()), which holds exactly the text the voice was given (server/voiceBrain.ts
// sentToVoice), counted to the word the voice has reached by the TTS's own timings (voice-pipeline/bot.py _CuePost:
// ElevenLabs' word alignment; Kokoro, which has none, a clause at a time once its audio has played). What the reply
// shows rather than says (a table, an image, a block) is in that text at the word that introduces it (server/voiceBrain.ts
// captionSpan). Nothing here guesses ahead: the text shown is `saying.text` as it is, no interpolation, and the reply's
// own text never shows while the voice says it. A chat with no voice is unchanged.
type Msg = { role: string; content?: unknown; display?: string; system?: boolean; mid?: string; caption?: unknown; thinking?: unknown; toolCalls?: unknown[] };

/** What a voice has said of the reply now (the conversation's `saying`, server/engine said()). */
export type Saying = { text: string; at: number; ms: number; after: string | null; last?: string };

/** Whether a reply's record is what these captions said: all of them or, cut off, their beginning. */
const isRecordOf = (record: string, caption: string) => !!record.trim() && caption.trim().startsWith(record.trim());

/**
 * The chat as captions while a voice says its reply (Carl 12-01: the chat shows only what was already said, never the
 * reply ahead of the voice; 12-09: "like closed captions on a show"). `voice`: a voice reads this chat (a call, or a page reading it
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
  // The reply's record is in (what was said, server/engine said()) and `saying` clears a moment after it: the record is
  // those captions. Shown live again under it, the whole reply faded in a second time (Carl 12-26).
  const reply = messages.slice(at + 1, end).filter((m) => m.role === "assistant" && !m.system);
  if (caption && !live && !reply.some((m) => !m.caption && String(m.content ?? "").trim()) && reply.some((m) => m.caption && isRecordOf(String(m.content ?? ""), caption))) caption = "";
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
