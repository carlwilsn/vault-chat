// The Ctrl+K box's shared state (src/plugins/ask, app/ask): what a request is (the anchor it opens at, the
// selection and the text around it, a PDF page's context), and the boxes open now. Each open box (./Prompt.tsx, the
// plugin's or the built-in copy drawn in the app's tree) registers here while it is on screen, with what it shows and
// what its buttons do, so the offers (./index.tsx) read and act on the box Carl sees: what the agent does through
// PluginAct is what his keys and clicks do. Shared with the app, so the plugin
// and the fallback see the same boxes.

export type InlineEditAnchor = {
  left: number;
  top: number;
  bottom: number;
  // Optional right edge. When present (PDF marquee), placement treats
  // the anchor as a full rect and places the popover on the side the
  // drag ended — dirX/dirY carry the drag direction.
  right?: number;
  // Sign of the drag's horizontal motion (+1 right, -1 left). Used only
  // with `right`. Defaults to +1 if omitted.
  dirX?: number;
  // Sign of the drag's vertical motion (+1 down, -1 up). Defaults to +1.
  dirY?: number;
};

// PDF marquees carry richer location info: the canvas-overlap page is
// authoritative (computed from canvas geometry, not text matching), and
// PREV/CURRENT/NEXT page text comes from a page-indexed array — so the
// ask agent gets context that is anchored to where the user actually is
// in the doc, not "wherever the captured snippet first matches in a
// joined full-text string." Image leads, page label is explicit.
export type PdfContext = {
  pageNum: number;
  totalPages: number;
  fileName: string;
  currentPageText: string;
  prevPageText: string | null;
  nextPageText: string | null;
};

export type InlineEditRequest = {
  anchor: InlineEditAnchor;
  selection: string;
  /** The whole file and the selection's offsets in it (an editor only): what the agent's ProposeEdit resolves against. */
  doc?: { text: string; from: number; to: number };
  before: string;
  after: string;
  language?: string;
  /** Opened with no file in it (over the chat, an empty tile, the file tree). */
  anywhere?: boolean;
  // Optional screenshot (data URL) sent to the agent alongside the
  // text context. Not shown to the user.
  imageDataUrl?: string;
  // Optional source-location hint for when this request later becomes
  // a note — e.g. "page=3" for a PDF marquee, "L42" for a code cursor.
  sourceAnchor?: string;
  // PDF-only: structured page-keyed context. When present, the ask
  // agent uses this in place of the flat before/after dump.
  pdfContext?: PdfContext;
};

/** What an open box shows now (the offers' `open` state). */
export type AskBoxState = {
  id: string;
  /** The vault-relative file it was opened on, or null. */
  file: string | null;
  /** It may propose an edit to the file (opened in an editor); otherwise it only answers (a viewer). */
  editable: boolean;
  selection: string;
  where: string | null;
  /** What is typed in it, not sent yet. */
  prompt: string;
  /** Sent while an answer was on its way: it goes when that answer is there ("": none). */
  waiting?: string;
  /** The question it last sent, and its answer so far. */
  asked: string | null;
  answer: string;
  streaming: boolean;
  /** While it works: what it is doing, in the words he sees. */
  doing?: string;
  /** How many of its exchanges he moved to the chat. */
  moved?: number;
  error: string | null;
  /** What the agent says he must know about the edit and cannot see in it, or "". */
  tell: string;
  /** The draft showing in the text, change by change: what was there, what it becomes, and which of the two shows (all alike). */
  changes: { before: string; after: string; showing: "before" | "after" }[];
  /** The draft's part in other open files (a move between two notes): Accept takes it all, or nothing. */
  also?: { file: string; changes: { before: string; after: string }[] }[];
  /** No free spot for a file he asked for: the tiles he can pick to make way. */
  makeWay?: { tile: string; spot: string; name: string; mark?: string }[];
  /** The note he asked to change is not open: its name. */
  notOpen?: string;
  /** The change he is on (an index in changes), or null: no edit. */
  change: number | null;
  turns: number;
  images: number;
  /** The vault files @-mentioned in it (name, path), the pictures captured in it (source, anchor), a capture under way. */
  references?: { name: string; path: string }[];
  captured?: { source: string | null; anchor: string | null }[];
  capturing?: boolean;
  /** Where it sits: moved (dragged off its anchor), its left / top on screen, the answer area's height when resized. */
  position?: { moved: boolean; left: number; top: number | null; answerHeight: number | null };
};

/** An open box's handle: what it shows and what its controls do (each the same as the click or key). */
export type AskBox = {
  read(): AskBoxState;
  /** The files (absolute) its draft is in. */
  drafts?(): string[];
  type(text: string): void;
  submit(text?: string): Promise<void> | void;
  accept(): boolean;
  close(): void;
  sendToChat(): Promise<void> | void;
  /** To change `i` (its arrows, a click on it in the text). */
  goTo(i: number): void;
  /** Before / After: the text as it was, or the draft. */
  flip(): void;
  focus(): void;
  /** Its other controls (the @ menu's pick, Capture, a picture's ×, moving and resizing it): by name. */
  more?: Record<string, (a: Record<string, unknown>) => unknown>;
};

let seq = 0;
const boxes = new Map<string, AskBox>();
type Listener = (event: string, data?: unknown) => void;
const listeners = new Set<Listener>();

/** A fresh id for a box (ask-1, ask-2, ...). */
export const nextAskId = (): string => `ask-${++seq}`;

/** A box on screen; the off when it closes. */
export function registerAskBox(id: string, box: AskBox): () => void {
  boxes.set(id, box);
  emitAskEvent("opened", { id });
  return () => {
    if (boxes.get(id) !== box) return;
    boxes.delete(id);
    emitAskEvent("closed", { id });
  };
}

/** The boxes open now, oldest first. */
export const askBoxes = (): [string, AskBox][] => [...boxes.entries()];

/** The box an action means: the one named, else the newest. */
export function askBox(id?: unknown): [string, AskBox] {
  const all = askBoxes();
  if (!all.length) throw new Error("no Ctrl+K box is open (Carl opens one with Ctrl+K in a file)");
  if (id === undefined || id === null || id === "") return all[all.length - 1]!;
  const hit = all.find(([k]) => k === String(id));
  if (!hit) throw new Error(`no open box "${String(id)}" (open: ${all.map(([k]) => k).join(", ")})`);
  return hit;
}

/** The keyboard goes to the open box, if there is one. */
export function focusAskBox(): boolean {
  const last = askBoxes().pop();
  last?.[1].focus();
  return !!last;
}

/** What the boxes did (opened, closed, asked, answered, accepted, rejected, sentToChat), for the offers' events. */
export function onAskEvent(fn: Listener): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
export function emitAskEvent(event: string, data?: unknown): void {
  for (const f of [...listeners]) {
    try {
      f(event, data);
    } catch {
      /* a listener's own failure */
    }
  }
}

/** A pane that opens a box without an editor (Ctrl+K on a rendered note, a PDF, a page, an image, a notebook):
 *  registered by the active pane while it shows `file`, so app/ask's open action does what the key does. */
const openers = new Map<string, () => void>();
export function registerAskOpener(file: string, open: () => void): () => void {
  openers.set(file, open);
  return () => {
    if (openers.get(file) === open) openers.delete(file);
  };
}
export const askOpenerOf = (file: string): (() => void) | null => openers.get(file) ?? null;

const changedFns = new Set<() => void>();
/** Something a box shows changed (each box calls this after it draws): the offers' watch. */
export function askChanged(): void {
  for (const f of [...changedFns]) f();
}
export function onAskChanged(fn: () => void): () => void {
  changedFns.add(fn);
  return () => void changedFns.delete(fn);
}

/** Tests: forget every box. */
export function _resetAskBoxes(): void {
  boxes.clear();
}
