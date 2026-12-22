// The right side of the line under the composer: the run's elapsed time, the context ring, New chat and the Chats
// toggle. Drawn by the composer plugin (src/plugins/composer) and by its built-in fallback (src/ComposerPanel.tsx), so
// New chat and the way to the chat list stay whatever happens to the composer.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MessageSquare, Plus } from "lucide-react";
import { useStore } from "./store";
import { useChatScope, useScopedStore } from "./chatScope";
import { useTiles } from "./tiles";
import { toggleChatsList } from "./chatDock";
import { shortcutHint } from "./shortcuts";
import { isPopout } from "./sync";
import { newChatHere, newChatInTile, placeOfChat } from "./chat-controller";
import { UsagePopover } from "./UsagePopover";
import { chatModelsNow } from "./chatModels";
import type { Conversation } from "./conversations";

export function ChatFooterTools({ ready, archived }: { ready: boolean; archived: boolean }) {
  // in a chat tile, that tile's chat (src/chatScope.ts); elsewhere the active one.
  const busy = useScopedStore((s) => s.busy);
  const lastContext = useScopedStore((s) => s.lastContext);
  // Its own, else (a blank chat: the box reports a window with a turn's usage) the window the latest chat on the model
  // every chat runs on (one setting, src/chatModels.ts) reported, so a blank chat on a 1M model reads 0 / 1M.
  const boxWindow = useScopedStore((s) => (s.boxChat?.on ? windowFor(s.conversations, s.activeConversationId, chatModelsNow().model) : undefined));
  // The box's model window (reported with its usage); unknown until it reports one.
  const ctxWindow = boxWindow ? { tokens: boxWindow, known: true } : { tokens: 200_000, known: false };
  // Fullscreen chat shows the chats as its left sidebar (FullscreenChat.tsx), so the button opens and closes that; the
  // docked layout keeps the overlay. The popout window is the fullscreen chat.
  const chatFullscreen = useStore((s) => isPopout || (s.chatFullscreen && !s.popoutOpen));
  // The chat list is the overlay at the right edge again (showChatsPanel).
  const chatsShown = useStore((s) => s.showChatsPanel);
  // For chats you can't see: "running" (something is still thinking) takes priority, else "unseen" (a background chat
  // finished and you haven't looked). Mirrors the per-row dot.
  const indicatorKind = useStore((s): "running" | "unseen" | null => {
    const off = s.conversations.filter((c) => c.id !== s.activeConversationId);
    return off.some((c) => c.status === "running") ? "running" : off.some((c) => c.unread) ? "unseen" : null;
  });
  // In a chat tile: its New chat replaces the tile's chat (same place), and there is no Chats toggle (Carl 11-24).
  // The composer plugin mounts in its own React root (no ChatScope through it): then the tile it sits in says.
  const rootRef = useRef<HTMLDivElement>(null);
  const [domScope, setDomScope] = useState<string | null>(null);
  useLayoutEffect(() => setDomScope(rootRef.current?.closest<HTMLElement>("[data-chat-tile]")?.dataset.chatTile ?? null), []);
  const scope = useChatScope() ?? domScope;
  const tileId = useTiles((t) => (scope ? (t.slots.find((s) => s.content?.type === "chat" && s.content.chatId === scope)?.id ?? null) : null));
  // Where its New chat goes when dragged out to a tile (src/tileDrag.ts): the same place as a click.
  const activeId = useScopedStore((s) => s.activeConversationId);
  const place = placeOfChat(scope ?? activeId ?? "main");
  // The chat list overlay, as Ctrl+Shift+C (one path, src/chatDock.ts).
  const toggleChatsPanel = () => toggleChatsList();
  return (
    <div ref={rootRef} className="flex items-center gap-2">
      {busy && <ElapsedTimer />}
      <UsagePopover
        scope={scope}
        title={contextTitle(lastContext, ctxWindow)}
        used={lastContext}
        limit={ctxWindow.tokens}
        known={ctxWindow.known}
        ring={<TokenRing used={lastContext} limit={ctxWindow.tokens} size={14} />}
      />
      {!archived && (
        <button data-offer="app/chats.newChat"
          onClick={() => {
            if (tileId) newChatInTile(tileId);
            else newChatHere();
            window.dispatchEvent(new CustomEvent("vc-focus-composer"));
          }}
          disabled={!ready}
          data-el="new-chat"
          data-place={place === "main" ? "main" : `project-${place}`}
          className="flex items-center gap-1 hover:text-foreground transition-colors disabled:opacity-40"
          title="New chat — a fresh conversation in this project (or the vault's main). Nothing is wiped: this one stays in the list."
        >
          <Plus className="h-3 w-3" />
          <span>New chat</span>
        </button>
      )}
      {!isPopout && !chatFullscreen && !tileId && (
        <button data-offer="app/chats.openPanel"
          onClick={toggleChatsPanel}
          className={`relative flex items-center gap-1 text-[11px] hover:text-foreground transition-colors ${chatsShown ? "text-foreground" : "text-muted-foreground"}`}
          data-el="chats-toggle"
          title={`Chats — your chats and projects, and what's running (${shortcutHint("view.chats")})`}
          aria-label="Chats"
        >
          <MessageSquare className="h-3 w-3" />
          {indicatorKind && (
            <span
              className="relative inline-flex h-1.5 w-1.5 ml-0.5"
              title={indicatorKind === "running" ? "A background chat is thinking" : "A background chat finished — unseen"}
            >
              {indicatorKind === "running" ? (
                // White, pulsing = a background chat is still thinking.
                <>
                  <span className="absolute inset-0 rounded-full bg-foreground opacity-60 animate-ping" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-foreground" />
                </>
              ) : (
                // Solid accent = a background chat finished, unseen.
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
              )}
            </span>
          )}
        </button>
      )}
    </div>
  );
}

function ElapsedTimer() {
  // Count from the run's real start so leaving and returning to a running
  // thread shows continuous elapsed time, not a restart from 0. The start lives
  // on the conversation itself (`runStartedAt`, stamped when the prompt was
  // sent), so it's correct for EVERY source — manual, voice, mission, worker,
  // phone — and survives open/close and reload. Falls back to the global
  // busyStartedAt, then to mount time, if a start somehow wasn't recorded.
  const startedAt = useScopedStore((s) => {
    const active = s.conversations.find((c) => c.id === s.activeConversationId);
    return active?.runStartedAt ?? s.busyStartedAt;
  });
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = startedAt ?? Date.now();
    const tick = () => setSeconds(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [startedAt]);
  const mm = Math.floor(seconds / 60);
  const ss = seconds % 60;
  const label = mm > 0 ? `${mm}:${ss.toString().padStart(2, "0")}` : `${ss}s`;
  return (
    <span className="tabular-nums opacity-70" title="Agent running">
      {label}
    </span>
  );
}

function TokenRing({ used, limit, size }: { used: number; limit: number; size: number }) {
  const r = (size - 2) / 2;
  const circ = 2 * Math.PI * r;
  const pct = Math.min(used / limit, 1);
  // The track is the quiet divider grey and the used arc the text colour, so even a short arc reads in every theme
  // (high contrast's border is white: a grey arc on a white track looked like an empty ring, 11-23).
  const color = pct < 0.5 ? "hsl(var(--foreground))" : pct < 0.8 ? "hsl(40, 90%, 55%)" : "hsl(0, 72%, 58%)";
  return (
    <svg width={size} height={size} className="shrink-0">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="hsl(var(--divider))" strokeWidth={1.5} />
      <circle
        cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={1.5}
        strokeDasharray={circ} strokeDashoffset={circ * (1 - pct)}
        strokeLinecap="round"
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

/** A chat's context window: its own as the box reported it; a chat with none yet (blank), the latest one reported by a
 *  chat on `model` (the global model), else by any chat. Exported for tests. */
export function windowFor(convs: readonly Conversation[], id: string | null, model: string): number | undefined {
  const own = convs.find((c) => c.id === id)?.contextWindow;
  if (own) return own;
  const known = convs.filter((c) => c.contextWindow).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return (known.find((c) => model && c.model === model) ?? known[0])?.contextWindow;
}

function contextTitle(used: number, w: { tokens: number; known: boolean }): string {
  const pct = Math.round((used / w.tokens) * 100);
  const of = w.known ? `${w.tokens.toLocaleString()}` : `~${w.tokens.toLocaleString()} (window unknown)`;
  return `Context: ${used.toLocaleString()} of ${of} tokens (${pct}%)`;
}

