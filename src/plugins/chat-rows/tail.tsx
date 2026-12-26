// The chat's live tail as rows (src/chatRows.ts): what shows under the transcript while the agent works, moved here
// unchanged from ChatPane.tsx and registered as the built-in renderers of four kinds:
//   live-tool           the turn's running tool call in plain words (in a run of steps, the run's own row says it)
//   reasoning           the reasoning as it streams (until the reply's text starts)
//   stream              the reply as it streams
//   thinking-indicator  "Thinking" where nothing else says it works: before the first step or text, and under a reply
//                       whose text has stopped coming
// An in-process page draws any of them its own way (api.host.chat.row("stream", …)); app/chat-rows offers them (renderers,
// and the tail on screen now as its `live` state).
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { StreamingMarkdown } from "../../Markdown";
import type { LiveTool } from "../../store";
import { cn } from "../../lib/utils";
import { registerBuiltin } from "../../chatRows";
import { RowChat } from "../../rowOpen";
import { WordFade } from "../../wordFade";
import { Row, chatComponents } from "./rows";
import { workingWords } from "./phrase";
import { LINE, Words } from "./words";

type Live = { silent: boolean; activeTool?: string; streaming: boolean; reasoning: boolean; liveChars: number; place: Place };
/** Where the turn stands now: on a run of steps (its row says it), under a reply's text, or on a row of its own. */
export type Place = "steps" | "text" | "row";

/** What streams now: the tail's rows (each drawn by its kind's renderer). `inRun`: the tool calls and the reasoning are
 *  drawn in the run of steps above (./rows.tsx StepsRun), not here. */
export function LiveTail({ text, reasoning, tools, busy, inRun, place }: { text: string; reasoning: string; tools: LiveTool[]; busy: boolean; inRun?: { tools: boolean; reasoning: boolean }; place?: Place }) {
  // Text already there when this chat came on screen was not just written: it does not fade in.
  const chat = useContext(RowChat);
  // `reply`: one more for each reply, so the next one is never taken for the last one grown.
  const seen = useRef({ chat, before: !!text, start: "", reply: 0 });
  const at = seen.current;
  if (at.chat !== chat) seen.current = { chat, before: !!text, start: text.slice(0, 24), reply: at.reply + 1 };
  else {
    if (!text) at.before = false;
    else if (!text.startsWith(at.start)) {
      at.before = false;
      at.reply++;
    }
    at.start = text.slice(0, 24);
  }
  const live: Live | null = busy
    ? {
        silent: !text && !reasoning && tools.length === 0,
        activeTool: tools.find((t) => !t.result)?.name,
        streaming: !!text,
        reasoning: !!reasoning && !text,
        liveChars:
          text.length +
          reasoning.length +
          tools.reduce(
            (n, t) =>
              n +
              // Prefer the live char count from streaming tool-input
              // deltas; fall back to the finalized input size once
              // the tool-call resolves (and inputChars is 0/undefined).
              (t.inputChars && t.inputChars > 0 ? t.inputChars : t.input ? JSON.stringify(t.input).length : 0) +
              (t.result ? t.result.length : 0),
            0,
          ),
        place: text ? "text" : tools.length > 0 || reasoning ? "steps" : (place ?? "row"),
      }
    : null;
  return (
    <>
      {(text || (reasoning && !inRun?.reasoning) || (tools.length > 0 && !inRun?.tools)) && (
        <div className="space-y-2">
          {tools.length > 0 && !inRun?.tools && <Row kind="live-tool" props={{ tools }} data={{ kind: "live-tool", tools }} />}
          {reasoning && !text && !inRun?.reasoning && <Row kind="reasoning" props={{ text: reasoning }} data={{ kind: "reasoning", text: reasoning }} />}
          {text && <Row key={seen.current.reply} kind="stream" props={{ text, before: seen.current.before }} data={{ kind: "stream", text }} />}
        </div>
      )}
      {live && <Row kind="thinking-indicator" props={live} data={{ kind: "thinking-indicator", live }} />}
    </>
  );
}

/** The reply as it streams. Finished blocks render once each with the full pipeline; only the open tail re-renders per
 *  flush (re-rendering the whole growing reply every flush was O(N²) and locked the main thread). */
function StreamRow({ text, before = false }: { text: string; /** It was there when the chat came on screen. */ before?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const fade = useRef<WordFade | null>(null);
  useLayoutEffect(() => {
    fade.current = new WordFade(ref.current!, before);
    return () => fade.current?.end();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => fade.current?.see(), [text]);
  return (
    <div ref={ref} className="prose-chat text-foreground/95" data-el="stream">
      <StreamingMarkdown text={text} components={chatComponents} />
    </div>
  );
}

/** The turn's tool calls as one line of plain words: the running one, else Thinking. In a run of steps its own row says
 *  it (./rows.tsx StepsRun); this one is for a chat whose runs are drawn some other way. */
function LiveToolTicker({ tools }: { tools: LiveTool[] }) {
  if (!tools.length) return null;
  return <div className="flex overflow-hidden"><Words text={workingWords(tools)} live el="live-tool" className={LINE} /></div>;
}

function ReasoningStream({ text }: { text: string }) {
  const [open, setOpen] = useState(true);
  const tailRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && tailRef.current) {
      tailRef.current.scrollTop = tailRef.current.scrollHeight;
    }
  }, [text, open]);
  return (
    <div data-el="live-thinking" className="rounded-md border border-border/40 bg-muted/30 text-[11.5px]">
      <button data-offer="app/chat-rows.toolRows" onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 w-full px-2.5 py-1 text-muted-foreground hover:text-foreground">
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3 rotate-180" />}
        <span className="italic">Thinking…</span>
      </button>
      {open && (
        <div ref={tailRef} className="px-2.5 pb-2 max-h-40 overflow-auto whitespace-pre-wrap text-muted-foreground/80 leading-relaxed">
          {text}
        </div>
      )}
    </div>
  );
}

/** How long the reply stands still before the words come back under it. */
const STILL = 1200;

/** Whether nothing new came for a while (`grown`: how much there is); once it says so, until more comes. */
function useStill(grown: number, on: boolean): boolean {
  const [still, setStill] = useState(false);
  const most = useRef(grown);
  useEffect(() => {
    if (!on) {
      most.current = 0;
      setStill(false);
      return;
    }
    const more = grown > most.current;
    most.current = grown;
    if (more) setStill(false);
    else if (still) return;
    const t = setTimeout(() => setStill(true), STILL);
    return () => clearTimeout(t);
  }, [grown, on]); // eslint-disable-line react-hooks/exhaustive-deps
  return still;
}

/** Thinking, where nothing else says the agent is working. In a place of its own it is a row, as tall as the run of
 *  steps that takes its place. Under a reply it shows only once the text has stood still, in the
 *  room the thread keeps at its end, over the fade above the composer: it comes and goes without moving anything. */
export function ThinkingIndicator({ liveChars = 0, streaming, place = streaming ? "text" : "row" }: Partial<Live>) {
  const still = useStill(liveChars, place === "text");
  if (place === "steps" || (place === "text" && !still)) return null;
  return (
    <div className={cn("flex w-full overflow-hidden", place === "text" && "absolute z-[1] !mt-2.5")} data-el="live-thinking" {...(streaming ? {} : { "data-silent": "" })}>
      <Words text="Thinking" live className={LINE} />
    </div>
  );
}

registerBuiltin("live-tool", LiveToolTicker);
registerBuiltin("reasoning", ReasoningStream);
registerBuiltin("stream", StreamRow);
registerBuiltin("thinking-indicator", ThinkingIndicator);
