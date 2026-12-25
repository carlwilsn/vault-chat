import { hostToolName } from "./mcpNames";

export const REVIEW_TOOL = "ReadyForReview";
/** Between Carl's answer and what the server did with it, in an old review's result (his line is only the answer). */
export const OUTCOME_SEP = "\n\n---\n";

/** The question tool old chats hold (removed 2026-12-25: the agent asks in its reply): read to show those, never offered. */
const PAST_ASK = "AskUser";
export const isPastAsk = (toolName: string | undefined): boolean => !!toolName && hostToolName(toolName) === PAST_ASK;

/** Carl's answer in an old question's or review's result ("Carl answered: …"), without what the server did after; null when none. */
export function answerOf(toolName: string | undefined, result: string): string | null {
  if (!isPastAsk(toolName) && !(toolName && hostToolName(toolName) === REVIEW_TOOL)) return null;
  const m = /^Carl answered: ([\s\S]*)$/.exec(result);
  if (!m) return null;
  return m[1]!.split(OUTCOME_SEP)[0]!.trim();
}
