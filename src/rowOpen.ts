// Which collapsible chat rows are open (a reply's tool calls and its Thought, a voice-ask's work, a job's output, a
// summary divider): state, not the DOM's <details> (report 28: the rows' toggle wrote the DOM only). The rows draw it
// (src/plugins/chat-rows/rows.tsx OpenRow) and Carl's click sets it; app/chat-rows reads it in `rows` and its toolRows
// action sets the same state.
// Keyed by chat too: a chat tile's rows open on their own, never the docked panel's or another tile's row at the same
// index. The transcript says whose rows these are (RowChat); no store here (the rows render without the app's store).
import { create } from "zustand";
import { createContext, createElement, useContext, type ReactNode } from "react";

/** The chat whose rows are drawn below (src/plugins/chat/Transcript.tsx: the panel's chat, or a chat tile's own). */
export const RowChat = createContext<string>("");

/** A row part's key: its chat, the message's index in it and which part ("tools", "thought", "voice-ask", "job",
 *  "divider"; "steps": the run of steps that starts there, "call:<n>": the message's n-th tool call inside it). */
export const rowKey = (index: number | undefined, part: string, chat: string | null): string | null =>
  typeof index === "number" ? `${chat ?? ""}|${index}:${part}` : null;

export const useRowOpen = create<{ open: Record<string, boolean> }>(() => ({ open: {} }));

export function setRowOpen(key: string, open: boolean): void {
  if (!!useRowOpen.getState().open[key] === open) return;
  useRowOpen.setState((s) => ({ open: { ...s.open, [key]: open } }));
}

/** The parts of the row at `index` of `chat` that are open now. */
export function rowOpenParts(index: number, chat: string | null): string[] {
  const o = useRowOpen.getState().open;
  const pre = `${chat ?? ""}|${index}:`;
  return Object.keys(o).filter((k) => o[k] && k.startsWith(pre)).map((k) => k.slice(pre.length));
}

/** A collapsible row part: a <details> whose open is this state (a click sets it; the state opens it). */
export function OpenRow({ index, part, className, attrs, children }: { index?: number; part: string; className?: string; attrs?: Record<string, unknown>; children: ReactNode }) {
  const key = rowKey(index, part, useContext(RowChat));
  const open = useRowOpen((s) => (key ? !!s.open[key] : false));
  return createElement(
    "details",
    {
      className,
      ...(attrs ?? {}),
      ...(key ? { open } : {}),
      onToggle: (e: { currentTarget: HTMLDetailsElement }) => key && setRowOpen(key, e.currentTarget.open),
    },
    children,
  );
}
