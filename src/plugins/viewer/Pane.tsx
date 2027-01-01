// The viewer's pane (part `pane` of app/viewer, src/plugins/viewer): the header (the file's path, on a real conflict
// "Changed … " with Reload / Keep mine, the view / edit toggle, Close pane), the file drawn by the viewer the registry names
// (./builtins.tsx ViewerBody; edit mode is the source editor, EDITOR_CHAIN: the live markdown editor, Monaco otherwise),
// saving as Carl types, live reload, Ctrl+K / the marquee in a viewer, ScrollTo on a rendered note. Moved here from
// src/MarkdownView.tsx unchanged; src/MarkdownView.tsx mounts it through the plugin host (its props: the pane's id), and
// draws this same component in the app's tree while the records are unknown or the plugin is off. A pane holding a web
// page is ./WebPane.tsx. Each pane registers
// its Reload / Keep mine with ./panes.ts for the offers.
import { focusAskBox, registerAskOpener } from "../ask/view";
import { noteSaved } from "../../editorState";
import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ComponentPropsWithoutRef, MouseEvent as ReactMouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { chatFileOf, isBoxPath, readTextAt, writeTextAt } from "../../boxFiles";
import { editorWrites } from "../../saveBeforeSend";
import { Eye, Pencil, X } from "lucide-react";
import { useStore } from "../../store";
import { EDITOR_CHAIN, ViewerBody, type ViewerProps } from "./builtins";
import { editable, subscribeViewers, viewerById, viewerChain, viewersVersion } from "../../viewerRegistry";
import { VAULT_PANE_MIME } from "../../dnd";
import type { InlineEditRequest } from "../../InlineEditPrompt";
import { openAsks } from "../../openAsks";
import { fileKind } from "../../fileKind";
import { placeInView, showInView } from "../../modePlace";
import type { EditorPlace } from "../../LiveEditor";
import { mdLineQuery } from "../../viewTarget";
import { lettersIn, markPlace, marksIn, NOT_YET } from "../../voiceMark";
import { landMarkdown, reportScroll, whenSettled } from "../../scrollTarget";
import { findVaultFileByTail, tryOpenLink } from "../../linkNav";
import { noteEditedFile } from "../../commit-controller";
import { CHANGE_LABEL, applyDiskContent, changedRev, noteOwnWrite, pendingBoxText, registerDirty, setDiskChanged, settleOpenFile, useChangedFiles, useLiveFiles } from "../../liveReload";

import { flipNthTaskCheckbox, localPathFromUrl } from "../../mdPipeline";
import { hit, shortcutHint } from "../../shortcuts";
import { NotePre, useNoteSource } from "../../NoteWidget";
import { registerPane, emitPaneEvent } from "./panes";
import { TileHeadActions, useFileTile } from "../../TileTitle";
import { isWebAddress, navigateWebPane } from "../../webPane";
import { ownTile, tileOfPane } from "../../tiles";
import { useApps } from "../../apps/AppFrame";
import { WebPane } from "./WebPane";
import { NotePageEmbed } from "../../InlineHtmlFrame";
import { isHtmlSrc } from "../../inlineHtml";
import { isPlayable } from "../../fileKind";
import { NoteVideo } from "../../NoteVideo";
import { appName } from "../../apps/model";
import { AppRow } from "../../apps/AppRow";
import { isWindowTile } from "../../windows/address";
import { WindowTile } from "../../windows/WindowTile";
import { appsNow } from "../../apps/client";

function resolveRelative(baseFile: string, rel: string): string {
  const sep = baseFile.includes("\\") ? "\\" : "/";
  const baseParts = baseFile.slice(0, baseFile.lastIndexOf(sep)).split(sep);
  const relParts = rel.replace(/^\.\/+/, "").split(/[\/\\]/);
  for (const p of relParts) {
    if (p === "..") baseParts.pop();
    else if (p && p !== ".") baseParts.push(p);
  }
  return baseParts.join(sep);
}

// Render anchors safely: for internal links (vault://, relative paths)
// we strip the real href attribute so the webview cannot navigate under
// any circumstance — the global click handler in App reads the original
// href from `data-href`. External links keep their href so the default
// browser tooltip shows the URL on hover.
function SafeAnchor(props: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const { href, children, node: _node, onClick: _oc, ...rest } = props;
  if (!href) return <a {...rest}>{children}</a>;
  if (href.startsWith("#")) {
    // In-page anchor. The viewer has its own scroll container, so
    // the browser's default hash-nav doesn't work — scroll the target
    // element into view manually.
    const onHash = (e: ReactMouseEvent<HTMLAnchorElement>) => {
      e.preventDefault();
      const id = decodeURIComponent(href.slice(1));
      if (!id) return;
      const el = document.getElementById(id);
      el?.scrollIntoView({ behavior: "smooth", block: "start" });
    };
    return <a data-offer="app/viewer.scrollTo" href={href} {...rest} onClick={onHash}>{children}</a>;
  }
  const onClick = (e: ReactMouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    e.stopPropagation();
    console.log("[SafeAnchor] click href=", href);
    tryOpenLink(href, e.currentTarget, e).catch((err) => console.error("[link] failed:", err));
  };
  const isExternal = /^(https?:|mailto:)/i.test(href);
  if (isExternal) {
    return <a data-offer="app/viewer.open" href={href} {...rest} onClick={onClick}>{children}</a>;
  }
  return (
    <a data-offer="box:workspace.openInPane"
      role="link"
      data-href={href}
      className="cursor-pointer text-primary underline underline-offset-2 hover:opacity-80"
      title={href}
      {...rest}
      onClick={onClick}
    >
      {children}
    </a>
  );
}

// Renders an <img> whose src has been resolved relative to the current
// vault file and read off disk into a blob URL. The webview can't load
// local file:// URLs directly, so we always go through read_binary_file.
// Wrapped in memo so a parent re-render (mode toggle, scroll ratio
// update, sibling state change) doesn't re-fire the disk-read effect
// for every image in the document. The file arriving or changing later
// (a box sync merge, the agent's write: liveReload's useChangedFiles) reads
// it again, so an image the note synced ahead of shows once it lands.
const VaultImage = memo(function VaultImage({ src, alt, ...rest }: ComponentPropsWithoutRef<"img">) {
  const currentFile = useStore((s) => s.currentFile);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const local = !!src && !!currentFile && !/^(https?:|data:|blob:)/i.test(src);
  // `assets/my%20plot.png` (markdown percent-encodes a path with spaces)
  // is the file "assets/my plot.png".
  const cleaned = local ? localPathFromUrl(src!) : "";
  const resolved = !local ? "" : /^([a-zA-Z]:[\/\\]|[\/\\])/.test(cleaned) ? cleaned : resolveRelative(currentFile!, cleaned);
  const rev = useChangedFiles((s) => (resolved ? changedRev(s, resolved) : 0));
  // The blob on screen: a re-read keeps it until the new one is set (no flash), and it goes with the image.
  const shown = useRef<string | null>(null);
  const show = useCallback((next: string) => {
    const prev = shown.current;
    shown.current = next;
    setUrl(next);
    setFailed(null);
    if (prev) URL.revokeObjectURL(prev);
  }, []);
  useEffect(() => () => void (shown.current && URL.revokeObjectURL(shown.current)), []);

  useEffect(() => {
    if (!src || !currentFile) return;
    // External / data / blob URLs — leave alone.
    if (!local) {
      setFailed(null);
      setUrl(src);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const bytes = await invoke<number[]>("read_binary_file", { path: resolved });
        if (cancelled) return;
        const dot = resolved.lastIndexOf(".");
        const ext = dot > 0 ? resolved.slice(dot + 1).toLowerCase() : "";
        const mime =
          ext === "svg"
            ? "image/svg+xml"
            : ext === "jpg" || ext === "jpeg"
              ? "image/jpeg"
              : ext === "png"
                ? "image/png"
                : ext === "gif"
                  ? "image/gif"
                  : ext === "webp"
                    ? "image/webp"
                    : ext === "bmp"
                      ? "image/bmp"
                      : ext === "ico"
                        ? "image/x-icon"
                        : `image/${ext || "png"}`;
        const blob = new Blob([new Uint8Array(bytes)], { type: mime });
        show(URL.createObjectURL(blob));
      } catch (err) {
        // Not where the link points: a vault file of that name (an Obsidian
        // `![[shot.png]]` lives in an attachments folder).
        const byName = findVaultFileByTail(cleaned);
        if (byName && byName !== resolved) {
          try {
            const bytes = await invoke<number[]>("read_binary_file", { path: byName });
            if (cancelled) return;
            const ext = byName.slice(byName.lastIndexOf(".") + 1).toLowerCase();
            const blob = new Blob([new Uint8Array(bytes)], { type: ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : `image/${ext || "png"}` });
            show(URL.createObjectURL(blob));
            return;
          } catch {
            // fall through to the not-found mark
          }
        }
        if (!cancelled) setFailed(resolved);
        console.warn("vault-chat: failed to load image:", resolved, err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src, currentFile, local, cleaned, resolved, rev, show]);

  if (failed) {
    // Say it plainly: a missing image, not bracketed text that reads like a
    // footnote (the chat shows the same mark).
    return (
      <span className="text-muted-foreground italic text-[12px] border border-dashed border-border/60 rounded px-1.5 py-0.5 inline-block" data-el="image-missing">
        image not found: {src}
        {alt ? ` (${alt})` : ""}
      </span>
    );
  }
  if (!url) return <span className="text-muted-foreground italic">[{alt || src}]</span>;
  return <img src={url} alt={alt} data-src={src} {...rest} />;
});

/** A note's image syntax: a vault page (`![label](page.html)`) runs live, as in a chat (NotePageEmbed), a video or a
 *  sound plays (NoteVideo); anything else is an image. */
const NoteImage = memo(function NoteImage(props: ComponentPropsWithoutRef<"img">) {
  const currentFile = useStore((s) => s.currentFile);
  const { src, alt, title } = props;
  const web = /^(https?|data|blob):/i.test(src ?? "");
  const at = (rel: string) => {
    const cleaned = localPathFromUrl(rel);
    return /^([a-zA-Z]:[\/\\]|[\/\\])/.test(cleaned) ? cleaned : resolveRelative(currentFile!, cleaned);
  };
  if (typeof src === "string" && currentFile && isHtmlSrc(src) && !web) return <NotePageEmbed path={at(src)} alt={alt} sizeHint={title} />;
  if (currentFile && isPlayable(src)) return <NoteVideo key={`${currentFile}\n${src}`} path={web ? null : at(src)} src={src} alt={alt} />;
  return <VaultImage {...props} />;
});

// Publishes the visible-text window for follow-along voice mode.
// Slices a ~4000-char chunk centered on the scroll offset so the
// agent receives what the user can actually see, not the whole file.
const VIEWPORT_WINDOW = 4000;
function publishTextViewport(
  path: string | null,
  content: string,
  ratio: number,
): void {
  if (!path) return;
  const offset = Math.floor(ratio * content.length);
  const half = VIEWPORT_WINDOW / 2;
  const start = Math.max(0, offset - half);
  const end = Math.min(content.length, offset + half);
  let visible = content.slice(start, end);
  if (start > 0) visible = "[...earlier content omitted...]\n" + visible;
  if (end < content.length) visible = visible + "\n[...later content omitted...]";
  useStore.getState().setViewport({
    path,
    scrollRatio: ratio,
    visibleText: visible,
  });
}

type Props = { paneId?: string };
/** Ctrl+K where no editor took it, nor a box that is open (he is writing in it). */
const asksHere = (e: KeyboardEvent): boolean => hit(e, "edit.inline") && !e.defaultPrevented && !(e.target as Element | null)?.closest?.(".vc-ask");

const NO_CHAIN: readonly never[] = [];

/** A pane: a web page (its address in the pane's place, src/webPane.ts) or a vault file.
 *  Its id comes from the place, a moment after the store (its own React root: ./mountPane.tsx). On a split or unsplit
 *  it can be drawn in between, its id no longer the store's (none with panes there, or a pane that is gone): it keeps
 *  what it shows until its new id is here, or a web page would be thrown away for the other file and load again. */
export function Pane({ paneId }: Props) {
  const now = useStore((s) => (paneId ? s.panes.find((p) => p.id === paneId)?.file : s.panes.length ? undefined : s.currentFile));
  const current = useStore((s) => s.currentFile);
  const last = useRef<string | null>(null);
  if (now !== undefined) last.current = now;
  const file = now !== undefined ? now : (last.current ?? current);
  // An address app's page (an old layout's tile, Show): its address takes the tile. In the editor it is its text.
  const apps = useApps(), name = appName(file), app = name ? apps.find((a) => a.name === name && a.url) : undefined;
  const editing = useStore((s) => (paneId ? s.panes.find((p) => p.id === paneId)?.mode : s.mode) === "edit");
  const address = !editing && app?.url ? app.url : null;
  useEffect(() => { if (address && app) (navigateWebPane(paneId, address), queueMicrotask(() => { const t = tileOfPane(paneId ?? null); if (t) ownTile(t.id, app); })); }, [address, paneId]);
  if (isWindowTile(file)) return <WindowTile key={paneId ?? "main"} paneId={paneId} file={file} />;
  return isWebAddress(file) ? <WebPane paneId={paneId} url={file} /> : <FilePane paneId={paneId} />;
}

function FilePane({ paneId }: Props) {
  const currentFile = useStore((s) => s.currentFile);
  const currentContent = useStore((s) => s.currentContent);
  const panes = useStore((s) => s.panes);
  const activePaneId = useStore((s) => s.activePaneId);
  const globalMode = useStore((s) => s.mode);
  const toggleGlobalMode = useStore((s) => s.toggleMode);
  const togglePaneMode = useStore((s) => s.togglePaneMode);
  const reloadCurrent = useStore((s) => s.reloadCurrent);
  const setActivePane = useStore((s) => s.setActivePane);
  const closePane = useStore((s) => s.closePane);
  const updatePaneContent = useStore((s) => s.updatePaneContent);

  const pane = paneId ? panes.find((p) => p.id === paneId) : null;
  const file = pane ? pane.file : currentFile;
  const content = pane ? pane.content : currentContent;
  // A live inline popover can pin this absolute-path file while the tree
  // navigates to another vault. Its autosave/read barrier still owns the file's root.
  const fileWorkspace = useRef({ file, vault: useStore.getState().vaultPath });
  if (fileWorkspace.current.file !== file) fileWorkspace.current = { file, vault: useStore.getState().vaultPath };
  // Each pane carries its own view/edit mode so split panes can show
  // one rendered + one editor at the same time.
  const mode = pane ? pane.mode : globalMode;
  const toggleMode = paneId ? () => togglePaneMode(paneId) : toggleGlobalMode;
  const isActive = paneId ? paneId === activePaneId : true;
  const inSplit = panes.length > 0;
  // the file tile showing this pane (its grip, zoom and close are the tile's hover pill,
  // src/TileTitle.tsx TilePill; this header keeps today's look: breadcrumb, view toggle).
  const tile = useFileTile(paneId);

  // The viewer the registry names for this file (src/viewerRegistry.ts), live: a plugin's viewer on or off redraws the
  // pane. Ctrl+E switches an editable type to the source editor; code's viewer is the editor itself.
  useSyncExternalStore(subscribeViewers, viewersVersion, viewersVersion);
  const keys = file ? fileKind(file) : null;
  // Another vault's file, opened from a chat's link, is read-only: its source is drawn, never the editor.
  const chatFile = chatFileOf(file);
  const readOnly = !!chatFile && (keys?.kind === "code" || keys?.kind === "tex") ? viewerById("app:code:highlight") : null;
  const chain = useMemo(() => (readOnly ? [readOnly] : keys ? viewerChain(keys.kind, keys.ext) : NO_CHAIN), [readOnly, keys?.kind, keys?.ext, viewersVersion()]);
  const top = chain[0];
  const canEdit = !!keys && !chatFile && editable(keys.kind);
  const editing = !!keys && ((canEdit && mode === "edit") || !!top?.alwaysEdits);

  const lastSaved = useRef<string>(content);
  // The most recent value the *user* produced via onChange. Lets us tell
  // a user edit apart from an external buffer swap (agent reload after a
  // run, voice-tool write, sync). See the [content] effect below.
  const lastUserValue = useRef<string>(content);
  const scrollRatioRef = useRef(0);
  const viewScrollRef = useRef<HTMLDivElement | null>(null);
  // The line on screen when the mode switches (src/modePlace.ts), taken before the old mode's text goes, whoever switches it.
  const modePlace = useRef<EditorPlace>({ take: null, place: null });
  const latest = useRef(content);
  latest.current = content;
  useEffect(() => {
    const modeOf = (s: ReturnType<typeof useStore.getState>) => (paneId ? s.panes.find((p) => p.id === paneId)?.mode : s.mode);
    return useStore.subscribe((s, prev) => {
      if (modeOf(s) === modeOf(prev)) return;
      modePlace.current.place = modePlace.current.take ? modePlace.current.take() : placeInView(viewScrollRef.current, latest.current);
    });
  }, [paneId]);
  /** Ctrl+K over what has no editor: its box is the file's too (src/openAsks.ts), and stays when the tile goes. */
  const setInlineAsk = (request: InlineEditRequest) => void (file && !(openAsks.visited(file) && focusAskBox()) && openAsks.open(file, request));

  useEffect(() => {
    lastSaved.current = content;
    lastUserValue.current = content;
    scrollRatioRef.current = 0;
    // Publish viewport for the freshly-opened file so voice mode's
    // follow-along contextual update fires even before the user has
    // scrolled. Without this, switching files mid-session leaves the
    // agent thinking you're still on the previous file.
    publishTextViewport(file, content, 0);
  }, [file]);

  // Live refresh (liveReload.ts): typing not yet on disk is never replaced by a change underneath; the change merges
  // into it (adopt), and only a conflict makes the header offer Reload / Keep mine.
  const editorHooks = useRef({ adopt: (_merged: string, _disk: string) => {} });
  useEffect(
    () =>
      file
        ? registerDirty(file, () => lastUserValue.current !== lastSaved.current, {
            base: () => lastSaved.current,
            buffer: () => lastUserValue.current,
            adopt: (merged, disk) => editorHooks.current.adopt(merged, disk),
          })
        : undefined,
    [file],
  );
  const normFile = file ? file.replace(/\\/g, "/").replace(/\/+$/, "") : "";
  const diskChanged = useLiveFiles((s) => (normFile ? s.diskChanged[normFile] : undefined));
  const rev = useLiveFiles((s) => (normFile ? s.revs[normFile] ?? 0 : 0));

  // When the buffer is replaced by something other than the user typing
  // — the agent reloading the open file after a run, a voice-tool write,
  // an external-sync reload — the new content IS the on-disk truth, so
  // advance `lastSaved` to match. Without this, the autosave's
  // external-mutation guard later sees disk != stale lastSaved, mistakes
  // the agent's own (already-loaded) change for an unsynced external
  // edit, and "reloads" — clobbering the user's in-progress edit and
  // scrolling to the top. User edits route through onChange, which keeps
  // lastUserValue === content, so this no-ops for them.
  useEffect(() => {
    if (content !== lastUserValue.current) {
      lastSaved.current = content;
      lastUserValue.current = content;
      if (file) editorWrites.discard(file);
    }
  }, [content]);

  useLayoutEffect(() => {
    const el = viewScrollRef.current;
    if (!el) return;
    const place = modePlace.current.place;
    if (place) {
      modePlace.current.place = null;
      showInView(el, content, place);
      return;
    }
    const ratio = scrollRatioRef.current;
    if (ratio <= 0) return;
    const max = el.scrollHeight - el.clientHeight;
    if (max > 0) el.scrollTop = ratio * max;
  }, [mode, file]);

  const onViewScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const max = el.scrollHeight - el.clientHeight;
    const ratio = max > 0 ? el.scrollTop / max : 0;
    scrollRatioRef.current = ratio;
    publishTextViewport(file, content, ratio);
  };

  const onChange = (value: string) => {
    // Editors fire onChange both for user edits and for programmatic
    // value-prop changes (LiveEditor's [value] effect, Monaco's
    // wrapper setValue). The LiveEditor case is filtered upstream via
    // an ExternalSet annotation; this guard catches the Monaco case
    // and any other echo. Without it, switching files quickly could
    // cause the new file's content to be saved against the previous
    // file's path — which is how daily.md once ended up with
    // boosting-loop.md's content.
    if (value === content || chatFile) return;
    lastUserValue.current = value;
    // What's in view changed with the typing (a paste, an edit): voice's
    // follow-along sees it now, not at the next scroll.
    publishTextViewport(file, value, scrollRatioRef.current);
    if (paneId) {
      updatePaneContent(paneId, value);
    } else {
      reloadCurrent(file ?? "", value);
    }
    queueSave(value);
  };

  const queueSave = (value: string, rebase = false) => {
    if (!file) return;
    const vault = fileWorkspace.current.vault;
    if (!vault) return;
    editorWrites.queue({ vault, path: file, text: value }, lastSaved.current, () => {
      const live = useStore.getState();
      const livePath = paneId ? live.panes.find(p => p.id === paneId)?.file : live.currentFile;
      if (livePath === file) lastSaved.current = value;
      noteSaved(file);
      if (!isBoxPath(file)) noteEditedFile(file);
    }, () => {
      // The disk changed from outside under this save: merge with it, or (a real conflict) the header's notice.
      void readTextAt(file).then((disk) => settleOpenFile(file, disk, "outside"), () => setDiskChanged(file, "outside"));
    }, rebase);
  };

  // A change underneath merged with this buffer's typing (liveReload.settleOpenFile): show the merge, save it.
  editorHooks.current.adopt = (merged: string, disk: string) => {
    lastSaved.current = disk;
    lastUserValue.current = merged;
    if (merged !== contentRef.current) {
      if (paneId) updatePaneContent(paneId, merged);
      else reloadCurrent(file ?? "", merged);
      publishTextViewport(file, merged, scrollRatioRef.current);
    }
    if (merged !== disk) queueSave(merged, true);
    else if (file) void editorWrites.discard(file); // the disk already has it all: no save left to make
  };

  const reloadFromDisk = async () => {
    if (!file) return;
    try {
      await editorWrites.discard(file);
      // Box mode: the box's copy when it is ahead of this disk (a live edit not merged yet).
      const onDisk = pendingBoxText(file) ?? (await readTextAt(file));
      lastSaved.current = onDisk;
      lastUserValue.current = onDisk;
      editorWrites.discard(file);
      applyDiskContent(file, onDisk);
      emitPaneEvent("reloaded", { file, paneId: paneId ?? null });
    } catch (e) {
      console.error("reload failed", e);
    }
  };
  const keepMine = async () => {
    if (!file) return;
    try {
      await editorWrites.discard(file);
      noteOwnWrite(file, content);
      await writeTextAt(file, content);
      const vault = fileWorkspace.current.vault;
      if (vault) editorWrites.queue({ vault, path: file, text: content }, content, () => {}, () => setDiskChanged(file, "outside"));
      lastSaved.current = content;
      lastUserValue.current = content;
      setDiskChanged(file, false);
      if (!isBoxPath(file)) noteEditedFile(file);
      emitPaneEvent("keptMine", { file, paneId: paneId ?? null });
    } catch (e) {
      console.error("save failed", e);
    }
  };

  // The header's Reload / Keep mine, for app/viewer's offers (./panes.ts): the newest of each.
  const headerActs = useRef({ reloadFromDisk, keepMine });
  headerActs.current = { reloadFromDisk, keepMine };
  useEffect(
    () => (file ? registerPane(file, { paneId: paneId ?? null, reloadFromDisk: () => headerActs.current.reloadFromDisk(), keepMine: () => headerActs.current.keepMine() }) : undefined),
    [file, paneId],
  );

  const onPaneClick = () => {
    if (paneId && !isActive) setActivePane(paneId);
  };

  const onHeaderDragStart = (e: React.DragEvent<HTMLDivElement>) => {
    if (!paneId) return;
    e.dataTransfer.setData(VAULT_PANE_MIME, paneId);
    e.dataTransfer.effectAllowed = "move";
  };

  // GFM task checkboxes render as <input data-offer-exempt="a markdown checkbox's rendering (a GFM task box): ticking writes the file, which the agent edits as a file" type="checkbox" disabled> via
  // remark-gfm. We override the input component to make them interactive:
  // on toggle, locate the clicked checkbox's index among all rendered
  // checkboxes, flip the Nth task-list token in the source, and save.
  //
  // Read content + onChange via refs so the renderer function itself
  // stays referentially stable. ReactMarkdown's `components` prop is
  // memoized below — handing it a fresh function each render would
  // tear down and rebuild the entire rendered subtree.
  const contentRef = useRef(content);
  contentRef.current = content;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const renderInput = useCallback(
    (props: ComponentPropsWithoutRef<"input"> & { node?: unknown }) => {
      const { node: _node, type, disabled: _disabled, checked, onChange: _oc, ...rest } = props;
      if (type !== "checkbox") {
        return <input data-offer-exempt="a markdown checkbox's rendering (a GFM task box): ticking writes the file, which the agent edits as a file" type={type} disabled={_disabled} {...rest} />;
      }
      const onFlip = (e: ReactMouseEvent<HTMLInputElement>) => {
        const scope = viewScrollRef.current;
        if (!scope) return;
        const all = Array.from(
          scope.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
        );
        const idx = all.indexOf(e.currentTarget);
        if (idx < 0) return;
        const next = flipNthTaskCheckbox(contentRef.current, idx);
        if (next == null) return;
        // Flip the visual immediately so the click feels instant; the
        // expensive markdown re-render that follows runs as a transition,
        // off the input-handling path, so the cursor never lags.
        e.currentTarget.checked = !e.currentTarget.checked;
        startTransition(() => onChangeRef.current(next));
      };
      return (
        <input data-offer-exempt="a markdown checkbox (a GFM task box): ticking writes the file, which the agent edits as a file"
          type="checkbox"
          checked={!!checked}
          onChange={() => {}}
          onClick={onFlip}
          style={{ cursor: "pointer" }}
          {...rest}
        />
      );
    },
    [],
  );
  const markdownComponents = useMemo(
    () => ({ a: SafeAnchor, img: NoteImage, input: renderInput, pre: NotePre }),
    [renderInput],
  );

  // Ctrl+K in view mode opens the inline ask popover, using any text
  // the user has highlighted in the rendered markdown as the selection.
  // Only the active pane responds, so multi-pane doesn't double-fire.
  useEffect(() => {
    if (!file) return;
    const scroller = viewScrollRef.current;
    if (!scroller) return;
    const { kind: k, ext: e2 } = fileKind(file);
    if (editing || k !== "markdown" || !isActive) return;

    const open = () => {
      const sel = window.getSelection();
      const selectionText = sel && !sel.isCollapsed ? sel.toString() : "";

      // Anchor: bottom of the selection if present, else the viewer's
      // visible center-ish as a graceful fallback.
      let anchor: InlineEditRequest["anchor"];
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        anchor = { left: rect.left, top: rect.top, bottom: rect.bottom };
      } else {
        const r = scroller.getBoundingClientRect();
        anchor = {
          left: r.left + 40,
          top: r.top + r.height * 0.25,
          bottom: r.top + r.height * 0.25 + 20,
        };
      }

      // Context: if there's a selection, try to locate it in the source
      // content to slice before/after. Fall back to the whole file
      // being "before" if we can't find it (whitespace or formatting
      // normalization can make exact matches miss).
      let before = content;
      let after = "";
      if (selectionText) {
        const idx = content.indexOf(selectionText);
        if (idx >= 0) {
          before = content.slice(Math.max(0, idx - 6000), idx);
          after = content.slice(
            idx + selectionText.length,
            Math.min(content.length, idx + selectionText.length + 6000),
          );
        } else {
          before = content.slice(-6000);
        }
      } else {
        before = content.slice(-6000);
      }

      setInlineAsk({
        anchor,
        selection: selectionText,
        before,
        after,
        language: e2,
      });
    };
    const onKey = (e: KeyboardEvent) => {
      if (!asksHere(e)) return;
      e.preventDefault();
      open();
    };

    window.addEventListener("keydown", onKey);
    // app/ask's open does what the key does (src/plugins/ask/view.ts).
    const offOpener = registerAskOpener(file, open);
    return () => {
      offOpener();
      window.removeEventListener("keydown", onKey);
    };
  }, [editing, top, file, isActive, content]);

  // Ctrl+K (no context) for PDF, HTML, and image viewers. These don't
  // have a meaningful source-text window to slice like markdown does, so
  // we open the prompt with empty before/after — the user's question
  // stands on its own.
  useEffect(() => {
    if (!file || !isActive) return;
    const { kind: k, ext: e2 } = fileKind(file);
    const hasMarquee = k === "pdf" || k === "html" || k === "image";
    const hasNoContextAsk = hasMarquee || k === "notebook";
    if (!hasNoContextAsk) return;
    const onKey = (e: KeyboardEvent) => {
      if (hit(e, "edit.marquee") && hasMarquee) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("vc-marquee-toggle"));
        return;
      }
      if (!asksHere(e)) return;
      e.preventDefault();
      open();
    };
    const open = () =>
      setInlineAsk({
        anchor: {
          left: window.innerWidth * 0.5,
          top: window.innerHeight * 0.4,
          bottom: window.innerHeight * 0.4 + 20,
        },
        selection: "",
        before: "",
        after: "",
        language: e2,
      });
    const offOpener = registerAskOpener(file, open);
    window.addEventListener("keydown", onKey);
    return () => {
      offOpener();
      window.removeEventListener("keydown", onKey);
    };
  }, [file, isActive]);

  // ScrollTo (voice) on a rendered markdown file: its heading, id or a phrase; the tool hears the outcome.
  const pendingScrollAnchor = useStore((s) => s.pendingScrollAnchor);
  // The note its widgets read and follow (src/NoteWidget.tsx): one per file, its text kept current.
  const noteSource = useNoteSource(file && fileKind(file).kind === "markdown" ? file : null, content);
  useEffect(() => {
    const req = pendingScrollAnchor;
    if (!req || !file || req.path !== file || fileKind(file).kind !== "markdown") return;
    // A plugin's viewer of markdown takes the request itself (src/plugins/viewer/builtins.tsx DomViewer).
    if (!editing && top?.id !== "builtin:markdown") return;
    if (paneId && !isActive && panes.some((p) => p.id === activePaneId && p.file === file)) return; // the active pane shows it too: that one moves
    // While editing the editor itself goes there (LiveEditor takes the request).
    if (editing) return;
    // A source line: the heading on it, else its first words.
    return whenSettled(
      () => {
        useStore.getState().clearScrollAnchor();
        reportScroll(file, landMarkdown(viewScrollRef.current, content, req.anchor, file));
      },
      () => !!viewScrollRef.current,
    );
  }, [pendingScrollAnchor, file, editing, top, paneId, isActive, panes, activePaneId, content]);

  // Where a voice is in a rendered note (a page, a PDF and an editor mark for themselves).
  useEffect(() => {
    if (!file || editing || fileKind(file).kind !== "markdown") return;
    return marksIn(file, (t) => {
      const text = t?.line ? ((q) => q?.text ?? q?.heading)(mdLineQuery(content, t.line)) : t?.text;
      return viewScrollRef.current ? markPlace(viewScrollRef.current, t && { text: text ?? "" }, lettersIn) : NOT_YET;
    });
  }, [file, editing, content]);

  if (!file) {
    return <div className="h-full bg-background" />;
  }

  const app = appName(file);
  const relPath = app ?? (chatFile?.rel ?? file).split("/").slice(-3).join(" › ");
  const showActiveOutline = !tile && inSplit && isActive; // a tile shows focus without a box
  const { kind, ext } = keys!;
  // A view / edit toggle where Ctrl+E edits the type (markdown and .tex by default: rendered prose / compiled PDF vs.
  // raw source), except where the viewer is the editor itself (code). Editor visibility tracks the pane's own mode. The
  // previous `&& isActive` gate (kept editor mounted only on the active pane) unmounted LiveEditor whenever focus moved
  // elsewhere — which broke the inline-edit Accept button: the floating popup outlived the editor, but its dispatch had
  // no view to dispatch into and silently no-op'd. Per-pane mode is the user's intent for what each pane shows;
  // activation is a separate axis.
  const showToggle = canEdit && !top?.alwaysEdits && !(app && mode === "view");
  const toggleHere = () => {
    if (paneId && !isActive) setActivePane(paneId);
    toggleMode();
  };
  const viewerProps: ViewerProps = {
    file,
    content,
    ext,
    type: kind,
    relPath,
    paneId,
    rev,
    mode,
    onChange,
    onToggleMode: toggleHere,
    md: {
      viewScrollRef,
      onViewScroll,
      components: markdownComponents,
      noteSource,
      scrollRatioRef,
      modePlace,
      onEditorScrollRatio: (r) => {
        scrollRatioRef.current = r;
        publishTextViewport(file, content, r);
      },
    },
  };

  return (
    <div data-offer="box:workspace.focus"
      className={`relative h-full flex flex-col bg-background ${
        showActiveOutline ? "ring-1 ring-primary/40 ring-inset" : ""
      }`}
      onClick={onPaneClick}
      // LookAtScreen reads the focused pane off the page (screenLook.ts).
      data-look-pane={paneId ?? "main"}
      data-file={file}
      data-active={isActive ? "true" : "false"}
      data-mode={showToggle ? (mode === "edit" ? "editing" : "viewing") : ""}
      data-viewer={editing && !top?.alwaysEdits ? "editor" : (top?.id ?? "fallback")}
    >
      {/* A viewer with its own toolbar (PDFs, and .tex in preview mode, which renders a PDF: file path, page count,
          zoom, source toggle) keeps the generic header out, so there's only one bar across the top. */}
      {/* An app has its whole tile: its row is out of the way, as a web page's. */}
      {tile && app && !editing ? (
        <AppRow tile={tile} native={false} name={app} icon={appsNow().find((a) => a.name === app)?.icon} />
      ) : !(!editing && top?.ownHeader?.(mode)) && (
      <div
        data-look-skip
        data-el="viewer-header"
        // in a tile this row is the tile's handle (src/TileTitle.tsx): the view toggle (and the
        // disk-changed notice) at the left, the path centred, zoom / close at the right end on hover only; an empty part
        // of it drags the tile.
        data-tile-head={tile ? "" : undefined}
        className={`relative flex items-center justify-between gap-3 px-6 py-2.5 border-b border-border/60 ${
          paneId && !tile ? "cursor-grab active:cursor-grabbing" : ""
        }`}
        draggable={!!paneId && !tile}
        onDragStart={onHeaderDragStart}
      >
        <div data-el="tile-head-name" className={`text-[11px] font-mono text-muted-foreground truncate select-none flex items-center gap-2 ${tile ? "order-2 flex-1 min-w-0 justify-center" : ""}`}>
          <span className="truncate">{relPath}</span>
        </div>
        <div className={`flex items-center gap-3 ${tile ? "order-1 shrink-0" : ""}`}>
          {diskChanged && (
            <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground" data-testid="disk-changed" draggable={false}>
              {CHANGE_LABEL[diskChanged]} —
              <button data-offer="app/viewer.reloadFromDisk"
                onClick={(e) => {
                  e.stopPropagation();
                  void reloadFromDisk();
                }}
                className="text-primary hover:underline"
                title="Show the file as it is on disk (drops your unsaved typing)"
              >
                Reload
              </button>
              ·
              <button data-offer="app/viewer.keepMine"
                onClick={(e) => {
                  e.stopPropagation();
                  void keepMine();
                }}
                className="hover:text-foreground hover:underline"
                title="Save your version over the one on disk"
              >
                Keep mine
              </button>
            </span>
          )}
          {showToggle && (
            <button data-offer="app/viewer.setMode"
              onClick={(e) => {
                e.stopPropagation();
                toggleHere();
              }}
              className="flex items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground transition-colors"
              title={
                kind === "tex"
                  ? mode === "view"
                    ? `Source (${shortcutHint("edit.mode")})`
                    : `Preview PDF (${shortcutHint("edit.mode")})`
                  : mode === "view"
                    ? `Edit (${shortcutHint("edit.mode")})`
                    : `View (${shortcutHint("edit.mode")})`
              }
              draggable={false}
            >
              {mode === "view" ? (
                <>
                  <Eye className="h-3 w-3" /> {kind === "tex" ? "preview" : "view"}
                </>
              ) : (
                <>
                  <Pencil className="h-3 w-3" /> {kind === "tex" ? "source" : "editing"}
                </>
              )}
            </button>
          )}
          {paneId && !tile && (
            <button data-offer="app/viewer.closePane"
              onClick={(e) => {
                e.stopPropagation();
                openAsks.drop(file);
                closePane(paneId);
              }}
              className="text-muted-foreground hover:text-foreground transition-colors"
              title="Close pane"
              draggable={false}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        {tile && <TileHeadActions right={8} />}
      </div>
      )}
      <ViewerBody chain={editing ? EDITOR_CHAIN : chain} props={viewerProps} />
    </div>
  );
}
