// Ctrl+K are one input: Carl talking to the agent, with his selection, the open file and his cursor
// as context. The agent decides per message: answer, propose an edit (the ProposeEdit tool: server/engine/proposeEdit.ts),
// or do more with its tools. Requests to the agent on the box, as a side thread of the open conversation (src/complete.ts
// side(); server/engine/pi/side.ts: pi forks the conversation's session, with
// pi's read-only tools). The conversation's history, the agent's instructions
// and what Carl did elsewhere come from the box; this module builds what the
// request itself says. A popover's later requests continue the same side
// thread, so they carry only what is new.
import { side, sideAhead, type SideOpts, type SideRequest, type SideResult } from "../../complete";
import { northStarPromptBlock } from "../../meta";
import { SCOPE_RULE, type Doc } from "./review";

function prependNorthStar(base: string, northStar?: string): string {
  const block = northStarPromptBlock(northStar ?? "");
  return block ? `${block}\n\n${base}` : base;
}

export type InlineTurn = { prompt: string; result: string };

export type InlineEditParams = {
  prompt: string;
  selection: string;
  before: string;
  after: string;
  language?: string;
  /** The popover's side thread (its earlier requests): this request refines them. */
  side?: string | null;
  /** All he has asked in this box, this one last: the words an edit past his selection may go by. */
  asks?: string;
  /** What he did with the last edit since the thread last heard from him. */
  since?: string;
  /** The file is not as the thread last had it (he wrote in it, or took an edit): it goes along again. */
  stale?: boolean;
  /** What was asked and answered before, for a thread that has to start over. */
  said?: { ask: string; reply: string }[];
  /** The open conversation: the side thread forks its pi session. */
  convId?: string | null;
  /** Images captured via the in-popover marquee injection. Each
   *  carries optional sourcePath / sourceAnchor so we can caption the
   *  image with "from <file> (<page=N>)" when handing it to the model
   *  — prevents the agent from asking where a loose image came from. */
  extraImages?: CapturedExtra[];
  /** Per-vault north-star brief, prepended to the request's rules so the
   *  inline editor honors the vault's declared mode. */
  northStar?: string;
  /** Whether the open file can take an edit (false for a PDF, image, rendered page): no ProposeEdit then. Default true. */
  editable?: boolean;
  /** The whole open file and the selection in it (offsets), when the editor can take an edit: ProposeEdit lines refer to it. */
  doc?: Doc;
  /** The open file, by its path in the vault. */
  file?: string;
  /** The other files open in the viewer, with the draft's part in them; `news`: the thread has not had this text. */
  open?: { rel: string; text: string; mine?: { from: number; to: number }[]; news?: boolean }[];
  /** What is on his screen, and the files his words may name (./around.ts). */
  screen?: string;
  maybe?: string;
  /** What was said in another box a moment ago. */
  lately?: { ask: string; reply: string } | null;
};

export type CapturedExtra = {
  imageDataUrl: string;
  sourcePath?: string;
  sourceAnchor?: string | null;
  /** Says what the image is (a capture the request refers to); replaces the source caption. */
  caption?: string;
};

/** The request's text and images, each image captioned in the text. */
function oneMessage(text: string, images: CapturedExtra[]): { text: string; images?: string[] } {
  if (images.length === 0) return { text };
  const captions = images.map((img, i) => {
    const src = img.sourcePath ? img.sourcePath.split("/").pop() : null;
    const what = img.caption ? img.caption : src ? `Captured region from ${src}${img.sourceAnchor ? ` (${img.sourceAnchor})` : ""}` : "Captured region";
    return `Image ${i + 1}: ${what}`;
  });
  return { text: `${text}\n\n${captions.join("\n")}`, images: images.map((x) => x.imageDataUrl) };
}

/** Where the request goes: a new side thread of the open conversation, or the popover's own. */
function target(p: InlineEditParams): Pick<SideRequest, "convId" | "side"> {
  return { convId: p.convId ?? null, ...(p.side ? { side: p.side } : {}) };
}

type Attached = Array<{ rel: string; path: string; content?: string | null }>;

/** The files Carl @mentioned, with their contents. */
function attachedBlock(attached?: Attached): string {
  if (!attached || attached.length === 0) return "";
  const blocks = attached.map((a) => (a.content == null ? `@${a.rel} — path: ${a.path} (binary or unreadable)` : `@${a.rel} — absolute path: ${a.path}\n${a.content}`));
  return `ATTACHED FILES (the user referenced these with @mention; paths are authoritative, do not search for them):\n${blocks.join("\n\n")}`;
}

const MAX_NUMBERED = 16000;

/** The box on the server knows one list of what was its own. */
const sentDoc = ({ took, ...d }: Doc) => (took?.length ? { ...d, mine: [...(d.mine ?? []), ...took] } : d);

/** Where the selection (or cursor) is, in lines. */
function caretWhere(d: { text: string; from: number; to: number }): string {
  const line = (off: number) => d.text.slice(0, off).split("\n").length;
  const a = line(d.from);
  if (d.from === d.to) return `cursor at line ${a}`;
  const b = line(d.to - (d.text[d.to - 1] === "\n" ? 1 : 0));
  return b === a ? `selection on line ${a}` : `selection on lines ${a}-${b}`;
}

function buildContextBody(p: InlineEditParams, instruction: string, attached?: Attached): string {
  const MAX_CTX = 4000;
  const before =
    p.before.length > MAX_CTX ? "…" + p.before.slice(-MAX_CTX) : p.before;
  const after =
    p.after.length > MAX_CTX ? p.after.slice(0, MAX_CTX) + "…" : p.after;

  const parts: string[] = [];
  if (p.language) parts.push(`FILE_LANGUAGE: ${p.language}`);
  const doc = p.doc;
  if (doc && doc.text.length <= MAX_NUMBERED) {
    // The whole file with line numbers, so ProposeEdit can say which lines (the numbers are not part of the file).
    const n = numbered(doc.text);
    parts.push(`FILE${p.file ? ` ${p.file}` : ""} (${n.lines} lines; the "N| " prefixes are line numbers added for you, not part of the file):\n${n.text}`);
    parts.push(`CARET: ${caretWhere(doc)}`);
  } else if (doc || before || after || p.selection) {
    parts.push(`BEFORE (file content before selection/cursor):\n${before}`);
    parts.push(`AFTER (file content after selection/cursor):\n${after}`);
    if (doc) parts.push(`CARET: ${caretWhere(doc)} (the file is too long to number: address an edit with oldText, or the selection)`);
  }
  const files = attachedBlock(attached);
  if (files) parts.push(files);
  // Last, side by side: what he pointed at and what he said about it (first, the rest of the file outweighed the selection).
  if (doc || p.selection) parts.push(p.selection ? `SELECTION (what he points at: "this", "these", "which of these" mean this text, and what it says comes before the rest of the file):\n${p.selection}` : "SELECTION: (empty — only new text goes at the cursor)");
  parts.push(`INSTRUCTION:\n${instruction}`);
  return parts.join("\n\n");
}

const INLINE_HEADER = `# Ctrl+K: Carl is talking to you from the small box he opens anywhere in vault-chat
It is for quick asks: a question, something in the app, an edit to a file he has open. Your reply shows in the box and is not added to the chat. Anything bigger you hand to a new chat. With his message come ON SCREEN (what he sees), OPEN FILES (what an edit may touch beside the file he asked from) and FILES HE MAY MEAN (guesses from his words). Word of background work in his conversation is not for this box: leave it out.
Decide from what he says:
- A question: answer in markdown, concisely. With a SELECTION, his question is about those words: open with what they themselves say, even when the rest of the file is silent on it, then add from the file only what bears on that. Use fenced code blocks for code and $...$ or $$...$$ for math. Start from the context you are given; when it is not enough, look it up with your tools (files in the vault, PDFs with PdfRead, images, the web). Never ask Carl for a screenshot or a copy of anything in his vault: read it yourself.
- Something in the app (open a file, tiles, panels, settings, a chat): do it, and that is all: your turn ends with it (he sees it), so say nothing beside it. Open a file with Show and no pane, at the place he names (heading, text, page): it goes beside what he has. A file that FILES HE MAY MEAN settles needs no search; when two fit equally, ask which. The rest is PluginAct on box:workspace, box:settings, box:pages or box:chats, with no read first (two tiles from one: moveTile it to left, the other half is then empty). Several things: all in one step. Close, replace or move only what he said.
- A change to the file he asked from (FILE), or to one in OPEN FILES: call ProposeEdit with the action that fits (file: only for one in OPEN FILES). replace: existing lines become newText (adding comments, rewording, fixing: give the new version of just those lines, by startLine/endLine or oldText); insert: only NEW lines that are not in the file yet, before/after a line (afterLine/beforeLine) or at the cursor; delete: remove lines. An insert never repeats lines already in the file (the tool refuses it): to add comments to existing code, replace those lines with the commented version, or insert only the comment lines at the right spots. Without a line range or oldText, replace and delete act on his SELECTION and insert goes at his CURSOR. ${SCOPE_RULE} Several places: one call for each, all in one step, touching only the lines that change; they show as one edit. newText is in the surrounding style, without code fences unless fences belong in the file. The draft shows in the text itself and nothing is written until he accepts. If the tool answers with an error, fix the call and call it again. The edit is the whole answer: write nothing beside it, he sees the edit, not your words. When you had to guess or choose a value he did not give, or a fact contradicts what he asked, say that in ProposeEdit's assumed, in one short sentence; a correction, new writing and the plain reading of his words assume nothing.
- A picture in one of those files: draw it yourself, in ProposeEdit's image, in the same call that puts it in the file. A change to a drawing that is there edits that drawing (of, edits), never a new one drawn from nothing.
- A change to a file that is not open: ProposeEdit with file and action insert alone, and nothing else. The box tells him it isn't open; you are asked again once he has opened it. Never open it yourself for an edit.
- Work (a change to an app or its code, feedback on vault-chat, anything long or over many files): never do it here, not even a start. When he clearly wants it done, hand it over at once: PluginAct {plugin: "box:chats", action: "start", args: {text, place}}. text: his words as he said them, and only what they need to stand alone (what "this" is); where he asked from, his selection and pictures are added for you. place: "vault-chat" for the app itself, else the project it belongs to, or "main". That ends your turn: the chat answers him.
Pick the sensible reading and act ("make it say shail": a cursor showing the text "shail"). Ask only when it is truly ambiguous and acting would be costly or hard to undo.
When he has captured a region from a PDF (a LOCATION line is present and an image is attached), the image is the primary subject: describe what is visible first, then bring in page text as support. The LOCATION line tells you exactly which page he is on; trust it, and prefer the CURRENT PAGE text over PREV/NEXT. Do not invent theorem numbers or labels that are not visible.
The box holds one draft, over all the files it touches; he takes the whole of it or none. FILE and OPEN FILES show it with your edits so far in it; what you remember of a file may be gone since. A later message goes on from the draft: propose only what it changes (add to it, rework a part, delete a part he wants out: "take the poem out"); the rest of the draft stays as it is. A question about it is answered in words and changes nothing. If he asks the same again, the last did not do it for him: replace it with another, never answer that it is there, done or waiting.`;

const READ_ONLY_FILE = "\nHe did not ask from a file that can be edited: an edit names one in OPEN FILES (file, with line numbers or oldText).";

// Structured page-keyed context for PDF marquees. Fixes the old
// behavior where surrounding context was sliced from a single joined
// full-text string via indexOf(captured snippet) — which could anchor
// on the wrong page entirely if the snippet's prefix happened to match
// elsewhere in the doc. Now the page comes from canvas-overlap geometry
// (authoritative), and PREV/NEXT are direct page-array lookups.
export type PdfAskContext = {
  pageNum: number;
  totalPages: number;
  fileName: string;
  currentPageText: string;
  prevPageText: string | null;
  nextPageText: string | null;
};

export type InlineParams = InlineEditParams & {
  // Optional region screenshot (data URL) to attach to the first user
  // message alongside the text context. Used by the PDF marquee so the
  // model can see math, tables, and diagrams that text extraction
  // mangles.
  imageDataUrl?: string;
  // PDF-only: when present, the first request uses a structured
  // page-keyed context block (LOCATION + CURRENT/PREV/NEXT pages)
  // instead of the flat before/after dump.
  pdfContext?: PdfAskContext;
  // User-attached files via @mention. Content is pre-loaded by the
  // caller (null for binaries) so we don't re-read here.
  attachedFiles?: Array<{ rel: string; path: string; content: string | null }>;
  // Images captured mid-conversation via the popover's Capture button.
  // Attached to the LATEST request only.
  extraImages?: CapturedExtra[];
};

/** The answer (markdown, streamed to `onText`), and the side thread a follow-up continues. */
export function runInline(p: InlineParams, opts: SideOpts = {}): Promise<SideResult> {
  return side(buildInlineRequest(p), opts);
}

/** He opened the box, or began a follow-up in it: what the request to come runs on is started now. */
export function readyInline(p: Pick<InlineEditParams, "convId" | "side" | "editable">, vaultPath: string | null): void {
  void sideAhead({ kind: "inline", editable: true, ...target(p as InlineEditParams) }, vaultPath).catch(() => undefined);
}

const numbered = (text: string): { lines: number; text: string } => {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const w = String(lines.length).length;
  return { lines: lines.length, text: lines.map((l, i) => `${String(i + 1).padStart(w)}| ${l}`).join("\n") };
};

/** What else is around: his screen, the other open files, the files he may mean. */
function aroundBlock(p: InlineEditParams): string {
  const open = (p.open ?? []).filter((f) => f.news !== false).map((f) => {
    if (f.text.length > MAX_NUMBERED) return `${f.rel} (too long to show: read it, and address an edit with oldText)`;
    const n = numbered(f.text);
    return `${f.rel} (${n.lines} lines):\n${n.text}`;
  });
  return [
    p.screen ? `ON SCREEN:\n${p.screen}` : "",
    open.length ? `OPEN FILES (an edit there passes file):\n${open.join("\n\n")}` : "",
    p.maybe ? `FILES HE MAY MEAN:\n${p.maybe}` : "",
  ].filter(Boolean).join("\n\n");
}

/** Where he asked from, for the chat his words are handed to. */
function aboutText(p: InlineParams): string {
  const at = p.pdfContext ? `page ${p.pdfContext.pageNum}` : p.doc ? caretWhere(p.doc) : "";
  const pointed = p.selection.trim();
  return [
    "[Carl sent this from the Ctrl+K box and went on with what he was doing: answer him here, in this chat.",
    `His words there: ${JSON.stringify(p.asks ?? p.prompt)}`,
    p.file ? `He was in ${p.file}${at ? ` (${at})` : ""}.` : "",
    p.screen ? `On his screen:\n${p.screen}` : "",
    pointed ? `He had selected:\n${pointed.length > 6000 ? `${pointed.slice(0, 6000)}…` : pointed}` : "",
    p.imageDataUrl || p.extraImages?.length ? "The pictures are what he captured or had in front of him." : "",
  ].filter(Boolean).join("\n") + "]";
}

/** Exactly what a Ctrl+K request sends. */
export function buildInlineRequest(p: InlineParams): SideRequest {
  let text: string;
  if (p.side) {
    // A follow-up in the same side thread: only what is new.
    text = (p.stale && p.doc ? [p.since, aroundBlock(p), "FILE as it is now, your edits so far in it (earlier line numbers no longer hold):", buildContextBody(p, p.prompt, p.attachedFiles)] : [p.since, aroundBlock(p), attachedBlock(p.attachedFiles), p.prompt]).filter(Boolean).join("\n\n");
  } else {
    const body = p.pdfContext ? buildPdfContextBody(p, p.prompt, p.pdfContext, p.attachedFiles) : buildContextBody(p, p.prompt, p.attachedFiles);
    const before = p.said?.length ? `EARLIER IN THIS BOX (his message refines or follows this):\n${p.said.map((s) => `Carl: ${s.ask}\nYou: ${s.reply}`).join("\n")}${p.since ? `\n${p.since}` : ""}\n\n` : p.lately ? `A MOMENT AGO, IN ANOTHER BOX (his message may go on from it):\nCarl: ${p.lately.ask}\nYou: ${p.lately.reply}\n\n` : "";
    const around = aroundBlock(p);
    text = `${prependNorthStar(p.doc ? INLINE_HEADER : INLINE_HEADER + READ_ONLY_FILE, p.northStar)}\n\n${before}${around ? `${around}\n\n` : ""}${body}`;
  }
  // The marquee's region first (with the first request), then images captured in the popover.
  const images: CapturedExtra[] = [...(p.imageDataUrl && !p.side ? [{ imageDataUrl: p.imageDataUrl }] : []), ...(p.extraImages ?? [])];
  const open = (p.open ?? []).map((f) => ({ path: f.rel, text: f.text, from: f.text.length, to: f.text.length, ...(f.mine?.length ? { mine: f.mine } : {}) }));
  return { kind: "inline", editable: true, about: aboutText(p), ...(open.length ? { open } : {}), ...(p.doc ? { doc: { ...sentDoc(p.doc), ask: p.asks ?? p.prompt, ...(p.file ? { path: p.file } : {}) } } : {}), ...target(p), ...oneMessage(text, images) };
}

// Build the first request's content for a PDF marquee ask. Layout:
//
//   LOCATION + CAPTURED TEXT first so the model frames its answer
//   around "the user is on page N looking at this region." Image goes
//   into the user content array separately (right after this text), so
//   model order is: location label → image → labeled page texts →
//   question. The QUESTION lands last because recency pulls a stronger
//   signal from later content in the prompt.
function buildPdfContextBody(p: InlineParams, instruction: string, ctx: PdfAskContext, attached?: Attached): string {
  const parts: string[] = [];
  parts.push(
    `LOCATION: page ${ctx.pageNum} of ${ctx.totalPages} in ${ctx.fileName}`,
  );
  if (p.selection) {
    parts.push(`CAPTURED TEXT (inside the marqueed rectangle):\n${p.selection}`);
  } else {
    parts.push(
      "CAPTURED TEXT: (none — the rectangle has no extractable text; rely on the image)",
    );
  }
  parts.push(
    `CURRENT PAGE (page ${ctx.pageNum} — where the user is):\n${ctx.currentPageText || "(empty)"}`,
  );
  if (ctx.prevPageText) {
    parts.push(`PREV PAGE (page ${ctx.pageNum - 1}):\n${ctx.prevPageText}`);
  }
  if (ctx.nextPageText) {
    parts.push(`NEXT PAGE (page ${ctx.pageNum + 1}):\n${ctx.nextPageText}`);
  }
  const files = attachedBlock(attached);
  if (files) parts.push(files);
  parts.push(`QUESTION:\n${instruction}`);
  return parts.join("\n\n");
}

export function stripCodeFence(s: string): string {
  const trimmed = s.trim();
  const m = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/.exec(trimmed);
  return m ? m[1] : s;
}
