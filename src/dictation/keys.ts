// The dictation keys on the window (./hold.ts decides): Alt+Space, and Space while hold to talk is on. What is ours is
// kept from the page and from Windows.
import { hearAltSpace } from "./altSpace";
import { Hold, type HoldAct } from "./hold";
import { cancelDictation, dictationBlocked, dictationState, startDictation, stopDictation, watchDictation } from "./session";
import { handsFree, setHandsFree, setTalk, talkOn, watchTalk } from "./talk";
import { placeWithCursor, type Place } from "./target";

/** A held key repeats; once it has, a silence this long means it is up and its release was lost. */
const REPEAT_GAP_MS = 1500;

export function startDictationKeys(): () => void {
  const hold = new Hold();
  /** Where the cursor was at the press. */
  let place: Place | null = null;
  let due: ReturnType<typeof setTimeout> | undefined;
  let repeat: ReturnType<typeof setTimeout> | undefined;
  const run = (acts: HoldAct[]) => {
    for (const a of acts) {
      if (a === "toggle") setTalk();
      else if (a === "space") place?.type(" ");
      else if (a === "cancel") cancelDictation();
      else if (a === "end") void stopDictation();
      // (It may have ended since the press: no microphone.)
      else if (a === "free") dictationState().on && setHandsFree(true);
      // The cursor left the text, or a call began, since the press.
      else if (dictationBlocked()) hold.ended();
      else startDictation();
    }
    clearTimeout(due);
    if (hold.waits !== null) due = setTimeout(() => run(hold.due()), hold.waits);
    if (hold.phase !== "talking") clearTimeout(repeat);
  };
  const now = { can: () => talkOn() && !dictationBlocked(), free: handsFree };
  const lost = () => run(hold.lost(performance.now()));
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    const down = e.type === "keydown";
    const space = e.code === "Space";
    // (Another key pressed during a hold ends Space's repeats: then their silence says nothing.)
    if (down) clearTimeout(repeat);
    if (down && e.repeat) {
      if (space && hold.phase === "talking") repeat = setTimeout(lost, REPEAT_GAP_MS);
      if (!space || hold.phase === "idle" || hold.phase === "tapped") return;
    }
    const r = hold.key({ type: down ? "down" : "up", code: e.code, alt: e.altKey, other: e.ctrlKey || e.shiftKey || e.metaKey, repeat: e.repeat, at: e.timeStamp }, now);
    if (r.ours) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    if (e.repeat) return;
    run(r.acts);
    if (down && space && hold.phase === "pending") place = placeWithCursor();
  };
  // A click may move the cursor: the space he typed goes in first, where he typed it.
  const onPointer = (e: PointerEvent) => run(hold.typed(e.timeStamp));
  const onHide = () => document.hidden && lost();
  const offs = [watchDictation(() => !dictationState().on && hold.ended()), watchTalk(() => !talkOn() && hold.phase !== "idle" && hold.phase !== "spent" && lost()), hearAltSpace(() => run(hold.chord(performance.now())))];
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKey, true);
  window.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("blur", lost);
  document.addEventListener("visibilitychange", onHide);
  return () => {
    offs.forEach((off) => off());
    lost();
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", onKey, true);
    window.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("blur", lost);
    document.removeEventListener("visibilitychange", onHide);
  };
}
