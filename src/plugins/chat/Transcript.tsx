// The chat pane's transcript (Track 1; part `transcript` of app/chat, src/plugins/chat): everything the pane draws
// around the rows, moved here from src/ChatPane.tsx unchanged. While the box starts or there is no box, a screen that
// says so (no box: a way to Settings → Box); otherwise the header slot, the messages (only the newest CHAT_WINDOW drawn;
// older ones join as Carl scrolls up or the agent asks), "new messages" when he has scrolled away mid-reply, the live
// tail, and above the composer the plan, the ongoing-work line and the composer slot.
// The rows themselves are app/chat-rows' renderers; the composer is app/composer; the header is this plugin's own.
//
// src/ChatPane.tsx mounts it (./index.tsx `transcript`) through the plugin host; while the records are not known yet, or the plugin is off, this same component is
// drawn in the app's own tree. Speed: it reads the store per field, and the history is a memoized list, so a keystroke
// in the composer (its own root) or a streaming reply never re-walks the history.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { planCards, currentPlan, type PlanCard } from "../../planPlace";
import { isCompactionDivider } from "../../chatContext";
import { useStore, type ChatMessage, type LiveTool } from "../../store";
import { Button } from "../../ui";
import { BOX_UNREACHABLE, NO_BOX, STARTING, boxRetry } from "../../boxChat";
import { VerdictLine } from "../../chatExtras";
import { uiChoice } from "../../uiChoices";
import { taskState, type TaskRec } from "../../backgroundTasks";
import { OngoingLine } from "../../OngoingLine";
import { useChatGate } from "../../chatGate";
import { ComposerSlot } from "../../ComposerPanel";
import { scrollHold } from "../composer/draft";
import { MessageBubble, PinnedPlan, PlanRow, StepsRow, THINKING, planShowsInline, type LiveSteps } from "../chat-rows/rows";
import { LiveTail, type Place as TailPlace } from "../chat-rows/tail";
import { riseSent } from "./rise";
import { CHAT_REVEAL_EVENT, groupsSteps, rowChain, rowItems, rowsVersion, setVisibleRows, subscribeRows, type RowItem } from "../../chatRows";
import { ChatHeaderSlot } from "../../ChatHeader";
import { DockHeader } from "./Header";
import { isPopout } from "../../windowKind";
import { emitChatEvent, paneScrolled, setPaneScroll } from "./model";
import { NEAR_BOTTOM, follows, type Place } from "./follow";
import { scopedState, useChatScope, useScopedStore } from "../../chatScope";
import { Composer } from "../composer/Composer";
import { openChatInTileOf } from "../../tiles";
import { RowChat } from "../../rowOpen";
import { WordFade } from "../../wordFade";
import { gateReply, useDrawn } from "../../voiceGate";
import { captionReply } from "../../voiceCaptions";
import { holds, inTime, useAlong } from "../../readAlong";

const NO_SUBAGENTS: TaskRec[] = [];
const NO_LIVE_TOOLS: LiveTool[] = [];
const isDivider = isCompactionDivider as (m: unknown) => boolean;

/** How many messages a chat draws at first, and how many more each scroll to the top adds. */
const CHAT_WINDOW = 60;

/** Settings, at its Box section (the no-box screen's button; the offers' openBoxSettings). */
export function openBoxSettings() {
  useStore.getState().setShowSettings(true);
  // The pane renders on React's next commit: look for the section for a few frames.
  let tries = 0;
  const go = () => {
    const el = document.querySelector('[data-settings="box"]');
    if (el) el.scrollIntoView({ block: "start" });
    else if (++tries < 20) requestAnimationFrame(go);
  };
  requestAnimationFrame(go);
}

/** The chat pane's transcript and what sits with it (the box starting / no-box screens, the header slot, the window of
 *  messages, jump-to-latest, the plan, the ongoing-work line, the composer slot). */
export function Transcript() {
  // Per-field selectors so the pane only re-renders when the field it
  // actually reads changes. Destructuring the whole store was causing
  // every keystroke to rebuild the entire message list because the
  // agent's streamingText/liveTools updates were waking this component
  // 60+ times per second.
  // A chat tile (src/chatScope.ts): this view is of that chat; none, the active one.
  const scope = useChatScope();
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  // A tile of a chat that is not the active one (the focused chat tile is the active chat: it has the real composer
  // and the pane's offers).
  // A chat tile is always its own view (its own header and composer), even of the chat the docked panel shows.
  const foreign = !!scope;
  const foreignRef = useRef(foreign);
  foreignRef.current = foreign;
  const convNow = () => scopedState(useStore.getState(), scopeRef.current).activeConversationId;
  const messages = useScopedStore((s) => s.messages);
  const busy = useScopedStore((s) => s.busy);
  // Fullscreen chat and the popout draw the header in their own top bar (src/FullscreenChat.tsx).
  const inOwnBar = useStore((s) => !scope && (isPopout || (s.chatFullscreen && !s.popoutOpen)));
  const streamingText = useScopedStore((s) => s.streamingText);
  const streamingReasoning = useScopedStore((s) => s.streamingReasoning);
  const liveTools = useScopedStore((s) => s.liveTools);
  // Hooks must live above the early returns below (the box starting, no box): React's
  // Rules of Hooks require the same hook-call order on every render.
  const conversations = useStore((s) => s.conversations);
  const activeConversationId = useScopedStore((s) => s.activeConversationId);
  const activeConv = conversations.find((c) => c.id === activeConversationId);
  // A page reading the reply aloud: its blocks show here no earlier than the page draws them (src/voiceGate.ts).
  const drawn = useDrawn(activeConversationId, useStore((s) => s.activeConversationId));
  // A voice saying the reply (a call, or a page reading it aloud): the chat shows only its captions, exactly the words
  // the voice has reached (src/voiceCaptions.ts).
  const saying = activeConv?.saying ?? null;
  // Speak out loud: a reply shows as it is said (src/readAlong.ts).
  const along = useAlong(activeConversationId);
  const voice = !!activeConv?.voiceCall || drawn !== null || along !== null;
  const caption = saying?.text ?? "";
  const shown = useMemo(() => {
    const g = gateReply(messages, streamingText, drawn);
    const c = captionReply(g.messages, g.live, saying, caption, voice && !along);
    return inTime(c.messages, c.live, along);
  }, [messages, streamingText, drawn, saying, caption, voice, along]);
  useEffect(() => holds(shown.held), [shown.held]);
  // What the thread shows beside the text (chatExtras.tsx; uiChoices.ts picks
  // where each goes while Carl decides). Stable props, so the bubbles' memo
  // holds while a reply streams.
  const subagents = activeConv?.subagents ?? NO_SUBAGENTS;
  const parentConv = conversations.find((c) => c.subagents?.some((s) => s.kind !== "job" && s.threadId === activeConversationId));
  // A worker (or Back to the parent) opens where this view is: the docked panel switches to it, a chat tile shows it.
  const openSubagent = useCallback((id: string) => {
    if (scopeRef.current && openChatInTileOf(scopeRef.current, id)) return;
    useStore.getState().selectConversation(id);
  }, []);
  const runningTasks = useMemo(() => subagents.filter((s) => taskState(s) === "running"), [subagents]);
  const retryTurn = useCallback(() => {
    void boxRetry(convNow());
  }, []);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Track whether the user is pinned near the bottom. If they scroll up
  // mid-stream, stop auto-scrolling so they can read older messages in
  // peace. Only scrolling back to the bottom or Jump to latest re-pins
  // (./follow.ts): never a new message, not even his own.
  const pinnedToBottomRef = useRef(true);
  const placeRef = useRef<Place>({ top: 0, max: 0 });
  // Something new came in below since he scrolled up: Jump to latest shows until he is back down.
  const arrivedRef = useRef(false);
  const pin = (on: boolean) => {
    pinnedToBottomRef.current = on;
    // Following, the pane places the scroll itself: the browser's own anchoring would read as the reader moving up.
    const el = scrollRef.current;
    if (el && el.dataset.follow !== (on ? "1" : "0")) {
      el.dataset.follow = on ? "1" : "0";
      el.style.overflowAnchor = on ? "none" : "auto";
    }
    if (on) arrivedRef.current = false;
  };
  /** Where the scroller is now, and whether that means the reader let go of the bottom or took hold of it. */
  const readPlace = (el: HTMLElement) => {
    const now = { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
    pin(follows(pinnedToBottomRef.current, placeRef.current, now));
    placeRef.current = now;
  };
  const showJump = () => {
    const { top, max } = placeRef.current;
    setShowJumpToLatest(!pinnedToBottomRef.current && max - top >= NEAR_BOTTOM && (arrivedRef.current || busy || streamingText.length > 0));
  };
  const toEnd = (el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    placeRef.current = { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
  };
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const jumpShownRef = useRef(false);
  jumpShownRef.current = showJumpToLatest;

  // Only the newest messages are drawn; older ones join as you scroll up, as in
  // Claude Code. Drawing a whole long thread (1,500 bubbles) made every keystroke
  // and every remount (Ctrl+Shift+F, opening a file) take seconds.
  const [chatWindow, setChatWindow] = useState({ conv: activeConversationId, count: CHAT_WINDOW });
  const shownCount = chatWindow.conv === activeConversationId ? chatWindow.count : CHAT_WINDOW;
  const windowStartRef = useRef(0);
  const windowConvRef = useRef(activeConversationId);
  const heightBeforeOlderRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    // Older messages went in above: keep what was on screen where it was.
    const el = scrollRef.current;
    const before = heightBeforeOlderRef.current;
    if (!el || before == null) return;
    heightBeforeOlderRef.current = null;
    el.scrollTop += el.scrollHeight - before;
  });
  // Every turn runs on the box: no box, nothing to chat with; the box out of
  // reach, the composer is off (with the reason) and the feed retries
  // (src/chatGate.ts: the composer reads the same).
  const { starting, noBox, boxDown, downWhy } = useChatGate();

  // The agent's scrollTo (app/chat-rows) asks for a row above the window: draw from it down. A core swap asks each
  // chat view for the row that was at its top, on its own scroller (src/coreSwap.ts).
  useEffect(() => {
    const own = scrollRef.current;
    const onReveal = (e: Event) => {
      if (foreignRef.current && e.currentTarget !== own) return;
      const at = Number((e as CustomEvent<{ index?: number }>).detail?.index);
      const st = scopedState(useStore.getState(), scopeRef.current);
      const msgs = st.messages;
      if (!Number.isInteger(at) || at < 0 || at >= msgs.length) return;
      let n = 0;
      for (let i = msgs.length - 1; i >= at; i--) if (!msgs[i]!.hidden && !msgs[i]!.waiting) n++;
      const conv = st.activeConversationId;
      setChatWindow((w) => ({ conv, count: Math.max(n, w.conv === conv ? w.count : CHAT_WINDOW) }));
    };
    window.addEventListener(CHAT_REVEAL_EVENT, onReveal);
    own?.addEventListener(CHAT_REVEAL_EVENT, onReveal);
    return () => {
      window.removeEventListener(CHAT_REVEAL_EVENT, onReveal);
      own?.removeEventListener(CHAT_REVEAL_EVENT, onReveal);
    };
  }, [starting, noBox]);

  const shownChatRef = useRef({ conv: activeConversationId, count: messages.length, messages, busy, live: !!shown.live, since: 0 });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const was = shownChatRef.current;
    const same = was.conv === activeConversationId;
    shownChatRef.current = { conv: activeConversationId, count: messages.length, messages, busy, live: !!shown.live, since: same && was.since ? was.since : performance.now() };
    if (!el) return;
    // A reply that came whole while he watches, never drawn as it streamed (a short one is written and finished within
    // one poll), fades in too; not what a chat opens with. What he sent while it worked may stand after it.
    if (same && messages !== was.messages && was.busy && !was.live && !voice && was.count && performance.now() - was.since > 1000) {
      const had = new Set(was.messages.map((m) => m.mid));
      const came = messages.filter((m) => m.role === "assistant" && !m.system && !m.hidden && m.mid && !had.has(m.mid) && m.content.trim());
      // (One he has read already, under a new id, is not new.)
      const seen = came.length === 1 && was.messages.some((m) => m.content === came[0]!.content && !messages.some((n) => n.mid === m.mid));
      const one = came.length === 1 && !seen ? came[0]!.mid! : null;
      const row = one && el.querySelector(`[data-message-id="${CSS.escape(one)}"] > div > .prose-chat`);
      if (row) WordFade.whole(row);
    }
    if (was.conv !== activeConversationId) {
      // Another chat opens at its newest message.
      heldScrollRef.current = null;
      pin(true);
      setShowJumpToLatest(false);
    } else if (el.clientHeight) {
      // A wheel tick whose scroll event is still on its way counts already.
      readPlace(el);
      if (!pinnedToBottomRef.current) {
        if (messages.length > was.count || streamingText || streamingReasoning || liveTools.length || caption || along) arrivedRef.current = true;
        showJump();
      }
    }
    // streamingText flushes ~5 Hz. Smooth-scrolling on top of every
    // flush stacks animations and fights the layout grow, which reads
    // as stutter. Snap instantly during stream — the eye sees a
    // smooth flow because tokens land in quick succession.
    if (pinnedToBottomRef.current) toEnd(el);
    riseSent(el, messages);
    // A call's captions grow word by word with no new message: the thread follows them too.
  }, [activeConversationId, messages, streamingText, streamingReasoning, liveTools, caption, along]);

  // The thread's box shrinks when something appears above the composer (the
  // pinned plan, the subagent strip): stay at the bottom if we were there.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // So do its rows: one that goes (Thinking) pulls the end up, and the next to come would find him above it, as if he had
    // scrolled. (He may have: his own move is read first.)
    const ro = new ResizeObserver(() => {
      if (!el.clientHeight) return;
      readPlace(el);
      if (pinnedToBottomRef.current) toEnd(el);
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
    // (The thread is not drawn while the box starts or there is none.)
  }, [starting, noBox]);

  // Pasting an image adds a thumbnail row above the composer, which resizes the thread box
  // (twice: once when the row appears, once when the picture decodes). The thread must stay
  // exactly where it was, at the bottom or wherever he had scrolled to, and never jump to the top.
  // The composer (a plugin, its own React root) holds and restores it through scrollHold.
  const heldScrollRef = useRef<{ top: number; pinned: boolean; until: number } | null>(null);
  const holdScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    heldScrollRef.current = { top: el.scrollTop, pinned: pinnedToBottomRef.current, until: Date.now() + 1500 };
  };
  const restoreHeldScroll = () => {
    const el = scrollRef.current;
    const h = heldScrollRef.current;
    if (!el || !h) return false;
    if (Date.now() > h.until) {
      heldScrollRef.current = null;
      return false;
    }
    pin(h.pinned);
    el.scrollTop = h.pinned ? el.scrollHeight : h.top;
    placeRef.current = { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
    return true;
  };
  if (!foreign) {
    scrollHold.hold = holdScroll;
    scrollHold.restore = restoreHeldScroll;
  }

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    paneScrolled();
    if (restoreHeldScroll()) return;
    readPlace(el);
    showJump();
    if (el.scrollTop < 400 && windowStartRef.current > 0 && heightBeforeOlderRef.current == null) {
      heightBeforeOlderRef.current = el.scrollHeight;
      setChatWindow({ conv: activeConversationId, count: shownCount + CHAT_WINDOW });
      emitChatEvent("olderShown", { by: "scroll", shown: shownCount + CHAT_WINDOW });
    }
  };

  /** He opened a row to read it: what it shows stays put, though more comes in below (one that still fits: following on). */
  const openedToRead = (e: { target: EventTarget }) => {
    const row = (e.target as Element).closest?.("summary")?.parentElement as HTMLDetailsElement | null | undefined;
    if (!row || row.open || !pinnedToBottomRef.current) return;
    pin(false);
    setTimeout(() => {
      const el = scrollRef.current;
      if (el && el.scrollHeight - el.clientHeight - el.scrollTop < NEAR_BOTTOM) pin(true);
    }, 100);
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    pin(true);
    setShowJumpToLatest(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    emitChatEvent("jumped");
  };

  // The pane's scroll, for the chat pane plugin's offers (src/plugins/chat: scrollToBottom, showOlder, scroll state).
  const scrollLive = useRef({ shownCount, activeConversationId });
  scrollLive.current = { shownCount, activeConversationId };
  useEffect(() => {
    if (foreign) return;
    const visible = () => useStore.getState().messages.filter((m) => !m.hidden && !m.waiting).length;
    return setPaneScroll({
      state: () => {
        const el = scrollRef.current;
        const total = visible();
        const shown = useStore.getState().messages.slice(windowStartRef.current).filter((m) => !m.hidden && !m.waiting).length;
        return { atBottom: el ? el.scrollHeight - el.scrollTop - el.clientHeight < 40 : true, shown, total, older: total - shown, jump: jumpShownRef.current };
      },
      toBottom: () => {
        const el = scrollRef.current;
        pin(true);
        setShowJumpToLatest(false);
        if (el) toEnd(el);
      },
      older: (n, top) => {
        const el = scrollRef.current;
        const { shownCount: now, activeConversationId: conv } = scrollLive.current;
        const total = visible();
        const count = n === "all" ? total : Math.min(total, now + Math.max(1, Math.floor(n)));
        if (count > now) {
          if (el && !top) heightBeforeOlderRef.current = el.scrollHeight;
          setChatWindow({ conv, count });
        }
        if (top) {
          pin(false);
          requestAnimationFrame(() => {
            if (scrollRef.current) scrollRef.current.scrollTop = 0;
          });
        }
      },
    });
  }, [foreign]);

  // The running background tasks, for the offers' tasksChanged (only when the running set changes).
  const taskKey = runningTasks.map((t) => t.threadId).join(" ");
  const firstTasks = useRef(true);
  useEffect(() => {
    if (firstTasks.current) {
      firstTasks.current = false;
      return;
    }
    emitChatEvent("tasksChanged", { running: runningTasks.length });
  }, [taskKey]);

  const todos = useMemo(() => currentPlan(messages), [messages]);
  const plans = useMemo(() => planCards(messages), [messages]);
  // The rows: every unbroken run of thoughts and tool calls is one (src/chatRows.ts rowItems), what still streams of it
  // included, unless a plugin draws the live tool calls or the reasoning its own way (then the tail has them).
  const rowsV = useSyncExternalStore(subscribeRows, rowsVersion, rowsVersion);
  const items = useMemo(
    () => rowItems(shown.messages, isDivider, (i) => plans.some((p) => p.index === i && planShowsInline(p.todos))),
    [shown.messages, plans, rowsV],
  );
  const inRun = useMemo(() => {
    const own = (k: string) => groupsSteps() && rowChain(k)[0]?.id === `builtin:${k}`;
    return { tools: own("live-tool"), reasoning: own("reasoning") };
  }, [rowsV]);
  const runTools = inRun.tools && liveTools.length ? liveTools : NO_LIVE_TOOLS;
  const runReasoning = inRun.reasoning && !shown.live ? streamingReasoning : "";
  // Where the turn stands with nothing streaming: on the run of steps it just did (its row goes on saying so), under
  // what it just wrote, or on a row of its own.
  const place = useMemo<TailPlace>(() => {
    if (!busy) return "row";
    const at = taken(shown.messages as ChatMessage[]);
    const last = items.filter((it) => it.index < at).pop();
    if (last && inRun.tools && inRun.reasoning && joinsRun(last, at, plans)) return "steps";
    const m = shown.messages[at - 1];
    return m?.role === "assistant" && !m.system && m.content.trim() ? "text" : "row";
  }, [busy, shown.messages, items, inRun, plans]);
  const liveSteps = useMemo<LiveSteps | null>(
    () => (runTools.length || runReasoning.trim() ? { tools: runTools, reasoning: runReasoning } : place === "steps" && !shown.live && !liveTools.length && !streamingReasoning ? THINKING : null),
    [runTools, runReasoning, place, shown.live, liveTools, streamingReasoning],
  );
  if (starting) {
    return (
      <div className="h-full flex flex-col bg-card border-l border-border" data-el="box-starting">
        <div className="flex-1 flex items-center justify-center px-8">
          <div className="max-w-[260px] text-center space-y-3">
            <p className="text-[13px] text-foreground/90">{STARTING}…</p>
            <p className="text-[11.5px] text-muted-foreground leading-relaxed">No box needed: this app runs it. The first start takes a moment.</p>
          </div>
        </div>
      </div>
    );
  }

  if (noBox) {
    return (
      <div className="h-full flex flex-col bg-card border-l border-border" data-el="no-box">
        <div className="flex-1 flex items-center justify-center px-8">
          <div className="max-w-[260px] text-center space-y-3">
            <p className="text-[13px] text-foreground/90">{NO_BOX}</p>
            <p className="text-[11.5px] text-muted-foreground leading-relaxed">The agent runs on your box. Files, notes and history work here without it.</p>
            <Button data-offer="app/chat.openBoxSettings" variant="secondary" size="sm" onClick={openBoxSettings} className="w-full">
              Settings → Box
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const verdict = activeConv?.state === "done" ? activeConv.verdict : undefined;
  let windowStart = 0;
  for (let i = messages.length - 1, n = 0; i >= 0; i--) {
    if (messages[i]!.hidden || messages[i]!.waiting) continue;
    if (++n > shownCount) { windowStart = i + 1; break; }
  }
  // Never half a run of steps at the top: its count would change as older ones join.
  for (const it of items) if (it.steps && it.index < windowStart && it.of[it.of.length - 1]! >= windowStart) windowStart = it.index;
  // Scrolled up, the rows above him stay drawn as new ones join below: the window moves on once he is back down.
  if (!pinnedToBottomRef.current && windowConvRef.current === activeConversationId) windowStart = Math.min(windowStart, windowStartRef.current);
  windowStartRef.current = windowStart;
  windowConvRef.current = activeConversationId;

  return (
    <RowChat.Provider value={activeConversationId ?? ""}>
    <div className={`h-full flex flex-col bg-card relative ${scope ? "" : "border-l border-border"}`} data-el="chat-transcript">
      {/* The pane's header (the chat's name, the cost, the ⋯ menu): this plugin's header part, with a
          built-in fallback (src/ChatHeader.tsx). Fullscreen chat and the popout draw it in their top bar instead. */}
      {!inOwnBar && (foreign ? <DockHeader /> : <ChatHeaderSlot />)}
      <div
        className="flex-1 min-h-0 overflow-auto px-3 py-4 pb-8 relative"
        data-el="chat-scroll"
        // As it opens, following; pin() changes both from then on (constants here, so React never writes them again).
        data-follow="1"
        style={{ overflowAnchor: "none" }}
        data-chat={scope ?? undefined}
        ref={scrollRef}
        onScroll={onScroll}
        onWheel={(e) => {
          heldScrollRef.current = null;
          // Already at the end (the content shrank to it): no scroll event will say he wants to follow again.
          const el = scrollRef.current;
          if (e.deltaY > 0 && el && el.scrollHeight - el.clientHeight - el.scrollTop < 1) pin(true);
        }}
        onTouchStart={() => { heldScrollRef.current = null; }}
        onClickCapture={openedToRead}
        onPointerDown={() => { heldScrollRef.current = null; }}
      >
        <div className="max-w-[820px] mx-auto space-y-4">
        {messages.length === 0 && !streamingText && boxDown && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none" data-el="box-down-empty">
            <div className="text-center space-y-1">
              <p className="text-[15px] font-medium text-foreground/90">{BOX_UNREACHABLE}</p>
              <p className="text-[12px] text-muted-foreground">{downWhy}. Retrying — files and notes work meanwhile.</p>
            </div>
          </div>
        )}

        {parentConv && <button data-offer="app/chat.openParent" type="button" data-el="worker-parent" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => openSubagent(parentConv.id)}>Back to {parentConv.title || "parent chat"}</button>}

        <HistoryList
          messages={shown.messages as ChatMessage[]}
          items={items}
          live={liveSteps}
          windowStart={windowStart}
          onRetry={retryTurn}
          plans={plans}
          scoped={foreign}
        />




        {verdict && uiChoice("verdict") === "thread" && <VerdictLine verdict={verdict} />}

        {/* What streams now: the live tail's rows (src/plugins/chat-rows/tail.tsx), each drawn by its kind's renderer. */}
        <LiveTail text={shown.live} reasoning={streamingReasoning} tools={liveTools} busy={busy} inRun={inRun} place={place} />

        </div>
      </div>

      <div className="relative">
        <div className="pointer-events-none absolute -top-12 left-0 right-0 h-12 bg-gradient-to-t from-card to-transparent" />
        {showJumpToLatest && (
          <button data-offer="app/chat.scrollToBottom"
            onClick={jumpToLatest}
            className="absolute -top-10 left-1/2 -translate-x-1/2 h-7 px-3 flex items-center gap-1.5 rounded-full border border-border bg-card shadow-md text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent/60 z-10"
            title="Jump to latest"
          >
            <ChevronDown className="h-3 w-3" />
            new messages
          </button>
        )}

        <div className="group/composer p-3 max-w-[820px] mx-auto w-full">
          {/* The plan above the composer, when the plan renderer places it there (its placement option). */}
          <PinnedPlan todos={todos} busy={busy} />
          {activeConv && (
            <OngoingLine
              conversation={{ ...activeConv, ...(uiChoice("cost") !== "reply" ? { costUsd: undefined } : {}) }}
              size="chat"
              className="px-1 pb-1.5"
              verdict={uiChoice("verdict") === "ongoing"}
            />
          )}
          {/* A chat tile: the same composer as the chat panel's, on that chat and its own draft (Carl 11-26). */}
          {foreign && scope ? <Composer chatId={scope} /> : <ComposerSlot />}
        </div>
      </div>
    </div>
    </RowChat.Provider>
  );
}


/** How many messages the agent has taken: what still waits for it is drawn below. */
function taken(messages: readonly ChatMessage[]): number {
  let end = messages.length;
  while (end > 0 && (messages[end - 1]!.waiting || messages[end - 1]!.hidden)) end--;
  return end;
}
/** Whether the newest row is a run of steps the work under way goes on in (nothing is drawn right under it). */
const joinsRun = (last: RowItem, end: number, plans: PlanCard[]): boolean =>
  last.steps && last.of[last.of.length - 1] === end - 1 && !plans.some((p) => p.index === end - 1 && planShowsInline(p.todos));

/** The thread's messages. Its own memoized component so a keystroke in the composer
 * (its own root) never re-walks the history: only a new message, the window or the
 * run state redraws it. */
const HistoryList = memo(function HistoryList({
  messages, items, live, windowStart, onRetry, plans, scoped,
}: {
  scoped?: boolean;
  messages: ChatMessage[];
  items: readonly RowItem[];
  /** The steps still under way (null: none): they join the newest run, or start one. */
  live: LiveSteps | null;
  windowStart: number;
  onRetry: () => void;
  /** Each plan's card under the reply that wrote it; the plan renderer decides whether it shows there (PlanRow). */
  plans: PlanCard[];
}) {
  // What is on screen, for the agent (src/chatRows.ts visibleRows; read only when asked).
  useEffect(() => void (!scoped && setVisibleRows(messages, windowStart, isDivider, items)), [messages, windowStart, scoped, items]);
  // Under way: right after the last message the agent has taken (what waits for it is drawn below).
  const end = taken(messages);
  const drawn = items.filter((it) => (it.steps ? it.of[it.of.length - 1]! : it.index) >= windowStart);
  const last = live ? drawn.filter((it) => it.index < end).pop() : undefined;
  const joins = last?.steps && joinsRun(last, end, plans) ? last : null;
  const steps = (it: { index: number; of: number[] }, l: LiveSteps | null) => <StepsRow key={`steps-${it.index}`} index={it.index} of={it.of} messages={it.of.map((i) => messages[i]!)} live={l ?? undefined} />;
  const alone = live && !joins ? steps({ index: end, of: [] }, live) : null;
  // One list, so a run under way keeps its place (and its element) when its steps land in the log.
  const out: ReactNode[] = [];
  let placed = !alone;
  for (const it of drawn) {
    const i = it.steps ? it.of[it.of.length - 1]! : it.index;
    const m = messages[i]!;
    if (!placed && it.index >= end) {
      placed = true;
      out.push(alone);
    }
    if (it.steps) {
      out.push(steps(it, it === joins ? live : null));
    } else
      out.push(
        <MessageBubble
          key={m.mid ?? i}
          message={m}
          index={i}
          onRetry={onRetry}
          voiceCont={!!m.voice && i > 0 && !!messages[i - 1]?.voice && !messages[i - 1]?.hidden}
        />,
      );
    // Native writes own their snapshot; never lift old work into the live window.
    for (const p of plans) if (p.index === i) out.push(<PlanRow key={p.id} todos={p.todos} index={i} />);
  }
  if (!placed) out.push(alone);
  return <>{out}</>;
});
