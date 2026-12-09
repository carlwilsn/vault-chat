// The chat pane's header (app/chat): the chat's name (and its project), the total cost when that is shown here, and the
// ⋯ menu: the entries in-process pages put there (api.host.chat.menuItem, src/chatMenuItems.ts), drawn only when there
// is one (Carl 11-23: its Memory and ElevenLabs voice entries went). Docked, it is a slim row at the top
// of the pane (DockHeader); in fullscreen chat and the popout it sits in the window's own top bar (BarTitle).
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { MoreHorizontal } from "lucide-react";
import { useChatScope, useScopedStore } from "../../chatScope";
import { TileHeadActions, useTileAround } from "../../TileTitle";
import { useProjects } from "../../ProjectChip";
import { projectName } from "../../projects";
import { uiChoice } from "../../uiChoices";
import { formatCost } from "../../ongoingWork";
import { chatMenuItems, subscribeChatMenuItems } from "../../chatMenuItems";
import { emitChatEvent, setMenuOpen, useChatMenu } from "./model";

function useTitle(): { title: string; project: string } {
  // in a chat tile, that tile's chat (src/chatScope.ts); elsewhere the active one.
  const conv = useScopedStore((s) => s.conversations.find((c) => c.id === s.activeConversationId));
  const projects = useProjects();
  // A project's own thread is named after the project already.
  const project = conv?.project && conv.kind !== "project" ? projectName(conv.project, projects) : "";
  return { title: conv?.title || "New chat", project };
}

function useTotalCost(): string | undefined {
  const cost = useScopedStore((s) => {
    if (uiChoice("cost") !== "total") return undefined;
    const c = s.conversations.find((x) => x.id === s.activeConversationId);
    return c?.costUsd ?? s.messages.reduce((n, m) => n + (m.costUsd ?? m.usage?.costUsd ?? 0), 0);
  });
  return formatCost(cost);
}

/** The ⋯ button and its menu. `align`: which edge of the button the menu lines up with. */
export function ChatMenu({ align = "right" }: { align?: "left" | "right" }) {
  // A chat tile's ⋯ is its own (the panel's is app/chat's menu state): opening one never opens the others.
  const inTile = !!useChatScope();
  const panelOpen = useChatMenu((s) => s.open);
  const [tileOpen, setTileOpen] = useState(false);
  const open = inTile ? tileOpen : panelOpen;
  const setOpen = inTile ? setTileOpen : setMenuOpen;
  const items = useSyncExternalStore(subscribeChatMenuItems, chatMenuItems, chatMenuItems);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, inTile]);
  // Nothing to offer: no ⋯ at all.
  if (!items.length && !open) return null;
  const row = "flex items-center gap-2 w-full text-left px-3 py-1.5 text-[12px] hover:bg-accent transition-colors";
  return (
    <div className="relative pointer-events-auto" ref={ref}>
      <button data-offer="app/chat.openMenu"
        type="button"
        data-el="chat-menu-button"
        aria-label="Chat menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={`h-6 w-6 flex items-center justify-center rounded hover:bg-accent/60 ${open ? "text-foreground" : "text-muted-foreground hover:text-foreground"}`}
        title="More"
      >
        <MoreHorizontal className="h-3.5 w-3.5" />
      </button>
      {open && (
        <div data-el="chat-menu" className={`absolute top-full mt-1 ${align === "right" ? "right-0" : "left-0"} w-56 rounded-lg border border-border bg-card shadow-lg z-50 py-1`}>
          {items.map((i) => (
            <button data-offer="app/chat.clickItem"
              key={i.key}
              type="button"
              data-el="chat-menu-item"
              data-item={i.key}
              className={row}
              title={i.title}
              onClick={() => {
                setOpen(false);
                i.onClick();
                emitChatEvent("itemClicked", { key: i.key, by: i.by });
              }}
            >
              <span className="flex-1 truncate">{i.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The docked pane's header: a slim row, the chat's name centred in the messages' column, the cost and ⋯ on the right. in
 *  a chat tile it is the tile's handle (src/TileTitle.tsx): the ⋯ and the cost at the left, the name centred, zoom and
 *  close at the right end on hover only. */
export function DockHeader() {
  const { title, project } = useTitle();
  const cost = useTotalCost();
  const ref = useRef<HTMLDivElement>(null);
  const inTile = !!useTileAround(ref);
  const name = (
    <div className={`flex-1 min-w-0 flex items-baseline gap-1.5 text-[12px] justify-center ${inTile ? "select-none" : ""}`} data-el="chat-header-title">
      <span className="text-foreground/80 truncate">{title}</span>
      {project && <span className="text-muted-foreground truncate">· {project}</span>}
    </div>
  );
  const costEl = cost && (
    <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums select-none" data-el="total-cost" title="What this conversation has cost so far">
      {cost}
    </span>
  );
  return (
    <div ref={ref} data-el="chat-header" data-tile-head={inTile ? "" : undefined} className={`relative shrink-0 h-8 flex items-center gap-2 ${inTile ? "pl-1.5 pr-3" : "px-3"}`}>
      {inTile ? (
        <>
          <ChatMenu align="left" />
          {costEl}
          {name}
          <TileHeadActions />
        </>
      ) : (
        // the same centered column as the messages and composer (Transcript.tsx: max-w-[820px] mx-auto)
        <div className="max-w-[820px] mx-auto w-full min-w-0 flex items-center gap-2" data-el="chat-header-column">
          {name}
          {costEl}
          <ChatMenu />
        </div>
      )}
    </div>
  );
}

/** Fullscreen chat's (and the popout's) top bar: the chat's name, then " · <project>" only when the chat is in one, then ⋯. */
export function BarTitle() {
  const { title, project } = useTitle();
  return (
    <div data-el="chat-header" className="flex items-center gap-1 min-w-0 max-w-[60%]">
      <div data-el="chat-title" className="flex items-baseline gap-1.5 min-w-0 text-[12px]">
        <span className="text-foreground/85 truncate">{title}</span>
        {project && <span className="text-muted-foreground truncate">· {project}</span>}
      </div>
      <ChatMenu align="left" />
    </div>
  );
}
