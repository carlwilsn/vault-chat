// The Ctrl+K / Ctrl+L box (part `prompt` of app/ask, src/plugins/ask): one input to the agent with Carl's selection, the
// open file and his cursor as context; it answers, or proposes an edit (ProposeEdit) Accept puts in. Moved here from
// src/InlineEditPrompt.tsx unchanged; src/InlineEditPrompt.tsx mounts it through the plugin host (its props: the request,
// editable, onAccept, onCancel), and draws this same component in the app's tree while the records are unknown or the
// plugin is off. While it is open it registers with ./view.ts (what it shows, what its controls do) for the offers.
// Speed: its text is its own state, so a keystroke redraws only this box (Ctrl+K keystroke-to-paint is timed).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createPortal } from "react-dom";
import { Markdown, StreamingMarkdown } from "../../Markdown";
import { Check, X, Loader2, CornerDownLeft, MessageSquare, StickyNote, Camera } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { useStore } from "../../store";
import { isUnreadableAsText } from "../../fileKind";
import { fileKind } from "../../fileKind";
import { cn } from "../../lib/utils";
import type { NoteAnchor } from "../../notes";
import { runInline, stripCodeFence, type InlineTurn } from "./request";
import type { EditProposal } from "../../complete";
import { loadVaultNorthStar } from "../../meta";
import { contextImageFor, flushActivity, recordActivity } from "../../activity";
import { editSummary } from "../../activityCore";

import { chordText } from "../../shortcuts";
import { askChanged, emitAskEvent, nextAskId, registerAskBox, shownProposal, type InlineEditAnchor, type InlineEditRequest } from "./view";

const POPOVER_WIDTH = 416;
const MARGIN = 8;
const MIN_VERTICAL_SPACE = 160;

/** What the proposal puts in (a range of the file is already fixed when the box resolved it; code fences only wrap an unresolved one). */
const proposalText = (p: EditProposal): string => (p.from === undefined ? stripCodeFence(p.newText) : p.newText);
/** The card shows what the proposal adds as it will look: a markdown file's text rendered, code highlighted in a fence. */
const isMarkdownLang = (lang?: string): boolean => !lang || /^(md|markdown|mdx)$/i.test(lang);
const renderedProposal = (text: string, lang?: string): string => {
  if (isMarkdownLang(lang)) return text;
  const fence = "`".repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((m) => m.length + 1)));
  return `${fence}${lang ?? ""}\n${text}\n${fence}`;
};

export type AskPromptProps = {
  request: InlineEditRequest;
  /** The open file takes an edit here (an editor): the agent may ProposeEdit, and Accept applies it. */
  editable?: boolean;
  onAccept: (result: string, proposal?: EditProposal) => void;
  onCancel: () => void;
  /** Stands in this element, in the flow of the text (an editor that makes room for it: src/askPlace.ts); else over the page. */
  host?: HTMLElement;
  /** Send it and go on (Ctrl+Enter): the answer lands in the note by itself (src/livenote/asks.ts). */
  onSend?: (prompt: string) => void;
};

export function AskPrompt({ request, host, editable = false, onAccept, onCancel, onSend }: AskPromptProps) {
  // The popover belongs to the file and conversation that opened it, not a
  // later viewer/project selection. File context and conversation owner differ.
  const [origin] = useState(() => {
    const s = useStore.getState();
    return { vaultPath: s.vaultPath, currentFile: s.currentFile, convId: s.activeConversationId };
  });
  const { vaultPath, currentFile } = origin;
  useEffect(() => {
    // The containing editor must survive a viewer-vault switch until this
    // popover closes; unmount cleanup would otherwise stop its native side.
    useStore.setState((s) => ({ inlinePromptCount: s.inlinePromptCount + 1 }));
    return () => { useStore.setState((s) => ({ inlinePromptCount: s.inlinePromptCount - 1 })); };
  }, []);
  const files = useStore((s) => s.files);
  const openNoteComposer = useStore((s) => s.openNoteComposer);
  // The edit the agent proposed (ProposeEdit), waiting for Carl to accept or reject it.
  const [proposal, setProposal] = useState<EditProposal | null>(null);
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
  const [prompt, setPrompt] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [priorTurns, setPriorTurns] = useState<InlineTurn[]>([]);
  const [lastPrompt, setLastPrompt] = useState<string | null>(null);
  // @mention autocomplete.
  const [fileMention, setFileMention] = useState<{ query: string; start: number } | null>(null);
  const [fileMentionIdx, setFileMentionIdx] = useState(0);
  const [attachedMentions, setAttachedMentions] = useState<
    Array<{ rel: string; path: string; name: string }>
  >([]);
  // Mid-conversation marquee injection. Each Capture click hides the
  // popover, fires a marquee, and the viewer pipes the image back via
  // store.editPromptLastImage → appended to extraImages → included
  // on the next agent turn.
  type CapturedImage = {
    imageDataUrl: string;
    sourcePath?: string;
    sourceAnchor?: string | null;
    caption?: string;
  };
  const [extraImages, setExtraImages] = useState<CapturedImage[]>([]);
  const [capturing, setCapturing] = useState(false);
  const editPromptLastCapture = useStore((s) => s.editPromptLastCapture);
  const setEditPromptLastCapture = useStore((s) => s.setEditPromptLastCapture);
  useEffect(() => {
    if (!editPromptLastCapture) return;
    setExtraImages((prev) => [
      ...prev,
      {
        imageDataUrl: editPromptLastCapture.imageDataUrl,
        sourcePath: editPromptLastCapture.sourcePath,
        sourceAnchor: editPromptLastCapture.sourceAnchor ?? null,
      },
    ]);
    setEditPromptLastCapture(null);
    setCapturing(false);
  }, [editPromptLastCapture, setEditPromptLastCapture]);

  const captureRegion = () => {
    setCapturing(true);
    // Clear any rival pending capture reservations so a stale chat-
    // or note-pending flag doesn't steal this marquee.
    const s = useStore.getState();
    s.setChatPaneCapturePending(false);
    s.setNoteCapturePending(false);
    s.setEditPromptCapturePending(true);
    window.dispatchEvent(new CustomEvent("vc-marquee-toggle"));
  };
  const removeExtraImage = (idx: number) => {
    setExtraImages((prev) => prev.filter((_, i) => i !== idx));
  };

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // The popover's side thread on the box (its first request's id): a
  // refinement or follow-up continues it there, so it carries only what is new.
  const sideRef = useRef<string | null>(null);
  // Captures this popover already sent with a request (never twice).
  const imagesGivenRef = useRef<string[]>([]);
  // Refs + state for the bottom-edge resize-to-expand handle. The
  // result area defaults to a ~20-line cap; dragging the handle at the
  // popup's bottom unfurls it (scroll-style) until either the user
  // releases or there is no more content to reveal.
  const popupRef = useRef<HTMLDivElement | null>(null);
  const resultRef = useRef<HTMLDivElement | null>(null);
  const [resultMaxHeight, setResultMaxHeight] = useState<number | null>(null);
  // When the user starts resizing while the popover is bottom-anchored,
  // we snapshot its current visual top and switch to top-anchored
  // positioning. Vertical growth is then unambiguous (popup grows
  // downward) and the handle tracks the cursor naturally — without
  // this, a bottom-anchored popup's bottom edge can't move and the
  // handle would stay glued to the viewport while the cursor drifts.
  const [pinnedTop, setPinnedTop] = useState<number | null>(null);

  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus({ preventScroll: !!host }), 0);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const cs = getComputedStyle(el);
    const lineHeight = parseFloat(cs.lineHeight) || 20;
    const padTop = parseFloat(cs.paddingTop) || 0;
    const padBot = parseFloat(cs.paddingBottom) || 0;
    const maxH = lineHeight * 6 + padTop + padBot;
    el.style.height = Math.min(el.scrollHeight, maxH) + "px";
  }, [prompt]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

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

  const onPromptChange = (v: string) => {
    setPrompt(v);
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
    const before = prompt.slice(0, fileMention.start);
    const after = prompt.slice(fileMention.start + 1 + fileMention.query.length);
    const insertion = `@${hit.name} `;
    const next = `${before}${insertion}${after.replace(/^\s+/, "")}`;
    setPrompt(next);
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

  const submit = async () => {
    if (!prompt.trim() || streaming) return;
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

    const currentPrompt = prompt.trim();
    emitAskEvent("asked", { id: boxId, prompt: currentPrompt });
    setPriorTurns(nextPrior);
    setLastPrompt(currentPrompt);
    setPrompt("");
    setError(null);
    setResult("");
    setProposal(null);
    setStreaming(true);
    const ac = new AbortController();
    abortRef.current = ac;
    // The box forks the open conversation (its history, the agent's
    // instructions, what Carl did elsewhere): the same context as a chat turn.
    // A refinement continues this popover's side thread instead.
    const convId = origin.convId;
    // What Carl just did (a capture, a focus) reaches the box before it reads the stream.
    await flushActivity().catch(() => undefined);
    const sideId = nextPrior.length > 0 ? sideRef.current : null;
    // The answer streams in where it shows now.
    const onText = (t: string, proposals?: EditProposal[]) => {
      if (ac.signal.aborted) return;
      setResult(t);
      if (proposals?.length) setProposal(proposals[proposals.length - 1]!);
    };
    // "This figure", "what I circled": the latest capture itself, when the
    // request is about it and carries no image of its own (one, capped, once
    // per popover). With a selection, "this" is the selection, not an image.
    let turnImages = extraImages;
    if (extraImages.length === 0 && !request.imageDataUrl) {
      const img = await contextImageFor(vaultPath, currentPrompt, { deictic: !request.selection?.trim(), exclude: imagesGivenRef.current });
      if (img) {
        imagesGivenRef.current.push(img.path);
        turnImages = [{ imageDataUrl: img.dataUrl, sourcePath: img.sourcePath, sourceAnchor: img.sourceAnchor ?? null, caption: img.caption }];
      }
    }
    try {
      const attachedFiles = await resolveAttachedFiles(currentPrompt);
      const out = await runInline(
        {
          prompt: currentPrompt,
          selection: request.selection,
          before: request.before,
          after: request.after,
          language: request.language,
          imageDataUrl: request.imageDataUrl,
          pdfContext: request.pdfContext,
          attachedFiles,
          side: sideId,
          convId,
          extraImages: turnImages,
          northStar: northStarRef.current,
          editable,
          doc: request.doc,
        },
        { onText, signal: ac.signal, vaultPath },
      );
      if (ac.signal.aborted) return;
      sideRef.current = out.side;
      setResult(out.text);
      const prop = out.proposals?.length ? out.proposals[out.proposals.length - 1]! : null;
      if (prop) setProposal(prop);
      emitAskEvent("answered", { id: boxId, proposal: !!prop });
      if (out.text.trim() || prop) {
        recordActivity(vaultPath, {
          kind: "ask",
          modality: "ctrl-l",
          text: `asked "${currentPrompt}"${request.selection ? ` about "${request.selection.slice(0, 120)}"` : ""}`,
          detail: `answer: ${out.text}${prop ? `\nproposed edit: ${editSummary(prop.removed ?? request.selection, prop.newText)}` : ""}`,
          ...activityWhere(),
        });
      }
    } catch (e: any) {
      if (!ac.signal.aborted) {
        setError(e?.message ?? String(e));
        setPrompt((now) => now || currentPrompt); // (nothing answered it: his words are still there to send again)
      }
    } finally {
      setStreaming(false);
      abortRef.current = null;
      // extraImages were consumed by this turn; clear so the next
      // turn doesn't double-include them.
      setExtraImages([]);
    }
  };

  // Where a Ctrl+K / Ctrl+L entry points: the file (vault-relative) and the spot in it.
  const activityWhere = () => {
    const f = currentFile ?? "";
    const path = vaultPath && f.startsWith(vaultPath + "/") ? f.slice(vaultPath.length + 1) : f;
    const where = request.pdfContext ? `page ${request.pdfContext.pageNum}` : request.sourceAnchor?.replace(/^page=/, "page ");
    const s = useStore.getState();
    const project = s.conversations.find((c) => c.id === s.activeConversationId)?.project;
    return { ...(path ? { path } : {}), ...(where ? { where } : {}), ...(project ? { project } : {}) };
  };

  // A Ctrl+K edit into the shared stream: what was asked, what changed, kept or not.
  const recordEdit = (outcome: "accepted" | "rejected", text: string) => {
    recordActivity(vaultPath, {
      kind: "edit",
      modality: "ctrl-k",
      text: `"${lastPrompt ?? ""}"`,
      detail: editSummary(proposal?.removed ?? request.selection, text),
      outcome,
      ...activityWhere(),
    });
  };

  const accept = () => {
    if (!proposal || streaming) return;
    const out = proposalText(proposal);
    recordEdit("accepted", out);
    emitAskEvent("accepted", { id: boxId });
    onAccept(out, proposal);
  };

  const sendToChat = async () => {
    if (!result || streaming) return;
    const store = useStore.getState();
    const turns: { prompt: string; result: string }[] = [
      ...priorTurns,
      ...(lastPrompt !== null ? [{ prompt: lastPrompt, result }] : []),
    ];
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
    if (request.imageDataUrl) {
      attachments.push({
        imageDataUrl: request.imageDataUrl,
        sourcePath: currentFile ?? undefined,
        sourceAnchor: request.sourceAnchor ?? null,
      });
    }
    for (const img of extraImages) {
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
    if (!request.imageDataUrl && request.selection) {
      const quoted = request.selection
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      visiblePrefixParts.push(quoted);
    }
    const visiblePrefix = visiblePrefixParts.length
      ? visiblePrefixParts.join("\n\n") + "\n\n"
      : "";

    const hiddenPreamble = buildHiddenFilePreamble(request, currentFile);
    // The box writes the chat; these lines go to it as they are.
    const { boxLines } = await import("../../boxChat");
    const [first, ...rest] = turns;
    const sent = await boxLines([
      ...(hiddenPreamble ? [{ role: "user" as const, text: hiddenPreamble, hidden: true }] : []),
      { role: "user" as const, text: visiblePrefix + first.prompt, attachments: attachments.length > 0 ? attachments : undefined },
      { role: "assistant" as const, text: first.result },
      ...rest.flatMap((t) => [{ role: "user" as const, text: t.prompt }, { role: "assistant" as const, text: t.result }]),
    ]);
    if (!sent) {
      setError("Connect your box to chat — the chat lives on the box.");
      return;
    }
    if (store.rightCollapsed) store.toggleRight();
    emitAskEvent("sentToChat", { id: boxId });
    onCancel();
  };

  const cancel = () => {
    abortRef.current?.abort();
    if (proposal && !streaming) {
      recordEdit("rejected", proposalText(proposal));
      emitAskEvent("rejected", { id: boxId });
    }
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
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && onSend && prompt.trim()) {
      e.preventDefault();
      e.stopPropagation();
      emitAskEvent("asked", { id: boxId, prompt: prompt.trim() });
      onSend(prompt.trim());
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (streaming) return;
      if (prompt.trim()) submit();
      else if (proposal) accept();
    }
  };

  // Snapshot the current popover state into a note. Carries the
  // user's ask conversation (if any), their current draft, the
  // selection as the primary anchor's selection field, and any
  // marquee image. Agent clarity is preserved in the thread.
  const saveAsNote = () => {
    if (!currentFile && !request.selection && !request.imageDataUrl) return;
    const fk = currentFile ? fileKind(currentFile).kind : "code";
    const primaryAnchor: NoteAnchor = {
      source_path: currentFile ?? "",
      source_kind: (fk === "markdown" || fk === "pdf" || fk === "html" || fk === "image" || fk === "notebook"
        ? fk
        : "code") as NoteAnchor["source_kind"],
      source_anchor: request.sourceAnchor ?? null,
      source_before: request.before || null,
      source_after: request.after || null,
      source_selection: request.selection || null,
      image_data_url: request.imageDataUrl || null,
      primary: true,
    };
    const anchors: NoteAnchor[] = currentFile ? [primaryAnchor] : [];
    // Also add every attached @mention as a secondary anchor.
    for (const m of attachedMentions) {
      if (m.path === currentFile) continue;
      anchors.push({
        source_path: m.path,
        source_kind: (fileKind(m.path).kind === "markdown" || fileKind(m.path).kind === "pdf" || fileKind(m.path).kind === "html" || fileKind(m.path).kind === "image" || fileKind(m.path).kind === "notebook"
          ? fileKind(m.path).kind
          : "code") as NoteAnchor["source_kind"],
        source_anchor: null,
        primary: false,
      });
    }
    // Reconstruct turns from priorTurns (pairs of prompt/result) plus
    // the current exchange if present.
    const turns: { role: "user" | "assistant"; content: string }[] = [];
    for (const t of priorTurns) {
      turns.push({ role: "user", content: t.prompt });
      turns.push({ role: "assistant", content: t.result });
    }
    if (lastPrompt !== null && result) {
      turns.push({ role: "user", content: lastPrompt });
      turns.push({ role: "assistant", content: result });
    }
    emitAskEvent("savedAsNote", { id: boxId });
    openNoteComposer({
      initialDraft: prompt,
      initialAnchors: anchors,
      initialTurns: turns,
    });
  };

  // Pick side (below vs above) based on where there's more room, and cap
  // max-height to the viewport so very long streamed output stays scrollable
  // inside the popover instead of overflowing the screen.
  const [placement, setPlacement] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
  }>(() => computePlacement(request.anchor));
  // Drag offset applied on top of the computed placement. Once the user
  // has dragged, stop re-applying placement from anchor changes or
  // window resize — the user's manual position wins.
  const [drag, setDrag] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragged = useRef(false);

  useLayoutEffect(() => {
    if (dragged.current) return;
    setPlacement(computePlacement(request.anchor));
    // A new anchor invalidates any user-driven resize — the popover is
    // about to be repositioned, and a leftover pinnedTop would freeze
    // it at the previous location.
    setResultMaxHeight(null);
    setPinnedTop(null);
  }, [request.anchor.left, request.anchor.top, request.anchor.bottom, request.anchor.right, request.anchor.dirX, request.anchor.dirY]);

  useEffect(() => {
    const onResize = () => {
      if (dragged.current) return;
      setPlacement(computePlacement(request.anchor));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [request.anchor.left, request.anchor.top, request.anchor.bottom, request.anchor.right, request.anchor.dirX, request.anchor.dirY]);

  const [dragging, setDragging] = useState(false);

  // Begin a drag from anywhere on the popup that isn't an interactive
  // control. A 6px threshold lets short clicks pass through as normal
  // text selection / link clicks inside the rendered result; once the
  // pointer has moved past that, we take over, clear any selection that
  // started, and move the popup.
  const onDragPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (host || t.closest("textarea, input, button, a")) return;
    if (e.button !== 0) return;
    const originX = e.clientX;
    const originY = e.clientY;
    const startX = e.clientX - drag.x;
    const startY = e.clientY - drag.y;
    let active = false;
    const onMove = (ev: PointerEvent) => {
      if (!active) {
        const dx = ev.clientX - originX;
        const dy = ev.clientY - originY;
        if (dx * dx + dy * dy < 36) return; // 6px threshold
        active = true;
        setDragging(true);
        // Cancel any in-progress text selection that the initial
        // mousedown may have started.
        window.getSelection()?.removeAllRanges();
      }
      ev.preventDefault();
      setDrag({ x: ev.clientX - startX, y: ev.clientY - startY });
      dragged.current = true;
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDragging(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // Bottom-edge resize. Stop propagation so the popup-level move drag
  // doesn't also fire, then capture pointer move/up on window for fast
  // drags that fling the cursor outside the handle. Two caps on growth:
  // the result area's natural scrollHeight (so dragging into empty
  // space does nothing — the "no more text to show" stop), and the
  // viewport's remaining vertical room (so the popup never slides off
  // the bottom of the screen).
  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const popup = popupRef.current;
    const result = resultRef.current;
    if (!popup || !result) return;
    const popupRect = popup.getBoundingClientRect();
    if (!host) setPinnedTop(popupRect.top - drag.y);
    dragged.current = true;
    const startY = e.clientY;
    const startHeight = result.getBoundingClientRect().height;

    const onMove = (ev: PointerEvent) => {
      const r = resultRef.current;
      const p = popupRef.current;
      if (!r || !p) return;
      ev.preventDefault();
      const delta = ev.clientY - startY;
      const desired = startHeight + delta;
      const contentCap = r.scrollHeight;
      const pRect = p.getBoundingClientRect();
      const otherHeight = pRect.height - r.getBoundingClientRect().height;
      const viewportCap = window.innerHeight - pRect.top - otherHeight - 8;
      const cap = host ? contentCap : Math.min(contentCap, viewportCap);
      setResultMaxHeight(Math.max(60, Math.min(desired, cap)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // The box on screen, for app/ask's offers (./view.ts): what it shows and its controls, the newest of each.
  const [boxId] = useState(nextAskId);
  const live = useRef({ prompt, streaming, result, error, proposal, priorTurns, lastPrompt, extraImages, submit, accept, cancel, sendToChat, saveAsNote, setPrompt, attachedMentions, capturing, drag, placement, pinnedTop, resultMaxHeight, captureRegion, removeExtraImage });
  live.current = { prompt, streaming, result, error, proposal, priorTurns, lastPrompt, extraImages, submit, accept, cancel, sendToChat, saveAsNote, setPrompt, attachedMentions, capturing, drag, placement, pinnedTop, resultMaxHeight, captureRegion, removeExtraImage };
  useEffect(() => askChanged());
  useEffect(
    () =>
      registerAskBox(boxId, {
        read: () => {
          const l = live.current;
          const f = origin.currentFile;
          const v = origin.vaultPath;
          return {
            id: boxId,
            file: f ? (v && f.startsWith(v + "/") ? f.slice(v.length + 1) : f) : null,
            editable,
            selection: request.selection,
            where: request.pdfContext ? `page ${request.pdfContext.pageNum}` : (request.sourceAnchor ?? null),
            prompt: l.prompt,
            asked: l.lastPrompt,
            answer: l.result,
            streaming: l.streaming,
            error: l.error,
            proposal: shownProposal(l.proposal, request.selection),
            turns: l.priorTurns.length + (l.lastPrompt !== null ? 1 : 0),
            images: l.extraImages.length + (request.imageDataUrl ? 1 : 0),
            references: l.attachedMentions.map((m) => ({ name: m.name, path: m.rel })),
            captured: l.extraImages.map((i) => ({ source: i.sourcePath ?? null, anchor: i.sourceAnchor ?? null })),
            capturing: l.capturing,
            position: host ? { moved: false, left: Math.round(host.getBoundingClientRect().left), top: Math.round(host.getBoundingClientRect().top), answerHeight: l.resultMaxHeight } : { moved: dragged.current, left: Math.round(l.placement.left + l.drag.x), top: l.pinnedTop !== null ? Math.round(l.pinnedTop + l.drag.y) : l.placement.top !== undefined ? Math.round(l.placement.top + l.drag.y) : null, answerHeight: l.resultMaxHeight },
          };
        },
        more: {
          mention: (a) => {
            const s = useStore.getState();
            const v = (s.vaultPath ?? "").replace(/\\/g, "/");
            const rel = String(a.path ?? "").replace(/\\/g, "/").replace(/^\.?\//, "");
            const f = s.files.find((x) => x.path.replace(/\\/g, "/") === `${v}/${rel}` && !x.is_dir);
            if (!f) throw new Error(`no file "${rel}" in the vault`);
            const hit = { rel, path: f.path, name: f.name };
            // The @ menu's pick: the @name in the text and the file attached.
            flushSync(() => {
              live.current.setPrompt((p) => `${p}${p && !/\s$/.test(p) ? " " : ""}@${hit.name} `);
              setAttachedMentions((prev) => (prev.some((m) => m.path === hit.path) ? prev : [...prev, hit]));
            });
          },
          capture: () => live.current.captureRegion(),
          removeImage: (a) => live.current.removeExtraImage(Number(a.index)),
          move: (a) => {
            if (host) throw new Error("this box stands in the note, under the line it was asked from");
            dragged.current = true;
            setDrag((d) => ({ x: d.x + Number(a.dx ?? 0), y: d.y + Number(a.dy ?? 0) }));
          },
          resize: (a) => {
            const r = resultRef.current;
            const p = popupRef.current;
            if (p && !host) setPinnedTop((t) => t ?? p.getBoundingClientRect().top - live.current.drag.y);
            dragged.current = true;
            const cap = r ? Math.min(r.scrollHeight, window.innerHeight - 80) : 600;
            setResultMaxHeight(Math.max(60, Math.min(Number(a.height), cap)));
          },
        },
        type: (text) => flushSync(() => live.current.setPrompt(text)),
        submit: (text) => {
          if (typeof text === "string") flushSync(() => live.current.setPrompt(text));
          if (!live.current.prompt.trim()) throw new Error("nothing typed to send");
          if (live.current.streaming) throw new Error("the box is still answering");
          return live.current.submit();
        },
        accept: () => {
          if (!live.current.proposal) return false;
          live.current.accept();
          return true;
        },
        close: () => live.current.cancel(),
        sendToChat: () => {
          if (!live.current.result || live.current.streaming) throw new Error("no finished answer to send to the chat");
          return live.current.sendToChat();
        },
        saveAsNote: () => live.current.saveAsNote(),
        focus: () => inputRef.current?.focus(),
      }),
    [boxId],
  );

  return createPortal(
    <div
      ref={popupRef}
      className={cn("flex flex-col rounded-md border border-border bg-card", host ? "w-full max-w-[640px] font-sans text-[13px] leading-normal whitespace-normal text-foreground cursor-default" : "fixed z-50 w-[416px] max-w-[90vw] shadow-xl")}
      style={host ? { visibility: capturing ? "hidden" : undefined } : {
        left: placement.left + drag.x,
        top:
          pinnedTop != null
            ? pinnedTop + drag.y
            : placement.top != null
              ? placement.top + drag.y
              : undefined,
        bottom:
          pinnedTop != null
            ? undefined
            : placement.bottom != null
              ? placement.bottom - drag.y
              : undefined,
        maxHeight:
          pinnedTop != null
            ? `calc(100vh - ${pinnedTop + drag.y + 8}px)`
            : placement.maxHeight,
        userSelect: dragging ? "none" : undefined,
        WebkitUserSelect: dragging ? "none" : undefined,
        cursor: dragging ? "grabbing" : undefined,
        // Hide while the user is drawing a marquee; state stays
        // mounted so prompt / prior turns / result survive.
        visibility: capturing ? "hidden" : undefined,
        pointerEvents: capturing ? "none" : undefined,
      }}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={onDragPointerDown}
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
      <div className="flex items-start gap-1 p-2 shrink-0">
        <textarea data-offer="app/ask.type"
          data-perf-target="ctrl-k"
          ref={inputRef}
          rows={1}
          value={prompt}
          onChange={(e) => onPromptChange(e.target.value)}
          placeholder={
            host && streaming
              ? ""
              : proposal
              ? "Refine, or Enter to accept…"
              : result
                ? "Follow-up…"
                : request.selection
                  ? "Ask or tell it what to do with the selection…"
                  : "Ask, or tell it what to do here…"
          }
          disabled={streaming && !host}
          readOnly={streaming} // (in the text it keeps the cursor: Enter accepts what comes, Esc stops it)
          className="flex-1 min-w-0 resize-none overflow-y-auto bg-transparent p-1 text-[13px] text-foreground outline-none placeholder:text-muted-foreground/60"
        />
        {!streaming && prompt.trim() && (
          <button data-offer="app/ask.submit"
            onClick={submit}
            className="h-6 w-6 flex items-center justify-center rounded text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            title={result ? "Send refinement (Enter)" : "Submit (Enter)"}
          >
            <CornerDownLeft className="h-3 w-3" />
          </button>
        )}
        {!streaming && !prompt.trim() && proposal && (
          <button data-offer="app/ask.accept"
            onClick={accept}
            className="h-6 px-2 flex items-center gap-1 rounded bg-primary/90 text-[11px] text-primary-foreground hover:bg-primary"
            title="Accept (Enter)"
          >
            <Check className="h-3 w-3" />
            accept
          </button>
        )}
        {!streaming && result && (
          <button data-offer="app/ask.sendToChat"
            onClick={sendToChat}
            className="h-6 w-6 flex items-center justify-center rounded text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            title="Send conversation to chat panel"
          >
            <MessageSquare className="h-3 w-3" />
          </button>
        )}
        {!streaming && (
          <button data-offer="app/ask.saveAsNote"
            onClick={saveAsNote}
            className="h-6 w-6 flex items-center justify-center rounded text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            title="Save as note — keeps selection, conversation, and source anchor"
          >
            <StickyNote className="h-3 w-3" />
          </button>
        )}
        {!streaming &&
          (request.language === "pdf" ||
            request.language === "html" ||
            request.language === "image") && (
            <button data-offer="app/ask.capture"
              onClick={captureRegion}
              className="h-6 w-6 flex items-center justify-center rounded text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              title="Capture region — hides this popup, draw a marquee, then resume with the image attached"
            >
              <Camera className="h-3 w-3" />
            </button>
          )}
        <button data-offer="app/ask.close"
          onClick={cancel}
          className="h-6 w-6 flex items-center justify-center rounded text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          title={streaming ? "Stop (Esc)" : "Close (Esc)"}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {extraImages.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pb-2 border-t border-border/40 pt-2">
          {extraImages.map((img, i) => {
            const name = img.sourcePath?.split("/").pop();
            return (
              <div key={i} className="relative group flex flex-col items-start gap-0.5">
                <img
                  src={img.imageDataUrl}
                  alt={`captured ${i + 1}`}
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
      {(streaming || result || proposal || error) && (
        <div
          ref={resultRef}
          data-el="ask-answer"
          data-state={error ? "error" : streaming ? "streaming" : "done"}
          className="prose-chat min-h-0 overflow-auto border-t border-border/60 px-3 py-2 text-foreground/90"
          style={{
            maxHeight:
              resultMaxHeight != null
                ? `${resultMaxHeight}px`
                : host ? "calc(14 * 1lh + 1rem)" : "calc(20 * 1lh + 1rem)",
          }}
        >
          {error ? (
            <span className="text-destructive">{error}</span>
          ) : (
            <>
              {/* (several stand in one note: each says what it was asked) */}
              {host && lastPrompt && <div data-el="ask-question" className="mb-1 text-muted-foreground">{lastPrompt}</div>}
              {streaming && !result && (
                <div className="flex items-center gap-2 text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>Thinking…</span>
                </div>
              )}
              {result && (
                <StreamingMarkdown text={result} />
              )}
              {proposal && (
                <div className="mt-2 rounded border border-border/60" data-testid="proposed-edit">
                  <div className="border-b border-border/60 px-2 py-0.5 text-[10.5px] text-muted-foreground">
                    {proposal.kind === "insert" ? "Proposed insert" : proposal.kind === "delete" ? "Proposed delete" : "Proposed edit"}{proposal.note ? ` · ${proposal.note}` : ""} · Enter accepts, Esc rejects
                  </div>
                  {proposal.newText === "" ? (
                    (proposal.removed ?? request.selection) && (
                      <pre data-testid="proposed-removed" className="m-0 max-h-[160px] overflow-auto whitespace-pre-wrap bg-destructive/10 px-2 py-1 text-[12px] text-foreground/70 line-through">{proposal.removed ?? request.selection}</pre>
                    )
                  ) : (
                    <div data-testid="proposed-added" className="max-h-[240px] overflow-auto px-2 py-1">
                      <Markdown source={renderedProposal(proposalText(proposal), request.language)} profile={isMarkdownLang(request.language) ? "note" : "chat"} />
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
      <div className="flex items-center justify-between border-t border-border/60 px-3 py-1 text-[10.5px] text-muted-foreground shrink-0">
        <div className="flex items-center gap-1">
          <span className="opacity-50">
            {request.selection
              ? `${request.selection.length} char selection`
              : editable
                ? "cursor"
                : "no selection"}
          </span>
          {priorTurns.length > 0 && (
            <span className="ml-1 opacity-50">
              · {priorTurns.length} prior {priorTurns.length === 1 ? "turn" : "turns"}
            </span>
          )}
        </div>
        <span className="opacity-70">
          {onSend ? `Enter: answer here · ${chordText("Mod+Enter")}: send it and go on · Esc` : "On the box · Enter · Esc"}
        </span>
      </div>
      {(streaming || result || error) && (
        <div
          className="h-1.5 cursor-ns-resize flex items-center justify-center group shrink-0"
          onPointerDown={onResizePointerDown}
          title="Drag to expand"
        >
          <div className="h-px w-12 bg-border/40 group-hover:bg-primary/60 transition-colors" />
        </div>
      )}
    </div>,
    host ?? document.body,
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

function computePlacement(anchor: InlineEditAnchor) {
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
