import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { Lock } from "lucide-react";
import { useStore } from "../../store";
import { isVoiceCallPending, pressVoice, voiceBarLevels } from "../../voiceCall";
import { aloud, aloudLevels, pressAloud, watchAloud } from "../../speakAloud";
import { MAIN_ID } from "../../threads";
import { scopedState } from "../../chatScope";
import { isPopout } from "../../windowKind";
import { relayedVoiceLevels } from "../../sync";
import { WaitTracker, calibFrom, renderWaitLine, waitInputs, type WaitCalib } from "../../voiceWaitLine";
import { askVoiceSignIn, useVoiceSignInAsked } from "../../claudeAuthLive";
import { ClaudeSignInPrompt, useAiBlocked } from "../../ClaudeCodeSignIn";
import { shortcutHint } from "../../shortcuts";
import { talkLevel, useTalkWhere, watchTalkBox, type Talk } from "../../dictation/talk";
import { composerBox } from "../../dictation/target";

/** The voice's glyph (Carl 12-09): four 2 px bars, 2 px apart, these heights. The title bar has one (in place of the mic)
 *  and so has every chat's line; the one where voice is moves (Carl 12-25). */
const GLYPH = [3, 7, 10, 6];
/** CSS px as whole screen pixels, rounded down. At 125% display scale a 2 px bar is 2.5 screen pixels, which the browser
 *  drew as 2 or 3 depending on where the tile sat: the same glyph thin in one chat and thick in the next (Carl 12-22).
 *  Whole-pixel bars and gaps draw the same everywhere. */
export const wholePx = (px: number, dpr: number): number => Math.max(1, Math.floor(px * dpr + 1e-6)) / dpr;
const onResize = (f: () => void) => {
  window.addEventListener("resize", f); // also fires when the display scale or page zoom changes
  return () => window.removeEventListener("resize", f);
};
const dprNow = () => window.devicePixelRatio || 1;
/** px(n): n in whole screen pixels; px.gap: what keeps the bars 4 px apart, start to start. */
function useWholePx(): ((px: number) => number) & { gap: number } {
  const dpr = useSyncExternalStore(onResize, dprNow, dprNow);
  return useMemo(() => Object.assign((px: number) => wholePx(px, dpr), { gap: Math.round(4 * dpr) / dpr - wholePx(2, dpr) }), [dpr]);
}
// The bars' motion (Carl 12-25). While a call connects they are four dots that hop one after another, rest, and go again
// ("dots is perfect"); live, they move with his voice or the reply, and breathe a little when it is quiet; then they
// settle back into the glyph. Every change starts from the shape on screen, so nothing jumps. The hop runs on the
// compositor (Web Animations), so a busy app cannot stutter it.

/** flat: still dots (hold to talk is on); hearing: his dictation, the dots stretched up by his voice (Carl 12-31, "Rise"). */
export type BarsState = "still" | "dots" | "live" | "flat" | "hearing";
/** One bar: its share of the full height, px off the middle. */
export type BarPose = { s: number; y: number };
type Geometry = { w: number; h: number; gap: number; hop: number; dot: number; rest: BarPose[] };

/** The bars in whole screen pixels at `dpr`. A dot is as high as it is wide and sits on whole pixels (the full height
 *  is the width plus an even number), so the four are equal and crisp. A resting bar whose height is odd to that sits
 *  half a pixel down, on whole pixels too. */
export function barsGeometry(dpr: number): Geometry {
  const whole = (n: number) => Math.round(wholePx(n, dpr) * dpr);
  const w = whole(2);
  const h = whole(10) - ((whole(10) - w) % 2);
  return {
    w: w / dpr,
    h: h / dpr,
    gap: Math.round(4 * dpr) / dpr - w / dpr,
    hop: Math.round(4 * dpr) / dpr,
    dot: w / h,
    rest: GLYPH.map((n) => ({ s: Math.min(h, whole(n)) / h, y: (h - Math.min(h, whole(n))) % 2 ? 0.5 / dpr : 0 })),
  };
}
/** The bar as drawn; its ends stay round at any height. */
const barStyle = (b: BarPose, g: Geometry) => ({
  transform: `translateY(${b.y.toFixed(3)}px) scaleY(${b.s.toFixed(4)})`,
  borderRadius: `${(g.w / 2).toFixed(3)}px / ${(g.w / 2 / b.s).toFixed(3)}px`,
});

/** Into the dots, and out of them: each bar a little after the one before it. */
const DOTS_IN_MS = 320;
const DOTS_OUT_MS = 460;
const DOTS_OUT_STEP_MS = 55;
export const DOTS_LEAVE_MS = DOTS_OUT_MS + DOTS_OUT_STEP_MS * (GLYPH.length - 1);
/** The hops: a round, a dot's hop, the next dot's start; the first once the bars are nearly dots. */
const ROUND_MS = 1900;
const HOP_MS = 460;
const HOP_STEP_MS = 150;
const HOP_LAG_MS = 160;

/** How high dot `i` is (0..1), `t` ms into the hops. */
export function hopAt(t: number, i: number): number {
  const u = t - i * HOP_STEP_MS;
  const k = u < 0 ? 1 : (u % ROUND_MS) / HOP_MS;
  return k < 1 ? Math.sin(Math.PI * k) : 0;
}

/** The voice's bands, one per bar, as the call's analyser gives them (its bins are 94 Hz wide at 48 kHz): the strongest
 *  on the tallest bar. `lo` / `span`: a quiet room's hiss is 0, a clear voice near 1 (measured on recorded speech).
 *  Before, each bar had a 6 kHz band and the tallest was always at full height: a voice moved one bar. */
const BANDS = [
  { from: 10, to: 20, span: 0.44 },
  { from: 4, to: 10, span: 0.52 },
  { from: 1, to: 4, span: 0.7 },
  { from: 20, to: 42, span: 0.34 },
];
const LEVEL_FLOOR = 0.2;
export function bandLevels(bins: number[]): number[] {
  return BANDS.map(({ from, to, span }) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += bins[i] ?? 0;
    return Math.max(0, Math.min(1, (sum / (to - from) - LEVEL_FLOOR) / span));
  });
}
/** Main relays 12 bands of 2 kHz to the popout. */
const levelsNow = () => {
  if (!isPopout) return bandLevels(aloudLevels() ?? voiceBarLevels(256));
  const [low = 0, high = 0] = relayedVoiceLevels(2);
  return [high, low, low, high].map((v) => Math.max(0, Math.min(1, (v - LEVEL_FLOOR) / 0.5)));
};

const ease = (x: number) => {
  const k = Math.max(0, Math.min(1, x));
  return k * k * (3 - 2 * k);
};
const mix = (a: BarPose, b: BarPose, k: number): BarPose => ({ s: a.s + (b.s - a.s) * k, y: a.y + (b.y - a.y) * k });

/** Live bar `i` at `t`: the glyph breathing (`calm` 0..1), and with sound (`voice` 0..1) the bar at its band's `level`. */
export function livePose(g: Geometry, i: number, t: number, calm: number, voice: number, level: number): BarPose {
  const r = g.rest[i]!;
  const breath = r.s * (1 - 0.3 * calm * (0.5 - 0.5 * Math.cos(2 * Math.PI * (t / 2400 - i * 0.16))));
  return { s: Math.max(g.dot, breath + (g.dot + (1 - g.dot) * level - breath) * voice), y: r.y };
}

/** Dictating, bar `i` rises this many px over its dot at his loudest, on a spring. */
const RISE = [7, 10, 11, 8];
const STIFF = 620;
const DAMP = 44;
export const riseTo = (i: number, t: number, loud: number): number => RISE[i]! * loud * (0.4 + 0.6 * Math.abs(Math.sin(t / (118 + i * 23) + i * 1.9)));

/** One glyph's motion: show(state) from whatever it draws now. It runs only while something changes: dots that are dots
 *  hop by themselves, and a settled glyph is still. */
class BarsMotion {
  private raf = 0;
  private last = 0;
  private state: BarsState | null = null;
  private drawn: BarPose[];
  private dots: { from: BarPose[]; at: number; left: number | null } | null = null;
  private hopFrom = 0;
  private hops: (Animation | undefined)[] = [];
  private calm = 0;
  private voice = 0;
  /** 0: the glyph, 1: still dots; and how far each dot is stretched up. */
  private flat = 0;
  private rise = GLYPH.map(() => ({ px: 0, v: 0 }));
  private levels = GLYPH.map(() => 0);

  constructor(private els: HTMLElement[], private g: Geometry) {
    this.drawn = g.rest;
  }

  show(state: BarsState): void {
    if (state === this.state) return;
    const first = this.state === null;
    this.state = state;
    const dot = { s: this.g.dot, y: 0 };
    // Reduced motion: the glyph, still (dimmed while it connects: PlaceBars), or the still dots.
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return this.put(this.g.rest.map((r) => (state === "flat" ? dot : r)));
    const t = performance.now();
    if (first && (state === "flat" || state === "hearing")) this.flat = 1;
    if (state === "dots") {
      // Drawn anew while the call was already connecting (the voice part drew again): on with the same round.
      const at = first && pendingAt !== null ? pendingAt : t;
      this.dots = { from: this.drawn, at, left: null };
      this.hop(at + HOP_LAG_MS);
    } else if (this.dots && this.dots.left === null) {
      this.dots.left = t;
      this.land(t);
    }
    this.last = t;
    this.run();
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    for (const a of this.hops) a?.cancel();
  }

  private run(): void {
    if (this.raf) return;
    const frame = () => {
      this.raf = 0;
      if (this.draw(performance.now())) this.raf = requestAnimationFrame(frame);
    };
    frame();
  }

  /** The dots hop from `at` on, one after another, on the page's own clock. */
  private hop(at: number): void {
    this.hopFrom = at;
    const up = HOP_MS / 2 / ROUND_MS;
    this.hops = this.els.map((el, i) => {
      const a = el.animate?.(
        [
          { transform: "translateY(0px)", easing: "cubic-bezier(0.61, 1, 0.88, 1)" },
          { transform: `translateY(${-this.g.hop}px)`, offset: up, easing: "cubic-bezier(0.12, 0, 0.39, 0)" },
          { transform: "translateY(0px)", offset: up * 2 },
          { transform: "translateY(0px)" },
        ],
        { duration: ROUND_MS, delay: i * HOP_STEP_MS, iterations: Infinity },
      );
      if (a) a.startTime = at;
      return a;
    });
  }

  /** The hops end: a dot in the air comes down from where it is. */
  private land(t: number): void {
    this.hops = this.els.map((el, i) => {
      this.hops[i]?.cancel();
      const y = -this.g.hop * (t > this.hopFrom ? hopAt(t - this.hopFrom, i) : 0);
      return y ? el.animate?.([{ transform: `translateY(${y}px)` }, { transform: "translateY(0px)" }], { duration: HOP_LAG_MS, easing: "ease-in" }) : undefined;
    });
  }

  private put(poses: BarPose[]): void {
    this.els.forEach((el, i) => Object.assign((el.firstElementChild as HTMLElement).style, barStyle(poses[i]!, this.g)));
  }

  /** Draws the bars at `t`; true while there is more to draw. */
  private draw(t: number): boolean {
    const dt = Math.min(100, t - this.last);
    this.last = t;
    const live = this.state === "live";
    const toward = (v: number, to: number, ms: number) => to + (v - to) * Math.exp(-dt / ms);
    const raw = live ? levelsNow() : [];
    this.levels = this.levels.map((v, i) => Math.max(raw[i] ?? 0, v * Math.exp(-dt / 100)));
    this.calm = toward(this.calm, live ? 1 : 0, 180);
    const sound = Math.min(1, Math.max(0, ...raw) / 0.2);
    this.voice = toward(this.voice, sound, sound > this.voice ? 50 : 200);
    const hearing = this.state === "hearing";
    const flatTo = hearing || this.state === "flat" ? 1 : 0;
    this.flat = toward(this.flat, flatTo, 60);
    if (Math.abs(this.flat - flatTo) < 0.005) this.flat = flatTo;
    const loud = hearing ? talkLevel() : 0;
    this.rise.forEach((r, i) => {
      const to = riseTo(i, t, loud);
      for (let n = 0; n < 8; n++) {
        r.v += ((to - r.px) * STIFF - r.v * DAMP) * (dt / 8000);
        r.px += r.v * (dt / 8000);
      }
      if (!hearing && Math.abs(r.px) < 0.05 && Math.abs(r.v) < 1) r.px = r.v = 0;
    });
    const settled = !live && !hearing && this.calm < 0.01 && this.voice < 0.01 && this.flat === flatTo && this.rise.every((r) => !r.px);
    const d = this.dots;
    this.drawn = this.g.rest.map((rest, i) => {
      const glyph = settled ? rest : livePose(this.g, i, t, this.calm, this.voice, this.levels[i]!);
      const low = this.flat ? mix(glyph, { s: this.g.dot, y: 0 }, this.flat) : glyph;
      const bar = { s: low.s + this.rise[i]!.px / this.g.h, y: low.y };
      if (!d) return bar;
      const dot = mix(d.from[i]!, { s: this.g.dot, y: 0 }, ease((t - d.at) / DOTS_IN_MS));
      return d.left === null ? dot : mix(dot, bar, ease((t - d.left - i * DOTS_OUT_STEP_MS) / DOTS_OUT_MS));
    });
    this.put(this.drawn);
    if (d && d.left !== null && t - d.left >= DOTS_LEAVE_MS) this.dots = null;
    if (this.state === "dots") return t - d!.at < DOTS_IN_MS;
    return !settled || !!this.dots;
  }
}

/** A call was asked for and is not live yet: from the press (the box is asked first), not only from the handshake. A
 *  popout has no call of its own; it knows what main relays. */
const callPending = () => {
  const s = useStore.getState();
  return s.voiceMode && (s.voiceConnecting || (!isPopout && isVoiceCallPending()));
};
/** When the call began connecting (ms on the page's clock; null: it isn't), so dots drawn again join their round. */
let pendingAt: number | null = null;
/** The call goes live just after its last store change (src/voiceCall.ts), so a pending call is looked at again. */
function watchPending(changed: () => void): () => void {
  let t: ReturnType<typeof setInterval> | null = null;
  const look = () => {
    if (callPending()) {
      pendingAt ??= performance.now();
      t ??= setInterval(look, 50);
    } else {
      pendingAt = null;
      if (t) t = (clearInterval(t), null);
    }
    changed();
  };
  look();
  const off = useStore.subscribe(look);
  return () => {
    off();
    if (t) clearInterval(t);
  };
}
const useCallPending = () => useSyncExternalStore(watchPending, callPending, callPending);

/** The conversation a press on the title bar's bars starts a call in. Each chat's glyph is that chat's place; voice is in
 *  one at a time, and only that one's bars show it (Carl 12-25). The title bar's show it when no glyph on screen does:
 *  the call, the talk and a failure alike, so it is seen in one place, never none and never two (Carl 2027-01-01). */
const TITLE_BAR = MAIN_ID;
/** The glyphs on screen now (ChatVoice), by how many: each as its chat (a call is in a chat) and as its composer
 *  (dictated words go into one text box: composerBox). */
const onScreen = new Map<string, number>();
const onScreenChanged = new Set<() => void>();
function countOnScreen(places: string[], by: 1 | -1): void {
  for (const at of places) {
    const n = (onScreen.get(at) ?? 0) + by;
    if (n > 0) onScreen.set(at, n);
    else onScreen.delete(at);
  }
  for (const f of [...onScreenChanged]) f();
}
/** This glyph counts as `chat`, and as its composer `box`, on screen while it can be seen: not in a closed tile, a hidden tab or a folded panel. */
function useOnScreen(ref: { current: HTMLElement | null }, chat: string | null, box: string): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!chat || !el) return;
    let seen = false;
    const set = (now: boolean) => {
      if (now === seen) return;
      seen = now;
      countOnScreen([chat, box], now ? 1 : -1);
    };
    // Counted at once, so voice's own tile drawn again does not flash the title bar; then as it is really seen.
    set(true);
    const io = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((es) => set(es[es.length - 1]!.isIntersecting));
    io?.observe(el);
    return () => {
      io?.disconnect();
      set(false);
    };
  }, [chat, box]);
}
const voiceUnseen = () => {
  const s = useStore.getState();
  return s.voiceMode && !(s.voiceChatId && onScreen.has(s.voiceChatId));
};
const watchUnseen = (f: () => void) => {
  onScreenChanged.add(f);
  const off = useStore.subscribe(f);
  return () => {
    onScreenChanged.delete(f);
    off();
  };
};

/** The talk in the title bar: on its way into no chat whose bars are on screen (a note, a file, the Ctrl+K box, nowhere
 *  yet), so he always sees that his microphone is on. */
const watchTalkUnseen = (f: () => void) => {
  const offs = [watchTalkBox(f), watchUnseen(f)];
  return () => offs.forEach((off) => off());
};
const talkUnseen = (box: string | null) => !box || !onScreen.has(box);

/** Why voice failed (a call, or dictation), where `mine` says that was here; until the next start or a successful
 *  connect. Only with no call on: a live mic never looks dead. */
function useFailure(mine: (at: string | null) => boolean): string | null {
  const now = () => {
    const s = useStore.getState();
    return s.voiceError && !s.voiceMode && mine(s.voiceErrorAt) ? s.voiceError : null;
  };
  return useSyncExternalStore(watchUnseen, now, now);
}
const failureUnseen = (at: string | null) => !at || !onScreen.has(at);

type PlaceVoice = { here: boolean; shown: boolean; connecting: boolean; muted: boolean; dead: string | null; bars: BarsState };
/** The voice as one place shows it. `here`: voice is in it (a press ends the call). `shown`: its bars show the call:
 *  voice is here, or for the title bar, in a chat nothing on screen shows (a live mic is never invisible). Main's own bars
 *  show a call in Main when they are on screen, as any chat's do. A popout knows only that a call is on, not where. */
function useVoiceAt(place: string | null, titleBar = false): PlaceVoice {
  const here = useStore((s) => s.voiceMode && (isPopout || (!!place && s.voiceChatId === place)));
  const unseen = useSyncExternalStore(watchUnseen, voiceUnseen, voiceUnseen);
  const shown = titleBar && !isPopout ? unseen : here;
  const connecting = useCallPending() && shown;
  const muted = useStore((s) => s.voiceMicMuted) && shown;
  const micDead = useStore((s) => s.voiceMicDead);
  const dead = shown && !connecting && !muted ? micDead : null;
  return { here, shown, connecting, muted, dead, bars: connecting ? "dots" : shown && !muted ? "live" : "still" };
}
/** What a press on a place does (src/voiceCall.ts pressVoice), as its tooltip. */
function placeTip(v: PlaceVoice, on: boolean, off: string): string {
  if (v.dead) return `Voice failed: ${v.dead}`;
  if (on && !v.here) return "Move voice here";
  const mutedTip = v.muted ? `, muted (${shortcutHint("voice.mute")} to talk)` : "";
  if (v.connecting) return `Voice connecting${mutedTip}`;
  if (v.here) return `Voice on${mutedTip} — ${shortcutHint("voice.toggle")} to turn off`;
  return off;
}

// The centre of the title bar while voice is on: only the waiting line (src/voiceWaitLine.ts). The moving bars are the
// title bar's four, where the mic was (VoiceMicGroup).

export function VoiceCockpit() {
  const voiceMode = useStore((s) => s.voiceMode);
  const voiceConnecting = useStore((s) => s.voiceConnecting);
  // The mic was pressed while signed out of Claude (src/voiceCall.ts): no call
  // was started, and the prompt goes exactly where the waves would have been.
  // Dismissed by pressing the mic again, which clears the flag.
  const askSignIn = useVoiceSignInAsked();
  const blocked = useAiBlocked();
  // A sign-in that landed — here, or on the box, or from Settings — puts the
  // prompt away by itself, so the mic is a mic again on the next press.
  useEffect(() => {
    if (askSignIn && !blocked) askVoiceSignIn(false);
  }, [askSignIn, blocked]);

  if (askSignIn && blocked && !voiceMode) {
    return (
      <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-20 w-[280px] pointer-events-auto shadow-lg" data-el="voice-signin">
        <ClaudeSignInPrompt surface="voice" />
      </div>
    );
  }
  if (!voiceMode || voiceConnecting) return null;

  return (
    <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 flex items-center z-10 pointer-events-auto">
      <div className="flex flex-col items-stretch text-primary" data-el="voice-wait">
        <WaitLine />
      </div>
    </div>
  );
}

let boxCalib: { at: number; calib: WaitCalib } | null = null;

/** What the voice is waiting on, as one line: the running turn's tools (with the agent's plan, if it made one), the
 *  work it handed off (background workers), plus historical call rows. Gone when the voice
 *  speaks. Read from the store every 250 ms; drawn by renderWaitLine. */
function WaitLine() {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const tracker = new WaitTracker();
    if (!boxCalib || Date.now() - boxCalib.at > 10 * 60_000) {
      void (async () => {
        try {
          const { boxGet, boxLinkFor } = await import("../../boxChat");
          const link = await boxLinkFor(useStore.getState().vaultPath);
          const r = link ? await boxGet(link, "/api/v1/brain/expect", 5000) : null;
          if (r?.calib) boxCalib = { at: Date.now(), calib: r.calib };
        } catch {
          /* the line's defaults */
        }
      })();
    }
    const tick = () => {
      // The conversation voice is in, whichever chat is open.
      const s = scopedState(useStore.getState(), useStore.getState().voiceChatId);
      const now = Date.now();
      const conv = s.conversations.find((x) => x.id === s.activeConversationId);
      const { works, plan, samples, running } = waitInputs({ running: s.busy, tools: s.liveTools, subagents: conv?.subagents, todos: conv?.todos, messages: s.messages, now });
      const calib = calibFrom(samples, boxCalib?.calib ?? {});
      if (ref.current) renderWaitLine(ref.current, tracker.update({ works, plan, calib, now, speaking: s.voiceSpeaking, running }));
    };
    tick();
    const t = setInterval(tick, 250);
    return () => clearInterval(t);
  }, []);
  return <div ref={ref} />;
}

/** The title bar's bars with Speak out loud: there only while he talks into a place with no bars of its own (a note, a file,
 *  the Ctrl+K box, nowhere yet), or that failed. */
export function TalkElsewhere() {
  const talk = useTalkWhere(watchTalkUnseen, talkUnseen);
  const failed = useFailure(failureUnseen);
  if (!failed && talk.state === "off") return null;
  return (
    <span data-el="voice-mic" {...talkData(talk)} data-error={failed ? "1" : undefined} title={failed ? `Voice failed: ${failed}` : "Listening"} className="flex h-7 w-7 items-center justify-center">
      {failed ? <FlatBars colorClass="bg-destructive" /> : <TalkBars talk={talk} />}
    </span>
  );
}

// The titlebar's voice control: its bars, a press starts or ends the call.
export function VoiceMicGroup() {
  const voiceMode = useStore((s) => s.voiceMode);
  const voiceSignIn = useVoiceSignInAsked();
  const vaultPath = useStore((s) => s.vaultPath);
  const at = useVoiceAt(TITLE_BAR, true);
  const talk = useTalkWhere(watchTalkUnseen, talkUnseen);
  const failed = useFailure(failureUnseen);
  return (
    <div className="relative flex items-center">
      <button data-offer="app/voice.start"
        onClick={() => {
          // A second press with the prompt up puts it away rather than asking again.
          if (voiceSignIn) return askVoiceSignIn(false);
          pressVoice(TITLE_BAR, "titlebar mic");
        }}
        disabled={!vaultPath}
        data-el="voice-mic"
        className={`h-7 w-7 flex items-center justify-center rounded bg-titlebar hover:bg-titlebar-hover relative z-10 disabled:opacity-40 ${
          at.shown ? "text-titlebar-foreground" : "text-titlebar-muted"
        }`}
        {...placeData(at)}
        {...talkData(talk)}
        data-error={failed || at.dead ? "1" : undefined}
        title={failed ? `Voice failed: ${failed}` : placeTip(at, voiceMode, `Voice off — ${shortcutHint("voice.toggle")} to turn on`)}
      >
        {failed ? <FlatBars colorClass="bg-destructive" /> : talk.state !== "off" ? <TalkBars talk={talk} /> : <PlaceBars at={at} colorClass="bg-current" />}
      </button>
      <ConnectingStatus on={at.connecting} />
    </div>
  );
}

const placeData = (v: PlaceVoice) => ({
  "data-live": v.bars === "live" ? "1" : undefined,
  "data-connecting": v.connecting ? "1" : undefined,
  "data-muted": v.muted ? "1" : undefined,
  "aria-busy": v.connecting || undefined,
});

const talkData = (t: Talk) => ({ "data-talk": t.state === "off" ? undefined : t.state, "data-hands-free": t.handsFree ? "1" : undefined });

/** The same bars while hold to talk is on (Carl 12-31): still dots, grey while his microphone is muted (or still opening),
 *  white while it is open and he is quiet; bars that follow his voice while he is heard. A small lock beside them while it
 *  listens with nothing held; it takes no room of its own, so nothing moves. */
function TalkBars({ talk }: { talk: Talk }) {
  const open = talk.state === "hearing" || talk.state === "quiet";
  return (
    <span className="relative flex items-center">
      <VoiceBars colorClass={open ? "bg-foreground" : "bg-muted-foreground"} state={talk.state === "hearing" ? "hearing" : "flat"} />
      {talk.handsFree && <Lock aria-hidden data-el="hands-free" className="pointer-events-none absolute left-full top-1/2 ml-[3px] h-[11px] w-[11px] -translate-y-1/2 text-muted-foreground" />}
    </span>
  );
}

/** One place's bars: dots while its call connects, moving while it is live, else still; muted, dimmed with a slash; flat
 *  and red, as a failure, while the call's microphone gives nothing. */
function PlaceBars({ at, colorClass }: { at: PlaceVoice; colorClass: string }) {
  if (at.dead) return <FlatBars colorClass="bg-destructive" />;
  return (
    <span className={`relative flex items-center ${at.muted ? "opacity-40" : at.connecting ? "motion-reduce:opacity-45" : ""}`}>
      <VoiceBars colorClass={colorClass} state={at.bars} />
      {at.muted && <span aria-hidden className={`pointer-events-none absolute left-1/2 top-1/2 h-[1.5px] w-[16px] -translate-x-1/2 -translate-y-1/2 -rotate-45 rounded ${colorClass}`} />}
    </span>
  );
}

/** The dots, in words, for a screen reader. */
function ConnectingStatus({ on }: { on: boolean }) {
  return (
    <span role="status" className="sr-only">
      {on ? "Voice connecting" : ""}
    </span>
  );
}

// Where voice went, by the composer, when it moved to another device. The chat has no Mute (Carl 12-09): Ctrl+Shift+M,
// and the title bar's bars show it (dim, slashed). Voice runs in the main window, so a popout shows nothing here.
export function VoiceMuteButton() {
  const notice = useStore((s) => s.voiceNotice);
  const voiceMode = useStore((s) => s.voiceMode);
  if (isPopout || voiceMode || !notice) return null;
  return (
    <span data-el="voice-notice" className="h-7 px-2.5 flex items-center rounded-full text-[11px] font-medium whitespace-nowrap text-muted-foreground bg-muted/60" title="Start voice here to bring it back">
      {notice}
    </span>
  );
}

// Fullscreen chat has no titlebar: while voice is on, the title bar's four bars sit inside the composer, beside
// its mic — no extra row, nothing moves.
export function InlineVoiceWaves() {
  const voiceMode = useStore((s) => s.voiceMode);
  const at = useVoiceAt(TITLE_BAR, true);
  const failed = useFailure(failureUnseen);
  if (failed) {
    return (
      <span data-el="voice-waves" data-error="1" className="flex items-center h-7 px-1" title={`Voice failed: ${failed}`}>
        <FlatBars colorClass="bg-destructive" />
      </span>
    );
  }
  if (!voiceMode) return null;
  return (
    <span data-el="voice-waves" className="flex items-center h-7 px-1">
      <PlaceBars at={at} colorClass="bg-foreground" />
      <ConnectingStatus on={at.connecting} />
    </span>
  );
}

/** The waves at rest (no audio): the bars' floor height, in `colorClass`. */
function FlatBars({ count = 4, height = GLYPH[2]!, colorClass }: { count?: number; height?: number; colorClass: string }) {
  const px = useWholePx();
  return (
    <div className="flex items-center" style={{ height: height + 2, gap: px.gap }}>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className={`shrink-0 rounded-sm ${colorClass}`} style={{ width: px(2), height: px(height), transformOrigin: "center", transform: "scaleY(0.3)" }} />
      ))}
    </div>
  );
}

/** The four bars, showing `state`. Each owns its motion: nothing is shared between two of them. */
function VoiceBars({ colorClass, state }: { colorClass: string; state: BarsState }) {
  const dpr = useSyncExternalStore(onResize, dprNow, dprNow);
  const g = useMemo(() => barsGeometry(dpr), [dpr]);
  const root = useRef<HTMLSpanElement | null>(null);
  const motion = useRef<BarsMotion | null>(null);
  useLayoutEffect(() => {
    const m = new BarsMotion([...(root.current?.children ?? [])] as HTMLElement[], g);
    motion.current = m;
    return () => m.stop();
  }, [g]);
  useLayoutEffect(() => motion.current?.show(state), [state, g]);
  return (
    <span ref={root} className="flex items-center" style={{ height: GLYPH[2]! + 2, gap: g.gap }} data-el="voice-bars" data-state={state} aria-hidden>
      {g.rest.map((r, i) => (
        // The outer hops, on the compositor; the inner is the bar.
        <span key={i} className="block shrink-0" style={{ width: g.w, height: g.h, willChange: "transform" }}>
          <span className={`block h-full w-full transition-colors duration-150 ${colorClass}`} style={barStyle(r, g)} />
        </span>
      ))}
    </span>
  );
}

/**
 * One chat's voice, right of its model and effort. Where voice is, its bars move; everywhere else they are still and dim.
 * A press where voice is ends the call; anywhere else it moves the call there ("Move voice here"), or with no call starts
 * one ("Start voice here": app/voice move). `tile`: the chat tile it is in (its chat), null: the chat panel's.
 */
export function ChatVoice({ convId, tile }: { convId: string | null; tile: string | null }) {
  const voiceMode = useStore((s) => s.voiceMode);
  const at = useVoiceAt(convId);
  const box = composerBox(tile);
  const talk = useTalkWhere(watchTalkBox, (at) => at === box);
  const failed = useFailure((at) => at === box || (!!at && at === convId));
  const vaultPath = useStore((s) => s.vaultPath);
  const ref = useRef<HTMLButtonElement | null>(null);
  useOnScreen(ref, convId, box);
  if (isPopout || !convId) return null;
  const tip = failed ? `Voice failed: ${failed}` : placeTip(at, voiceMode, "Start voice here");
  return (
    <button
      ref={ref}
      data-offer="app/voice.move"
      data-el="chat-voice"
      data-here={at.here ? "1" : undefined}
      {...placeData(at)}
      {...talkData(talk)}
      data-error={failed || at.dead ? "1" : undefined}
      type="button"
      disabled={!vaultPath}
      onClick={() => pressVoice(convId, "chat glyph")}
      title={tip}
      aria-label={tip}
      className="group flex items-center h-5 px-1.5 rounded-md hover:bg-accent/60 transition-colors duration-150 disabled:opacity-40"
    >
      {failed ? <FlatBars colorClass="bg-destructive" /> : talk.state !== "off" ? <TalkBars talk={talk} /> : <PlaceBars at={at} colorClass={at.here ? "bg-foreground" : "bg-muted-foreground/45 group-hover:bg-foreground"} />}
    </button>
  );
}

/** Speak out loud, right of the chat's model and effort. The bars say "this chat speaks" (Carl 12-28): dim and still when
 *  it is off, bright when it is on, moving while its sound plays. While he talks into this chat's text they show that, as
 *  ChatVoice's do (Carl 2027-01-01). */
export function SpeakSwitch({ convId, tile }: { convId: string | null; tile: string | null }) {
  const s = useSyncExternalStore(watchAloud, aloud, aloud);
  const box = composerBox(tile);
  const talk = useTalkWhere(watchTalkBox, (at) => at === box);
  // Dictation's failure shows here too, also while this chat speaks: his words were not heard.
  const unheard = useFailure((at) => at === box || (!!at && at === convId));
  const vaultPath = useStore((x) => x.vaultPath);
  const ref = useRef<HTMLButtonElement | null>(null);
  useOnScreen(ref, convId, box);
  if (isPopout || !convId) return null;
  const on = s.chat === convId;
  const failed = unheard ?? (on ? null : s.error);
  const tip = failed ? `Voice failed: ${failed}` : on ? "Speaking out loud: press to turn off" : "Speak out loud";
  return (
    <button
      ref={ref}
      data-offer="app/voice.speak"
      data-el="chat-voice"
      {...talkData(talk)}
      data-here={on ? "1" : undefined}
      data-live={on && s.speaking ? "1" : undefined}
      data-error={failed ? "1" : undefined}
      type="button"
      disabled={!vaultPath}
      onClick={() => pressAloud(convId, "button")}
      title={tip}
      aria-label="Speak out loud"
      aria-pressed={on}
      aria-busy={(on && s.connecting) || undefined}
      className="group flex items-center h-5 px-1.5 rounded-md hover:bg-accent/60 transition-colors duration-150 disabled:opacity-40"
    >
      {failed ? (
        <FlatBars colorClass="bg-destructive" />
      ) : talk.state !== "off" ? (
        <TalkBars talk={talk} />
      ) : (
        <VoiceBars colorClass={on ? "bg-foreground" : "bg-muted-foreground/45 group-hover:bg-foreground"} state={on && s.speaking ? "live" : "still"} />
      )}
    </button>
  );
}
