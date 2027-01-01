// A page he is using is not swapped under him: its file changed (a worker's next version of a game he is playing), and
// the new version waits until the round is over or he has let go of it. A page may say when a round runs
// (vc.playing(true) / vc.playing(false), src/liveBridge.ts); one that says nothing is in use while his keys and pointer
// are on it. Used by both places a vault page runs: inline in a chat (src/InlineHtmlFrame.tsx), the viewer (HtmlView.tsx).
import { useLayoutEffect, useRef, useState } from "react";

export const PAGE_USE = "vcUse";
/** In the head of every page: his real input there, reported a few times a second. Plain ES5. */
export const PAGE_USE_SCRIPT = `<script data-vc-use>(function(){if(parent===window)return;var last=0;["keydown","keyup","pointerdown","pointerup","pointermove","input"].forEach(function(t){addEventListener(t,function(e){if(!e.isTrusted)return;var n=Date.now(),press=(t==="keydown"&&!e.repeat)||t==="pointerdown";if(!press&&n-last<400)return;last=n;try{parent.postMessage({${PAGE_USE}:press?"press":"move"},"*");}catch(x){}},{capture:true,passive:true});});})();</script>`;

export type PageUse = "press" | "move" | "play" | "over";
export const pageUse = (data: unknown): PageUse | null => {
  const u = (data as Record<string, unknown> | null)?.[PAGE_USE];
  return u === "press" || u === "move" || u === "play" || u === "over" ? u : null;
};

/** No input for this long: he has let go of the page (in a round the page told of: longer, he may be waiting it out). */
export const LET_GO_MS = 4_000;
export const LET_GO_PLAYING_MS = 10_000;
/** After a round he sees how it ended first; his next press brings the new version at once. */
export const ROUND_END_MS = 1_500;

/** How long the version he is using stays. One per loaded page. */
export class PageHold {
  private playing: boolean | null = null;
  private last = -Infinity;
  private overAt = 0;
  private released = false;
  use(what: PageUse, now: number): void {
    if (what === "over") {
      if (this.playing) this.overAt = now;
      this.playing = false;
      return;
    }
    if (what === "press" && this.playing === false) this.released = true;
    if (what === "play") {
      this.playing = true;
      this.released = false;
    }
    this.last = now;
  }
  /** Milliseconds until a new version may come in (0: now). */
  wait(now: number): number {
    if (this.released) return 0;
    const until = this.playing === false ? this.overAt + ROUND_END_MS : this.last + (this.playing ? LET_GO_PLAYING_MS : LET_GO_MS);
    return Math.max(0, until - now);
  }
}

/** `doc`, or the version he is still using while a newer one waits. `key`: another page is never held back. `talks`: he is
 *  in a chat that is read aloud, whose workers change the page under his hands; otherwise it reloads at once. */
export function useHeldDoc(frame: () => HTMLIFrameElement | null | undefined, doc: string | null, key: string, talks: () => boolean): string | null {
  const at = useRef({ key, doc, hold: new PageHold() });
  const [, redraw] = useState(0);
  if (at.current.key !== key || at.current.doc === null || doc === null) {
    if (at.current.key !== key || at.current.doc !== doc) at.current = { key, doc, hold: new PageHold() };
  }
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const talksRef = useRef(talks);
  talksRef.current = talks;
  useLayoutEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const go = () => {
      clearTimeout(t);
      if (at.current.doc === doc) return;
      const ms = talksRef.current() ? at.current.hold.wait(Date.now()) : 0;
      if (ms > 0) {
        t = setTimeout(go, ms);
        return;
      }
      at.current = { key, doc, hold: new PageHold() };
      redraw((n) => n + 1);
    };
    const on = (e: MessageEvent) => {
      const use = pageUse(e.data);
      if (!use || e.source !== frameRef.current()?.contentWindow) return;
      at.current.hold.use(use, Date.now());
      go();
    };
    window.addEventListener("message", on);
    go();
    return () => {
      window.removeEventListener("message", on);
      clearTimeout(t);
    };
  }, [doc, key]);
  return at.current.doc;
}
