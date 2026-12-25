// The words that say what the agent is doing (the "Word" look Carl chose 12-25): a light passes through them while it
// works, one phrase fades into the next, and they settle into "2 steps". One line, always as tall, so nothing around
// it moves. The words can pass from one row to another (Thinking on its own, then on the run of steps that starts in
// its place): the second goes on from the first instead of starting over.
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { RowChat } from "../../rowOpen";
import { cn } from "../../lib/utils";

/** The line such words stand on: a step line's small type, whatever it says. */
export const LINE = "max-w-full text-[11px] text-muted-foreground";
/** A phrase stays at least this long: quick calls one after another read as words, not a flicker. */
const HOLD = 450;
/** Thinking after a call shows once it lasts: from one call to the next the words go straight over. */
const PAUSE = 800;
/** The wave's period (App.css vc-words): every line of words is on the same clock. */
const WAVE = 1500;
const now = () => (typeof performance === "undefined" ? Date.now() : performance.now());

/** The words each chat shows while it works; `gone`: when they left the screen (0: still there). */
const showing = new Map<string, { text: string; gone: number }>();

function useHeld(text: string, live: boolean): string {
  const [held, setHeld] = useState(text);
  const since = useRef(0);
  useLayoutEffect(() => {
    if (!live) since.current = 0;
    if (held === text) return;
    const go = () => {
      since.current = now();
      setHeld(text);
    };
    const wait = live && since.current ? Math.max(HOLD - (now() - since.current), text === "Thinking" ? PAUSE : 0) : 0;
    if (wait <= 0) return go();
    const t = setTimeout(go, wait);
    return () => clearTimeout(t);
  }, [text, live, held]);
  return live ? held : text;
}

export function Words({ text, live, className, el }: { text: string; live: boolean; className?: string; /** Its data-el. */ el?: string }) {
  const chat = useContext(RowChat);
  const shown = useHeld(text, live);
  const at = useRef<{ key: number; text: string; live: boolean; from: string; enter: boolean; delay: number } | null>(null);
  if (!at.current) {
    const was = live ? showing.get(chat) : undefined;
    const near = !!was && (!was.gone || now() - was.gone < 400);
    at.current = { key: 0, text: shown, live, from: near && was!.text !== shown ? was!.text : "", enter: live && !(near && was!.text === shown), delay: -(now() % WAVE) };
  } else if (at.current.text !== shown || at.current.live !== live) {
    const c = at.current;
    at.current = { key: c.key + 1, text: shown, live, from: c.text !== shown ? c.text : "", enter: c.text !== shown, delay: -(now() % WAVE) };
  }
  const c = at.current;
  const [left, setLeft] = useState(-1);
  useEffect(() => {
    if (!live) return;
    const mine = { text: shown, gone: 0 };
    showing.set(chat, mine);
    return () => void (mine.gone = now());
  }, [chat, shown, live]);
  return (
    <span className={cn("relative min-w-0 whitespace-nowrap", className)} data-el={el}>
      <span key={c.key} className={cn("block truncate", c.live && "vc-words", c.enter && "vc-words-in")} style={c.live ? { animationDelay: c.enter ? `0s, ${Math.round(c.delay)}ms` : `${Math.round(c.delay)}ms` } : undefined}>
        {c.text}
      </span>
      {c.from && left !== c.key && (
        <span key={`${c.key}-out`} aria-hidden className="vc-words-out" onAnimationEnd={() => setLeft(c.key)}>
          {c.from}
        </span>
      )}
    </span>
  );
}
