import { leave } from "./livenote/guests";
import { setCaret, registerEditor } from "./editorState";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EditorSelection, EditorState, Transaction, type ChangeDesc } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { invoke } from "@tauri-apps/api/core";

import { EditorView, keymap } from "@codemirror/view";
import { markdown } from "@codemirror/lang-markdown";
import { Table } from "@lezer/markdown";
// `$$ … $$` / `\[ … \]` as a block, so TeX lines are never setext / list / rule markup.
import { DisplayMath } from "./mdMathBlock";
import { indentUnit } from "@codemirror/language";
import { history, historyField, historyKeymap, isolateHistory, defaultKeymap, indentWithTab } from "@codemirror/commands";
import { sendAsk } from "./livenote/asks";
import { isNote } from "./livenote/blocks";
import {
  InlineEditPrompt,
  type InlineEditRequest,
} from "./InlineEditPrompt";
import { useStore } from "./store";
import type { EditProposal } from "./complete";
import { proposalRange } from "./plugins/ask/view";
import { reportScroll } from "./scrollTarget";
import { cmKey } from "./shortcuts";
import { decodeTarget, landLines } from "./viewTarget";
// The in-place preview (math, tables, images, rules, …) lives in livePreview.ts.
import { currentFileField, fencesIn, livePreviewField, setCurrentFileEffect } from "./livePreview";
import { codeBlocks } from "./codeBlocks";
import { edits } from "./merge3";
// ExternalSet tags the programmatic `view.dispatch` we fire when the `value` prop
// changes (file switch, external reload). The update listener uses
// this annotation to skip firing onChange for those — they're echoes
// of state we just received, not user edits, and routing them through
// the autosave path was the cause of cross-file content swaps when
// switching between files quickly.
import { enterEditor, heldEditor, leaveEditor } from "./modeSpot";
import { ExternalSet, keepPlace, placeKeeper } from "./keepPlace";
import { clickThrough } from "./calmSource";
import { askPlaces, closeAsk, openAsk } from "./askPlace";
import { askBoxes } from "./plugins/ask/view";

async function savePastedImageToDisk(
  blob: Blob,
  baseFile: string | null,
  vault: string | null,
): Promise<string | null> {
  try {
    const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
    const rawExt = (blob.type.split("/")[1] || "png").toLowerCase();
    const ext =
      rawExt === "jpeg" ? "jpg" : rawExt.replace(/[^a-z0-9]/g, "") || "png";
    const ts = new Date()
      .toISOString()
      .replace(/[:.]/g, "-")
      .replace(/T/, "_")
      .slice(0, 19);
    const suffix = Math.random().toString(36).slice(2, 7);
    const name = `pasted-${ts}-${suffix}.${ext}`;
    if (baseFile) {
      const norm = baseFile.replace(/\\/g, "/");
      const fileDir = norm.slice(0, norm.lastIndexOf("/"));
      const dir = `${fileDir}/assets`;
      const abs = await invoke<string>("write_binary_file_unique", {
        dir,
        name,
        bytes,
      });
      // write_binary_file_unique returns a forward-slash absolute path.
      return abs.startsWith(fileDir + "/") ? abs.slice(fileDir.length + 1) : abs;
    }
    if (vault) {
      return await invoke<string>("write_binary_file_unique", {
        dir: `${vault}/.vault-chat/captures`,
        name,
        bytes,
      });
    }
    return null;
  } catch (err) {
    console.warn("[live-editor] pasted image save failed:", err);
    return null;
  }
}

// Handle a clipboard paste that carries image bytes: save each image
// and splice `![](src)` markdown in at the paste point. Runs async (the
// disk write), so we capture the insertion offset up front and clamp it
// against the live doc length when the writes resolve.
async function insertPastedImages(
  view: EditorView,
  at: number,
  blobs: Blob[],
  baseFile: string | null,
  vault: string | null,
): Promise<void> {
  const srcs: string[] = [];
  for (const b of blobs) {
    const src = await savePastedImageToDisk(b, baseFile, vault);
    if (src) srcs.push(src);
  }
  if (srcs.length === 0) return;
  const md = srcs.map((s) => `![](${s})`).join("\n") + "\n";
  const pos = Math.min(at, view.state.doc.length);
  view.dispatch({
    changes: { from: pos, insert: md },
    selection: { anchor: pos + md.length },
  });
  view.focus();
}

const liveTheme = EditorView.theme({
  "&": {
    fontSize: "14px",
    color: "hsl(var(--foreground))",
    height: "100%",
  },
  ".cm-editor": { height: "100%" },
  ".cm-content": {
    fontFamily: "inherit",
    padding: "2.5rem 2rem",
    maxWidth: "780px",
    margin: "0 auto",
    caretColor: "hsl(var(--foreground))",
    lineHeight: "1.7",
    minHeight: "100%",
  },
  ".cm-line": { padding: "0", cursor: "text" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "inherit",
  },
  // Headings use the same weight as `**bold**` (cm-strong: 700) so a
  // heading that contains a bolded span doesn't get a visible weight
  // jump in the middle. View mode renders ATX headings at the same
  // weight as nested strong, and edit should match.
  ".cm-h": { fontWeight: "700" },
  ".cm-h1": { fontSize: "1.7em" },
  ".cm-h2": { fontSize: "1.4em" },
  ".cm-h3": { fontSize: "1.2em" },
  ".cm-h4": { fontSize: "1.05em" },
  ".cm-h5": { fontSize: "1em" },
  ".cm-h6": { fontSize: "0.95em" },
  ".cm-strong": { fontWeight: "700" },
  ".cm-em": { fontStyle: "italic" },
  ".cm-code": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: "0.9em",
    background: "hsl(var(--muted))",
    padding: "1px 4px",
    borderRadius: "3px",
  },
  ".cm-link": { color: "hsl(var(--primary))", textDecoration: "underline" },
  ".cm-quote": {
    borderLeft: "2px solid hsl(var(--primary) / 0.6)",
    paddingLeft: "12px",
    color: "hsl(var(--muted-foreground))",
    fontStyle: "italic",
  },
  ".cm-list-mark": {
    color: "hsl(var(--muted-foreground))",
  },
  ".cm-bullet": {
    color: "hsl(var(--muted-foreground))",
    display: "inline-block",
    width: "1ch",
  },
  // Code blocks (src/codeBlocks.ts): the viewer's panel (App.css `.prose-md pre`), edited in place.
  // The box is drawn 0.6em inside the wrapper, whose padding the editor measures (a margin it would not).
  ".cm-cb-panel": { position: "relative", isolation: "isolate", padding: "calc(0.6em + 1rem + 12px) 1px", cursor: "text", minHeight: "calc(1.2em + 2rem + 44px)" },
  ".cm-cb-panel::before": {
    content: '""',
    position: "absolute",
    inset: "0.6em 0",
    zIndex: "-1",
    background: "hsl(var(--muted) / 0.6)",
    border: "1px solid hsl(var(--border) / 0.6)",
    borderRadius: "0.5rem",
  },
  // Which block he is in, and at its end how to get out of it.
  "&.cm-focused .cm-cb-panel:has(.cm-cb-on)::before": { boxShadow: "0 0 0 1px color-mix(in srgb, currentColor 28%, transparent)" },
  ".cm-line[data-out]": { position: "relative" },
  ".cm-line[data-out]::after": {
    content: "attr(data-out)",
    position: "absolute",
    top: "0",
    right: "0",
    font: "11px/18px Inter, system-ui, sans-serif",
    color: "hsl(var(--muted-foreground))",
    pointerEvents: "none",
  },
  ".cm-cb-scroll": { overflowX: "auto", contain: "inline-size", padding: "0 calc(1rem + 12px)" },
  ".cm-line.cm-cb": {
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: "11.7px",
    fontStyle: "normal",
    whiteSpace: "pre",
    width: "max-content",
    minWidth: "100%",
  },
  ".cm-cb-panel .cm-quote": { borderLeft: "0", paddingLeft: "0", color: "inherit" },
  ".cm-line.cm-cb-tail": { background: "hsl(var(--muted) / 0.6)", padding: "0 calc(1rem + 12px)", minWidth: "0", width: "auto" },
  // A Ctrl+K box in the text (src/askPlace.ts): room around it that the editor measures.
  ".cm-ask-place": { display: "flow-root", padding: "6px 0 10px", caretColor: "auto" },
  ".cm-line.cm-cb-open": { padding: "0 calc(1rem + 12px)", minWidth: "0", width: "auto", whiteSpace: "break-spaces" },
  ".cm-line.cm-cb-fence": { height: "0", lineHeight: "0", fontSize: "0" },
  ".cm-cb-name": {
    position: "absolute",
    top: "calc(0.6em + 7px)",
    right: "10px",
    font: "11px/16px Inter, system-ui, sans-serif",
    color: "hsl(var(--muted-foreground))",
    background: "none",
    border: "0",
    padding: "0 2px",
    cursor: "pointer",
    opacity: "0",
    transition: "opacity 0.12s",
  },
  ".cm-cb-panel:hover .cm-cb-name, .cm-cb-name:focus-visible": { opacity: "1" },
  ".cm-cb-name:hover": { color: "hsl(var(--foreground))" },
  ".cm-cb-name.cm-cb-naming": {
    opacity: "1",
    color: "hsl(var(--foreground))",
    cursor: "text",
    outline: "none",
    textAlign: "right",
    borderBottom: "1px solid hsl(var(--border))",
  },
  ".cm-hr-widget": {
    display: "inline-block",
    width: "100%",
    height: "1px",
    background: "hsl(var(--border))",
    verticalAlign: "middle",
  },
  ".cm-math-block": { display: "block", padding: "0.5em 0", textAlign: "center" },
  ".cm-image-widget": {
    display: "inline-block",
    verticalAlign: "middle",
    maxWidth: "100%",
  },
  ".cm-image-widget img": {
    maxWidth: "100%",
    maxHeight: "60vh",
    height: "auto",
    borderRadius: "4px",
    display: "block",
  },
  ".cm-image-fallback": {
    color: "hsl(var(--muted-foreground))",
    fontStyle: "italic",
  },
  ".cm-math-src": {
    color: "hsl(var(--tex-body))",
    fontFamily: '"Times New Roman", Cambria, Georgia, serif',
    fontStyle: "italic",
    fontWeight: "500",
    fontSize: "1.08em",
    lineHeight: "1.2", // (its line stays as tall as the words around it)
  },
  ".cm-tex-strut": { display: "inline-block", width: "0", whiteSpace: "nowrap", pointerEvents: "none" },
  ".cm-tex-cmd": { color: "hsl(var(--tex-cmd))", fontStyle: "normal" },
  ".cm-tex-delim": { color: "hsl(var(--muted-foreground))", fontStyle: "normal", opacity: "0.7" },
  ".cm-tex-brace": { color: "hsl(var(--tex-brace))", fontStyle: "normal" },
  ".cm-tex-sub": { color: "hsl(var(--tex-sub))", fontStyle: "normal" },
  ".cm-tex-num": { color: "hsl(var(--tex-num))", fontStyle: "normal" },
  ".cm-tex-esc": { color: "hsl(var(--tex-esc))", fontStyle: "normal" },
  ".cm-html-block": {
    display: "block",
    padding: "0.25em 0",
  },
  ".cm-html-comment": {
    color: "hsl(var(--muted-foreground))",
    opacity: "0.6",
    fontSize: "0.9em",
  },
  // Table styling mirrors `.prose-md table` in App.css so the rendered
  // view and the in-editor widget look identical when toggling modes.
  // Spacing lives on the wrapper as PADDING (measured by CM), not as margin on
  // the table (excluded from the block-widget height → clicks below land low).
  // See TableWidget.toDOM. (note 2c611cee)
  ".cm-table-wrap": { display: "block", padding: "0.6em 0" },
  ".cm-table": {
    borderCollapse: "collapse",
    display: "table",
    margin: "0",
    fontSize: "13px",
  },
  ".cm-table th, .cm-table td": {
    border: "1px solid hsl(var(--border))",
    padding: "6px 12px",
  },
  ".cm-table th": {
    background: "hsl(var(--muted))",
    fontWeight: "700",
    textAlign: "left",
  },
  ".cm-math-inline": { display: "inline" },
  ".cm-cursor": { borderLeftColor: "hsl(var(--foreground))" },
  ".cm-selectionBackground, ::selection": {
    background: "hsl(var(--accent)) !important",
  },
});

type InlineEditContext = InlineEditRequest & {
  from: number;
  to: number;
};
/** An open Ctrl+K box, and what has happened to the text since it opened: its edit lands where it was asked for. */
type OpenEdit = { id: number; ctx: InlineEditContext; since: ChangeDesc | null; /** Where it is drawn: in the text, under its line (src/askPlace.ts). */ host: HTMLElement };
let editSeq = 0;
/** What goes with an editor's text when he looks at the page and comes back (src/modeSpot.ts). */
const KEEP = { history: historyField };

export function LiveEditor({
  value,
  onChange,
  initialScrollRatio,
  onScrollRatio,
  file,
  extra,
}: {
  value: string;
  onChange: (next: string) => void;
  initialScrollRatio?: number;
  onScrollRatio?: (ratio: number) => void;
  // Absolute path of the file this editor is showing. Used to resolve
  // relative `![alt](./foo.png)` srcs against the right base directory
  // so image widgets can read the bytes off disk.
  file?: string | null;
  /** More extensions, fixed for the editor's life (what a note can do: src/livenote/editor.ts). */
  extra?: Extension;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  // The file the caret is in (src/editorState.ts: app/viewer's `editing`).
  const currentFileRef = useRef(file);
  currentFileRef.current = file;
  const onScrollRatioRef = useRef(onScrollRatio);
  onScrollRatioRef.current = onScrollRatio;

  // The Ctrl+K boxes open now. One that is still thinking stays while he asks for the next thing.
  const [inlineEdits, setInlineEdits] = useState<OpenEdit[]>([]);
  const openEdits = useRef(inlineEdits);
  openEdits.current = inlineEdits;
  const setInlineEdit = (ctx: InlineEditContext) => {
    const unused = askBoxes().slice(-1)[0]?.[1].read().asked === null; // (opened and nothing asked: that one moves here)
    const id = ++editSeq, host = document.createElement("div"), old = unused ? openEdits.current.slice(-1) : [];
    host.className = "cm-ask-place";
    viewRef.current?.dispatch({ effects: [...old.map((o) => closeAsk.of(o.id)), openAsk.of({ id, pos: ctx.to, host })] });
    setInlineEdits((l) => [...l.filter((o) => !old.includes(o)), { id, ctx, since: null, host }]);
  };

  // Refs so the once-built paste handler (extensions useMemo has empty
  // deps) always sees the current file/vault without rebuilding the view.
  const vaultPath = useStore((s) => s.vaultPath);
  const fileRef = useRef(file);
  fileRef.current = file;
  const vaultRef = useRef(vaultPath);
  vaultRef.current = vaultPath;

  const extensions = useMemo<Extension[]>(
    () => [
      history(),
      keymap.of([
        {
          key: cmKey("edit.inline"),
          preventDefault: true,
          run: (view) => {
            setInlineEdit(buildInlineEditContext(view, "md"));
            return true;
          },
        },
        {
          key: cmKey("edit.ask"),
          preventDefault: true,
          run: (view) => {
            setInlineEdit(buildInlineEditContext(view, "md"));
            return true;
          },
        },
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      indentUnit.of("    "),
      markdown({ extensions: [Table, DisplayMath] }),
      placeKeeper,
      clickThrough,
      askPlaces(),
      currentFileField,
      livePreviewField,
      codeBlocks(fencesIn),
      liveTheme,
      EditorView.lineWrapping,
      EditorView.updateListener.of((u) => {
        if (u.selectionSet || u.docChanged) {
          const m = u.state.selection.main;
          const l = u.state.doc.lineAt(m.head);
          setCaret(currentFileRef.current, l.number, m.head - l.from + 1, Math.abs(m.to - m.from));
        }
        if (!u.docChanged) return;
        for (const o of openEdits.current) o.since = o.since ? o.since.composeDesc(u.changes.desc) : u.changes.desc;
        // Echoes from the [value]-effect dispatch are flagged with
        // ExternalSet — skip those so they don't masquerade as user
        // edits and trigger the autosave with stale closures.
        if (u.transactions.some((t) => t.annotation(ExternalSet))) return;
        onChangeRef.current(u.state.doc.toString());
      }),
      EditorView.domEventHandlers({
        scroll: (_e, view) => {
          const cb = onScrollRatioRef.current;
          if (!cb) return;
          const el = view.scrollDOM;
          const max = el.scrollHeight - el.clientHeight;
          cb(max > 0 ? el.scrollTop / max : 0);
        },
        // Paste a clipboard image (print-screen grab or general copy)
        // straight into the doc as an embedded `![](…)`. Non-image
        // pastes fall through to CodeMirror's default text handling.
        paste: (e, view) => {
          const dt = e.clipboardData;
          if (!dt) return false;
          const blobs: File[] = [];
          for (const item of Array.from(dt.items)) {
            if (!item.type.startsWith("image/")) continue;
            const f = item.getAsFile();
            if (f) blobs.push(f);
          }
          if (blobs.length === 0) return false;
          const baseFile = fileRef.current ?? null;
          const vault = vaultRef.current ?? null;
          if (!baseFile && !vault) return false;
          e.preventDefault();
          const at = view.state.selection.main.from;
          void insertPastedImages(view, at, blobs, baseFile, vault);
          return true;
        },
      }),
      ...(extra ? [extra] : []),
    ],
    []
  );

  useEffect(() => {
    if (!hostRef.current) return;
    // Back from reading the page: the same text, cursor and undo (what changed meanwhile comes in just below, by `value`).
    const held = file ? heldEditor(file) : undefined;
    const view = new EditorView({
      state: held ? EditorState.fromJSON(held.json, { extensions }, KEEP) : EditorState.create({ doc: value, extensions }),
      parent: hostRef.current,
    });
    viewRef.current = view;
    // Typing and selecting as Carl's keys do, for app/viewer's type / select actions.
    const offHandle = registerEditor(currentFileRef.current, {
      type: (text) => view.dispatch(view.state.replaceSelection(text), { userEvent: "input.type", scrollIntoView: true }),
      ask: () => setInlineEdit(buildInlineEditContext(view, "md")),
      select: (line, col, endLine, endCol) => {
        const doc = view.state.doc;
        const at = (l: number, c: number) => {
          const ln = doc.line(Math.max(1, Math.min(doc.lines, l)));
          return Math.min(ln.to, ln.from + Math.max(0, c - 1));
        };
        const anchor = at(line, col);
        const head = endLine ? at(endLine, endCol ?? 1) : anchor;
        view.dispatch({ selection: { anchor, head }, scrollIntoView: true, userEvent: "select" });
        view.focus();
      },
    });
    // Seed the file path so the very first decoration build (which
    // runs synchronously inside EditorState.create) sees a non-null
    // baseFile. Without this, images render once with baseFile=null
    // (showing the alt-text fallback) before the file-effect below
    // fires and triggers a rebuild.
    if (file) {
      view.dispatch({ effects: setCurrentFileEffect.of(file) });
    }
    if (!(file && enterEditor(file, view)) && initialScrollRatio && initialScrollRatio > 0) {
      requestAnimationFrame(() => {
        const el = view.scrollDOM;
        const max = el.scrollHeight - el.clientHeight;
        if (max > 0) el.scrollTop = initialScrollRatio * max;
      });
    }
    if (held?.focused) view.focus();
    return () => {
      offHandle();
      view.destroy();
      viewRef.current = null;
    };
  }, [extensions]);
  useLayoutEffect(
    () => () => {
      if (viewRef.current) leave(viewRef.current); // (while it is still in the page)
      const view = viewRef.current;
      if (view && currentFileRef.current) leaveEditor(currentFileRef.current, view, KEEP); // (still on the page here)
    },
    [],
  );

  // Show / ScrollTo with a source line while the markdown is being edited: the editor goes there and selects the range.
  const pendingScrollAnchor = useStore((s) => s.pendingScrollAnchor);
  useEffect(() => {
    const req = pendingScrollAnchor;
    const view = viewRef.current;
    if (!req || !file || !view || req.path !== file) return;
    const t = decodeTarget(req.anchor);
    if (t.line === undefined) return;
    useStore.getState().clearScrollAnchor();
    const doc = view.state.doc;
    const r = landLines(t, doc.lines, file);
    if ("error" in r) {
      reportScroll(file, r.error);
      return;
    }
    const from = doc.line(r.line).from;
    const to = doc.line(r.endLine).to;
    view.dispatch({ selection: EditorSelection.range(from, to), effects: EditorView.scrollIntoView(from, { y: "center" }) });
    reportScroll(file, r.said);
  }, [pendingScrollAnchor, file]);

  // File switch within the same editor instance — push the new path
  // through the StateEffect so livePreviewField rebuilds, getting
  // image widgets re-anchored against the new base directory.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setCurrentFileEffect.of(file ?? null) });
  }, [file]);

  const shownFile = useRef(file);
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    const switched = shownFile.current !== file;
    shownFile.current = file;
    // Only what differs (an agent's edits reloaded live, each by itself): his cursor stays in his words, his line where
    // it is on the screen, and his undo takes back his own typing, not theirs.
    if (cur !== value)
      keepPlace(view, () =>
        view.dispatch({
          changes: edits(cur, value),
          annotations: [ExternalSet.of(true), ...(switched ? [] : [Transaction.addToHistory.of(false)])],
        }),
      );
  }, [value]);

  const sendInlineEdit = ({ id, ctx, since }: OpenEdit, prompt: string) => {
    const view = viewRef.current, now = (p: number) => (since ? since.mapPos(p, -1) : p);
    closeInlineEdit(id);
    if (view) sendAsk(view, prompt, { from: now(ctx.from), to: now(ctx.to) });
  };
  const closeInlineEdit = (id: number) => {
    const view = viewRef.current;
    if (view) keepPlace(view, () => (view.focus(), view.dispatch({ effects: closeAsk.of(id) })));
    setInlineEdits((l) => l.filter((o) => o.id !== id));
  };
  const acceptInlineEdit = ({ id, ctx, since }: OpenEdit, result: string, proposal?: EditProposal) => {
    const view = viewRef.current;
    if (!view) return;
    // Its places are the text's as the box opened: carried over what was typed (and what other edits did) since.
    const now = (p: number, side: -1 | 1) => (since ? since.mapPos(p, side) : p);
    const moved = <T extends { from: number; to: number }>(r: T): T => ({ ...r, from: now(r.from, r.from === r.to ? -1 : 1), to: now(r.to, -1) });
    const p = proposal?.from === undefined || proposal.to === undefined ? proposal : moved(proposal as EditProposal & { from: number; to: number });
    // The range the box resolved (lines anywhere in the file), not only the selection the box opened on.
    const at = proposalRange(view.state.doc.toString(), p, moved(ctx));
    if (at) {
      const head = view.state.selection.main.head;
      // He is still where he asked: on to the end of what came. Writing somewhere else by now: he stays there.
      const here = !since || (head >= at.from && head <= at.to);
      keepPlace(view, () =>
        view.dispatch({
          changes: { from: at.from, to: at.to, insert: result },
          ...(here ? { selection: { anchor: at.from + result.length } } : {}),
          annotations: isolateHistory.of("full"),
          effects: closeAsk.of(id),
        }),
      );
    }
    closeInlineEdit(id);
  };

  return (
    <>
      <div ref={hostRef} className="live-editor h-full" />
      {inlineEdits.map((o) => (
        <InlineEditPrompt
          key={o.id}
          request={o.ctx}
          host={o.host}
          editable
          onAccept={(result, proposal) => acceptInlineEdit(o, result, proposal)}
          onCancel={() => closeInlineEdit(o.id)}
          onSend={isNote(file) ? (prompt) => sendInlineEdit(o, prompt) : undefined}
        />
      ))}
    </>
  );
}

function buildInlineEditContext(
  view: EditorView,
  language: string,
): InlineEditContext {
  const sel = view.state.selection.main;
  const from = sel.from;
  const to = sel.to;
  const doc = view.state.doc;
  const selection = doc.sliceString(from, to);
  const before = doc.sliceString(Math.max(0, from - 6000), from);
  const after = doc.sliceString(to, Math.min(doc.length, to + 6000));

  const coords = view.coordsAtPos(to) ?? view.coordsAtPos(from);
  const anchor = coords
    ? { left: coords.left, top: coords.top, bottom: coords.bottom }
    : { left: 100, top: 100, bottom: 120 };

  // The whole file too, so the agent sees it numbered and its ProposeEdit can address any lines of it.
  return { from, to, selection, before, after, language, anchor, doc: { text: doc.toString(), from, to } };
}
