// The ongoing-work line (see ongoingWork.ts), above the composer. The dot: red =
// blocked, green = the verifier passed, grey = it was unsure.
import type { Conversation } from "./conversations";
import { ongoingWork, ongoingText, type OngoingTone } from "./ongoingWork";
import { cn } from "./lib/utils";

function Dot({ tone }: { tone: OngoingTone }) {
  const color = tone === "blocked" ? "bg-destructive" : tone === "done" ? "bg-emerald-600" : "bg-muted-foreground/50";
  return <span className={cn("inline-flex h-1.5 w-1.5 rounded-full shrink-0", color)} />;
}

export function OngoingLine({
  conversation,
  size = "row",
  className,
  verdict = false,
}: {
  conversation: Pick<Conversation, "state" | "costUsd" | "verdict">;
  size?: "row" | "chat";
  className?: string;
  /** Show a finished conversation's Done verdict here. */
  verdict?: boolean;
}) {
  const o = ongoingWork(conversation, verdict);
  if (!o) return null;
  return (
    <div
      className={cn(
        "flex items-center gap-1.5 min-w-0",
        size === "chat" ? "text-[11px]" : "text-[10.5px]",
        o.tone === "blocked" ? "text-destructive" : "text-muted-foreground",
        className,
      )}
      data-ongoing={o.tone}
      {...(o.tone === "done" || conversation.state === "done" ? { "data-el": "verdict" } : {})}
    >
      <Dot tone={o.tone} />
      <span className="truncate tabular-nums">{ongoingText(o)}</span>
    </div>
  );
}
