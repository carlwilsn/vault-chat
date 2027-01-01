// Win+Alt as a push-to-talk key (only where Alt+Space can't be had: ./oldKeys.ts): held, it dictates until either is let go; tapped, it dictates until the next tap. Pure
// (test/harness/dictation.test.ts); src/dictation/keys.ts feeds it the window's events.
//
// What WebView2 really delivers (the real app on Windows, keys injected, 2026-12-25): a registered Win+Alt+K never sends
// its K down, only its K up, so a key coming up that never went down is a Windows shortcut too; and the release of Win is
// lost when something else takes the keyboard, so any later event without the modifiers ends a hold.

/** Let go sooner than this: a tap. */
export const TAP_MS = 350;
/** A key up with no key down, this soon after the press, was the shortcut's own key. */
const ORPHAN_MS = 1000;

export type ChordAct = "start" | "keep" | "end" | "cancel";
export type ChordKey = { type: "down" | "up"; key: string; code: string; alt: boolean; meta: boolean; other: boolean; at: number };

export class Chord {
  /** Both keys are down, and it is a press of ours. `began`: this press started the dictation. */
  private press: { at: number; began: boolean } | null = null;
  /** The last press that ended as a tap or a hold, for a late orphan key up. */
  private last: { at: number; began: boolean } | null = null;
  /** Another key went down with Win or Alt: nothing here is ours until both are up. */
  private spoiled = false;
  private down = new Set<string>();
  /** A tap left it on. */
  latched = false;

  /** `act`: what to do now. `ours`: keep the event from the page and from Windows' menus. */
  key(e: ChordKey, canStart: () => boolean): { act: ChordAct | null; ours: boolean } {
    const none = { act: null, ours: false };
    if (e.key !== "Alt" && e.key !== "Meta") {
      const orphan = e.type === "up" && !this.down.has(e.code);
      if (e.type === "down") this.down.add(e.code);
      else this.down.delete(e.code);
      if (e.type === "down" && (e.alt || e.meta)) this.spoiled = true;
      const p = this.press ?? (orphan && this.last && e.at - this.last.at < ORPHAN_MS ? this.last : null);
      if (!p || (e.type === "up" && !orphan)) return none;
      this.press = this.last = null;
      this.spoiled = e.alt || e.meta;
      if (!p.began) return none;
      this.latched = false;
      return { act: "cancel", ours: false };
    }
    if (e.type === "down") {
      if (this.press) return { act: null, ours: true };
      if (!(e.alt && e.meta) || e.other || this.spoiled) return none;
      if (!this.latched && !canStart()) return none;
      this.press = { at: e.at, began: !this.latched };
      return { act: this.press.began ? "start" : null, ours: true };
    }
    if (!e.alt && !e.meta) this.spoiled = false;
    // The second key's release: still kept from the menus.
    if (!this.press) return { act: null, ours: this.last !== null && e.at - this.last.at < 60_000 };
    return { act: this.release(e.at), ours: true };
  }

  /** One of the two came up. */
  private release(at: number): ChordAct {
    const p = this.press!;
    this.press = null;
    this.last = p;
    if (p.began && at - p.at < TAP_MS) {
      this.latched = true;
      return "keep";
    }
    this.latched = false;
    return "end";
  }

  /** The window lost the keyboard, or an event shows the keys are up though no release came. */
  lost(): ChordAct | null {
    this.down.clear();
    this.spoiled = false;
    const p = this.press;
    this.press = this.last = null;
    return p?.began ? "end" : null;
  }

  get held(): boolean {
    return this.press !== null;
  }

  /** The dictation ended some other way. */
  reset(): void {
    this.latched = false;
    if (this.press) this.press.began = false;
  }
}
