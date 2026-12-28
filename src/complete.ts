// The app's model requests, all in pi on the box (server/engine/pi/side.ts):
//
//  - side(): Ctrl+K (one input) — a side thread of the open conversation (pi forks
//    its session: the same agent, the same context) with pi's read-only tools.
//    The answer streams (`onText`); a popover's next request continues the
//    same side thread (`side`).
//  - complete(): a one-shot (a note's title and summary, spoken math as
//    notation) — pi with no session and no tools, on the box's fast model.
//
// The box itself runs one-shots in process (server/main.ts sets that). With no
// box, or the box unreachable, they fail with the same words the chat shows.
export type CompleteRequest = {
  /** The system prompt. */
  instructions: string;
  /** The one user message. */
  text: string;
  /** Images (data: URLs) the request is about. */
  images?: string[];
  /** The box's cheap fast model, not its agent model. */
  fast?: boolean;
};

export type Complete = (req: CompleteRequest) => Promise<string>;

export type SideRequest = {
  kind: "inline";
  /** Whether the open file can take an edit (the agent gets ProposeEdit). */
  editable?: boolean;
  /** The open file and Carl's selection in it (offsets): what ProposeEdit's lines and text are resolved against. */
  doc?: { text: string; from: number; to: number; ask?: string; path?: string; mine?: { from: number; to: number }[] };
  /** The other files open in the viewer: an edit may name one of them. */
  open?: { text: string; from: number; to: number; path: string; mine?: { from: number; to: number }[] }[];
  /** Where he asked from, for a chat it hands his words to. */
  about?: string;
  text: string;
  /** data: URLs. */
  images?: string[];
  /** The conversation whose pi session the side thread forks (none: a fresh session). */
  convId?: string | null;
  /** Continue this side thread (the popover's earlier requests). */
  side?: string | null;
};

/** An edit the agent proposed (ProposeEdit): `newText` replaces the range from..to of the open file (an insert, a replace or a delete). */
export type EditProposal = {
  /** The open file it changes (its path in the vault), when not the one the box is on. */
  file?: string;
  newText: string;
  /** Something he must know and cannot see in the edit. */
  tell?: string;
  /** His words that ask for more than he selected (src/plugins/ask/review.ts fitScope). */
  wider?: string;
  kind?: "replace" | "insert" | "delete";
  /** The range of the open file it replaces (offsets as the popover opened it); from === to: an insertion. */
  from?: number;
  to?: number;
  /** The text now in that range (shown struck). */
  removed?: string;
};
export type SideResult = { text: string; side: string; proposals?: EditProposal[]; /** It did something in the app; "shown": opened a file to look at beside where he is; "chat": handed to a new one; "full": no free spot for the file he asked for. */ acted?: "app" | "shown" | "chat" | "full"; /** The file he asked to change, which is not open. */ closed?: string };
export type SideOpts = { onText?: (text: string, proposals?: EditProposal[], drawing?: { link: string; svg: string; file?: string }, doing?: { name: string; input?: unknown }) => void; signal?: AbortSignal; /** Captured file workspace, independent of conversation owner. */ vaultPath?: string | null };

let impl: Complete | null = null;

/** Where one-shots run (the server sets its own; the app goes to its box). */
export function setComplete(fn: Complete): void {
  impl = fn;
}

export async function complete(req: CompleteRequest): Promise<string> {
  if (impl) return impl(req);
  const r = await (await import("./boxChat")).boxSide({ kind: "once", system: req.instructions, text: req.text, images: req.images, fast: !!req.fast });
  return r.text;
}

/** Ctrl+K: the box gets ready for a request like this one (server/engine/claude/side.ts warm). Best effort. */
export async function sideAhead(req: Pick<SideRequest, "kind" | "editable" | "convId" | "side">, vaultPath: string | null): Promise<void> {
  await (await import("./boxChat")).boxSideAhead(req, vaultPath);
}

/** Ctrl+K on the box: the final text and the side thread's id. */
export async function side(req: SideRequest, opts: SideOpts = {}): Promise<SideResult> {
  return (await import("./boxChat")).boxSide(req, opts);
}
