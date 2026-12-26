// Where the words of a call go: the text box of the chat they were said in, at its end, wherever that chat is: a tile, the
// docked chat panel, or on neither (its unsent text is kept, src/tiles.ts parkedDrafts, and shows when it is opened).
import { useStore } from "../store";
import { boxOf, dictatedIn, watchBoxes, type DictatedIn } from "./composerText";
import type { Target } from "./target";

type Drafts = typeof import("../plugins/composer/draft");
type Parked = typeof import("../tiles")["parkedDrafts"];
let mods: { drafts: Drafts; parked: Parked } | null = null;
/** Loaded as a call starts: both reach back into the app. */
export async function loadDrafts(): Promise<void> {
  if (mods) return;
  const [drafts, tiles] = await Promise.all([import("../plugins/composer/draft"), import("../tiles")]);
  mods = { drafts, parked: tiles.parkedDrafts };
}

/** "panel", "tile", or "kept": on no screen. */
type Where = "panel" | "tile" | "kept";
const active = () => useStore.getState().activeConversationId;

function whereNow(chat: string, was: Where | null): Where {
  const tile = !!boxOf(chat);
  const panel = active() === chat;
  if (was === "tile" && tile) return "tile";
  if (was === "panel" && panel) return "panel";
  const at = globalThis.document?.activeElement;
  if (panel && !(tile && boxOf(chat) === at)) return tile && boxOf("") !== at ? "tile" : "panel";
  return tile ? "tile" : "kept";
}

/** The kept text of a chat on no screen, as a draft. One per chat: its place in the text stays. */
const keptStores = new Map<string, { getState(): { input: string }; subscribe(): () => void }>();
function draftAt(chat: string, where: Where): DictatedIn {
  const { drafts, parked } = mods!;
  if (where !== "kept") {
    const d = drafts.draftFor(where === "tile" ? chat : null);
    return dictatedIn(where === "tile" ? chat : "", d.useDraft, d.setInputOnly);
  }
  let store = keptStores.get(chat);
  if (!store) keptStores.set(chat, (store = { getState: () => ({ input: parked.get(chat)?.input ?? "" }), subscribe: () => () => {} }));
  return dictatedIn(`kept:${chat}`, store, (input) =>
    parked.set(chat, { ...(parked.get(chat) ?? { mentions: [], images: [], files: [], picks: [], attachError: null, sending: 0 }), input }),
  );
}

export class ChatPlace implements Target {
  private where: Where | null = null;
  private text: DictatedIn | null = null;
  private inner: Target | null = null;
  private words = "";
  private moving: Promise<void> | null = null;
  private closed = false;
  private offs: (() => void)[];

  constructor(
    readonly chat: string,
    private readonly dropped: () => void,
  ) {
    this.open();
    this.offs = [
      useStore.subscribe((s, was) => {
        if (s.activeConversationId !== was.activeConversationId) this.look();
      }),
      watchBoxes(() => this.look()),
    ];
  }

  /** The composer the words are in, as src/plugins/composer/draft.ts names it (null: the panel's). Undefined: none. */
  get composer(): string | null | undefined {
    return this.where === "panel" ? null : this.where === "tile" ? this.chat : undefined;
  }

  private open(): void {
    this.where = whereNow(this.chat, this.where);
    this.text = draftAt(this.chat, this.where);
    this.inner = this.text.open({ gone: () => {}, dropped: () => ((this.words = ""), this.dropped()) }, Infinity);
    this.inner.grey(this.words);
  }

  /** The chat went to another place on the screen, or off it: the words follow it once its text has. */
  private look(): void {
    if (this.closed || this.moving || whereNow(this.chat, this.where) === this.where) return;
    const from = this.where;
    this.inner?.close();
    this.inner = null;
    this.moving = (async () => {
      // The panel's text changes over in src/tiles.ts, behind the same import.
      await import("../plugins/composer/draft");
      await new Promise((r) => setTimeout(r, 0));
      this.moving = null;
      if (this.closed) return;
      this.open();
      if (from === "kept" && this.where === "tile") this.bringKept();
    })();
  }

  /** Text kept while the chat was on no screen, into the tile it is in now. */
  private bringKept(): void {
    const { drafts, parked } = mods!;
    const kept = parked.get(this.chat);
    const d = drafts.draftFor(this.chat);
    if (!kept?.input || d.useDraft.getState().input) return;
    parked.delete(this.chat);
    d.useDraft.setState(kept);
    this.text!.toEnd();
  }

  async ready(): Promise<void> {
    while (this.moving) await this.moving;
  }

  grey(text: string): void {
    // New words after a pause: at the end, wherever he typed meanwhile.
    if (text && !this.words) this.text?.toEnd();
    this.words = text;
    this.inner?.grey(text);
  }
  put(text: string): void {
    this.words = "";
    this.inner?.put(text);
  }
  last(): string | null {
    return this.inner?.last() ?? null;
  }
  replaceLast(text: string): void {
    this.words = "";
    this.inner?.replaceLast(text);
  }
  edited(): string | null {
    return this.inner?.edited() ?? null;
  }
  fixEdited(was: string, now: string): boolean {
    return this.inner?.fixEdited(was, now) ?? false;
  }
  close(): void {
    this.closed = true;
    this.offs.forEach((f) => f());
    this.inner?.close();
  }
}
