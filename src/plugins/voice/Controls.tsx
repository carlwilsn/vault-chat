import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Keyboard } from "lucide-react";
import { useStore } from "../../store";
import { isVoiceCallPending, moveVoiceTo, toggleVoice, voiceBarLevels } from "../../voiceCall";
import { isPopout } from "../../windowKind";
import { relayedVoiceLevels } from "../../sync";
import { WaitTracker, calibFrom, renderWaitLine, waitInputs, type WaitCalib } from "../../voiceWaitLine";
import { askVoiceSignIn, useVoiceSignInAsked } from "../../claudeAuthLive";
import { ClaudeSignInPrompt, useAiBlocked } from "../../ClaudeCodeSignIn";
import { shortcutHint } from "../../shortcuts";

const LEVEL_DECAY = 0.85;
/** The voice's glyph (Carl 12-09): four 2 px bars, 2 px apart, these heights. Still in every chat's line; the title
 *  bar's (in place of the mic) moves with the voice. */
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
/** The moving bars at rest: the glyph's shape (each bar's share of the tallest). */
const GLYPH_REST = GLYPH.map((h) => h / GLYPH[2]!);

// While a call connects, the bars themselves say so (Carl 12-25, "dots is perfect"): they shrink to four dots that hop one
// after another, rest, and go again; when the call is live they grow back into the moving bars, and when it fails or is
// ended they grow back into the still glyph.

/** One bar as drawn: its share of the full height, px off the middle, opacity. */
export type BarPose = { s: number; y: number; a: number };
const REST_POSE: BarPose[] = GLYPH_REST.map((s) => ({ s, y: 0, a: 1 }));
/** Into the dots; out of them, each bar a little after the one before it. */
const DOTS_IN_MS = 320;
const DOTS_OUT_MS = 460;
const DOTS_OUT_STEP_MS = 55;
export const DOTS_LEAVE_MS = DOTS_OUT_MS + DOTS_OUT_STEP_MS * (GLYPH.length - 1);

/** Bar `i`, `t` ms into connecting. `calm` (reduced motion): the glyph, still and dimmed. */
export function dotPose(t: number, i: number, calm = false): BarPose {
  if (calm) return { s: GLYPH_REST[i]!, y: 0, a: 0.45 };
  const hop = ((t % 1900) - i * 150) / 460;
  return { s: 0.2, y: hop > 0 && hop < 1 ? -4 * Math.sin(Math.PI * hop) : 0, a: 1 };
}
const ease = (x: number) => {
  const k = Math.max(0, Math.min(1, x));
  return k * k * (3 - 2 * k);
};
const mix = (a: BarPose, b: BarPose, k: number): BarPose => ({ s: a.s + (b.s - a.s) * k, y: a.y + (b.y - a.y) * k, a: a.a + (b.a - a.a) * k });

/** A call was asked for and is not live yet: from the press (the box is asked first), not only from the handshake. A
 *  popout has no call of its own; it knows what main relays. */
const callPending = () => {
  const s = useStore.getState();
  return s.voiceMode && (s.voiceConnecting || (!isPopout && isVoiceCallPending()));
};
/** The call goes live just after its last store change (src/voiceCall.ts), so a pending call is looked at again. */
function watchPending(changed: () => void): () => void {
  let t: ReturnType<typeof setInterval> | null = null;
  const look = () => {
    if (callPending()) t ??= setInterval(look, 50);
    else if (t) t = (clearInterval(t), null);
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
      const s = useStore.getState();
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

// The titlebar's voice control — the mic, and the keyboard that slides out of
// it while voice is on. Shared by the titlebar and the fullscreen strip so the
// two are one control.
export function VoiceMicGroup() {
  const voiceMode = useStore((s) => s.voiceMode);
  const voiceSignIn = useVoiceSignInAsked();
  const vaultPath = useStore((s) => s.vaultPath);
  const muted = useStore((s) => s.voiceMicMuted);
  const connecting = useCallPending();
  // The dots are still growing back into bars (the call went live, failed or was ended while it connected).
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (connecting) setLeaving(true);
  }, [connecting]);
  const live = voiceMode && !connecting && !muted;
  const voiceTextPanelOpen = useStore((s) => s.voiceTextPanelOpen);
  const setVoiceTextPanelOpen = useStore((s) => s.setVoiceTextPanelOpen);
  // Right after the click that turns voice on the cursor sits on the mic, so
  // the keyboard would slide out unprompted: arm hover only once it has left.
  const ref = useRef<HTMLDivElement | null>(null);
  const [kbArmed, setKbArmed] = useState(false);
  useEffect(() => {
    if (!voiceMode) {
      setKbArmed(false);
      return;
    }
    const el = ref.current;
    if (!(el && el.matches(":hover"))) setKbArmed(true);
  }, [voiceMode]);
  return (
    <div
      ref={ref}
      className="relative flex items-center group"
      onMouseLeave={() => {
        if (voiceMode) setKbArmed(true);
      }}
    >
      <button data-offer="app/voice.start"
        onClick={() => {
          // A second press with the prompt up puts it away rather than asking again.
          if (voiceSignIn) return askVoiceSignIn(false);
          toggleVoice("titlebar mic");
        }}
        disabled={!vaultPath}
        data-el="voice-mic"
        className={`h-7 w-7 flex items-center justify-center rounded bg-titlebar hover:bg-titlebar-hover relative z-10 disabled:opacity-40 ${
          voiceMode ? "text-titlebar-foreground" : "text-titlebar-muted"
        }`}
        data-live={live ? "1" : undefined}
        data-connecting={connecting ? "1" : undefined}
        aria-busy={connecting || undefined}
        data-muted={voiceMode && muted ? "1" : undefined}
        title={
          connecting
            ? `Voice connecting${muted ? `, muted (${shortcutHint("voice.mute")} to talk)` : ""}`
            : voiceMode
            ? `Voice on${muted ? `, muted (${shortcutHint("voice.mute")} to talk)` : ""} — ${shortcutHint("voice.toggle")} to turn off`
            : `Voice off — ${shortcutHint("voice.toggle")} to turn on`
        }
      >
        {/* The voice's four bars: dots while a call connects, moving with the voice while it is live (his mic, or the
            reply while it speaks), still when off or muted (dimmed, with a slash). */}
        <span className={`relative flex items-center ${voiceMode && muted ? "opacity-40" : ""}`}>
          {connecting || live || leaving ? (
            <VoiceBars colorClass="bg-current" connecting={connecting} live={live} onSettled={() => setLeaving(false)} />
          ) : (
            <VoiceGlyph className="bg-current" />
          )}
          {voiceMode && muted && <span aria-hidden className="pointer-events-none absolute left-1/2 top-1/2 h-[1.5px] w-[16px] -translate-x-1/2 -translate-y-1/2 -rotate-45 rounded bg-current" />}
        </span>
      </button>
      <ConnectingStatus on={connecting} />
      {voiceMode && (
        <div
          className={`overflow-hidden transition-[max-width] duration-200 ease-out ${
            voiceTextPanelOpen ? "max-w-7" : kbArmed ? "max-w-0 group-hover:max-w-7" : "max-w-0"
          }`}
        >
          <button data-offer="app/voice.openTextPanel"
            onClick={() => setVoiceTextPanelOpen(!voiceTextPanelOpen)}
            className={`h-7 w-7 flex items-center justify-center rounded hover:bg-titlebar-hover ${
              voiceTextPanelOpen ? "text-titlebar-foreground" : "text-titlebar-muted"
            }`}
            title={voiceTextPanelOpen ? "Close text input" : "Type to the voice agent instead of speaking"}
          >
            <Keyboard className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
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

// Fullscreen chat has no titlebar: while voice is on, the title bar's four moving bars sit inside the composer, beside
// its mic — no extra row, nothing moves.
export function InlineVoiceWaves() {
  const voiceMode = useStore((s) => s.voiceMode);
  const connecting = useCallPending();
  const error = useStore((s) => s.voiceError);
  // Voice failed (to start, or mid-session): flat bars in the destructive
  // colour, until the next start attempt or a successful connect.
  if (error && !connecting) {
    return (
      <span data-el="voice-waves" data-error="1" className="flex items-center h-7 px-1" title={`Voice failed: ${error}`}>
        <FlatBars colorClass="bg-destructive" />
      </span>
    );
  }
  if (!voiceMode) return null;
  return (
    <span data-el="voice-waves" className="flex items-center h-7 px-1">
      <VoiceBars colorClass="bg-foreground" connecting={connecting} live={!connecting} />
      <ConnectingStatus on={connecting} />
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

/** The four bars, moving: the dots while `connecting`, his level or the reply's while `live`, else on their way back to
 *  the glyph. `onSettled`: the dots are bars again. */
function VoiceBars({ colorClass, connecting, live, onSettled }: { colorClass: string; connecting: boolean; live: boolean; onSettled?: () => void }) {
  const n = GLYPH.length;
  const px = useWholePx();
  const barRefs = useRef<(HTMLDivElement | null)[]>([]);
  const now = useRef({ connecting, live, onSettled, width: px(2) });
  now.current = { connecting, live, onSettled, width: px(2) };

  useEffect(() => {
    let raf = 0;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const smoothed = new Array<number>(n).fill(0);
    let drawn = REST_POSE;
    // The dots: when they began and from what, and when they were left (null: they are on).
    let dots: { from: BarPose[]; at: number; left: number | null } | null = null;
    const tick = () => {
      const { connecting, live, onSettled, width } = now.current;
      const t = performance.now();
      if (connecting && (!dots || dots.left !== null)) dots = { from: drawn, at: t, left: null };
      if (!connecting && dots && dots.left === null) dots.left = t;
      // The levels' sources are voiceBarLevels'; the popout's come from main.
      const raw: number[] = !live ? [] : isPopout ? relayedVoiceLevels(n) : voiceBarLevels(n);
      drawn = REST_POSE.map((rest, i) => {
        smoothed[i] = Math.max(raw[i] ?? 0, smoothed[i]! * LEVEL_DECAY);
        // Silent: the glyph's shape; sound lifts it to full.
        const bar = live ? { ...rest, s: rest.s + Math.min(1, smoothed[i]!) * (1 - rest.s) } : rest;
        if (!dots) return bar;
        const dot = mix(dots.from[i]!, dotPose(t - dots.at, i, calm?.matches), ease((t - dots.at) / DOTS_IN_MS));
        return dots.left === null ? dot : mix(dot, bar, ease((t - dots.left - i * DOTS_OUT_STEP_MS) / DOTS_OUT_MS));
      });
      drawn.forEach((b, i) => {
        const el = barRefs.current[i];
        if (!el) return;
        el.style.transform = `translateY(${b.y.toFixed(3)}px) scaleY(${b.s.toFixed(3)})`;
        el.style.opacity = b.a.toFixed(3);
        // Ends stay round at any height: a dot is a dot, not a squashed bar.
        el.style.borderRadius = `${width / 2}px / ${(width / 2 / b.s).toFixed(2)}px`;
      });
      if (dots && dots.left !== null && t - dots.left >= DOTS_LEAVE_MS) {
        dots = null;
        onSettled?.();
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [n]);

  // Centre-anchored bars + transform-origin: center → bars grow
  // symmetrically up and down from a central baseline, like an
  // oscilloscope.
  return (
    <div className="flex items-center" style={{ height: GLYPH[2]! + 2, gap: px.gap }} data-el="voice-waves">
      {GLYPH.map((_, i) => (
        <div
          key={i}
          ref={(el) => {
            barRefs.current[i] = el;
          }}
          className={`shrink-0 ${colorClass}`}
          style={{ width: px(2), height: px(GLYPH[2]!), transformOrigin: "center" }}
        />
      ))}
    </div>
  );
}

/** The voice's glyph, still: GLYPH's four bars in `className`'s colour. */
function VoiceGlyph({ className }: { className: string }) {
  const px = useWholePx();
  return (
    <span className="flex items-center" style={{ height: GLYPH[2]! + 2, gap: px.gap }} aria-hidden>
      {GLYPH.map((h, i) => (
        <span key={i} className={`block shrink-0 rounded-full transition-colors duration-150 ${className}`} style={{ width: px(2), height: px(h) }} />
      ))}
    </span>
  );
}

/**
 * The voice in one chat, right of its model and effort: one still glyph. The chat the call speaks: bright. Every other
 * chat: dim, a button that moves voice there ("Move voice here"; with no call, "Start voice here": app/voice move).
 */
export function ChatVoice({ convId }: { convId: string | null }) {
  const voiceMode = useStore((s) => s.voiceMode);
  const here = useStore((s) => s.voiceMode && !!convId && s.voiceChatId === convId);
  const vaultPath = useStore((s) => s.vaultPath);
  if (isPopout || !convId) return null;
  if (here)
    return (
      <span data-el="chat-voice" data-here="1" className="flex items-center h-5 px-1.5" title="Voice is in this chat">
        <VoiceGlyph className="bg-foreground" />
      </span>
    );
  const tip = voiceMode ? "Move voice here" : "Start voice here";
  return (
    <button
      data-offer="app/voice.move"
      data-el="chat-voice"
      type="button"
      disabled={!vaultPath}
      onClick={() => void moveVoiceTo(convId)}
      title={tip}
      aria-label={tip}
      className="group flex items-center h-5 px-1.5 rounded-md hover:bg-accent/60 transition-colors duration-150 disabled:opacity-40"
    >
      <VoiceGlyph className="bg-muted-foreground/45 group-hover:bg-foreground" />
    </button>
  );
}
