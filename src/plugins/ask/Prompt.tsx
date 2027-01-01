// The Ctrl+K box (part `prompt` of app/ask, src/plugins/ask): one input to the agent with Carl's selection, the
// open file and his cursor as context. A question is answered in the box and changes nothing. The box holds one draft of
// the file: each edit (ProposeEdit) changes it, and it shows in the text itself, in place (./surface.ts, drawn by the editor
// that opened the box). The box, under it, turns it to Before for a look; Accept writes the
// whole draft, X drops it. src/InlineEditPrompt.tsx mounts it through
// the plugin host (its props: the request, the editor's surface, onCancel), and draws this same component in the app's
// tree while the records are unknown or the plugin is off. While it is open it registers with ./view.ts for the offers.
// Speed: its text is its own state, so a keystroke redraws only this box (Ctrl+K keystroke-to-paint is timed).
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createPortal } from "react-dom";
import { StreamingMarkdown } from "../../Markdown";
import { Camera, X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { useStore } from "../../store";
import { fileKind, isUnreadableAsText } from "../../fileKind";
import { cn } from "../../lib/utils";
import { readyInline, runInline, stripCodeFence, type InlineTurn } from "./request";
import { askImages, vaultPicture } from "./images";
import { tintSelection } from "./tint";
import { blobDataUrls, pastedParts } from "../../chatImage";
import type { EditProposal, SideResult } from "../../complete";
import { openAsks, type AskVisit } from "../../openAsks";
import { openFree, openInstead } from "../../tiles";
import { filesHeMayMean, noteName, onScreenNow, openFiles, tilesToPick, wayNamed, type OpenFile } from "./around";
import { inVault } from "./images";
import { onNoRoom, type NoRoom } from "./room";
import { loadVaultNorthStar } from "../../meta";
import { contextImageFor, fitCapture, flushActivity, recordActivity } from "../../activity";
import { editSummary } from "../../activityCore";
import { applied, docNow, fitScope, rebase, redraft, runEnd, SELECT_FIRST, shownAt, type Change, type Doc } from "./review";
import { RowChat } from "../../rowOpen";
import { toolPhrase, workingWords } from "../chat-rows/phrase";
import { LINE, Words } from "../chat-rows/words";
import { endDrawing, setDrawing } from "../../drawings";
import { resolveImageSrc } from "../../livePreview";
import { carried, carryOn, keepWords, keptWords, lately, type Said } from "./carry";
import type { AskSurface } from "./surface";
import { useDictatedBox, useDraftOf } from "../../dictation/composerText";
import { GreyUnder } from "../../dictation/GreyUnder";
import { dictatingIn, dropIn, finishIn } from "../../dictation/target";
import { setTalk } from "../../dictation/talk";
import { isMod } from "../../shortcuts";
import { askChanged, emitAskEvent, nextAskId, registerAskBox, type InlineEditAnchor, type InlineEditRequest } from "./view";

const POPOVER_WIDTH = 380;
const MARGIN = 8;
const MIN_VERTICAL_SPACE = 160;
/** An answer shows this much before it scrolls. */
const ANSWER_HEIGHT = 210;
/** More changes than this: the box docks at the bottom of the note. */
const DOCK_OVER = 4;
// (.vc-ask-*: the box in Classic and in Soft, App.css.)
const ICON = "vc-ask-btn grid shrink-0 place-items-center rounded hover:text-foreground";

type Placed = { left: number; top?: number; bottom?: number; maxHeight?: number };

export type AskPromptProps = {
  request: InlineEditRequest;
  /** The file it was opened on, as its tile has it (null: none). Never the app's active file: with several tiles that can be another. */
  file: string | null;
  /** The editor it was opened in, where an edit shows (none: a PDF, an image, a page, a rendered note: it only answers).
   *  Gone later: its file is off screen, and the box waits out of sight until it has one again (src/openAsks.ts). */
  surface?: AskSurface;
  onCancel: () => void;
};

/** The draft: the changes in the text, the one he is on, and whether he is looking at the text as it was. */
type Review = { changes: Change[]; i: number; before?: boolean; /** The question that last changed it (its place in the box). */ turn: number; /** Not drawn now: he is typing in the text, or it is not on screen. */ held?: boolean };
/** The draft's part in another open file than the one the box is on: `changes` of its text `base`. */
type Part = { file: string; rel: string; base: string; changes: Change[]; visit: AskVisit; prose: boolean; again?: ReturnType<typeof setTimeout> };
/** An open file as a question took it along: the text with the draft's part in it, and the text under that. */
type Sent = OpenFile & { base: string };
const YES = /^(y|yes|yep|yeah|ok|okay|sure|do it|go ahead|please|(yes,? |ok,? )?(add|open) (it|that)( to the viewer)?)[.! ]*$/i;
const NO = /^(n|no|nope|never ?mind|cancel|leave it|forget it|no,? (thanks|leave it))[.! ]*$/i;
/** After something done in the app, or handed to a chat, the box says so this long and goes (ms). */
const GONE_AFTER = 1000;
/** He types in the text: no edit is drawn over it until he has paused this long (ms). */
const PAUSE = 900;
const THINKING = workingWords([]);
/** Where the box is during a review: under change `end`, off by `by` after a Before / After that changed its height. */
type Spot = { dock: boolean; end: number; by: number; tail: boolean };

export function AskPrompt({ request, file, surface, onCancel }: AskPromptProps) {
  // The popover belongs to the file and conversation that opened it, not a
  // later viewer/project selection. File context and conversation owner differ.
  const [origin] = useState(() => {
    const s = useStore.getState();
    return { vaultPath: s.vaultPath, currentFile: file, convId: s.activeConversationId };
  });
  // Its draft is in another open file than it was opened on: the box goes there, and that file is the one it is on (moveTo).
  const host = useRef<AskVisit | null>(null);
  const [, hosted] = useState(0);
  if (host.current) surface = host.current.surface();
  const { vaultPath, currentFile } = origin;
  const [kind] = useState({ editable: !!surface, prose: !!surface?.prose });
  const { editable } = kind;
  // Opened again where the last box was: it goes on from there (./carry.ts).
  const [on] = useState(() => (request.imageDataUrl || !!surface !== !!request.doc ? null : carried(origin, request.doc)));
  // The editor now: an ask outlives the one it was sent from.
  const surf = useRef(surface);
  surf.current = surface;
  const away = editable && !surface;
  useEffect(() => {
    // The containing editor must survive a viewer-vault switch until this
    // popover closes; unmount cleanup would otherwise stop its native side.
    if (away) return;
    useStore.setState((s) => ({ inlinePromptCount: s.inlinePromptCount + 1 }));
    return () => { useStore.setState((s) => ({ inlinePromptCount: s.inlinePromptCount - 1 })); };
  }, [away]);
  // Gone (another box opened, its tile closed): nothing it asked for draws in the text any more.
  useEffect(() => () => (keepRef.current(), clearParts(), host.current?.off(), backToReading()), []);
  const files = useStore((s) => s.files);
  // The edit the agent proposed, showing in the text until Carl accepts or closes.
  const [review, setReview] = useState<Review | null>(null);
  const northStarRef = useRef<string>("");
  useEffect(() => {
    let cancelled = false;
    loadVaultNorthStar(vaultPath).then((s) => {
      if (!cancelled) northStarRef.current = s;
    });
    return () => {
      cancelled = true;
    };
  }, [vaultPath]);
  const [back] = useState(() => keptWords(origin));
  const [prompt, setPrompt] = useState(back);
  // Sent while an answer was on its way: it shows under the field and goes when that answer is there.
  const [next, setNext] = useState("");
  // The last answer, showing until the next begins.
  const [was, setWas] = useState("");
  const [streaming, setStreaming] = useState(false);
  /** What it is doing while he waits, in the chat's words. */
  const [doing, setDoing] = useState(THINKING);
  /** How many of its exchanges are in the chat. */
  const [moved, setMoved] = useState(on?.moved ?? 0);
  const [result, setResult] = useState("");
  // Something he must know and cannot see in the edit, said over its buttons.
  const [tell, setTell] = useState("");
  const [error, setError] = useState<string | null>(null);
  // He asked to change a note that is not open; what he asked goes on once it is.
  const [closed, putClosed] = useState<{ file: string; ask: string } | null>(null);
  // Read when an answer comes: that may be before the next render.
  const closedRef = useRef(closed);
  const setClosed = (c: typeof closed) => ((closedRef.current = c), putClosed(c));
  // No free spot for a file: he picks which tile makes way.
  const [full, setFull] = useState<NoRoom | null>(null);
  const [priorTurns, setPriorTurns] = useState<InlineTurn[]>([]);
  const [lastPrompt, setLastPrompt] = useState<string | null>(null);
  // @mention autocomplete.
  const [fileMention, setFileMention] = useState<{ query: string; start: number } | null>(null);
  const [fileMentionIdx, setFileMentionIdx] = useState(0);
  const [attachedMentions, setAttachedMentions] = useState<
    Array<{ rel: string; path: string; name: string }>
  >([]);
  // The pictures that go with the next question: captured (the box hides while he drags a region anywhere in the window,
  // src/regionCapture.ts) or pasted.
  type CapturedImage = {
    imageDataUrl: string;
    sourcePath?: string;
    sourceAnchor?: string | null;
    caption?: string;
  };
  const [extraImages, setExtraImages] = useState<CapturedImage[]>([]);
  const [capturing, setCapturing] = useState(false);
  const picking = useRef<AbortController | null>(null);
  const captureRegion = async () => {
    if (picking.current) return;
    const ac = new AbortController();
    picking.current = ac;
    flushSync(() => setCapturing(true));
    const s = useStore.getState();
    s.setChatPaneCapturePending(false);
    s.setNoteCapturePending(false);
    s.setVoiceCapturePending(false);
    s.setEditPromptCapturePending(true);
    // Another capture started meanwhile takes over.
    const off = useStore.subscribe((n) => !n.editPromptCapturePending && ac.abort());
    try {
      const got = await (await import("../../regionCapture")).pickRegion(ac.signal);
      if (got) {
        setExtraImages((prev) => [...prev, got]);
        // For the shared record of what he did (src/activity.ts).
        useStore.getState().setEditPromptLastCapture({ imageDataUrl: got.imageDataUrl, sourcePath: got.sourcePath ?? "", sourceAnchor: got.sourceAnchor ?? null });
      }
    } catch (e) {
      console.error("[ask] capture failed:", e);
      setError("The picture could not be taken.");
    } finally {
      off();
      picking.current = null;
      if (!ac.signal.aborted) useStore.getState().setEditPromptCapturePending(false);
      flushSync(() => setCapturing(false));
      inputRef.current?.focus({ preventScroll: true });
    }
  };
  useEffect(() => () => picking.current?.abort(), [away]);
  // A pasted picture still being read: a question sent right after it waits for it.
  const pasting = useRef<Promise<void>>(Promise.resolve());
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const { blobs, inline } = pastedParts(e.clipboardData);
    if (!blobs.length && !inline.length) return;
    e.preventDefault();
    const read = Promise.all([pasting.current, blobDataUrls(blobs)]);
    pasting.current = read.then(
      ([, urls]) => flushSync(() => setExtraImages((prev) => [...prev, ...[...inline, ...urls].map((imageDataUrl) => ({ imageDataUrl, caption: "a picture he pasted" }))])),
      (err) => {
        console.error("[ask] paste failed:", err);
        setError("The picture could not be pasted.");
      },
    );
  };
  const removeExtraImage = (idx: number) => {
    setExtraImages((prev) => prev.filter((_, i) => i !== idx));
  };

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [boxId] = useState(nextAskId);
  // What the field shows: what is typed, with the words being dictated in it (src/dictation).
  const draft = useDraftOf(prompt, setPrompt);
  const dictation = `ask:${boxId}`;
  const { shown, grey, setShown, undo: undoDictated } = useDictatedBox(dictation, { kind: "ask", where: origin.currentFile }, draft, draft.write, prompt, inputRef);
  useEffect(() => () => dropIn(dictation), []);
  const abortRef = useRef<AbortController | null>(null);
  const keepRef = useRef(() => {});
  // The popover's side thread on the box (its first request's id): a
  // refinement or follow-up continues it there, so it carries only what is new.
  const sideRef = useRef<string | null>(on?.side ?? null);
  // What was asked and answered in it so far, and what he did with the last edit since.
  const saidRef = useRef<Said[]>(on?.said ?? []);
  const sinceRef = useRef(on?.since ?? "");
  // The file is not as the thread last had it: the next question brings it along.
  const staleRef = useRef(!!on?.stale);
  // His questions in this box, counted.
  const turnRef = useRef(0);
  // The file and what he asked about in it, as the thread was given them.
  const docRef = useRef<Doc | undefined>(on?.doc ?? request.doc);
  const picked = () => (docRef.current ? docRef.current.text.slice(docRef.current.from, docRef.current.to) : request.selection);
  // The regions he captured that went with a question.
  const sentRef = useRef<CapturedImage[]>([]);
  // Captures this popover already sent with a request (never twice).
  const imagesGivenRef = useRef<string[]>(on?.given.images ?? []);
  // The pictures on screen it already sent, by content (./images.ts).
  const picturesGivenRef = useRef(on?.given.pictures ?? new Set<string>());
  // What is around, as the thread was told it: each open file's text, his screen, the files he may mean.
  const givenRef = useRef(on?.given.texts ?? new Map<string, string>());
  const popupRef = useRef<HTMLDivElement | null>(null);
  const resultRef = useRef<HTMLDivElement | null>(null);
  // Set by the bottom edge: the answer's height.
  const [answerHeight, setAnswerHeight] = useState<number | null>(null);

  // At once, so his first letter lands in the box and not over his selection; and again after the editor's own key handling.
  useLayoutEffect(() => {
    // (On the rendered note there is no editor to tint what he asks about, and the field takes his selection from the page.)
    const off = surface ? undefined : tintSelection(request.selection);
    inputRef.current?.focus();
    // The words he stopped in this file are back, once: Enter sends them, typing replaces them.
    if (back) {
      inputRef.current?.select();
      keepWords(origin, "");
    }
    const t = setTimeout(() => inputRef.current?.focus(), 0);
    return () => (clearTimeout(t), off?.());
  }, []);

  // The box's agent starts while he types: now for his first ask, and as he begins a follow-up (or comes back to a box left open).
  const readyRef = useRef<{ side: string | null; at: number } | null>(null);
  useEffect(() => {
    if (streaming || away || (!prompt && readyRef.current)) return;
    if (readyRef.current && readyRef.current.side === sideRef.current && Date.now() - readyRef.current.at < 100_000) return;
    const t = setTimeout(() => {
      readyRef.current = { side: sideRef.current, at: Date.now() };
      readyInline({ convId: origin.convId, side: sideRef.current, editable }, vaultPath);
    }, 0);
    return () => clearTimeout(t);
  }, [prompt]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    // One line to six.
    el.style.height = "26px";
    el.style.height = `${Math.min(124, el.scrollHeight)}px`;
  }, [shown]);

  const filterFilesForMention = (query: string) => {
    if (!vaultPath) return [] as Array<{ path: string; name: string; rel: string }>;
    const q = query.toLowerCase();
    const hits: Array<{ path: string; name: string; rel: string; score: number }> = [];
    for (const f of files) {
      if (f.hidden) continue;
      const rel = f.path.startsWith(vaultPath + "/")
        ? f.path.slice(vaultPath.length + 1)
        : f.path;
      const nameLower = f.name.toLowerCase();
      const relLower = rel.toLowerCase();
      let score: number;
      if (!q) score = 10;
      else if (nameLower.startsWith(q)) score = 100 - Math.abs(nameLower.length - q.length);
      else if (nameLower.includes(q)) score = 60 - nameLower.indexOf(q);
      else if (relLower.includes(q)) score = 30 - relLower.indexOf(q);
      else continue;
      hits.push({ path: f.path, name: f.name, rel, score });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, 8).map(({ score: _s, ...h }) => h);
  };

  const matchedFiles = fileMention ? filterFilesForMention(fileMention.query) : [];

  /** What he sent, sent after it, and typed since, a line each (`typed` may start with the first: given back before). */
  const words = (ask: string, next: string, typed: string) =>
    [ask, next, typed === ask || typed.startsWith(`${ask}\n`) ? typed.slice(ask.length + 1) : typed].filter(Boolean).join("\n");
  /** An ask that came to nothing: its words are in the field again, then those sent after it, before any he typed since. */
  const giveBack = (ask: string) => {
    const { next } = live.current;
    setNext("");
    setPrompt((p) => words(ask, next, p));
  };
  const onPromptChange = (v: string) => {
    setShown(v);
    const el = inputRef.current;
    const caret = el?.selectionStart ?? v.length;
    const upToCaret = v.slice(0, caret);
    const atMatch = upToCaret.match(/(^|\s)@([^\s]*)$/);
    if (atMatch) {
      setFileMention({ query: atMatch[2], start: caret - atMatch[2].length - 1 });
      setFileMentionIdx(0);
    } else {
      setFileMention(null);
    }
  };

  const pickMention = (hit: { rel: string; path: string; name: string }) => {
    if (!fileMention) return;
    const before = shown.slice(0, fileMention.start);
    const after = shown.slice(fileMention.start + 1 + fileMention.query.length);
    const insertion = `@${hit.name} `;
    const next = `${before}${insertion}${after.replace(/^\s+/, "")}`;
    setShown(next);
    setAttachedMentions((prev) => {
      if (prev.some((m) => m.path === hit.path)) return prev;
      return [...prev, hit];
    });
    setFileMention(null);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      const pos = before.length + insertion.length;
      el.setSelectionRange(pos, pos);
      el.focus();
    });
  };

  // Resolve all @tokens in the prompt to their file contents. Covers
  // both picked-from-dropdown mentions and manually-typed @name that
  // matches a vault basename (case-insensitive). Binaries have null
  // content; the agent can still see the path.
  const resolveAttachedFiles = async (
    text: string,
  ): Promise<Array<{ rel: string; path: string; content: string | null }>> => {
    const tokens = Array.from(text.matchAll(/(?:^|\s)@([\w][\w./-]*)/g)).map((m) => m[1]);
    const byPath = new Map<string, { rel: string; path: string; isDir?: boolean }>();
    for (const m of attachedMentions) {
      const f = files.find((f) => f.path === m.path);
      byPath.set(m.path, { rel: m.rel, path: m.path, isDir: f?.is_dir ?? false });
    }
    for (const tok of tokens) {
      const lower = tok.toLowerCase();
      if (attachedMentions.some((m) => m.name.toLowerCase() === lower)) continue;
      const hits = files.filter((f) => !f.hidden && f.name.toLowerCase() === lower);
      for (const h of hits) {
        if (!byPath.has(h.path)) {
          const rel = vaultPath && h.path.startsWith(vaultPath + "/")
            ? h.path.slice(vaultPath.length + 1)
            : h.path;
          byPath.set(h.path, { rel, path: h.path, isDir: h.is_dir });
        }
      }
    }
    const out: Array<{ rel: string; path: string; content: string | null }> = [];
    for (const r of byPath.values()) {
      if (r.isDir) {
        // Agent is told the path; it can ListDir/Glob/Grep if it wants.
        out.push({ rel: r.rel + "/", path: r.path, content: null });
      } else if (isUnreadableAsText(r.path)) {
        out.push({ rel: r.rel, path: r.path, content: null });
      } else {
        try {
          const content = await invoke<string>("read_text_file", { path: r.path });
          out.push({ rel: r.rel, path: r.path, content });
        } catch {
          out.push({ rel: r.rel, path: r.path, content: null });
        }
      }
    }
    return out;
  };

  // He sees an edit, not the words that came with it; words with no edit he reads, over the last edit if one shows.
  const speaks = !!result && review?.turn !== turnRef.current;
  /** Send it, once the words still being dictated are in it. */
  const submitSaid = async () => {
    if (!dictatingIn(dictation)) return live.current.submit();
    setTalk(false);
    await finishIn(dictation);
    // (Closed meanwhile: nothing is sent.)
    if (popupRef.current && draft.getState().input.trim()) return live.current.submit();
  };
  /** Send what is typed, or `waiting`: words he sent before, whose turn it is. */
  const submit = async (waiting?: string) => {
    const currentPrompt = (waiting ?? prompt).trim();
    if (!currentPrompt) return;
    if (waiting === undefined) setTalk(false);
    clearTimeout(goneRef.current);
    // His word on a file that is not open, or on which tile makes way.
    if (!waiting && !streaming && (closed || full)) {
      if (NO.test(currentPrompt)) {
        setPrompt("");
        if (!review) return cancelRef.current();
        return setClosed(null), setFull(null), setResult("");
      }
      const way = full && wayNamed(currentPrompt, tilesToPick());
      if (way) return setPrompt(""), makeWay(way.tile);
      if (closed && !full && YES.test(currentPrompt)) return setPrompt(""), void openIt();
    }
    setFull(null);
    if (streaming) {
      setNext((n) => [n, currentPrompt].filter(Boolean).join("\n"));
      setPrompt("");
      setFileMention(null);
      return;
    }
    if (!vaultPath) {
      setError("Open a vault first — it gives the agent the file context.");
      return;
    }

    // If there's an existing result and a previous prompt, archive the pair as
    // a prior turn so the model sees it as conversational history for the
    // refinement that follows.
    const nextPrior =
      result && lastPrompt !== null
        ? [...priorTurns, { prompt: lastPrompt, result }]
        : priorTurns;

    emitAskEvent("asked", { id: boxId, prompt: currentPrompt });
    setPriorTurns(nextPrior);
    setLastPrompt(currentPrompt);
    setError(null);
    // What shows stays until there is something new to show: the answer he may still be reading, an edit he has not taken.
    setWas(speaks ? result : "");
    setResult("");
    setStreaming(true);
    setDoing(THINKING);
    turnRef.current++;
    // The field is free for the next one; this one stays in the thread.
    if (waiting) setNext("");
    else {
      setPrompt("");
      setFileMention(null);
    }
    const ac = new AbortController();
    abortRef.current = ac;
    // The box forks the open conversation (its history, the agent's
    // instructions, what Carl did elsewhere): the same context as a chat turn.
    // A refinement continues this popover's side thread instead.
    const convId = origin.convId;
    // What Carl just did (a capture, a focus) reaches the box before it reads the stream.
    await flushActivity().catch(() => undefined);
    // The draft goes with it when it is not as the thread was given it: the file changed, or its own edits are in it since.
    const had = live.current.review && { ...live.current.review, base: baseRef.current };
    const note = surf.current?.text() ?? had?.base;
    const mine = (had && note != null && rebase(had.changes, had.base, note)) || [];
    const text = note == null ? note : applied(note, mine);
    if (docRef.current && text != null && text !== docRef.current.text) {
      docRef.current = docNow(docRef.current, text);
      staleRef.current = true;
    }
    if (docRef.current) docRef.current = { ...docRef.current, mine: mine.length ? shownAt(mine) : undefined };
    noteRef.current = note ?? docRef.current?.text ?? "";
    const doc = docRef.current;
    // The other open files, the draft's parts in them.
    const askedFile = origin.currentFile;
    frontRef.current = useStore.getState().currentFile;
    const askedRel = (askedFile && vaultPath && inVault(vaultPath, askedFile)) || "";
    const hadParts = [...parts.current.values()].map((p) => ({ ...p }));
    sentTo.current = new Map(
      openFiles(vaultPath, doc ? askedFile : null).map((f) => {
        const p = parts.current.get(f.file);
        return [f.rel, p ? { ...f, base: p.base, text: applied(p.base, p.changes) } : { ...f, base: f.text }];
      }),
    );
    const open = [...sentTo.current.values()].map((f) => ({ rel: f.rel, text: f.text, ...(parts.current.has(f.file) ? { mine: shownAt(parts.current.get(f.file)!.changes) } : {}) }));
    const selection = picked();
    const asks = [...saidRef.current.map((s) => s.ask), currentPrompt].join("\n");
    const since = sinceRef.current;
    // The answer streams in; an edit shows in the text as soon as it is proposed.
    let shown = "";
    let picture: string | null = null;
    let landed = false;
    let began = false;
    const onText = (t: string, proposals?: EditProposal[], drawing?: { link: string; svg: string; file?: string }, now?: { name: string; input?: unknown }) => {
      if (ac.signal.aborted) return;
      if (t && !began) setAnswerHeight(null);
      began ||= !!t;
      setResult(t);
      setDoing(now ? toolPhrase(now.name, now.input) : THINKING);
      const drawnIn = drawing?.file ? sentTo.current.get(drawing.file)?.file : askedFile;
      if (drawing && drawnIn) {
        const at = resolveImageSrc(drawnIn, drawing.link);
        if (picture && picture !== at) endDrawing(picture);
        setDrawing((picture = at), drawing.svg);
      }
      const edits = proposals?.length ? JSON.stringify(proposals) : "";
      if (edits === shown) return;
      shown = edits;
      if (edits) land(proposals!, asks, askedRel);
      // A picture that was being drawn was not taken: the draft as it was, until it is drawn again.
      else back();
    };
    const back = () => {
      const now = surf.current?.text() ?? had?.base ?? null;
      const before = had && now !== null ? rebase(had.changes, had.base, now) : null;
      if (before?.length) hold({ ...had!, changes: before }, now!);
      else undo();
      if (!before?.length) return;
      clearParts();
      for (const p of hadParts) {
        const visit = visitTo(p.file);
        if (visit) parts.current.set(p.file, { ...p, visit });
      }
      drawParts();
    };
    // "This figure", "what I circled": the latest capture itself, when the
    // request is about it and carries no image of its own (one, capped, once
    // per popover). With a selection, "this" is the selection, not an image.
    await pasting.current;
    const captured = live.current.extraImages;
    let turnImages = await Promise.all(captured.map(async (x) => ({ ...x, imageDataUrl: await fitCapture(x.imageDataUrl) })));
    if (captured.length === 0 && !request.imageDataUrl) {
      const img = await contextImageFor(vaultPath, currentPrompt, { deictic: !selection?.trim(), exclude: imagesGivenRef.current });
      if (img) {
        imagesGivenRef.current.push(img.path);
        turnImages = [{ imageDataUrl: img.dataUrl, sourcePath: img.sourcePath, sourceAnchor: img.sourceAnchor ?? null, caption: img.caption }];
      }
    }
    const offRoom = onNoRoom((what) => !ac.signal.aborted && setFull(what));
    try {
      const attachedFiles = await resolveAttachedFiles(currentPrompt);
      const maybe = await filesHeMayMean(currentPrompt, vaultPath).catch(() => "");
      const screen = onScreenNow(vaultPath);
      // What he is looking at, unless he pointed at a region himself (a marquee or a capture is the subject).
      if (captured.length === 0 && !request.imageDataUrl) {
        const seen = await askImages({ vault: vaultPath, file: currentFile, doc, mentioned: attachedFiles.map((f) => f.path), given: picturesGivenRef.current }).catch(() => []);
        if (seen.length) {
          turnImages = [
            ...seen,
            ...turnImages.map((x) => ({ ...x, caption: x.caption?.replace("the image this request refers to", "he may mean this one or an image above") })),
          ];
        }
      }
      const send = async (sideId: string | null) => runInline(
        {
          prompt: currentPrompt,
          asks,
          since,
          stale: staleRef.current,
          said: saidRef.current,
          selection,
          before: doc ? doc.text.slice(Math.max(0, doc.from - 6000), doc.from) : request.before,
          after: doc ? doc.text.slice(doc.to, doc.to + 6000) : request.after,
          language: request.language,
          imageDataUrl: request.imageDataUrl && (await fitCapture(request.imageDataUrl)),
          pdfContext: request.pdfContext,
          attachedFiles,
          side: sideId,
          convId,
          extraImages: sideId ? turnImages : [...sentRef.current, ...turnImages],
          northStar: northStarRef.current,
          editable,
          doc,
          file: askedRel || undefined,
          open: open.map((f) => ({ ...f, news: !sideId || givenRef.current.get(f.rel) !== f.text })),
          // (What the thread was told already is not said again.)
          screen: sideId && givenRef.current.get("screen") === screen ? undefined : screen,
          maybe: sideId && givenRef.current.get("maybe") === maybe ? undefined : maybe,
          lately: lately(),
        },
        { onText, signal: ac.signal, vaultPath },
      );
      const sideId = sideRef.current;
      // The thread is gone (the box restarted, or an hour went by): a new one, told what was said.
      const out = await send(sideId).catch((e) => {
        if (!sideId || !/side thread is gone/.test(String(e?.message ?? e))) throw e;
        return send(null);
      });
      if (ac.signal.aborted) return;
      sideRef.current = out.side;
      givenRef.current.set("screen", screen).set("maybe", maybe);
      for (const f of open) givenRef.current.set(f.rel, f.text);
      // Never over with nothing to show and nothing said.
      if (!out.text.trim() && !out.proposals?.length) throw new Error("No answer came back. Send it again.");
      sinceRef.current = "";
      staleRef.current = false;
      sentRef.current.push(...captured);
      setExtraImages((prev) => prev.filter((x) => !captured.includes(x)));
      const edits = out.proposals ?? [];
      const fits = !edits.length || land(edits, asks, askedRel);
      setResult(fits ? out.text : SELECT_FIRST);
      const prop = fits ? edits : [];
      const did = prop.map((e) => `proposed edit: ${editSummary(e.removed ?? selection, e.newText)}`);
      saidRef.current = [...saidRef.current, { ask: currentPrompt, reply: [out.text, ...did].filter(Boolean).join("\n"), text: fits ? out.text : SELECT_FIRST }];
      landed = true;
      after(out, currentPrompt);
      if (prop.length) setTell(prop.find((p) => p.tell)?.tell ?? "");
      emitAskEvent("answered", { id: boxId, proposal: !!prop.length });
      if (out.text.trim() || prop.length) {
        recordActivity(vaultPath, {
          kind: "ask",
          modality: "ctrl-k",
          text: `asked "${currentPrompt}"${selection ? ` about "${selection.slice(0, 120)}"` : ""}`,
          detail: `answer: ${out.text}${did.map((d) => `\n${d}`).join("")}`,
          ...activityWhere(),
        });
      }
    } catch (e: any) {
      if (!ac.signal.aborted) {
        // The draft as it was before the words that come back.
        if (shown) back();
        flushSync(() => {
          setError(e?.message ?? String(e));
          giveBack(currentPrompt);
        });
      }
    } finally {
      offRoom();
      if (picture) endDrawing(picture);
      if (abortRef.current === ac) {
        flushSync(() => setStreaming(false));
        abortRef.current = null;
      }
      // What he sent meanwhile has its turn.
      if (landed && live.current.next) void live.current.submit(live.current.next);
    }
  };

  const sentTo = useRef(new Map<string, Sent>());
  /** The file in front when he asked. */
  const frontRef = useRef<string | null>(null);
  const goneRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(goneRef.current), []);
  /** What it did beside answering: the file he named is not open, or something in the app is done and the box goes. */
  const after = (out: SideResult, ask: string) => {
    const closed = closedRef.current;
    if (out.closed) return setClosed({ file: `${vaultPath}/${out.closed}`, ask: closed?.ask ?? ask });
    if (out.acted === "full") return;
    setFull(null);
    // The one he was asked about is open now: on to what he wanted there.
    if (closed && openFiles(vaultPath).some((f) => f.file === closed.file)) return goOn(closed);
    setClosed(null);
    const front = useStore.getState().currentFile;
    if (out.acted === "app" && front !== frontRef.current) openAsks.goTo(front);
    if (!out.acted || out.proposals?.length || ((out.acted === "app" || out.acted === "shown") && (out.text.length > 160 || /[?\n]/.test(out.text.trim())))) return;
    goneRef.current = setTimeout(() => {
      const l = live.current;
      if (!l.streaming && !l.prompt.trim() && !l.next && !l.review) cancelRef.current();
    }, GONE_AFTER);
  };
  /** It is open: what he asked first, now that it can be done. */
  const goOn = (c: { file: string; ask: string }) => {
    setClosed(null);
    setFull(null);
    setResult("");
    editing(c.file);
    sinceRef.current = [sinceRef.current, `${noteName(c.file)} is open now.`].filter(Boolean).join(" ");
    setTimeout(() => void live.current.submit(c.ask), 0);
  };
  /** The note he named goes beside what he has. */
  const openIt = async () => {
    if (!closed) return;
    try {
      const what = { file: closed.file, text: await invoke<string>("read_text_file", { path: closed.file }) };
      if (openFree(what)) return goOn(closed);
      setResult("The viewer is full. Which one goes?");
      setFull(what);
    } catch {
      setError(`${noteName(closed.file)} could not be opened.`);
    }
  };
  /** The tile he picked goes, and the file takes its place. */
  const makeWay = (tile: string) => {
    if (!full) return;
    const { file, target } = full;
    // The tile the box itself is on: it goes along to the file that comes.
    const own = !!origin.currentFile && tilesToPick().find((w) => w.tile === tile)?.file === origin.currentFile;
    if (own) undo();
    if (!openInstead(full, tile, own)) return;
    if (own && kind.editable) {
      const f = openFiles(vaultPath).find((x) => x.file === file);
      if (f) moveTo({ ...f, base: f.text });
      else return cancelRef.current();
    }
    if (closed && closed.file === file) return goOn(closed);
    setFull(null);
    if (target) useStore.getState().requestScrollAnchor(file, target);
    setResult(`${noteName(file)} is open.`);
    openAsks.goTo(file);
    goneRef.current = setTimeout(() => !live.current.prompt.trim() && !live.current.streaming && cancelRef.current(), GONE_AFTER);
  };

  // Where a Ctrl+K entry points: the file (vault-relative) and the spot in it.
  const activityWhere = () => {
    const f = origin.currentFile ?? "";
    const path = vaultPath && f.startsWith(vaultPath + "/") ? f.slice(vaultPath.length + 1) : f;
    const where = request.pdfContext ? `page ${request.pdfContext.pageNum}` : request.sourceAnchor?.replace(/^page=/, "page ");
    const s = useStore.getState();
    const project = s.conversations.find((c) => c.id === s.activeConversationId)?.project;
    return { ...(path ? { path } : {}), ...(where ? { where } : {}), ...(project ? { project } : {}) };
  };

  // The proposals as changes in the text, each in its file. False: nothing left to show.
  const land = (all: EditProposal[], ask: string, askedRel: string): boolean => {
    const files = new Map<string, EditProposal[]>();
    for (const p of all) files.set(p.file ?? askedRel, [...(files.get(p.file ?? askedRel) ?? []), p]);
    const here = () => (origin.currentFile && vaultPath && inVault(vaultPath, origin.currentFile)) || "";
    // Nothing for the file it is on: the box goes to where the draft is.
    if ((!files.has(here()) || !docRef.current) && !live.current.review) {
      const to = sentTo.current.get([...files.keys()].pop()!);
      if (!to) return false;
      if (!moveTo(to)) return taken(to.file);
    }
    const own = files.get(here());
    if (own && !fitted(own, ask).length) return false;
    files.delete(here());
    for (const [rel, props] of files) {
      const to = sentTo.current.get(rel);
      if (!to) return false;
      const did = landPart(to, props);
      if (did !== "ok") return did === "taken" ? taken(to.file) : (lose(), true);
    }
    if (own) return landHere(own, ask);
    if (live.current.review?.turn !== turnRef.current) {
      draftAsks.current.push(live.current.lastPrompt ?? "");
      flushSync(() => setReview({ ...live.current.review!, turn: turnRef.current }));
    }
    return true;
  };

  // ---- the draft's parts in other open files
  const parts = useRef(new Map<string, Part>());
  const isProse = (file: string) => fileKind(file).kind === "markdown";
  const visitTo = (file: string): AskVisit | null => {
    const v = openAsks.visit(file, { moved: () => followPart(file), gone: () => gone(file) }, request);
    if (v) editing(file);
    return v;
  };
  /** Rendered, a note has no text to draw in: it shows its source while the draft is in it. */
  const flipped = useRef(new Set<string>());
  const editing = (file: string) => {
    const s = useStore.getState();
    const pane = s.panes.find((p) => p.file === file);
    if ((pane ? pane.mode : s.currentFile === file ? s.mode : "edit") !== "view") return;
    if (fileKind(file).kind !== "markdown" && fileKind(file).kind !== "tex") return;
    flipped.current.add(file);
    pane ? s.togglePaneMode(pane.id) : s.toggleMode();
  };
  const backToReading = () => {
    const files = [...flipped.current];
    flipped.current.clear();
    // (After Accept's text is in and on its way to the file.)
    if (files.length)
      setTimeout(() => {
        const s = useStore.getState();
        for (const file of files) {
          const pane = s.panes.find((p) => p.file === file);
          if (pane?.mode === "edit") s.togglePaneMode(pane.id);
          else if (!pane && s.currentFile === file && s.mode === "edit") s.toggleMode();
        }
      }, 600);
  };
  const landPart = (to: Sent, props: EditProposal[]): "ok" | "lost" | "taken" => {
    let p = parts.current.get(to.file);
    if (!p) {
      const visit = visitTo(to.file);
      if (!visit) return "taken";
      p = { file: to.file, rel: to.rel, base: to.base, changes: [], visit, prose: isProse(to.file) };
      parts.current.set(to.file, p);
    }
    const edits = props.map((e) => ({ from: e.from ?? to.text.length, to: e.to ?? to.text.length, newText: e.newText }));
    const drafted = redraft(to.base, to.text, edits, p.prose);
    const now = p.visit.surface()?.text() ?? null;
    const changes = now === null ? drafted : rebase(drafted, to.base, now);
    if (!changes) return "lost";
    const was = p.changes;
    Object.assign(p, { base: now ?? to.base, changes });
    if (!changes.length) dropPart(p);
    else drawPart(p, changes.flatMap((c, k) => (was.some((o) => o.old === c.old && o.neu === c.neu) ? [] : [k])), true);
    askChanged();
    return "ok";
  };
  const drawPart = (p: Part, fresh: number[], reveal = false) => {
    const s = p.visit.surface();
    clearTimeout(p.again);
    if (!s || s.text() === null) return;
    if ((s.idle() ?? PAUSE) < PAUSE) {
      s.clear();
      p.again = setTimeout(() => parts.current.get(p.file) === p && drawPart(p, []), 150);
      return;
    }
    s.open({ moved: () => {}, grew: () => {}, pick: () => {}, press: () => {}, changed: () => followPart(p.file) }, { from: 0, to: 0 });
    s.show(live.current.review?.before ? p.changes.map((c) => ({ ...c, off: true })) : p.changes, 0, fresh);
    if (reveal) s.reveal(0, p.changes.length - 1, false, 24, false);
  };
  const drawParts = () => {
    for (const p of parts.current.values()) drawPart(p, []);
  };
  /** Its text changed under it, or its editor came or went. */
  const followPart = (file: string) => {
    const p = parts.current.get(file);
    // (The box's own file, after it moved there.)
    if (!p) return void (file === origin.currentFile && hosted((n) => n + 1));
    const now = p.visit.surface()?.text() ?? null;
    if (now === null) return;
    const changes = rebase(p.changes, p.base, now);
    if (!changes) return lose();
    Object.assign(p, { base: now, changes });
    if (changes.length) drawPart(p, []);
    else dropPart(p);
  };
  const dropPart = (p: Part) => {
    clearTimeout(p.again);
    parts.current.delete(p.file);
    p.visit.surface()?.clear();
    p.visit.off();
  };
  const clearParts = () => [...parts.current.values()].forEach(dropPart);
  /** He closed a file the draft is in. */
  const gone = (file: string) => {
    if (!parts.current.has(file)) return cancelRef.current();
    lose(`${noteName(file)} was closed. Nothing was written.`);
  };
  /** Another box's draft is in that file. */
  const taken = (file: string): boolean => {
    undo();
    setError(`${noteName(file)} has another draft open. Accept or close that one first.`);
    giveBack(live.current.lastPrompt ?? "");
    return true;
  };
  /** What the draft was on is gone: none of it stands, and his words are back. */
  const lose = (why = MOVED) => {
    undo();
    sinceRef.current = LOST;
    setResult("");
    if (live.current.streaming) return;
    setError(why);
    giveBack(draftAsks.current.join("\n"));
  };
  /** The box is on this open file from now on: its text is what a follow-up is about. */
  const moveTo = (to: Sent, visit = visitTo(to.file)): boolean => {
    if (!visit) return false;
    surf.current?.clear();
    host.current?.off();
    host.current = visit;
    origin.currentFile = to.file;
    Object.assign(kind, { editable: true, prose: isProse(to.file) });
    docRef.current = { text: to.text, from: to.text.length, to: to.text.length, whole: true };
    noteRef.current = to.base;
    staleRef.current = true;
    dragged.current = false;
    flushSync(() => hosted((n) => n + 1));
    return true;
  };
  /** Nothing of the draft is left in the file it is on: the box goes to one where there is. */
  const settle = (): true => {
    const p = [...parts.current.values()].pop();
    const turn = turnRef.current;
    if (!p) return undo(), true;
    clearTimeout(p.again);
    parts.current.delete(p.file);
    p.visit.surface()?.clear();
    const { base, changes } = p;
    p.visit.off();
    if (!moveTo({ file: p.file, rel: p.rel, base, text: applied(base, changes) })) return undo(), true;
    const r = { changes, i: 0, turn };
    surf.current?.text() == null ? hold(r, base) : draw(r, { reveal: true });
    return true;
  };

  /** The proposals for the file the box is on, kept to what he selected. */
  const fitted = (proposals: EditProposal[], ask: string) => {
    const doc = docRef.current && { ...docRef.current, ask };
    if (!kind.editable || !doc) return [];
    return proposals.flatMap((p) => {
      const whole = p.from === undefined || p.to === undefined;
      const fit = fitScope(doc, whole ? { from: doc.from, to: doc.to, newText: stripCodeFence(p.newText) } : { from: p.from!, to: p.to!, newText: p.newText, wider: p.wider });
      return fit ? [fit] : [];
    });
  };
  const landHere = (proposals: EditProposal[], ask: string): boolean => {
    const { prose } = kind;
    const doc = docRef.current;
    // Another file is on screen: kept as proposed, drawn when this one is back.
    const now = surf.current?.text() ?? null;
    const edits = fitted(proposals, ask);
    if (!doc || !edits.length) return false;
    const drafted = redraft(noteRef.current, doc.text, edits, prose);
    const changes = now === null ? drafted : rebase(drafted, noteRef.current, now);
    const was = live.current.review;
    const next = was?.turn !== turnRef.current;
    if (next) {
      if (!was) draftAsks.current = [];
      draftAsks.current.push(live.current.lastPrompt ?? "");
      setTell("");
    }
    if (!changes) {
      undo();
      setError(MOVED);
      sinceRef.current = LOST;
      giveBack(draftAsks.current.join("\n"));
      return true;
    }
    // Nothing of it left here, or the note has it already.
    if (!changes.length) return settle();
    const fresh = changes.flatMap((c, k) => (was?.changes.some((o) => o.old === c.old && o.neu === c.neu) ? [] : [k]));
    const r = { changes, i: next ? (fresh[0] ?? 0) : Math.min(was!.i, changes.length - 1), turn: turnRef.current };
    if (now === null || typing()) hold(r, now ?? noteRef.current);
    else {
      // More at the end of what the draft had there: that is what he looks for, however tall the rest.
      const c = changes[r.i]!;
      const had = was?.changes.find((o) => o.old === c.old && c.neu.startsWith(o.neu.trimEnd()));
      const tail = !!had && (had.neu !== c.neu || spot.current.tail);
      draw(r, { fresh: drawn.current ? fresh : changes.map((_, k) => k), reveal: next, tail });
    }
    return true;
  };

  // What he asked that made the draft, and the note it was made from.
  const draftAsks = useRef<string[]>([]);
  const noteRef = useRef("");
  const typing = () => (surf.current?.idle() ?? PAUSE) < PAUSE;
  // Has he seen the changes?
  const drawn = useRef(false);
  const again = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(again.current), []);
  /** The review as it stands on the text `base`, not drawn: his letters go into the text and he sees them. */
  const hold = (r: Review, base: string) => {
    baseRef.current = base;
    surf.current?.clear();
    flushSync(() => setReview({ ...r, held: true }));
    clearTimeout(again.current);
    if (surf.current) again.current = setTimeout(() => live.current.review?.held && follow(), 150);
  };
  /** The review on the text as it is now (it changed, he paused, its file is back). */
  const follow = (reveal = false) => {
    const { review: r } = live.current;
    const now = surf.current?.text() ?? null;
    if (!r || now === null) return;
    const changes = rebase(r.changes, baseRef.current, now);
    if (!changes) return lose();
    if (!changes.length) return void settle();
    if (reveal) drawParts();
    if (typing()) return hold({ ...r, changes }, now);
    // With the keyboard in the text, what he is at stays on screen.
    draw({ ...r, changes }, { fresh: drawn.current ? [] : changes.map((_, k) => k), reveal: reveal || (!drawn.current && surf.current!.idle() === null) });
  };

  /** Show the review as it now is: in the text, then the box under the change he is on (`stay`: it does not move). */
  const draw = (r: Review, o: { fresh?: number[]; reveal?: boolean; smooth?: boolean; stay?: boolean; tail?: boolean } = {}) => {
    const tail = o.tail ?? (r.i === live.current.review?.i && spot.current.tail);
    const surface = surf.current!;
    drawn.current = true;
    baseRef.current = surface.text() ?? "";
    const was = o.stay ? surface.at(spot.current.end) : null;
    surface.show(r.before ? r.changes.map((c) => ({ ...c, off: true })) : r.changes, r.i, o.fresh ?? []);
    flushSync(() => setReview({ ...r, held: false }));
    if (o.stay) {
      const now = surface.at(spot.current.end);
      if (was && now) spot.current.by += was.bottom - now.bottom;
      return place({ hold: true });
    }
    // Under a run of touching changes, as far as they are on screen together, so stepping through them it stays.
    const h = surface.bounds();
    const at = r.changes.length > DOCK_OVER ? [] : r.changes.map((_, k) => surface.at(k));
    const dock = !at.length || (!tail && at.some((a) => !!a && a.bottom - a.top > h.bottom - h.top - 140));
    let end = r.i;
    for (const last = dock ? r.i : runEnd(r.changes, baseRef.current, r.i); end < last && (at[end + 1]?.bottom ?? Infinity) - (at[r.i]?.top ?? 0) < 200; ) end++;
    const same = o.smooth && !dock && !spot.current.dock && end === spot.current.end;
    if (!same) spot.current = { dock, end, by: 0, tail };
    if (o.reveal && !same) reveal(r.i, !!o.smooth);
    place({ slide: o.smooth, hold: same });
  };
  const goTo = (i: number) => {
    const r = live.current.review;
    if (r) draw({ ...r, i: (i + r.changes.length) % r.changes.length }, { reveal: true, smooth: true });
  };
  const flip = () => {
    const r = live.current.review;
    if (r) draw({ ...r, before: !r.before }, { fresh: r.changes.map((_, k) => k), stay: true });
    drawParts();
  };
  const spot = useRef<Spot>({ dock: false, end: 0, by: 0, tail: false });
  /** The change on screen, with room for the box as tall as it is. */
  const reveal = (i: number, smooth: boolean) => surf.current?.reveal(i, spot.current.end, smooth, Math.max(120, (popupRef.current?.offsetHeight ?? 0) + 16), spot.current.tail);
  /** Take the edit off the text. */
  const undo = () => {
    clearParts();
    if (!live.current.review) return;
    clearTimeout(again.current);
    drawn.current = false;
    surf.current?.clear();
    setReview(null);
  };
  // The text the changes on screen are on.
  const baseRef = useRef("");

  // A Ctrl+K edit into the shared stream: what was asked, what changed, kept or not.
  const recordEdit = (outcome: "accepted" | "rejected", changes: Change[]) => {
    for (const p of parts.current.values())
      recordActivity(vaultPath, { kind: "edit", modality: "ctrl-k", text: draftAsks.current.map((a) => `"${a}"`).join(", "), detail: p.changes.map((c) => editSummary(c.old, c.neu)).join("\n"), outcome, ...activityWhere(), path: p.rel });
    recordActivity(vaultPath, {
      kind: "edit",
      modality: "ctrl-k",
      text: draftAsks.current.map((a) => `"${a}"`).join(", "),
      detail: changes.map((c) => editSummary(c.old, c.neu)).join("\n"),
      outcome,
      ...activityWhere(),
    });
  };

  const bag = (now: string) => ({ at: docNow(host.current ? docRef.current! : request.doc!, now), side: sideRef.current!, said: saidRef.current, moved: live.current.moved, given: { images: imagesGivenRef.current, pictures: picturesGivenRef.current, texts: givenRef.current } });
  const accept = () => {
    if (!review || review.held || streaming) return;
    // The whole draft, also while he looks at Before.
    if (review.before) flip();
    const { changes } = review;
    // All of it or nothing: every file still has the text its part was drawn on.
    const others = [...parts.current.values()];
    const off = others.find((p) => p.visit.surface()?.text() == null);
    if (off) return setError(`${noteName(off.file)} is not on screen. Nothing was written.`);
    // Each part goes in the editor of its own file, or nothing does.
    if (surface?.file !== origin.currentFile || others.some((p) => p.visit.surface()!.file !== p.file)) return setError("The draft is not on its own file. Nothing was written.");
    if (others.some((p) => p.visit.surface()!.text() !== p.base) || surface?.text() !== baseRef.current) return others.forEach((p) => followPart(p.file)), follow(true);
    for (const p of others) {
      const s = p.visit.surface()!;
      // (Drawn, though he may be typing in it.)
      s.show(p.changes, 0, []);
      s.accept();
    }
    recordEdit("accepted", changes);
    emitAskEvent("accepted", { id: boxId });
    const asked = docRef.current;
    const cursor = surface?.accept() ?? null;
    const now = surface?.text() ?? null;
    if (asked && now !== null && sideRef.current) {
      // What he asked about, as it now reads; with nothing selected, what changed: one place, or (never the text between
      // several) his cursor.
      const at = shownAt(changes);
      const last = at[at.length - 1]!.to;
      const [from, to] = runEnd(changes, baseRef.current, 0) === changes.length - 1 ? [at[0]!.from, last] : [cursor ?? last, cursor ?? last];
      const doc = { ...(asked.from !== asked.to ? docNow(asked, now) : { ...asked, text: now, from, to }), mine: undefined, took: at };
      carryOn(origin, { ...bag(now), doc, cursor, ends: at.map((r) => r.to), stale: true, since: "He accepted your draft; it is in the file." });
    }
    onCancel();
  };

  const sendToChat = async () => {
    if (streaming) return;
    const store = useStore.getState();
    // The whole thread; what a chat has of it already is not said twice.
    const turns = saidRef.current.slice(moved).map((s) => ({ prompt: s.ask, result: s.text }));
    if (turns.length === 0) return;

    // Marquee asks carry imageDataUrl — show only the image in the
    // bubble (any text the marquee scraped is incidental, not what the
    // user pointed at). Text-selection asks show the quoted selection.
    // Surrounding file excerpt always stays hidden.
    //
    // Always lead with a small "@file:anchor" badge so the chat
    // history records where this thread came from — without it the
    // transplanted turns are context-less.
    const fileName = currentFile ? currentFile.split("/").pop() : null;
    const locationLabel = fileName
      ? request.sourceAnchor
        ? `@${fileName}:${request.sourceAnchor}`
        : `@${fileName}`
      : null;

    // Collect every image attached to this popover thread: the
    // original marquee (request.imageDataUrl) plus any mid-
    // conversation captures (extraImages). They ride along as
    // proper ChatMessage attachments so the chat bubble renders
    // thumbnails and future agent turns see them as image content
    // parts, not just markdown-embedded data URLs.
    const attachments: Array<{
      imageDataUrl: string;
      sourcePath?: string;
      sourceAnchor?: string | null;
    }> = [];
    if (request.imageDataUrl && !moved) {
      attachments.push({
        imageDataUrl: request.imageDataUrl,
        sourcePath: currentFile ?? undefined,
        sourceAnchor: request.sourceAnchor ?? null,
      });
    }
    for (const img of [...(moved ? [] : sentRef.current), ...extraImages]) {
      attachments.push({
        imageDataUrl: img.imageDataUrl,
        sourcePath: img.sourcePath,
        sourceAnchor: img.sourceAnchor ?? null,
      });
    }

    const visiblePrefixParts: string[] = [];
    if (locationLabel) {
      visiblePrefixParts.push(`*from ${locationLabel}*`);
    }
    // Show a quoted selection in text (still useful for text-ask).
    // Images come through the attachments list now, so we no longer
    // embed a data URL in the content markdown.
    if (!moved && !request.imageDataUrl && request.selection) {
      const quoted = request.selection
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      visiblePrefixParts.push(quoted);
    }
    const visiblePrefix = visiblePrefixParts.length
      ? visiblePrefixParts.join("\n\n") + "\n\n"
      : "";

    const hiddenPreamble = [moved ? "" : buildHiddenFilePreamble(request, currentFile), review ? pendingDraft(currentFile, review.changes) : "", ...(review ? [...parts.current.values()].map((p) => pendingDraft(p.file, p.changes)) : [])].filter(Boolean).join("\n\n");
    // The box writes the chat; these lines go to it as they are.
    const { boxLines } = await import("../../boxChat");
    const [first, ...rest] = turns;
    const sent = await boxLines([
      ...(hiddenPreamble ? [{ role: "user" as const, text: hiddenPreamble, hidden: true }] : []),
      { role: "user" as const, text: visiblePrefix + first.prompt, attachments: attachments.length > 0 ? attachments : undefined },
      { role: "assistant" as const, text: first.result },
      ...rest.flatMap((t) => [{ role: "user" as const, text: t.prompt }, { role: "assistant" as const, text: t.result }]),
    ], first.prompt);
    if (!sent) {
      setError("Connect your box to chat — the chat lives on the box.");
      return;
    }
    if (store.rightCollapsed) store.toggleRight();
    emitAskEvent("sentToChat", { id: boxId });
    setMoved(saidRef.current.length);
    // His draft stays in the note, with its Accept and X.
    if (review) return;
    // Off towards the chat.
    popupRef.current?.setAttribute("data-gone", "");
    setTimeout(onCancel, 280);
  };

  /** Stopped with an answer on its way: what he sent and typed is there again when he next opens a box in this file. */
  const keep = () => {
    const l = live.current;
    if (abortRef.current && !abortRef.current.signal.aborted) keepWords(origin, words(l.lastPrompt ?? "", l.next, l.prompt.trim()));
    abortRef.current?.abort();
  };
  const cancel = () => {
    keep();
    if (review) {
      recordEdit("rejected", review.changes);
      emitAskEvent("rejected", { id: boxId });
      surface?.clear();
    }
    const now = surf.current?.text() ?? null;
    if (docRef.current && now !== null && turnRef.current && (sideRef.current || streaming))
      carryOn(origin, {
        ...bag(now),
        doc: docNow(docRef.current, now),
        stale: staleRef.current || now !== docRef.current.text,
        since: review ? "He closed the box without taking your draft: none of it is in the file." : sinceRef.current,
        // Stopped: its thread may still be busy, so the next is a new one, told what was said.
        ...(streaming ? { side: null, given: { images: [], pictures: new Set<string>() } } : {}),
      });
    else if (!docRef.current && saidRef.current.length && !streaming)
      carryOn(origin, { side: sideRef.current, said: saidRef.current, moved: live.current.moved, stale: false, since: sinceRef.current, given: { images: imagesGivenRef.current, pictures: picturesGivenRef.current, texts: givenRef.current } });
    onCancel();
  };


  const onKeyDown = (e: React.KeyboardEvent) => {
    // Let the @mention menu consume navigation keys first.
    if (fileMention && matchedFiles.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setFileMentionIdx((i) => Math.min(i + 1, matchedFiles.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setFileMentionIdx((i) => Math.max(i - 1, 0));
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        pickMention(matchedFiles[fileMentionIdx] ?? matchedFiles[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setFileMention(null);
        return;
      }
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancel();
      return;
    }
    if (isMod(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z" && undoDictated()) return e.preventDefault();
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (dictatingIn(dictation)) void submitSaid();
      else if (closed && !full && !prompt.trim()) void openIt();
      else if (review && !full && !prompt.trim()) accept();
      else submit(); // data-offer="app/ask.submit"
      return;
    }
    if (review && review.changes.length > 1 && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      goTo(review.i + (e.key === "ArrowUp" ? -1 : 1));
    }
  };

  // Where the box is: under what he asked about or the change he is on, following it as the text scrolls, until he drags
  // it (its place wins until it closes). Set on the element, so following is not a redraw.
  const placed = useRef<Placed>(computePlacement(request.anchor));
  const dragged = useRef(false);
  const put = (p: Placed) => {
    placed.current = p;
    const s = popupRef.current?.style;
    if (!s) return;
    s.left = `${p.left}px`;
    s.top = p.top === undefined ? "auto" : `${p.top}px`;
    s.bottom = p.bottom === undefined ? "auto" : `${p.bottom}px`;
    s.maxHeight = p.maxHeight === undefined ? "none" : `${p.maxHeight}px`;
  };
  const width = useRef(0);
  const place = (o: { slide?: boolean; hold?: boolean } = {}) => {
    const el = popupRef.current;
    const surface = surf.current;
    if (!el || (editable && !surface) || dragged.current) return;
    el.toggleAttribute("data-slide", !!o.slide);
    const r = live.current.review;
    if (!surface) return put(computePlacement(request.anchor));
    const b = surface.bounds();
    if (r?.held) return;
    if (!r) {
      const a = surface.anchor();
      return put(a ? besideText(a, b) : computePlacement(request.anchor));
    }
    if (spot.current.dock) return put({ left: (b.left + b.right - el.offsetWidth) / 2, bottom: window.innerHeight - b.bottom + 16 });
    const at = surface.at(spot.current.end);
    if (!at) return;
    // The note is wider or narrower (the chat opened beside it): its text moved, so the box does.
    const wide = b.left + b.right;
    const shifted = !!width.current && width.current !== wide;
    width.current = wide;
    // Scrolled away: it waits at the note's edge.
    put({
      left: o.hold && !shifted ? placed.current.left : Math.max(b.left + 10, Math.min(at.left - 14, b.right - el.offsetWidth - 10)),
      top: Math.max(b.top + 8, Math.min(at.bottom + spot.current.by + 8, b.bottom - el.offsetHeight - 8)),
    });
  };

  const left = useRef(false);
  useLayoutEffect(() => {
    if (away) {
      left.current = true;
      const l = live.current;
      clearTimeout(again.current);
      for (const p of parts.current.values()) p.visit.surface()?.clear();
      if (l.review) setReview({ ...l.review, held: true });
      // Nothing in it: nothing to keep.
      else if (!l.streaming && !l.shown.trim() && !l.result) cancelRef.current();
      void finishIn(dictation);
      return;
    }
    if (!surface) {
      place();
      const again = () => place();
      window.addEventListener("resize", again);
      return () => window.removeEventListener("resize", again);
    }
    const off = surface.open({
      moved: () => place({ hold: true }),
      grew: () => {
        const r = live.current.review;
        if (r && !r.held) reveal(r.i, false);
        place({ hold: true });
      },
      pick: (i) => goTo(i),
      // A click back into the text puts the box away, but never takes an ask on its way or words he has not sent.
      press: () => {
        const { streaming, shown } = live.current;
        if (!streaming && !shown.trim()) cancelRef.current();
      },
      changed: () => follow(),
    }, docRef.current ? docNow(docRef.current, surface.text() ?? docRef.current.text) : { from: 0, to: 0 });
    place();
    if (!left.current) return off;
    // Its file is back: the edit as he left it, and the keyboard in the box, unless it is somewhere he types.
    left.current = false;
    queueMicrotask(() => {
      if (surf.current !== surface) return;
      follow(true);
      if (!(document.activeElement as HTMLElement | null)?.matches("input, textarea, [contenteditable=true]")) inputRef.current?.focus({ preventScroll: true });
    });
    return off;
  }, [surface, request.anchor.left, request.anchor.top, request.anchor.bottom, request.anchor.right, request.anchor.dirX, request.anchor.dirY]);

  // Its last row came in (the changes' controls after the dots): room for it.
  useLayoutEffect(() => {
    if (!review || review.held || streaming) return;
    if (surface?.idle() === null) reveal(review.i, true);
    place({ hold: true });
  }, [streaming, review?.held]);

  // Drag it from anywhere but its buttons: a 6px threshold lets clicks and double-clicks through; from the text field
  // only a pull up or down, so selecting what he typed still works. Its bottom edge pulls a long answer open.
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    const el = popupRef.current;
    if (e.button !== 0 || !el || t.closest("button, a")) return;
    const typing = t === inputRef.current;
    const out = resultRef.current;
    const grip = !!t.closest("[data-el=ask-grip]") && !!out;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const b = el.getBoundingClientRect();
    const h0 = out?.clientHeight ?? 0;
    let on = false;
    const onMove = (ev: PointerEvent) => {
      const X = ev.clientX - x0;
      const Y = ev.clientY - y0;
      if (!on) {
        if (grip ? Math.abs(Y) < 2 : typing ? Math.abs(Y) < 16 || inputRef.current!.offsetHeight > 30 : X * X + Y * Y < 36) return;
        on = true;
        el.removeAttribute("data-slide");
        if (!grip) el.setAttribute("data-drag", "");
        // From its top left from here on; pulled open above the text, it stays where it is.
        if (!grip || placed.current.top === undefined) dragged.current = true;
        put({ left: b.left, top: b.top });
      }
      ev.preventDefault();
      window.getSelection()?.removeAllRanges();
      if (grip) setAnswerHeight(Math.max(60, Math.min(h0 + Y, out!.scrollHeight, h0 + (surface?.bounds().bottom ?? window.innerHeight) - b.bottom - 8)));
      else put({ left: Math.max(64 - b.width, Math.min(b.left + X, window.innerWidth - 60)), top: Math.max(4, Math.min(b.top + Y, window.innerHeight - 40)) });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      el.removeAttribute("data-drag");
      if (on) askChanged();
      // The keyboard stays in the box, unless he selected words of the answer.
      if (window.getSelection()?.isCollapsed !== false) inputRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // The box on screen, for app/ask's offers (./view.ts): what it shows and its controls, the newest of each.
  const live = useRef({ prompt, shown, moved, next, streaming, doing, result, tell, error, review, priorTurns, lastPrompt, extraImages, submit, accept, cancel, sendToChat, setPrompt, attachedMentions, capturing, answerHeight, captureRegion, removeExtraImage, closed, full, openIt, makeWay });
  live.current = { prompt, shown, moved, next, streaming, doing, result, tell, error, review, priorTurns, lastPrompt, extraImages, submit, accept, cancel, sendToChat, setPrompt, attachedMentions, capturing, answerHeight, captureRegion, removeExtraImage, closed, full, openIt, makeWay };
  keepRef.current = keep;
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  useEffect(() => askChanged());
  useEffect(
    () =>
      away ? undefined : registerAskBox(boxId, {
        drafts: () => (live.current.review && origin.currentFile ? [origin.currentFile, ...parts.current.keys()] : []),
        read: () => {
          const l = live.current;
          const f = origin.currentFile;
          const v = origin.vaultPath;
          return {
            id: boxId,
            file: f ? (v && f.startsWith(v + "/") ? f.slice(v.length + 1) : f) : null,
            editable,
            selection: picked(),
            where: request.pdfContext ? `page ${request.pdfContext.pageNum}` : (request.sourceAnchor ?? null),
            prompt: l.prompt,
            waiting: l.next,
            asked: l.lastPrompt,
            answer: l.result,
            streaming: l.streaming,
            ...(l.streaming ? { doing: l.doing } : {}),
            ...(l.moved ? { moved: l.moved } : {}),
            tell: l.review ? l.tell : "",
            error: l.error,
            changes: (l.review?.changes ?? []).map((c) => ({ before: c.old, after: c.neu, showing: l.review!.before ? ("before" as const) : ("after" as const) })),
            ...(parts.current.size ? { also: [...parts.current.values()].map((p) => ({ file: p.rel, changes: p.changes.map((c) => ({ before: c.old, after: c.neu })) })) } : {}),
            ...(l.full ? { makeWay: tilesToPick() } : {}),
            ...(l.closed ? { notOpen: noteName(l.closed.file) } : {}),
            change: l.review?.i ?? null,
            turns: l.priorTurns.length + (l.lastPrompt !== null ? 1 : 0),
            images: l.extraImages.length + (request.imageDataUrl ? 1 : 0),
            references: l.attachedMentions.map((m) => ({ name: m.name, path: m.rel })),
            captured: l.extraImages.map((i) => ({ source: i.sourcePath ?? null, anchor: i.sourceAnchor ?? null })),
            capturing: l.capturing,
            position: { moved: dragged.current, left: Math.round(placed.current.left), top: Math.round(popupRef.current?.getBoundingClientRect().top ?? 0), answerHeight: l.answerHeight },
          };
        },
        more: {
          openIt: () => {
            if (!live.current.closed) throw new Error("the box asks about no file that is not open");
            return live.current.openIt();
          },
          makeWay: (a) => {
            if (!live.current.full) throw new Error("the box asks for no tile to make way");
            live.current.makeWay(String(a.tile ?? ""));
          },
          mention: (a) => {
            const s = useStore.getState();
            const v = (s.vaultPath ?? "").replace(/\\/g, "/");
            const rel = String(a.path ?? "").replace(/\\/g, "/").replace(/^\.?\//, "");
            const f = s.files.find((x) => x.path.replace(/\\/g, "/") === `${v}/${rel}` && !x.is_dir);
            if (!f) throw new Error(`no file "${rel}" in the vault`);
            const hit = { rel, path: f.path, name: f.name };
            // The @ menu's pick: the @name in the text and the file attached.
            flushSync(() => {
              setPrompt((p) => `${p}${p && !/\s$/.test(p) ? " " : ""}@${hit.name} `);
              setAttachedMentions((prev) => (prev.some((m) => m.path === hit.path) ? prev : [...prev, hit]));
            });
          },
          capture: () => {
            if (live.current.streaming) throw new Error("the box is still answering");
            void live.current.captureRegion();
          },
          attach: async (a) => {
            const pic = await vaultPicture(vaultPath ?? "", String(a.path));
            flushSync(() => setExtraImages((prev) => [...prev, pic]));
          },
          removeImage: (a) => live.current.removeExtraImage(Number(a.index)),
          move: (a) => {
            const b = popupRef.current!.getBoundingClientRect();
            dragged.current = true;
            put({ left: b.left + Number(a.dx ?? 0), top: b.top + Number(a.dy ?? 0) });
            askChanged();
          },
          resize: (a) => {
            const r = resultRef.current;
            setAnswerHeight(Math.max(60, Math.min(Number(a.height), r ? Math.min(r.scrollHeight, window.innerHeight - 80) : 600)));
          },
        },
        type: (text) => flushSync(() => setPrompt(text)),
        submit: async (text) => {
          if (typeof text === "string") flushSync(() => setPrompt(text));
          if (!live.current.shown.trim()) throw new Error("nothing typed to send");
          return submitSaid();
        },
        accept: () => {
          if (!live.current.review || live.current.review.held || live.current.streaming) return false;
          live.current.accept();
          return true;
        },
        goTo: (i) => {
          if (!live.current.review?.changes[i]) throw new Error(`no change ${i} (open: changes)`);
          goTo(i);
        },
        flip: () => {
          if (!live.current.review) throw new Error("no edit is showing");
          flip();
        },
        close: () => live.current.cancel(),
        sendToChat: () => {
          if (live.current.streaming || saidRef.current.length <= live.current.moved) throw new Error("nothing new to send to the chat");
          return live.current.sendToChat();
        },
        focus: () => inputRef.current?.focus(),
      }),
    [boxId, away],
  );

  const first = placed.current;
  // At the bottom left. While he types it goes, but keeps its place, so the box keeps its height.
  const toChat = !streaming && saidRef.current.length > moved && (
    <button data-offer="app/ask.sendToChat" onClick={() => void sendToChat()} className={cn("vc-ask-btn vc-ask-word h-6 shrink-0 px-2 text-[11px] text-muted-foreground hover:text-foreground", shown.trim() && "invisible")}>
      Continue in chat
    </button>
  );
  return createPortal(
    <div
      ref={popupRef}
      data-over-web={capturing || away ? undefined : ""}
      data-el="ask-box"
      className="vc-ask fixed z-50 flex w-[380px] max-w-[calc(100vw-20px)] flex-col text-[13px] leading-[1.45] text-foreground"
      style={{
        left: first.left,
        top: first.top ?? "auto",
        bottom: first.bottom ?? "auto",
        maxHeight: first.maxHeight ?? "none",
        // Hidden while he draws a marquee, or while its file is not on screen; what is in it stays.
        visibility: capturing || away ? "hidden" : undefined,
        pointerEvents: capturing || away ? "none" : undefined,
      }}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => {
        e.stopPropagation();
        // A press on the box's own buttons and edges leaves the keyboard in its text field.
        if (!(e.target as HTMLElement).closest("textarea, [data-el=ask-answer]")) e.preventDefault();
      }}
      onPointerDown={onPointerDown}
    >
      {fileMention && matchedFiles.length > 0 && (
        <div className="max-h-[180px] overflow-auto border-b border-border/60">
          {matchedFiles.map((f, i) => (
            <div
              key={f.path}
              className={cn(
                "flex items-baseline gap-2 px-3 py-1.5 cursor-pointer border-b border-border/30 last:border-b-0",
                i === fileMentionIdx ? "bg-accent" : "hover:bg-accent/60",
              )}
              onMouseDown={(e) => {
                e.preventDefault();
                pickMention(f);
              }}
              onMouseEnter={() => setFileMentionIdx(i)}
            >
              <span className="text-primary font-mono text-[11.5px] font-medium shrink-0 max-w-[50%] truncate">
                {f.name}
              </span>
              <span className="text-muted-foreground text-[10.5px] truncate font-mono">
                {f.rel}
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="vc-ask-row flex shrink-0 items-start gap-1 p-2 pl-3">
        <textarea data-offer="app/ask.type"
          data-perf-target="ctrl-k"
          ref={inputRef}
          rows={1}
          spellCheck={false}
          value={shown}
          onChange={(e) => onPromptChange(e.target.value)}
          onPaste={onPaste}
          placeholder="Ask or change…"
          className="block h-[26px] max-h-[124px] min-w-0 flex-1 resize-none bg-transparent px-0 py-1 text-[13px] leading-[1.5] text-foreground outline-none placeholder:text-muted-foreground/60"
        />
        <GreyUnder box={inputRef} text={shown} grey={grey} />
        {!streaming && (
          <button data-offer="app/ask.capture" onClick={() => void captureRegion()} className={cn(ICON, "mt-[3px] h-6 w-6 text-muted-foreground/70")} aria-label="Capture region">
            <Camera className="h-3 w-3" />
          </button>
        )}
        <button data-offer="app/ask.close" onClick={cancel} className={cn(ICON, "mt-[3px] h-6 w-6 text-muted-foreground/70")} aria-label="Close">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {extraImages.length > 0 && (
        <div className="flex shrink-0 flex-wrap gap-2 px-3 pb-2">
          {extraImages.map((img, i) => {
            const name = img.sourcePath?.split("/").pop();
            return (
              <div key={i} className="relative group flex flex-col items-start gap-0.5">
                <img
                  src={img.imageDataUrl}
                  alt={`captured ${i + 1}`}
                  onLoad={() => place({ hold: true })}
                  className="max-h-[64px] rounded border border-border/60"
                />
                {name && (
                  <span className="text-[9.5px] text-muted-foreground font-mono">
                    {name}
                    {img.sourceAnchor ? ` · ${img.sourceAnchor}` : ""}
                  </span>
                )}
                <button data-offer="app/ask.removeImage"
                  onClick={() => removeExtraImage(i)}
                  className="absolute -top-1.5 -right-1.5 h-4 w-4 flex items-center justify-center rounded-full bg-card border border-border text-muted-foreground hover:text-destructive opacity-0 group-hover:opacity-100"
                  title="Remove"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}
      {next && <div data-el="ask-next" className="max-h-[62px] shrink-0 overflow-hidden whitespace-pre-wrap break-words px-3 pb-2 text-muted-foreground">{next}</div>}
      {error && <div data-el="ask-answer" data-state="error" className="px-3 pb-2 text-destructive">{error}</div>}
      {!error && !!(speaks ? result : streaming && was) && <Answer text={speaks ? result : was} streaming={streaming && speaks} height={answerHeight} boxRef={resultRef} />}
      {(streaming && !speaks) || review?.held ? (
        // (Not working: its edit waits until he pauses in the text.)
        <div className="flex shrink-0 overflow-hidden px-3 pb-2.5" data-el="ask-thinking"><RowChat.Provider value={boxId}><Words text={streaming ? doing : "Edit ready"} live={streaming} className={LINE} /></RowChat.Provider></div>
      ) : review && !streaming && !closed && !full ? (
        <>
          {tell && <div data-el="ask-tell" className="vc-tell mx-3 mb-1.5 shrink-0 rounded px-1.5 py-0.5 text-[11px]">{tell}</div>}
          <div className="flex shrink-0 items-center gap-1 pb-2 pl-1 pr-2 text-[11px] text-muted-foreground" data-el="ask-review">
            {toChat}
            <button data-offer="app/ask.flip" onClick={flip} className="vc-ask-btn vc-ask-word ml-auto h-6 w-[48px] hover:text-foreground">
              {review.before ? "After" : "Before"}
            </button>
            <button data-offer="app/ask.accept" onClick={accept} className="vc-ask-word vc-ask-accept h-6 px-2">
              Accept
            </button>
          </div>
        </>
      ) : full ? (
        <div data-el="ask-way" className="flex shrink-0 flex-wrap gap-1 px-2 pb-2 text-[11px]">
          {tilesToPick().map((w) => (
            <button key={w.tile} data-offer="app/ask.makeWay" onClick={() => makeWay(w.tile)} className="vc-ask-btn vc-ask-word h-6 max-w-full truncate px-2 hover:text-foreground">
              {w.name}
              {w.mark && <span className="text-muted-foreground"> ({w.mark})</span>}
            </button>
          ))}
        </div>
      ) : closed && !streaming ? (
        <div data-el="ask-closed" className="flex shrink-0 justify-end px-2 pb-2 text-[11px]">
          <button data-offer="app/ask.openIt" onClick={() => void openIt()} className="vc-ask-word vc-ask-accept h-6 px-2">
            Open
          </button>
        </div>
      ) : null}
      {(!review || review.held) && !closed && !full && toChat && <div className="flex shrink-0 pb-2 pl-1">{toChat}</div>}
    </div>,
    document.body,
  );
}

// Build the hidden-only portion of the chat preamble — surrounding
// file context (before/after). The user's selection and any captured
// image go in the visible user bubble instead, so the chat shows "what
// you asked about" without piping the full file excerpt into the UI.
function buildHiddenFilePreamble(
  request: InlineEditRequest,
  currentFile: string | null,
): string {
  const BEFORE_KEEP = 1500;
  const AFTER_KEEP = 1500;
  const before = request.before
    ? request.before.length > BEFORE_KEEP
      ? "…" + request.before.slice(-BEFORE_KEEP)
      : request.before
    : "";
  const after = request.after
    ? request.after.length > AFTER_KEEP
      ? request.after.slice(0, AFTER_KEEP) + "…"
      : request.after
    : "";
  const hasAny =
    before || after || request.selection || currentFile || request.sourceAnchor;
  if (!hasAny) return "";
  const parts: string[] = [
    "[Hidden context preamble from an inline ask transplanted into this thread.]",
  ];
  if (currentFile) {
    const anchor = request.sourceAnchor ? ` (${request.sourceAnchor})` : "";
    parts.push(`Source file: ${currentFile}${anchor}`);
  }
  if (request.selection) {
    parts.push(`Selection at that location:\n\n\`\`\`\n${request.selection}\n\`\`\``);
  }
  if (before) parts.push(`Before:\n\n\`\`\`\n${before}\n\`\`\``);
  if (after) parts.push(`After:\n\n\`\`\`\n${after}\n\`\`\``);
  return parts.join("\n\n");
}

/** The draft still open in the note, said to the chat its thread moves to. */
function pendingDraft(file: string | null, changes: Change[]): string {
  const quote = (t: string) => `\`\`\`\n${t.length > 12_000 ? `${t.slice(0, 12_000)}…` : t}\n\`\`\``;
  return [
    `[His draft from this thread is still open in ${file ?? "the note"}: it shows there with Accept and X, and is NOT in the file. Whether it goes in is his to decide there: do not write it, or anything that touches the same text, into the file.]`,
    ...changes.map((c, i) => `Draft change ${i + 1} of ${changes.length}:\n\n${c.old ? `Now in the file:\n\n${quote(c.old)}\n\nIn the draft:` : "New in the draft:"}\n\n${c.neu ? quote(c.neu) : "(taken out)"}`),
  ].join("\n\n");
}

/** What the thread is told of an edit that MOVED took. */
const LOST = "Your draft is not in the note and no longer shows: he changed the text it was on.";
const MOVED = "The text changed while this was open. Ask again.";

/** The answer: it scrolls past ANSWER_HEIGHT, with a thin bar while it does and a fade where there is more below; its
 *  bottom edge pulls it open. */
const Answer = memo(function Answer({ text, streaming, height, boxRef }: { text: string; streaming: boolean; height: number | null; boxRef: React.RefObject<HTMLDivElement | null> }) {
  const thumb = useRef<HTMLElement | null>(null);
  const [long, setLong] = useState(false);
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const bar = () => {
    const o = boxRef.current;
    if (!o) return;
    const more = o.scrollHeight - o.clientHeight;
    o.toggleAttribute("data-more", more - o.scrollTop > 2);
    if (more > 2 && thumb.current) thumb.current.style.top = `${(o.scrollTop / more) * (o.clientHeight - 26)}px`;
    setLong(o.scrollHeight > ANSWER_HEIGHT);
  };
  useLayoutEffect(bar, [text, height]);
  useEffect(() => () => clearTimeout(idle.current), []);
  return (
    <>
      <div className="relative flex min-h-0 flex-col">
        <div
          ref={boxRef}
          data-el="ask-answer"
          data-state={streaming ? "streaming" : "done"}
          onScroll={() => {
            bar();
            const t = thumb.current;
            if (!t) return;
            t.style.opacity = "1";
            clearTimeout(idle.current);
            idle.current = setTimeout(() => (t.style.opacity = "0"), 700);
          }}
          className="vc-answer prose-chat mx-3 mb-2 min-h-0 overflow-auto"
          style={height === null ? { maxHeight: ANSWER_HEIGHT } : { height }}
        >
          <StreamingMarkdown text={text} />
        </div>
        <i ref={thumb} className="vc-thumb" />
      </div>
      {long && <div data-el="ask-grip" className="vc-grip" />}
    </>
  );
});

/** Under his selection (its left edge, over the words), above it when there is no room, else at the bottom of the note. */
function besideText(a: InlineEditAnchor, b: { left: number; top: number; right: number; bottom: number }): Placed {
  const left = Math.max(b.left + 10, Math.min(a.left - 14, b.right - POPOVER_WIDTH - 10));
  const under = Math.max(a.bottom, b.top);
  const over = Math.min(a.top, b.bottom);
  if (b.bottom - under >= MIN_VERTICAL_SPACE) return { left, top: under + 8, maxHeight: Math.max(MIN_VERTICAL_SPACE, b.bottom - under - 16) };
  if (over - b.top >= MIN_VERTICAL_SPACE) return { left, bottom: window.innerHeight - over + 8, maxHeight: over - b.top - 16 };
  return { left, bottom: window.innerHeight - b.bottom + 16, maxHeight: b.bottom - b.top - 32 };
}

function computePlacement(anchor: InlineEditAnchor): Placed {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1400;
  const vh = typeof window !== "undefined" ? window.innerHeight : 900;
  const gap = 6;
  const maxLeft = Math.max(MARGIN, vw - POPOVER_WIDTH - MARGIN);

  // Marquee / rect mode: the only constraint is "don't overlap the
  // rect." The popover is free to float over any other UI (file tree,
  // chat pane, etc.). Always place on the drag-end side; clamp only to
  // keep the popover corner inside the viewport.
  if (anchor.right !== undefined) {
    const dirX = anchor.dirX ?? 1;
    const dirY = anchor.dirY ?? 1;

    // Horizontal. Rightward drag → popover's left edge just past rect.right
    // and clamped so it's not fully off-screen. Leftward drag → mirror.
    let left: number;
    if (dirX >= 0) {
      left = Math.min(anchor.right + gap, vw - POPOVER_WIDTH - MARGIN);
      // If the viewport is so narrow that this clamp would push the
      // popover back over the rect, honor the "no overlap" rule by
      // keeping it right at rect.right + gap (may extend off-screen).
      if (left < anchor.right + gap) left = anchor.right + gap;
    } else {
      left = Math.max(anchor.left - POPOVER_WIDTH - gap, MARGIN);
      if (left + POPOVER_WIDTH + gap > anchor.left) {
        left = anchor.left - POPOVER_WIDTH - gap;
      }
    }

    // Vertical. Same idea — honor the drag's vertical direction; clamp
    // maxHeight so the popover fits, but don't flip away from the drag.
    const spaceBelow = vh - anchor.bottom - gap - MARGIN;
    const spaceAbove = anchor.top - gap - MARGIN;

    if (dirY >= 0) {
      return {
        left,
        top: anchor.bottom + gap,
        maxHeight: Math.max(MIN_VERTICAL_SPACE, spaceBelow),
      };
    }
    return {
      left,
      bottom: vh - anchor.top + gap,
      maxHeight: Math.max(MIN_VERTICAL_SPACE, spaceAbove),
    };
  }

  const left = Math.max(MARGIN, Math.min(anchor.left, maxLeft));
  const spaceBelow = vh - anchor.bottom - MARGIN * 2;
  const spaceAbove = anchor.top - MARGIN * 2;

  if (spaceBelow >= MIN_VERTICAL_SPACE || spaceBelow >= spaceAbove) {
    return {
      left,
      top: anchor.bottom + gap,
      maxHeight: Math.max(MIN_VERTICAL_SPACE, spaceBelow),
    };
  }
  return {
    left,
    bottom: vh - anchor.top + gap,
    maxHeight: Math.max(MIN_VERTICAL_SPACE, spaceAbove),
  };
}
