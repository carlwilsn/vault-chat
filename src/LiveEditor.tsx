import { setCaret, registerEditor } from "./editorState";
import { useEffect, useMemo, useRef } from "react";
import { Annotation, EditorSelection, EditorState } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { invoke } from "@tauri-apps/api/core";

// Tag the programmatic `view.dispatch` we fire when the `value` prop
// changes (file switch, external reload). The update listener uses
// this annotation to skip firing onChange for those — they're echoes
// of state we just received, not user edits, and routing them through
// the autosave path was the cause of cross-file content swaps when
// switching between files quickly.
const ExternalSet = Annotation.define<boolean>();
import { EditorView, keymap } from "@codemirror/view";
import { indentUnit } from "@codemirror/language";
import { history, historyKeymap, defaultKeymap, historyField } from "@codemirror/commands";
import type { InlineEditRequest } from "./InlineEditPrompt";
import { leaveKeyboard } from "./noteKeyboard";
import { openAsks } from "./openAsks";
import { focusAskBox } from "./plugins/ask/view";
import { useStore } from "./store";
import { NoteSurface, reviewMarks } from "./noteReview";
import { landSource, reportScroll, whenSettled } from "./scrollTarget";
import { cmKey } from "./shortcuts";
import { decodeTarget, landLines } from "./viewTarget";
import { lettersIn, markPlace, marksIn } from "./voiceMark";
// The in-place preview (math, tables, images, rules, …) lives in livePreview.ts.
import { placeInEditor, showInEditor, type ModePlace } from "./modePlace";
import { liveLists } from "./liveLists";
import { codeBlocks } from "./codeBlocks";
import { LineEnds } from "./lineEnds";
import { liveKeys } from "./liveKeys";
import { noteMarkdown } from "./noteMarkdown";
import { currentFileField, fencesIn, livePreview, seeCaret, setCurrentFileEffect } from "./livePreview";
import { dictationInNote, registerNoteEditor } from "./dictation/note";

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
  // The viewer's heading sizes (App.css, `.note-flow`), so a heading is the same in both modes.
  ".cm-h": { fontWeight: "600" },
  ".cm-h .cm-strong": { fontWeight: "inherit" },
  ".cm-h1": { fontSize: "19.5px", lineHeight: "26px" },
  ".cm-h2": { fontSize: "16.25px", lineHeight: "22.75px" },
  ".cm-h3": { fontSize: "14.625px", lineHeight: "22.75px" },
  ".cm-h4, .cm-h5, .cm-h6": { fontSize: "13px", lineHeight: "19.5px" },
  ".cm-strong": { fontWeight: "700" },
  ".cm-em": { fontStyle: "italic" },
  ".cm-code": {
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: "0.9em",
    background: "hsl(var(--muted))",
    padding: "1.625px 4.875px",
    borderRadius: "3.25px",
  },
  ".cm-strike": { textDecoration: "line-through" },
  ".cm-link": { color: "hsl(var(--primary))", textDecoration: "underline", textUnderlineOffset: "2px" },
  ".cm-front": { color: "hsl(var(--muted-foreground))" },
  // Code blocks (src/codeBlocks.ts): the viewer's panel (App.css `.prose-md pre`), edited in place. The box is drawn 0.6em
  // inside the wrapper, whose padding the editor measures (a margin it would not). `--in`: App.css `.lp-in`.
  ".cm-cb-panel": { position: "relative", marginRight: "0.282em", isolation: "isolate", padding: "calc(0.6em + 14px) 1px calc(0.6em + 14px) calc(var(--in, 0px) + 1px)", cursor: "text", minHeight: "calc(1.2em + 47.9px)" },
  ".cm-cb-panel::before": {
    content: '""',
    position: "absolute",
    inset: "0.6em 0 0.6em var(--in, 0px)",
    zIndex: "-1",
    background: "hsl(var(--muted) / 0.6)",
    border: "1px solid hsl(var(--border) / 0.6)",
    borderRadius: "var(--radius)",
  },
  ".cm-cb-scroll": { overflowX: "auto", contain: "inline-size", padding: "0 13px" },
  ".cm-line.cm-cb": {
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: "11.7px",
    fontStyle: "normal",
    background: "none",
    whiteSpace: "pre",
    width: "max-content",
    minWidth: "100%",
  },
  ".cm-line.cm-cb:not(.hljs)": { color: "hsl(var(--foreground))" },
  ".cm-line.cm-cb-tail": { background: "hsl(var(--muted) / 0.6)", padding: "0 13px", minWidth: "0", width: "auto" },
  ".cm-line.cm-cb-open": { padding: "0 13px", minWidth: "0", width: "auto", whiteSpace: "break-spaces" },
  ".cm-line.cm-cb-fence, .cm-line.cm-gone": { height: "0", lineHeight: "0", fontSize: "0", padding: "0", overflow: "hidden" },
  ".cm-line.cm-cb-fence": { overflow: "visible" },
  ".cm-cb-name": {
    position: "absolute",
    top: "calc(0.6rem + 5px)",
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
  ".cm-cb-name.cm-cb-naming": { opacity: "1", color: "hsl(var(--foreground))", cursor: "text", outline: "none", textAlign: "right", borderBottom: "1px solid hsl(var(--border))" },
  ".cm-hr-widget": {
    display: "inline-block",
    width: "calc(100% - 0.282em)",
    height: "1px",
    background: "hsl(var(--border))",
    verticalAlign: "middle",
  },
  ".cm-math-block": { display: "block", padding: "13px 0.282em 13px 0", textAlign: "center" },
  ".cm-math-block > .katex-display": { margin: "0", padding: "2px 0", overflowX: "auto", overflowY: "hidden" },
  ".cm-image-widget": {
    display: "inline-block",
    verticalAlign: "middle",
    maxWidth: "100%",
  },
  ".cm-image-under": { display: "block", width: "fit-content", marginTop: "4px" },
  ".cm-image-widget img": {
    maxWidth: "100%",
    maxHeight: "60vh",
    height: "auto",
    borderRadius: "4px",
    display: "block",
  },
  ".cm-image-fallback": {
    display: "inline-block",
    color: "hsl(var(--muted-foreground))",
    fontStyle: "italic",
    fontSize: "12px",
    border: "1px dashed hsl(var(--border) / 0.6)",
    borderRadius: "3.25px",
    padding: "1.625px 4.875px",
  },
  ".cm-math-src": {
    color: "hsl(var(--tex-body))",
    fontFamily: '"Times New Roman", Cambria, Georgia, serif',
    fontStyle: "italic",
    fontWeight: "500",
    fontSize: "1.08em",
  },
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
    padding: "4.875px 9.75px",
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

/** What draws the note: the editor's own, and all a Ctrl+K review's copy of it has (src/noteReview.ts). */
const LOOK: Extension = [
  indentUnit.of("    "),
  noteMarkdown(),
  currentFileField,
  reviewMarks,
  liveLists,
  liveKeys,
  livePreview,
  codeBlocks(fencesIn),
  liveTheme,
  EditorView.lineWrapping,
];

/** The place kept across a mode switch (src/modePlace.ts): what the editor leaves for the viewer, and takes from it. */
export type EditorPlace = { take: (() => ModePlace | null) | null; place: ModePlace | null; left?: Left | null };
type Left = { file?: string | null; raw: string; state: unknown; focused: boolean };
const KEPT = { history: historyField };

export function LiveEditor({
  value,
  onChange,
  initialScrollRatio,
  onScrollRatio,
  place,
  file,
}: {
  value: string;
  onChange: (next: string) => void;
  initialScrollRatio?: number;
  onScrollRatio?: (ratio: number) => void;
  place?: { current: EditorPlace };
  // Absolute path of the file this editor is showing. Used to resolve
  // relative `![alt](./foo.png)` srcs against the right base directory
  // so image widgets can read the bytes off disk.
  file?: string | null;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const dictationRef = useRef<ReturnType<typeof registerNoteEditor> | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  // The file the caret is in (src/editorState.ts: app/viewer's `editing`).
  const currentFileRef = useRef(file);
  currentFileRef.current = file;
  // The file's own line ends (src/lineEnds.ts).
  const endsRef = useRef<LineEnds>(null as unknown as LineEnds);
  endsRef.current ??= new LineEnds(value);
  const onScrollRatioRef = useRef(onScrollRatio);
  onScrollRatioRef.current = onScrollRatio;

  // Its Ctrl+K box is the file's (src/openAsks.ts); this is what it draws in here.
  const surfaceRef = useRef<NoteSurface | null>(null);
  const surfaceOn = (view: EditorView) => {
    const asked = currentFileRef.current;
    const look = () => [LOOK, currentFileField.init(() => asked ?? null)];
    return (surfaceRef.current = new NoteSurface(view, look, () => currentFileRef.current === asked, asked));
  };
  const openInline = (view: EditorView) => openAsks.visited(currentFileRef.current) ? focusAskBox() : openAsks.open(currentFileRef.current, buildInlineEditContext(view, "md"), surfaceOn(view));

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
            openInline(view);
            return true;
          },
        },
        // (Ctrl+/ is bound to nothing: here it would write an HTML comment around the line, code too)
        ...defaultKeymap.filter((k) => k.key !== "Mod-/"),
        ...historyKeymap,
      ]),
      LOOK,
      dictationInNote,
      EditorView.updateListener.of((u) => {
        if (u.selectionSet || u.docChanged) {
          const m = u.state.selection.main;
          const l = u.state.doc.lineAt(m.head);
          setCaret(currentFileRef.current, l.number, m.head - l.from + 1, Math.abs(m.to - m.from));
        }
        if (u.selectionSet || u.focusChanged) surfaceRef.current?.cursor(u.selectionSet);
        if (!u.docChanged) return;
        surfaceRef.current?.changed();
        for (const t of u.transactions) if (!t.annotation(ExternalSet)) endsRef.current.update(t.changes, t.startState.doc);
        // Echoes from the [value]-effect dispatch are flagged with
        // ExternalSet — skip those so they don't masquerade as user
        // edits and trigger the autosave with stale closures.
        if (u.transactions.some((t) => t.annotation(ExternalSet))) return;
        onChangeRef.current(endsRef.current.raw(u.state.doc));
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
    ],
    []
  );

  useEffect(() => {
    if (!hostRef.current) return;
    // Back from reading: the cursor and the undo are as he left them, if the note is.
    const left = place?.current.left;
    const back = left && left.file === file && left.raw === value ? left : null;
    const view = new EditorView({
      state: back ? EditorState.fromJSON(back.state, { extensions }, KEPT) : EditorState.create({ doc: value, extensions }),
      parent: hostRef.current,
    });
    leaveKeyboard(view);
    viewRef.current = view;
    let focused = false;
    view.contentDOM.addEventListener("focus", () => (focused = true));
    view.contentDOM.addEventListener("blur", () => queueMicrotask(() => view.dom.isConnected && (focused = false)));
    dictationRef.current = registerNoteEditor(view, () => currentFileRef.current ?? null);
    // Typing and selecting as Carl's keys do, for app/viewer's type / select actions.
    const offHandle = registerEditor(currentFileRef.current, {
      type: (text) => view.dispatch(view.state.replaceSelection(text), { userEvent: "input.type", scrollIntoView: true }),
      ask: () => openInline(view),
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
    const kept = place?.current.place;
    if (place) {
      place.current = { take: () => placeInEditor(view), place: null, left: null };
      if (back) {
        view.dispatch({ effects: seeCaret.of(null) });
        if (back.focused && (!document.activeElement || document.activeElement === document.body)) view.focus();
      }
    }
    if (kept) showInEditor(view, kept);
    else if (initialScrollRatio && initialScrollRatio > 0) {
      requestAnimationFrame(() => {
        const el = view.scrollDOM;
        const max = el.scrollHeight - el.clientHeight;
        if (max > 0) el.scrollTop = initialScrollRatio * max;
      });
    }
    return () => {
      offHandle();
      dictationRef.current?.off();
      if (place) Object.assign(place.current, { take: null, left: { file: currentFileRef.current, raw: endsRef.current.raw(view.state.doc), state: view.state.toJSON(KEPT), focused } });
      view.destroy();
      viewRef.current = null;
    };
  }, [extensions]);

  // File switch within the same editor instance — push the new path
  // through the StateEffect so livePreviewField rebuilds, getting
  // image widgets re-anchored against the new base directory.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    dictationRef.current?.gone();
    view.dispatch({ effects: setCurrentFileEffect.of(file ?? null) });
  }, [file]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (endsRef.current.raw(view.state.doc) === value) return;
    endsRef.current.set(value);
    value = value.replace(/\r\n?/g, "\n");
    const cur = view.state.doc.toString();
    if (cur !== value) {
      // Replace only the span that differs (an agent's edit reloaded live):
      // the cursor and scroll position outside it stay where they were.
      let a = 0;
      const max = Math.min(cur.length, value.length);
      while (a < max && cur.charCodeAt(a) === value.charCodeAt(a)) a++;
      let b = 0;
      while (b < max - a && cur.charCodeAt(cur.length - 1 - b) === value.charCodeAt(value.length - 1 - b)) b++;
      view.dispatch({
        changes: { from: a, to: cur.length - b, insert: value.slice(a, value.length - b) },
        annotations: ExternalSet.of(true),
      });
    }
  }, [value]);

  // Where a voice is in it: only what is near the view is drawn, so it goes there first.
  useEffect(() => (file ? marksIn(file, (t) => {
    const view = viewRef.current;
    if (!view) return "it is not on screen";
    const text = t?.line ? view.state.doc.line(Math.min(t.line, view.state.doc.lines)).text : t?.text;
    const at = text && lettersIn(view.state.doc.toString(), text);
    if (t && !at) return "those words are not in it";
    if (at && !view.visibleRanges.some((r) => r.from <= at[0] && at[1] <= r.to)) view.dispatch({ effects: EditorView.scrollIntoView(at[0], { y: "center" }) });
    return markPlace(view.contentDOM, t && { text }, lettersIn);
  }) : undefined), [file]);

  // Show / ScrollTo while the markdown is being edited: the editor goes to the heading or phrase, or to the lines, which it selects.
  // (After the text above: a file that takes another's place is in the editor by now.)
  const pendingScrollAnchor = useStore((s) => s.pendingScrollAnchor);
  useEffect(() => {
    const req = pendingScrollAnchor;
    if (!req || !file || req.path !== file) return;
    return whenSettled(() => {
      const view = viewRef.current;
      if (!view) return;
      const t = decodeTarget(req.anchor);
      useStore.getState().clearScrollAnchor();
      const doc = view.state.doc;
      if (t.line === undefined) {
        const at = landSource(doc.toString(), t, file);
        if (!("error" in at)) {
          const { from } = doc.line(at.line);
          view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: "start", yMargin: 48 }) });
        }
        reportScroll(file, "error" in at ? at.error : at.said);
        return;
      }
      const r = landLines(t, doc.lines, file);
      if ("error" in r) {
        reportScroll(file, r.error);
        return;
      }
      const from = doc.line(r.line).from;
      const to = doc.line(r.endLine).to;
      view.dispatch({ selection: EditorSelection.range(from, to), effects: EditorView.scrollIntoView(from, { y: "center" }) });
      reportScroll(file, r.said);
    }, () => !!viewRef.current);
  }, [pendingScrollAnchor, file]);

  // (After the file's text is in, above.)
  useEffect(() => {
    const view = viewRef.current;
    const off = view && openAsks.sit(file, () => surfaceOn(view));
    return () => {
      off?.();
      openAsks.leave(surfaceRef.current);
    };
  }, [file]);

  return <div ref={hostRef} className="live-editor h-full" />;
}

function buildInlineEditContext(
  view: EditorView,
  language: string,
): InlineEditRequest {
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
  return { selection, before, after, language, anchor, doc: { text: doc.toString(), from, to } };
}
