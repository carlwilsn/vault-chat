// The parts of a box-run (or local) conversation the chat shows beside the
// text: the model's thinking, the Done verifier's verdict and what a reply cost. Quiet, in the chat's own
// vocabulary (the tool-call summary line, the plan card, the system line).
// Where Carl has a presentation choice to make, uiChoices.ts picks the option.
import { OpenRow } from "./rowOpen";
import { ChevronDown } from "lucide-react";
import type { Conversation } from "./conversations";
import type { ChatMessage } from "./store";
import { cn } from "./lib/utils";
import { formatCost } from "./ongoingWork";
import { uiChoice } from "./uiChoices";

export type Verdict = NonNullable<Conversation["verdict"]>;

// ---------------------------------------------------------------- thinking

/** The reply's thinking: a collapsed "Thought" line (click to read). */
export function Thought({ text, index }: { text: string; index?: number }) {
  if (!text.trim()) return null;
  return (
    <OpenRow index={index} part="thought" className="group" attrs={{ "data-el": "thinking" }}>
      <summary className="flex items-center gap-1.5 text-[11px] text-muted-foreground cursor-pointer hover:text-foreground list-none select-none">
        <ChevronDown className="h-3 w-3 transition-transform group-open:rotate-0 -rotate-90" />
        <span>Thought</span>
      </summary>
      <div className="mt-1.5 pl-4 border-l border-border text-[11.5px] leading-relaxed text-muted-foreground/80 whitespace-pre-wrap max-h-60 overflow-auto">{text}</div>
    </OpenRow>
  );
}

/** A legacy duplicate: the per-child "Subagent" record an older engine added beside the `subagent` call. */
export function isLegacySubagentRecord(t: { id?: string; name: string }): boolean {
  return t.name === "Subagent" && typeof t.id === "string" && t.id.startsWith("sub-");
}

// ---------------------------------------------------------------- verdict, cost

export function verdictText(v: Verdict): string {
  const word = v.verdict === "pass" ? "passed" : v.verdict === "fail" ? "failed" : "unsure";
  const note = (v.notes ?? []).find((n) => n && n.trim());
  return `Verifier ${word}${note ? ` — ${note.trim()}` : ""}`;
}

/** The Done verifier's verdict as the thread's last line ("thread" option). */
export function VerdictLine({ verdict }: { verdict: Verdict }) {
  return (
    <div
      data-el="verdict"
      data-verdict={verdict.verdict}
      className={cn("flex items-center justify-center gap-2 py-2 text-[11px]", verdict.verdict === "fail" ? "text-destructive" : "text-muted-foreground")}
    >
      <div className="h-px w-8 bg-border" />
      <span className="flex items-center gap-1.5 min-w-0">
        <span className={cn("inline-flex h-1.5 w-1.5 rounded-full shrink-0", verdict.verdict === "pass" ? "bg-emerald-600" : verdict.verdict === "fail" ? "bg-destructive" : "bg-muted-foreground/50")} />
        <span className="truncate">Done · {verdictText(verdict)}</span>
      </span>
      <div className="h-px w-8 bg-border" />
    </div>
  );
}

/** One reply's cost, quietly under it ("reply" option). */
export function ReplyCost({ m }: { m: ChatMessage }) {
  const usd = typeof m.costUsd === "number" ? m.costUsd : m.usage?.costUsd;
  const c = formatCost(usd);
  if (!c || uiChoice("cost") !== "reply") return null;
  return (
    <div className="text-[10.5px] text-muted-foreground/70 tabular-nums" data-el="reply-cost">
      {c}
    </div>
  );
}
