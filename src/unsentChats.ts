// New chats with nothing sent yet, and what is typed in the composers. Both live only in this page: the box makes a
// chat at its first message, so its list never names one, and after a load such a chat looks the same as a deleted one
// (its tile came back empty, 12-22). So they are carried across the load themselves, and the deleted-chat check
// (src/tiles.ts restoreTiles) stays as strict as it was:
//   a core swap      in the swap's own record (src/coreSwap.ts SwapState.unsent), attachments included
//   any other load   (a New window's reload in a swap, a core that did not come up) this window's sessionStorage,
//                    written as the page goes
//   an app restart   localStorage, kept as they change: the chats and the text, not pictures and files (too big for it)
// The chats go back in the list before the box's list is read (src/store.ts loadConversations).
import { useStore } from "./store";
import { emptyConversation, type Conversation } from "./conversations";
import { MAIN_ID } from "./threads";
import { parkedDrafts, useTiles } from "./tiles";
import { activeDraft, draftFor, tileDraftList, watchTileDrafts, type Draft } from "./plugins/composer/draft";
import { _boxChatSession } from "./boxChat";
import { isPopout, windowNo } from "./windowKind";

export type KeptDraft = Pick<Draft, "input" | "mentions" | "images" | "files" | "picks">;
export type Unsent = {
  chats: Pick<Conversation, "id" | "title" | "kind" | "project" | "createdAt">[];
  /** The chat tiles' drafts, by chat. */
  tiles: Record<string, KeptDraft>;
  /** The docked panel's drafts of the chats it is not showing now, by chat. */
  parked: Record<string, KeptDraft>;
};
/** What a load other than a swap's gets: the docked composer's own draft with it. */
type Kept = Unsent & { dock: KeptDraft | null; conv: string | null };

const KEY = `vc.unsent${windowNo > 1 ? `:window-${windowNo}` : ""}`;
/** The swap's record (src/coreSwap.ts SWAP_KEY; by name: that module is only loaded for a swap). */
const SWAP_KEY = "vc.coreSwap";

const filled = (d: KeptDraft) => !!(d.input || d.mentions?.length || d.images?.length || d.files?.length || d.picks?.length);
export const keptDraft = (d: KeptDraft): KeptDraft => ({ input: d.input, mentions: d.mentions, images: d.images, files: d.files, picks: d.picks });
/** A draft without its pictures and files. */
export const lightDraft = (d: KeptDraft): KeptDraft => ({ ...d, images: [], files: [] });
const each = (r: Record<string, KeptDraft>, f: (d: KeptDraft) => KeptDraft) => Object.fromEntries(Object.entries(r).map(([k, d]) => [k, f(d)]));
export const lightUnsent = <T extends Unsent>(u: T): T => ({ ...u, tiles: each(u.tiles, lightDraft), parked: each(u.parked, lightDraft) });

/** The unsent chats on screen or with something typed, and every draft but the docked composer's own. */
export function unsentNow(): Unsent {
  const s = useStore.getState();
  const tiles = Object.fromEntries(tileDraftList().map(([id, d]) => [id, keptDraft(d.useDraft.getState())] as const).filter(([, d]) => filled(d)));
  const parked = Object.fromEntries([...parkedDrafts].filter(([id, d]) => id !== s.activeConversationId && filled(d)).map(([id, d]) => [id, keptDraft(d)]));
  const shown = new Set([s.activeConversationId, ...useTiles.getState().slots.map((x) => (x.content?.type === "chat" ? x.content.chatId : null)), ...Object.keys(tiles), ...Object.keys(parked)]);
  const box = _boxChatSession();
  const chats = s.conversations
    .filter((c) => c.id !== MAIN_ID && shown.has(c.id) && !box?.isKnown(c.id))
    .map((c) => ({ id: c.id, title: c.title, kind: c.kind, project: c.project, createdAt: c.createdAt }));
  return { chats, tiles, parked };
}

/** Put carried chats in the list (one already there stays as it is). */
export function withChats(list: Conversation[], chats: Unsent["chats"] | undefined): Conversation[] {
  const add = (chats ?? []).filter((c) => typeof c?.id === "string" && !list.some((x) => x.id === c.id));
  return add.length ? [...add.map((c) => ({ ...emptyConversation(), ...c })), ...list] : list;
}
/** The drafts back in their composers; one with something in it already is left alone. */
export function putDrafts(u: Partial<Unsent>): void {
  for (const [id, d] of Object.entries(u.tiles ?? {})) {
    const api = draftFor(id);
    if (!filled(api.useDraft.getState())) api.useDraft.setState(d);
  }
  for (const [id, d] of Object.entries(u.parked ?? {})) if (!parkedDrafts.has(id)) parkedDrafts.set(id, { ...d, attachError: null, sending: 0 });
}

const parse = (raw: string | null | undefined) => {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};
/** At a start, before the box's list: what this window kept. The chats are returned for the list; the drafts are put
 *  back here, except a swap's (restoreSwapState puts its own back). */
export function carriedChats(conv: string | null): Unsent["chats"] {
  if (isPopout) return [];
  let k: Kept | null = null;
  try {
    const swap = parse(globalThis.sessionStorage?.getItem(SWAP_KEY));
    if (swap) return swap.unsent?.chats ?? [];
    k = parse(globalThis.sessionStorage?.getItem(KEY)) ?? parse(localStorage.getItem(KEY));
  } catch {
    /* no storage */
  }
  if (!Array.isArray(k?.chats)) return [];
  putDrafts(k);
  if (k.dock && k.conv === conv && !filled(activeDraft.useDraft.getState())) activeDraft.useDraft.setState(k.dock);
  return k.chats;
}

/** Keep them for the next load from now on (src/boxChat.ts, once the kept tiles are back). Returns the undo. */
export function keepUnsent(): () => void {
  const now = (): Kept => {
    const d = keptDraft(activeDraft.useDraft.getState());
    return { ...unsentNow(), dock: filled(d) ? d : null, conv: useStore.getState().activeConversationId };
  };
  let last = "";
  let t: ReturnType<typeof setTimeout> | null = null;
  const save = () => {
    if (t) clearTimeout(t);
    t = null;
    const k = now();
    const j = JSON.stringify({ ...lightUnsent(k), dock: k.dock && lightDraft(k.dock) });
    if (j === last) return;
    last = j;
    try {
      localStorage.setItem(KEY, j);
    } catch {
      /* full: the last one kept stands */
    }
  };
  const soon = () => void (t ??= setTimeout(save, 400));
  const leave = () => {
    save();
    try {
      if (!sessionStorage.getItem(SWAP_KEY)) sessionStorage.setItem(KEY, JSON.stringify(now()));
    } catch {
      /* full: localStorage has the text */
    }
  };
  const offs = [
    useStore.subscribe((s, p) => void ((s.conversations !== p.conversations || s.activeConversationId !== p.activeConversationId) && soon())),
    useTiles.subscribe(soon),
    activeDraft.useDraft.subscribe(soon),
    watchTileDrafts(soon),
  ];
  const win = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
  win?.addEventListener("pagehide", leave);
  try {
    sessionStorage.removeItem(KEY); // taken (carriedChats); written again as the page goes
  } catch {
    /* no storage */
  }
  soon();
  return () => {
    offs.forEach((f) => f());
    win?.removeEventListener("pagehide", leave);
    if (t) clearTimeout(t);
  };
}

/** Wait until these chats are in the list, or the box's own list was read (one missing then is really gone). False: the
 *  box did not say within `ms`, so one missing is not known to be deleted (the list may be an old cache's). */
export async function chatsKnown(ids: string[], ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    const s = useStore.getState();
    if (s.conversationsLoaded && (_boxChatSession()?.listRead || ids.every((id) => s.conversations.some((c) => c.id === id)))) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}
