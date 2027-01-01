// The dictation key before Alt+Space, Win+Alt, on the window (./chord.ts decides): only while Alt+Space can't be had, in a
// native app from before src-tauri/src/alt_space.rs or with another program holding it. To go once no such app is left. Both keys are kept from the page and from Windows while
// they are ours: unprevented, letting go of Alt puts the cursor in the window's own menu (seen on Windows, 2026-12-25).
import { altSpaceReady } from "./altSpace";
import { Chord, type ChordAct } from "./chord";
import { cancelDictation, dictationBlocked, dictationState, startDictation, stopDictation, watchDictation } from "./session";

/** A held key repeats; once it has, a silence this long means it is up and its release was lost. */
const REPEAT_GAP_MS = 1500;

export function startOldKeys(): () => void {
  const chord = new Chord();
  let repeat: ReturnType<typeof setTimeout> | undefined;
  const act = (a: ChordAct | null) => {
    if (a === "start") startDictation();
    else if (a === "end") void stopDictation();
    else if (a === "cancel") cancelDictation();
  };
  const lost = () => act(chord.lost());
  const onKey = (e: KeyboardEvent) => {
    const down = e.type === "keydown";
    clearTimeout(repeat);
    if (chord.held && down && e.repeat) repeat = setTimeout(lost, REPEAT_GAP_MS);
    if (down && e.repeat && !/^(Alt|Meta)$/.test(e.key)) return;
    const r = chord.key({ type: down ? "down" : "up", key: e.key, code: e.code, alt: e.altKey, meta: e.metaKey, other: e.ctrlKey || e.shiftKey, at: e.timeStamp }, () => !altSpaceReady() && !dictationBlocked());
    if (r.ours) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    act(r.act);
  };
  // The mouse says neither key is down: the release never came.
  const onPointer = (e: PointerEvent) => {
    if (chord.held && !e.altKey && !e.metaKey) lost();
  };
  const onHide = () => document.hidden && lost();
  const off = watchDictation(() => !dictationState().on && chord.reset());
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKey, true);
  window.addEventListener("pointermove", onPointer, true);
  window.addEventListener("blur", lost);
  document.addEventListener("visibilitychange", onHide);
  return () => {
    off();
    clearTimeout(repeat);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", onKey, true);
    window.removeEventListener("pointermove", onPointer, true);
    window.removeEventListener("blur", lost);
    document.removeEventListener("visibilitychange", onHide);
  };
}
