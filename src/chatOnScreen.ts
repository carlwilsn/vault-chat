// Whether a chat is open on this window's screen: in a tile, or in the chat panel while that is open. A chat that speaks, and
// ends when it is closed (./speakAloud.ts).
import { useStore } from "./store";
import { useTiles } from "./tiles";

/** Null: not known (the chats are being loaded). */
export function chatOnScreen(id: string): boolean | null {
  if (useTiles.getState().slots.some((s) => s.content?.type === "chat" && s.content.chatId === id)) return true;
  const s = useStore.getState();
  if (!s.activeConversationId || !s.conversationsLoaded) return null;
  return s.activeConversationId === id && (!s.rightCollapsed || s.popoutOpen || s.chatFullscreen);
}
/** A chat moved between the panel and a tile is on neither for a moment. */
const MOVE_MS = 120;
/** A page that has just loaded puts its panels back within this. */
const LOAD_MS = 8_000;

/** Calls `gone` once, when the chat is closed. `loading`: it was open before a load and may not be back on screen yet. */
export function whenClosed(id: string, gone: () => void, loading = false): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seen = !loading;
  let over = false;
  const look = () => {
    const on = chatOnScreen(id);
    seen ||= !!on;
    clearTimeout(timer);
    timer = undefined;
    if (on === false && !over)
      timer = setTimeout(() => {
        if (over || chatOnScreen(id) !== false) return;
        end();
        gone();
      }, seen ? MOVE_MS : LOAD_MS);
  };
  const offs = [useStore.subscribe(look), useTiles.subscribe(look)];
  const end = () => {
    over = true;
    clearTimeout(timer);
    for (const f of offs) f();
  };
  look();
  return end;
}
