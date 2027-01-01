import { setCaret, registerEditor } from "./editorState";
import { useEffect, useLayoutEffect, useRef } from "react";
import Editor from "@monaco-editor/react";
import type * as monaco from "monaco-editor";
import { useStore } from "./store";
import { reportScroll } from "./scrollTarget";
import { monacoKeys } from "./shortcuts";
import { decodeTarget, landLines } from "./viewTarget";
import { lettersIn, markTools, marksIn, NOT_YET } from "./voiceMark";
import { extToMonacoLang } from "./monaco-setup";
import { openAsks } from "./openAsks";
import { focusAskBox } from "./plugins/ask/view";
import { CodeSurface } from "./codeReview";
import { registerFileEditor } from "./dictation/codeFile";

export function MonacoEditor({
  value,
  onChange,
  ext,
  path,
}: {
  value: string;
  onChange: (next: string) => void;
  ext: string;
  path?: string;
}) {
  const theme = useStore((s) => s.theme);
  const monacoTheme = theme === "light" ? "vault-light" : theme === "contrast" ? "hc-black" : "vault-graphite";
  const language = extToMonacoLang[ext.toLowerCase()] ?? "plaintext";

  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const openInlineRef = useRef<() => void>(() => {});
  // Its Ctrl+K box is the file's (src/openAsks.ts); this is what it draws in here.
  const surfaceRef = useRef<CodeSurface | null>(null);
  const sitRef = useRef<() => void>(() => {});
  const sitOffRef = useRef(() => {});

  // Where a voice is in it (src/voiceMark.ts): its lines or words underlined, brought into view when they are not.
  useEffect(() => {
    let marks: string[] = [];
    return path ? marksIn(path, (t) => {
      const ed = editorRef.current;
      const model = ed?.getModel();
      if (!ed || !model) return NOT_YET;
      const lines = t?.line !== undefined ? landLines(t, model.getLineCount(), path) : null;
      const words = t?.text ? lettersIn(model.getValue(), t.text) : null;
      const [a, b] = lines && !("error" in lines) ? [{ lineNumber: lines.line, column: 1 }, { lineNumber: lines.endLine, column: model.getLineMaxColumn(lines.endLine) }] : words ? words.map((x) => model.getPositionAt(x)) : [];
      const tools = markTools(), at = ed.getDomNode()?.querySelector(".view-lines");
      tools.look(document);
      const ink = at ? tools.tone(tools.behind(at, [[0, 0]])).ink : "dark";
      marks = ed.deltaDecorations(marks, a && b ? [{ range: { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column }, options: { inlineClassName: `vc-voice-${ink}` } }] : []);
      if (a && b) ed.revealLinesInCenterIfOutsideViewport(a.lineNumber, b.lineNumber, 0);
      return !t || a ? null : lines && "error" in lines ? lines.error : "those words are not in it";
    }) : undefined;
  }, [path]);

  // Scroll-to-anchor on "Open anchor" from the Notes panel. Matches
  // "L42" or "L42-L58"; scrolls to the first line and reveals it in
  // the center of the viewport.
  const pendingScrollAnchor = useStore((s) => s.pendingScrollAnchor);
  const clearScrollAnchor = useStore((s) => s.clearScrollAnchor);
  useEffect(() => {
    if (!pendingScrollAnchor) return;
    if (!path || pendingScrollAnchor.path !== path) return;
    const t = decodeTarget(pendingScrollAnchor.anchor);
    if (t.line === undefined) return;
    const id = requestAnimationFrame(() => {
      const ed = editorRef.current;
      const model = ed?.getModel();
      clearScrollAnchor();
      if (!ed || !model) return;
      // The range (Show's line…endLine, a note's L42-L58): in view, selected, and flashed for a moment.
      const r = landLines(t, model.getLineCount(), path);
      if ("error" in r) {
        reportScroll(path, r.error);
        return;
      }
      ed.revealLinesInCenter(r.line, r.endLine);
      ed.setSelection({ startLineNumber: r.line, startColumn: 1, endLineNumber: r.endLine, endColumn: model.getLineMaxColumn(r.endLine) });
      const flash = ed.deltaDecorations([], [{ range: { startLineNumber: r.line, startColumn: 1, endLineNumber: r.endLine, endColumn: 1 }, options: { isWholeLine: true, className: "vc-line-flash" } }]);
      setTimeout(() => ed.deltaDecorations(flash, []), 1600);
      reportScroll(path, r.said);
    });
    return () => cancelAnimationFrame(id);
  }, [pendingScrollAnchor, path, clearScrollAnchor]);

  // A new value from outside (an agent's edit reloaded live): edit only the
  // span that differs, before the wrapper would replace the whole model, so
  // the cursor and scroll position stay where they were.
  const dictationRef = useRef<ReturnType<typeof registerFileEditor> | null>(null);
  // (Before the editor itself goes, whose text the last words are put in.)
  useLayoutEffect(() => () => dictationRef.current?.off(), []);
  const valuePathRef = useRef(path);
  const caretPathRef = useRef(path);
  caretPathRef.current = path;
  useEffect(() => () => void (editorRef.current = null), []);
  useLayoutEffect(() => {
    const samePath = valuePathRef.current === path;
    valuePathRef.current = path;
    // The text of the file before is still in it.
    if (!samePath) dictationRef.current?.gone();
    const ed = editorRef.current;
    const model = ed?.getModel();
    if (!samePath || !ed || !model) return;
    const cur = model.getValue();
    if (cur === value) return;
    let a = 0;
    const max = Math.min(cur.length, value.length);
    while (a < max && cur.charCodeAt(a) === value.charCodeAt(a)) a++;
    let b = 0;
    while (b < max - a && cur.charCodeAt(cur.length - 1 - b) === value.charCodeAt(value.length - 1 - b)) b++;
    const from = model.getPositionAt(a);
    const to = model.getPositionAt(cur.length - b);
    const top = ed.getScrollTop();
    ed.executeEdits("external", [
      { range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column }, text: value.slice(a, value.length - b) },
    ]);
    ed.setScrollTop(top);
  }, [value, path]);

  const onMount = (
    editor: monaco.editor.IStandaloneCodeEditor,
    monacoNs: typeof monaco,
  ) => {
    editorRef.current = editor;
    dictationRef.current = registerFileEditor(editor, () => caretPathRef.current ?? null);
    // Typing and selecting as Carl's keys do, for app/viewer's type / select actions.
    const offHandle = registerEditor(caretPathRef.current, {
      type: (text) => editor.trigger("keyboard", "type", { text }),
      ask: () => openInlineRef.current(),
      select: (line, col, endLine, endCol) => {
        editor.setSelection({ startLineNumber: line, startColumn: col, endLineNumber: endLine ?? line, endColumn: endLine ? (endCol ?? 1) : col });
        editor.revealLineInCenter(line);
        editor.focus();
      },
    });
    editor.onDidDispose(offHandle);
    // Where Carl's caret is (src/editorState.ts: app/viewer's `editing`).
    editor.onDidChangeCursorSelection((e) => {
      const s = e.selection;
      const model = editor.getModel();
      setCaret(caretPathRef.current, s.positionLineNumber, s.positionColumn, model ? model.getValueLengthInRange(s) : 0);
    });
    const surfaceOn = () => {
      const asked = caretPathRef.current;
      return (surfaceRef.current = new CodeSurface(monacoNs, editor, () => editorRef.current === editor && caretPathRef.current === asked, asked));
    };
    sitRef.current = () => {
      sitOffRef.current();
      sitOffRef.current = openAsks.sit(caretPathRef.current, surfaceOn);
    };
    sitRef.current();
    const openInline = () => {
      const model = editor.getModel();
      if (!model || (openAsks.visited(caretPathRef.current) && focusAskBox())) return;
      const selection = editor.getSelection();
      const range: monaco.IRange = selection ?? {
        startLineNumber: 1,
        startColumn: 1,
        endLineNumber: 1,
        endColumn: 1,
      };
      const surface = surfaceOn();
      const full = surface.text()!;
      const { from: startOffset, to: endOffset } = surface.selection();
      const before = full.slice(Math.max(0, startOffset - 6000), startOffset);
      const after = full.slice(endOffset, Math.min(full.length, endOffset + 6000));

      const container = editor.getContainerDomNode();
      const rect = container.getBoundingClientRect();
      const pos = editor.getScrolledVisiblePosition({
        lineNumber: range.endLineNumber,
        column: range.endColumn,
      });
      const anchor = pos
        ? {
            left: rect.left + pos.left,
            top: rect.top + pos.top,
            bottom: rect.top + pos.top + pos.height,
          }
        : { left: rect.left + 40, top: rect.top + 40, bottom: rect.top + 60 };

      openAsks.open(caretPathRef.current, { selection: full.slice(startOffset, endOffset), before, after, language: ext, doc: { text: full, from: startOffset, to: endOffset }, anchor }, surface);
    };

    openInlineRef.current = openInline;
    // (An action, not addCommand: its key is this editor's alone. A command's is every editor's on the page, and the last
    // one drawn answered for the one he was in.)
    const key = editor.addAction({ id: "vc.ask", label: "Ask", keybindings: [monacoKeys("edit.inline", monacoNs)], run: openInline });
    editor.onDidDispose(() => key.dispose());

    // Push the Monaco selection into the store so Ctrl+N can pick it
    // up as the note's source_selection. window.getSelection() doesn't
    // see Monaco's internal selection, so we mirror it here.
    const pushSelection = () => {
      const model = editor.getModel();
      const sel = editor.getSelection();
      const path = caretPathRef.current;
      if (!model || !sel || !path) {
        useStore.getState().setEditorSelection(null);
        return;
      }
      const text = model.getValueInRange(sel);
      if (!text || !text.trim()) {
        useStore.getState().setEditorSelection(null);
        return;
      }
      useStore.getState().setEditorSelection({
        path,
        text,
        lineStart: sel.startLineNumber,
        lineEnd: sel.endLineNumber,
      });
    };
    editor.onDidChangeCursorSelection(pushSelection);
    editor.onDidBlurEditorText(() => {
      // Keep the last selection so Ctrl+N right after a click-away
      // still picks it up. Cleared on next selection change.
    });
  };

  // (After the file's text is in: the editor's own effects run first.)
  useEffect(() => {
    if (editorRef.current) sitRef.current();
    return () => {
      sitOffRef.current();
      openAsks.leave(surfaceRef.current);
    };
  }, [path]);

  return (
    <>
      <Editor
        height="100%"
        value={value}
        language={language}
        theme={monacoTheme}
        onChange={(v) => onChange(v ?? "")}
        onMount={onMount}
        options={{
          fontSize: 13,
          fontFamily:
            '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
          minimap: { enabled: false },
          scrollbar: {
            verticalScrollbarSize: 5,
            horizontalScrollbarSize: 5,
            useShadows: false,
          },
          scrollBeyondLastLine: false,
          wordWrap: language === "markdown" ? "on" : "off",
          wrappingIndent: "same",
          smoothScrolling: true,
          cursorSmoothCaretAnimation: "on",
          renderLineHighlight: "line",
          padding: { top: 16, bottom: 16 },
          // A narrow gutter: the numbers with one digit's space before them, then only the fold arrows' 16px.
          glyphMargin: false,
          lineNumbersMinChars: Math.max(3, String(value.split("\n").length).length + 1),
          lineDecorationsWidth: 0,
          bracketPairColorization: { enabled: true },
          guides: { indentation: true, bracketPairs: true },
          stickyScroll: { enabled: true },
          tabSize: language === "python" ? 4 : 2,
          automaticLayout: true,
        }}
      />
    </>
  );
}
