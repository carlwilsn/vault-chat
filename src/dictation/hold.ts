// The dictation keys. Alt+Space turns hold to talk on or off. While it is on: Space held dictates; tapped twice it
// listens with nothing held (hands-free) until the next tap; tapped once it types a space. Pure
// (test/harness/dictationHold.test.ts); ./keys.ts feeds it the window's events.
//
// The space of a tap is typed when Space comes up, or right before the next key when that comes first, so a hold leaves
// none behind and fast typing (the next letter down before Space is up) keeps its order. A tap that may be the first of
// two types its space a moment later (DOUBLE_MS), or right before the next key.

/** Held this long, he is talking. */
export const HOLD_MS = 200;
/** Let go, or another key pressed, sooner than this: it was typing after all, and the space is typed. */
export const SURE_MS = 400;
/** The second tap comes this soon after the first was let go. */
export const DOUBLE_MS = 300;
/** Another key this long before: two spaces are two spaces. */
export const TYPING_MS = 1000;

/** The word of Alt+Space comes at most this long after its Space came up. */
const ORPHAN_MS = 500;

export type HoldAct = "toggle" | "start" | "free" | "end" | "cancel" | "space";
/** `other`: Ctrl, Shift or Win is down. `at`: when it was pressed, not when a busy page got to it. */
export type HoldKey = { type: "down" | "up"; code: string; alt: boolean; other: boolean; repeat: boolean; at: number };
/** can: hold to talk is on and the cursor is where he can dictate; free: he is listened to hands-free. */
export type HoldNow = { can(): boolean; free(): boolean };

const MODIFIER = /^(Alt|Shift|Control|Meta|OS|CapsLock|Fn)/;

export class Hold {
  /** pending: down, a tap or a hold; tapped: up after a tap, its space not typed yet; second: down again, heard from
   *  the press; talking: held; spent: Space is still down and does nothing more until it comes up. */
  phase: "idle" | "pending" | "tapped" | "second" | "talking" | "spent" = "idle";
  /** The last press, and its release. */
  private at = 0;
  private up = 0;
  private typing = -Infinity;
  /** Alt is down from our Alt+Space: its release is kept from Windows' menus. */
  private alt = false;
  /** Space is down from our Alt+Space: until it comes up, its repeats are no press (on Windows the first one the page
   *  sees, after Alt is let go, does not say it is a repeat). */
  private held = false;
  /** Space came up with no press seen: Alt+Space's, when the word of that comes after it. */
  private down = false;
  private orphan = -Infinity;

  /** `acts`: what to do now, in order. `ours`: keep the event from the page and from Windows. */
  key(e: HoldKey, now: HoldNow): { acts: HoldAct[]; ours: boolean } {
    if (e.code !== "Space") {
      if (e.type === "up") {
        const ours = this.alt && /^Alt/.test(e.code);
        if (ours) this.alt = false;
        return { acts: [], ours };
      }
      if (/^Alt/.test(e.code) && !e.repeat) this.alt = false;
      if (!MODIFIER.test(e.code)) this.typing = e.at;
      return { acts: e.repeat ? [] : this.typed(e.at), ours: false };
    }
    if (e.type === "up") {
      if (!this.down && !this.held) this.orphan = e.at;
      this.down = this.held = false;
      return this.release(e.at);
    }
    this.down = true;
    if (this.held && !e.alt) return { acts: [], ours: true };
    if (e.repeat) return { acts: [], ours: this.phase !== "idle" && this.phase !== "tapped" };
    if (this.phase === "tapped" && e.at - this.up <= DOUBLE_MS && !e.alt && !e.other && now.can()) {
      this.phase = "second";
      this.at = e.at;
      return { acts: ["start"], ours: true };
    }
    // (Still down, as far as was told: that release was lost.)
    const acts = this.lost(e.at);
    this.phase = "idle";
    if (e.alt && !e.other) return { acts: [...acts, ...this.chord(e.at)], ours: true };
    if (e.alt || e.other) return { acts, ours: false };
    if (now.free()) {
      this.phase = "spent";
      return { acts: [...acts, "end"], ours: true };
    }
    // (What `acts` ends was where he can dictate.)
    if (!acts.length && !now.can()) return { acts, ours: false };
    this.phase = "pending";
    this.at = e.at;
    return { acts, ours: true };
  }

  private release(at: number): { acts: HoldAct[]; ours: boolean } {
    const was = this.phase;
    const ours = was !== "idle" && was !== "tapped";
    const quick = at - this.at < SURE_MS;
    if (was === "pending" && this.at - this.typing >= TYPING_MS) {
      this.phase = "tapped";
      this.up = at;
      return { acts: [], ours };
    }
    const acts: HoldAct[] = was === "second" && quick ? ["free"] : (was === "second" || was === "talking") && !quick ? ["end"] : this.typed(at);
    if (was !== "tapped") this.phase = "idle";
    return { acts, ours };
  }

  /** Alt+Space: on Windows the native shell says so, the page sees only Space come up (src-tauri/src/alt_space.rs). */
  chord(at: number): HoldAct[] {
    const acts = this.lost(at);
    const up = at - this.orphan < ORPHAN_MS;
    this.orphan = -Infinity;
    this.alt = true;
    this.held = !up;
    this.phase = up ? "idle" : "spent";
    return [...acts, "toggle"];
  }

  /** What is waited for now: how long, then due(). */
  get waits(): number | null {
    return this.phase === "pending" ? HOLD_MS : this.phase === "tapped" ? DOUBLE_MS : null;
  }
  due(): HoldAct[] {
    if (this.phase === "tapped") return this.typed(this.up);
    if (this.phase !== "pending") return [];
    this.phase = "talking";
    return ["start"];
  }

  /** It was typing, when that can still be: the spaces he typed. */
  typed(at: number): HoldAct[] {
    const was = this.phase;
    if (was === "tapped") {
      this.phase = "idle";
      return ["space"];
    }
    if (was !== "pending" && !((was === "talking" || was === "second") && at - this.at < SURE_MS)) return [];
    this.phase = "spent";
    return was === "pending" ? ["space"] : was === "talking" ? ["cancel", "space"] : ["cancel", "space", "space"];
  }

  /** The release will not come: the window lost the keyboard, or it is turned off. Hands-free goes on: nothing is held. */
  lost(at: number): HoldAct[] {
    this.alt = this.held = false;
    const acts = this.typed(at);
    if (this.phase !== "talking" && this.phase !== "second") return acts;
    this.phase = "spent";
    return ["end"];
  }

  /** The dictation ended some other way. */
  ended(): void {
    if (this.phase === "talking" || this.phase === "second") this.phase = "spent";
  }
}
