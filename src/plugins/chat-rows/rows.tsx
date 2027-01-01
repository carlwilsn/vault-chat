// The chat transcript's rows, as renderers (src/chatRows.ts): the app's own renderers for each row kind, moved here
// unchanged from ChatPane.tsx, registered as the built-in layer, and the row dispatcher (MessageBubble, Row) that draws
// each row with the renderer the registry names for its kind. A plugin's renderer (an in-process page's
// api.host.chat.row(kind, render)) draws into a plain block element; a renderer that throws falls back, for that row
// only, to the built-in and then to the plain fallback row, so the chat always stands.
import { ChangeLine } from "../../ChangeLine";
import { Component, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef, type ComponentType, type CSSProperties, type ReactNode } from "react";
import { ArrowUpRight, Check, ChevronDown, ChevronRight, Clock, Wrench, Mic, AlertCircle, Info, Loader2, FileText, Globe, Maximize2, X } from "lucide-react";
import { flushSync } from "react-dom";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { Markdown, StreamingMarkdown } from "../../Markdown";
import { readChatImage } from "../../chatImage";
import { InlineHtmlFrame } from "../../InlineHtmlFrame";
import { registerInlineFrame } from "../../inlineFrames";
import { closeLargeImage, largeImageGone, largeImageId, largeImageZoom, openLargeImage, pinchLargeImage, zoomLargeImage } from "../../LargeImage";
import { PINCH_QUIET_MS } from "../../imageZoom";
import { VideoPlayer } from "../../VideoPlayer";
import { isHtmlSrc } from "../../inlineHtml";
import { displayHost, soloWebImages } from "../../inlineWeb";
import { localPathFromUrl } from "../../mdPipeline";
import { fileKind, isAudio } from "../../fileKind";
import { planDone } from "../../planPlace";
import { splitFilesLine } from "../../filesLine";
import { FileChip, relInVault, resolveVaultFile } from "../../fileChip";
import { openChatLink } from "../../chatLink";
import { sendQueuedNow, unqueue } from "../composer/draft";
import { useChatScope } from "../../chatScope";
import { OpenRow, RowChat, rowKey, useRowOpen } from "../../rowOpen";
import { noticeLook, type NoticeIcon } from "./notice";
import { COMPACTION_DIVIDER_TEXT, isCompactionDivider, dividerSummary } from "../../chatContext";
import { useStore, type ChatMessage, type LiveTool, type TodoItem } from "../../store";
import { cn } from "../../lib/utils";
import { boxFileWhy, boxLinkFor, boxMediaUrl, fetchBoxFile } from "../../boxChat";
import { ReplyCost, Thought, isLegacySubagentRecord } from "../../chatExtras";
import { chainFor, kindOf, noteRowFailure, registerBuiltin, registerRowOptions, rowChain, rowOption, rowsVersion, subscribeRows, toolChain, type RowData, type RowRenderer } from "../../chatRows";
import { isReminderCall, stepsWords, toolPhrase, workingWords } from "./phrase";
import { LINE, Words } from "./words";
import { inlineHtmlOptionDefs, planOptionDefs, type InlinePlacement, type PlanDone, type PlanPlacement } from "./options";

// Markdown (math, tables, code, safe HTML, URLs) renders through the shared
// pipeline (Markdown.tsx / mdPipeline.ts): data:image URLs and Windows
// absolute paths pass its URL check, so ChatImage can load them.

// Render images in chat bubbles the same way MarkdownView does for
// vault files: data:/blob:/http(s) URLs go straight to the DOM; file
// paths get read off disk and turned into blob URLs so the Tauri
// webview can actually display them (file:// is blocked). Relative
// paths are resolved against the active vault root, so an agent reply
// like `![chart](./assets/forecast.png)` or `![cap](.vault-chat/
// captures/foo.png)` renders. Without this override, react-markdown
// handed the raw src to the DOM and the image silently failed to load.
export const ChatImage = memo(function ChatImage({
  src,
  alt,
  ...rest
}: ComponentPropsWithoutRef<"img">) {
  const vaultPath = useStore((s) => s.vaultPath);
  const files = useStore((s) => s.files);
  // The chat this row is in (a chat tile's own, else the open one): the box resolves the picture against its files.
  const scope = useChatScope();
  const convId = useStore((s) => scope ?? s.activeConversationId);
  const mediaKey = JSON.stringify([src, vaultPath, convId]);
  const [media, setMedia] = useState<{ key: string; url: string } | null>(null);
  const url = media?.key === mediaKey ? media.url : null;
  const [failedPath, setFailedPath] = useState<string | null>(null);
  /** Why it can't be shown, when it is there (or may be). */
  const [why, setWhy] = useState<string | null>(null);
  const plays = isPlayable(src);
  /** The address the player on screen has. */
  const streaming = useRef<string | null>(null);

  // Reuse the retained video-playback-1030 fix: a mount, not a file-index
  // snapshot, owns this URL. Still re-read bytes so replacements are visible.
  const loaded = useRef<{ path: string; bytes: Uint8Array; url: string } | null>(null);
  useEffect(() => {
    setMedia(null);
    setFailedPath(null);
    return () => {
      if (loaded.current) URL.revokeObjectURL(loaded.current.url);
      loaded.current = null;
      streaming.current = null;
    };
  }, [mediaKey]);

  useEffect(() => {
    if (!src) return;
    if (/^(https?:|data:|blob:)/i.test(src)) {
      setMedia({ key: mediaKey, url: src });
      return;
    }
    const cleaned = localPathFromUrl(src);
    const isAbs = /^([a-zA-Z]:[\/\\]|[\/\\])/.test(cleaned);
    if (!isAbs && !vaultPath) return;
    const sep = (vaultPath ?? "").includes("\\") ? "\\" : "/";
    const primary = isAbs
      ? cleaned
      : `${vaultPath}${sep}${cleaned.replace(/^\.\/+/, "")}`;

    let cancelled = false;
    const show = (path: string, bytes: ArrayLike<number>) => {
      const data = new Uint8Array(bytes);
      const prev = loaded.current;
      if (prev?.path === path && prev.bytes.length === data.length && prev.bytes.every((b, i) => b === data[i])) return;
      const dot = path.lastIndexOf(".");
      const ext = dot > 0 ? path.slice(dot + 1).toLowerCase() : "";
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
      const blob = new Blob([data], { type: mime });
      const url = URL.createObjectURL(blob);
      loaded.current = { path, bytes: data, url };
      setFailedPath(null);
      setMedia({ key: mediaKey, url });
      if (prev) URL.revokeObjectURL(prev.url);
    };
    (async () => {
      // A box fetch can fail for a moment (link not up yet, 10 s timeout, conversation not
      // indexed yet): retry a few times before showing "image not found" for good.
      let image = null;
      let gone: unknown = null;
      const box = async <T,>(get: (link: NonNullable<Awaited<ReturnType<typeof boxLinkFor>>>, path: string, convId: string) => Promise<T | null>) => {
        const link = await boxLinkFor(vaultPath);
        // No local or viewer-root fallback once this is a box conversation.
        // The existing backend log is the authority for convId's asset root.
        return link ? (path: string) => (convId ? get(link, path, convId) : Promise.resolve(null)) : null;
      };
      for (let attempt = 0; attempt < 4 && !image; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, [0, 1000, 3000, 8000][attempt]));
        if (cancelled) return;
        gone = null;
        const failed = (e: unknown) => void (gone = e);
        if (plays) {
          // A video or a sound streams from where it is: its bytes never come here whole.
          const at = await readChatImage<string>(cleaned, vaultPath, files, {
            local: async (path) => {
              if (!(await invoke<boolean>("path_exists", { path }))) throw new Error("missing");
              return convertFileSrc(path);
            },
            box: () => box(boxMediaUrl),
            failed,
          });
          if (cancelled) return;
          if (at) {
            streaming.current = at.bytes;
            setFailedPath(null);
            setMedia({ key: mediaKey, url: at.bytes });
            return;
          }
          // One that plays is left alone while the box is away; else say why now, and keep trying.
          const reason = gone ? boxFileWhy(gone) : null;
          if (!(streaming.current && reason)) {
            streaming.current = null;
            setMedia(null);
            setWhy(reason);
            setFailedPath(primary);
          }
          continue;
        }
        image = await readChatImage<ArrayLike<number>>(cleaned, vaultPath, files, {
          local: (path) => invoke<number[]>("read_binary_file", { path }),
          box: () => box(fetchBoxFile),
          failed,
        });
        // Too large stays too large.
        if ((gone as { status?: number } | null)?.status === 413) break;
      }
      if (cancelled || plays) return;
      if (image) {
        show(image.path, image.bytes);
        return;
      }
      if (!cancelled) {
        console.warn("[chat] image load failed:", primary);
        if (loaded.current) URL.revokeObjectURL(loaded.current.url);
        loaded.current = null;
        setMedia(null);
        setWhy(gone ? boxFileWhy(gone) : null);
        setFailedPath(primary);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src, vaultPath, files, convId, mediaKey, plays]);

  if (!url) {
    if (plays && !failedPath) return null; // being found
    // Honest fallback: make it obvious this is a failed image load, not
    // intentional bracket text. The old `[alt]` rendering was visually
    // indistinguishable from a literal markdown footnote/reference and
    // gave no signal that anything went wrong.
    return (
      <span className="text-muted-foreground italic text-[11.5px] border border-dashed border-border/60 rounded px-1.5 py-0.5 inline-block">
        {why ? `⚠ can't show ${failedPath ?? src}: ${why}` : `⚠ ${!plays ? "image" : isAudio(src!) ? "audio" : "video"} not found: ${failedPath ?? src}`}
        {alt ? ` (${alt})` : ""}
      </span>
    );
  }
  // No autoplay: Carl's own Play starts video AND audio. The app's player, not the webview's controls.
  if (plays)
    return (
      <VideoPlayer
        src={url}
        title={alt}
        audio={isAudio(src!)}
        dataEl="chat-video"
        onError={() => {
          streaming.current = null;
          setMedia(null);
          setWhy("this app can't play it (its format, or the connection to it)");
          setFailedPath(localPathFromUrl(src!));
        }}
      />
    );
  return <ChatPicture src={url} alt={alt} name={src!} {...rest} />;
});

const part01 = (x: number) => Math.max(0, Math.min(1, x || 0));

/** The picture itself, with a "Larger" button in its corner on hover or focus (the look: src/App.css .chat-image): it
 *  opens over the app (src/LargeImage.tsx), as a click on it and the agent's inline {action: "larger"} do. Inside a link, a
 *  click on the picture is the link's. `name`: the image as the reply names it. */
function ChatPicture({ name, node: _n, ...img }: ComponentPropsWithoutRef<"img"> & { name: string; node?: unknown }) {
  const ref = useRef<HTMLImageElement>(null);
  const from = useRef<Element | null>(null);
  const [place, setPlace] = useState<CSSProperties>({ right: 8, top: 8 });
  const [id] = useState(() => `image:${Math.random().toString(36).slice(2, 9)}`);
  const title = img.alt || (/^(data|blob):/i.test(name) ? "Image" : (name.split(/[\\/]/).pop()?.split(/[?#]/)[0] ?? name));
  const live = useRef({ name, title, url: img.src! });
  live.current = { name, title, url: img.src! };
  const larger = (on: boolean, focus: Element | null) => {
    if (on) openLargeImage({ id, url: live.current.url, title: live.current.title, img: ref.current, from: focus });
    else if (largeImageId() === id) closeLargeImage();
  };
  useEffect(() => {
    const off = registerInlineFrame({
      id,
      kind: "image",
      state: () => {
        const on = largeImageId() === id;
        return { image: live.current.name.slice(0, 200), title: live.current.title, larger: on, ...(on ? { zoom: largeImageZoom() } : {}) };
      },
      act: {
        larger: (a) => larger(a.on !== false, document.activeElement),
        zoom: (a) => {
          if (largeImageId() !== id) throw new Error("this image is not large: larger first");
          return zoomLargeImage(a.zoom as number | "in" | "out" | "reset");
        },
      },
    });
    return () => largeImageGone(id, off);
  }, [id]);
  // A pinch outward on it opens it large and goes on there (its later events still come here: a gesture's wheels go to where
  // it began). Past a few percent, so that a scroll with uneven fingers is none. A plain scroll is the chat's.
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = box.current!;
    let spread = 0, at = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const r = ref.current!.getBoundingClientRect();
      const from = { u: part01((e.clientX - r.left) / r.width), v: part01((e.clientY - r.top) / r.height) };
      if (largeImageId() === id) return pinchLargeImage(e, from);
      spread = (Date.now() - at < PINCH_QUIET_MS ? spread : 0) - e.deltaY;
      at = Date.now();
      if (spread < 4) return;
      spread = 0;
      flushSync(() => larger(true, document.activeElement));
      pinchLargeImage(e, from);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [id]);
  // Where the button goes: the corner; beside a picture it would cover, if there is room; centred on a low one.
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const { clientWidth: w, clientHeight: h } = el;
    const room = (el.closest("p, td, th, li, div")?.clientWidth ?? 0) - w > 34;
    setPlace(w < 110 || (h < 56 && room) ? { left: "100%", top: Math.min(0, (h - 26) / 2), paddingLeft: 6 } : { right: 8, top: Math.min(8, (h - 26) / 2) });
  };
  // A width in % is of the text, not of the box around the picture.
  const part = [img.style?.width, img.width].find((w) => typeof w === "string" && w.trim().endsWith("%"));
  return (
    // (The press takes the focus from the composer, before the click.)
    <span ref={box} className="chat-image" style={part ? { width: part } : undefined} onPointerEnter={measure} onFocus={measure} onMouseDown={() => (from.current = document.activeElement)}>
      <img
        data-offer="app/chat-rows.inline"
        {...img}
        {...(part ? { width: undefined, style: { ...img.style, width: "100%" } } : {})}
        ref={ref}
        onLoad={measure}
        onClick={(e) => !e.currentTarget.closest("a, [role=link]") && getSelection()?.isCollapsed !== false && larger(true, from.current)}
      />
      <span className="chat-image-larger" style={place}>
        <button
          data-offer="app/chat-rows.inline"
          type="button"
          data-el="chat-image-larger"
          aria-label="Larger"
          // (In a link or a file chip: not theirs, Enter either.)
          onKeyDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            larger(true, e.detail ? from.current : e.currentTarget);
          }}
        >
          <Maximize2 className="h-3 w-3" />
        </button>
      </span>
    </span>
  );
}

/** A video or a sound: the app's player, whatever its size. */
const isPlayable = (src: string | undefined) => !!src && !/^data:/i.test(src) && fileKind(src.replace(/[?#].*$/, "")).kind === "video";

/** A vault .html in image syntax renders live in the bubble (InlineHtmlFrame); everything else is ChatImage. */
function ChatMedia(props: ComponentPropsWithoutRef<"img">) {
  const { src } = props;
  if (typeof src === "string" && isHtmlSrc(src) && !/^(https?|data|blob):/i.test(src))
    return <InlineHtmlPart src={src} alt={props.alt} sizeHint={props.title} />;
  return <ChatImage {...props} />;
}

/** A web page on a line of its own: a button with its title and site. A link like any other, so a click asks where it
 *  opens (src/linkNav.ts, src/LinkChoice.tsx). */
function WebPageLink({ src, alt }: { src: string; alt?: string }) {
  const host = displayHost(src);
  const title = alt?.trim();
  return (
    <a data-offer="box:workspace.openInPane" data-el="chat-web-page" href={src} title={src} className="!no-underline !text-foreground flex w-fit max-w-full items-center gap-2 my-2 px-2.5 py-1.5 rounded-md border border-border/60 bg-muted/40 hover:bg-muted text-[12px]">
      <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate min-w-0">{title || host}</span>
      {title ? <span className="shrink-0 text-muted-foreground">{host}</span> : null}
    </a>
  );
}

/** A paragraph holding a public web page on a line of its own (`![label](https://…)`, src/inlineWeb.ts): its button
 *  goes there (WebPageLink); the rest of the paragraph stays text around it. */
function ChatParagraph({ node, children, ...rest }: ComponentPropsWithoutRef<"p"> & { node?: unknown }) {
  const solo = soloWebImages(node as Parameters<typeof soloWebImages>[0]);
  const kids = Array.isArray(children) ? children : [children];
  const hast = ((node as { children?: unknown[] } | undefined)?.children ?? []) as { properties?: Record<string, unknown> }[];
  if (!solo.length || kids.length !== hast.length) return <p {...rest}>{children}</p>;
  const out: React.ReactNode[] = [];
  let run: React.ReactNode[] = [];
  const flush = () => {
    if (run.some((k) => !(typeof k === "string" && !k.trim()))) out.push(<p key={`p${out.length}`} {...rest}>{run}</p>);
    run = [];
  };
  kids.forEach((k, i) => {
    if (!solo.includes(i)) { run.push(k); return; }
    flush();
    const pr = hast[i]?.properties ?? {};
    out.push(<WebPageLink key={`w${i}`} src={String(pr.src)} alt={typeof pr.alt === "string" ? pr.alt : undefined} />);
  });
  flush();
  return <>{out}</>;
}

/** Plain text of a link's children (to tell a named link from a bare path). */
function textOf(n: ReactNode): string {
  if (typeof n === "string" || typeof n === "number") return String(n);
  if (Array.isArray(n)) return n.map(textOf).join("");
  return "";
}

/** A link to a vault file (a reply's `[x](notes/a.md)`, a wiki link, Carl's @name) is a file chip (src/fileChip.tsx);
 *  any other link stays a link. `chat`: the conversation whose vault the link names a file in (src/chatLink.ts). */
function VaultLink({ node: _n, href, children, chat, ...rest }: ComponentPropsWithoutRef<"a"> & { node?: unknown; chat?: string | null }) {
  useStore((s) => s.files);
  const local = typeof href === "string" && !/^(https?|mailto|data|blob):/i.test(href) && !href.startsWith("#");
  const f = local ? resolveVaultFile(href) : null;
  if (!f) return <a href={href} {...rest} {...(local && chat ? { "data-chat-link": chat } : {})}>{children}</a>;
  const text = textOf(children).trim();
  const name = f.path.replace(/\\/g, "/").split("/").pop() ?? "";
  const bare = !text || text === href || text === name || text.replace(/^@/, "") === name || f.path.replace(/\\/g, "/").endsWith(`/${text}`);
  return <FileChip path={f.path} isDir={f.isDir} label={bare ? undefined : children} onOpen={chat ? () => openChatLink(href!, chat) : undefined} />;
}
/** A reply's link: relative to the vault that owns the chat, as its pictures are (ChatImage). */
function ChatLink(props: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const scope = useChatScope();
  const convId = useStore((s) => scope ?? s.activeConversationId);
  return <VaultLink {...props} chat={convId} />;
}

export const chatComponents = { img: ChatMedia, p: ChatParagraph, a: ChatLink } as const;
/** Carl's own message: his @names are files of the vault he had open (mentionLinks), not the chat's. */
const userComponents = { ...chatComponents, a: VaultLink } as const;

/** Carl's @name in his message as a link to the file (a chip once drawn): the path his send tracked (the message's
 *  "[attached: @name → path]" footer), else the vault file of that name. Code spans and blocks are left alone. */
export function mentionLinks(text: string, footerSrc: string): string {
  const tracked = new Map<string, string>();
  const foot = /\[attached: ([^\]]*)\]\s*$/.exec(footerSrc);
  if (foot) for (const it of foot[1]!.split(", @")) {
    const m = /^@?(.+?) → (.+)$/.exec(it.trim());
    if (m) tracked.set(m[1]!, m[2]!);
  }
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(/(^|\s)@([^\s@\[\]()<>]+)/g, (all, pre: string, tok: string) => {
            const name = tracked.has(tok) ? tok : tok.replace(/[.,;:!?)]+$/, "");
            const rest = tok.slice(name.length);
            const path = tracked.get(name) ?? resolveVaultFile(name)?.path;
            const f = path ? resolveVaultFile(path) : null;
            if (!f) return all;
            const rel = relInVault(f.path) || f.path.replace(/\\/g, "/");
            return `${pre}[${name.replace(/[[\]]/g, "\\$&")}](<${rel}>)${rest}`;
          }),
    )
    .join("");
}

// Strip the trailing "[attached: ...]" footer that ChatPane appends to
// user turns so the agent sees resolved @-ref paths. The footer is
// meant for the model, not the user's own bubble.
function stripAttachedFooter(src: string): string {
  return src.replace(/\n*\[attached:[^\]]*\]\s*$/, "");
}


/**
 * A message sent while the agent works, not yet read by it: on hover, "Send now" (cut the agent's
 * current step; it answers this next), Edit (back into the composer) and Cancel.
 */
function WaitingActions({ message }: { message: ChatMessage }) {
  // A chat tile's rows act on the tile's chat (and its Edit goes to the tile's composer), not on the panel's chat.
  const scope = useChatScope();
  const convId = useStore((s) => scope ?? s.activeConversationId);
  if (!convId || !message.mid) return null;
  const id = message.mid;
  const btn = "h-5 px-1.5 rounded text-[10.5px] text-muted-foreground hover:text-foreground hover:bg-accent/60";
  // The composer's own queued-message actions (app/composer sendQueuedNow / editQueued / cancelQueued): one path.
  return (
    <div className="flex items-center gap-0.5 opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity" data-el="waiting-actions">
      <button data-offer="app/composer.sendQueuedNow" className={btn} onClick={() => sendQueuedNow(id, scope)} title="Interrupt the agent's current step and send this now" data-el="send-now">
        Send now
      </button>
      <button data-offer="app/composer.editQueued" className={btn} onClick={() => unqueue(id, true, scope)} title="Take it back into the composer" data-el="waiting-edit">
        Edit
      </button>
      <button data-offer="app/composer.cancelQueued" className={btn} onClick={() => unqueue(id, false, scope)} title="Take it back (not sent)" data-el="waiting-cancel">
        Cancel
      </button>
    </div>
  );
}

/** What every row renderer of a message is given (MessageBubble's props). */
export type RowProps = {
  message: ChatMessage;
  /** The message's index in the chat (the transcript passes it: the agent's scrollTo finds the row by it). */
  index?: number;
  /** Try again on a turn that ended on a failed request (its line's `retry`). */
  onRetry?: () => void;
  /** A voice line right after another: the same voice turn (no marker of its own). */
  voiceCont?: boolean;
};

/** The row's own attribute (on its outer element): its index, for the agent's scrollTo. */
const rowAttr = (index: number | undefined) => (index === undefined ? {} : { "data-row": index });
/** A part of a row (a tool call, an inline page) or the plan card under a reply: never the row's own attribute. */
const partAttr = (data: RowData) => (data.kind === "plan" || data.kind === "inline-html" || data.kind.startsWith("tool-call") ? {} : rowAttr(data.index));

/** One row of the transcript: its kind's renderer, from the registry (src/chatRows.ts). */
export const MessageBubble = memo(function MessageBubble(props: RowProps) {
  const kind = kindOf(props.message, isCompactionDivider as (m: unknown) => boolean);
  return <Row kind={kind} props={props} data={{ kind, index: props.index, message: props.message }} />;
});

function CompactionRow({ message, index }: RowProps) {
  return <CompactionDivider message={message} index={index} />;
}

// A job's or a background task's end is a system line of its own kind (before the generic notice).
// A finished one says nothing here (the agent's reply carries the result); a failed or stopped one is one quiet line.
function JobEndRow({ message, index }: RowProps) {
  const job = message.job!;
  return job.failed || job.status === "stopped" ? <JobRow job={job} index={index} /> : null;
}

// Work under way that is not a reply (the box summarizing the earlier conversation): the working spinner and its time.
function WorkingRow({ message, index }: RowProps) {
  return (
    <div className="flex items-center gap-1.5 text-[11px] leading-snug text-muted-foreground min-w-0" data-el="notice" data-working="1" {...rowAttr(index)}>
      <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
      <span className="break-words min-w-0">{message.content}</span>
      {message.working?.since ? <Elapsed since={message.working.since} /> : null}
    </div>
  );
}

const NOTICE_ICONS = { check: Check, x: X, clock: Clock, handoff: ArrowUpRight } as const;
/** A line the box put in (a ship's result, a worker's end, a reminder, a failed job): in the steps' own small type,
 *  one line long. */
function BoxLine({ icon, text, attrs }: { icon: NoticeIcon; text: string; attrs: Record<string, unknown> }) {
  const Icon = NOTICE_ICONS[icon];
  return (
    <div className="flex items-center gap-1.5 pl-[1.125rem] text-[11px] text-muted-foreground min-w-0" title={text} {...attrs}>
      <Icon className="h-3 w-3 shrink-0" data-icon={icon} />
      <span className="truncate min-w-0">{text}</span>
    </div>
  );
}

// A quiet notice: what the box says of its own work (BoxLine), else a notice of the chat's (voice ended, an error), in
// the same small type, whole.
function NoticeRow({ message, index, onRetry }: RowProps) {
  const { icon, text } = noticeLook(message);
  if (icon) return <BoxLine icon={icon} text={text} attrs={{ "data-el": "notice", ...rowAttr(index) }} />;
  return (
    <div className={cn("flex items-start gap-1.5 pl-[1.125rem] text-[11px] leading-snug", message.failed ? "text-destructive/90" : "text-muted-foreground")} data-el="notice" {...rowAttr(index)}>
      {message.failed ? <AlertCircle className="h-3 w-3 mt-px shrink-0" /> : <Info className="h-3 w-3 mt-px shrink-0" />}
      <span className="break-words min-w-0">
        {text}
        {message.change?.offer && <ChangeLine change={message.change} />}
      </span>
      {message.retry && onRetry && (
        <button data-offer="app/chat.retry" type="button" data-el="retry" onClick={onRetry} className="shrink-0 ml-1 underline underline-offset-2 hover:text-foreground">
          Try again
        </button>
      )}
    </div>
  );
}

function VoiceAskMessageRow({ message, index }: RowProps) {
  return <VoiceAskRow ask={message.voiceAsk!} index={index} />;
}

function VoiceMessageRow({ message, voiceCont = false, index }: RowProps) {
  return <VoiceLine message={message} cont={voiceCont} index={index} />;
}

function UserBubble({ message, index }: RowProps) {
  const raw = message.display ?? message.content;
  const files = useStore((s) => s.files);
  // A picture sent with no words is stored as "(image)" (server/engine/engine.ts): the picture says it.
  const userText = splitFilesLine(stripAttachedFooter(message.attachments?.length && raw.trim() === "(image)" ? "" : raw));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const text = useMemo(() => mentionLinks(userText.text, message.content), [userText.text, message.content, files]);
  return (
    <div className="flex flex-col gap-1.5 items-end group/msg" data-message-id={message.mid} {...(message.waiting ? { "data-el": "waiting-message" } : {})} {...rowAttr(index)}>
        <div className={cn("max-w-[85%] rounded-2xl rounded-br-md bg-primary/90 text-primary-foreground px-3.5 py-2 text-[13px] leading-relaxed break-words overflow-hidden prose-user", message.waiting && "opacity-60")}>
          {/* Persisted feed entries may carry only a capture path, not inline pixels.
              Use the same scoped local/box loader as markdown images. */}
          {message.attachments && message.attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 mb-1.5">
              {message.attachments.map((a, i) => {
                const name = a.sourcePath?.split("/").pop();
                return (
                  <div key={i} className="flex flex-col items-start gap-0.5">
                    <ChatImage
                      src={a.imageDataUrl || a.capturedFilePath}
                      alt={`captured ${i + 1}`}
                      className="max-h-[160px] rounded"
                    />
                    {name && (
                      <span className="text-[9.5px] opacity-80 font-mono">
                        {name}
                        {a.sourceAnchor ? ` · ${a.sourceAnchor}` : ""}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {userText.files.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-1.5" data-el="message-files">
              {userText.files.map((f, i) => (
                <span key={i} className="inline-flex items-center gap-1 rounded-md bg-primary-foreground/15 px-1.5 py-0.5 text-[11px]">
                  <FileText className="h-3 w-3 shrink-0 opacity-80" />
                  <span className="max-w-[240px] truncate">{f}</span>
                </span>
              ))}
            </div>
          )}
          {userText.text.trim() && <Markdown source={text} profile="user" components={userComponents} />}
        </div>
        {message.waiting && (
          <div className="flex items-center gap-1.5 -mt-0.5">
            <WaitingActions message={message} />
            <span className="text-[10.5px] text-muted-foreground" data-el="waiting-mark" title="Sent — the agent reads it at its next step">
              queued
            </span>
          </div>
        )}
    </div>
  );
}

function AssistantBubble({ message, index }: RowProps) {
  const calls = (message.toolCalls ?? []).filter((t) => !isLegacySubagentRecord(t));
  return (
    <div className="flex flex-col gap-1.5" data-message-id={message.mid} {...(message.waiting ? { "data-el": "waiting-message" } : {})} {...rowAttr(index)}>
        <div className="w-full space-y-2">
          {message.thinking && <Thought text={message.thinking} index={index} />}
          {message.attachments && message.attachments.length > 0 && (
            <div className="flex flex-wrap gap-2" data-el="shown-images">
              {message.attachments.map((a, i) => (
                <ChatImage key={i} src={a.imageDataUrl || a.capturedFilePath} alt={a.sourcePath?.split("/").pop() ?? `image ${i + 1}`} className="max-h-[260px] max-w-full rounded-lg border border-border/60" />
              ))}
            </div>
          )}
          {(message.display ?? message.content).trim() && (
            <div className="prose-chat text-foreground/95">
              {/* Shown word by word as it is said (src/readAlong.ts): only its last block is drawn again at each word. */}
              {(message as { growing?: boolean }).growing ? (
                <StreamingMarkdown text={message.display ?? message.content} components={chatComponents} />
              ) : (
                <Markdown source={message.display ?? message.content} profile="chat" components={chatComponents} />
              )}
            </div>
          )}
          {calls.length > 0 && (
            <OpenRow index={index} part="tools" className="group" attrs={{ "data-el": "tool-calls" }}>
              <summary className={STEP}>
                <span>{stepsWords(calls.length)}</span>
                <Caret />
              </summary>
              <div className="mt-2 space-y-2 pl-4 border-l border-border">
                {calls.map((t, j) => (
                  <ToolPart key={j} tool={t} index={index} message={message} />
                ))}
              </div>
            </OpenRow>
          )}
          <ReplyCost m={message} />
        </div>
    </div>
  );
}

// ---------------------------------------------------------------- a run of steps

/** What a tool call is about, in a few words (its path, its command). */
export function toolSummary(input: any): string {
  if (!input || typeof input !== "object") return "";
  const primary = input.path ?? input.file_path ?? input.command ?? input.pattern ?? input.url ?? input.query ?? input.from ?? null;
  if (primary != null && typeof primary !== "object") {
    const extra = input.to != null ? ` → ${input.to}` : input.old_string != null ? ` (edit)` : input.glob_filter != null ? ` [${input.glob_filter}]` : "";
    return `${primary}${extra}`;
  }
  const first = Object.values(input)[0];
  return typeof first === "object" || first == null ? "" : String(first);
}

/** The part of a run still under way: the turn's live tool calls, the reasoning as it streams; neither: the agent is
 *  thinking of its next step (THINKING). */
export type LiveSteps = { tools: readonly LiveTool[]; reasoning: string };
export const THINKING: LiveSteps = { tools: [], reasoning: "" };
export type StepsProps = {
  /** The run's messages and their indexes in the chat; live only: none yet, and `index` is where they will be. */
  messages: readonly ChatMessage[];
  of: readonly number[];
  index: number;
  live?: LiveSteps;
};
/** A line of steps: words, then the caret that opens them. */
const STEP = "flex items-center gap-1.5 min-w-0 overflow-hidden text-[11px] text-muted-foreground cursor-pointer hover:text-foreground list-none select-none";
const Caret = ({ className }: { className?: string }) => <ChevronRight className={cn("h-3 w-3 shrink-0 transition group-open:rotate-90", className)} />;
const callsOf = (m: ChatMessage) => (m.toolCalls ?? []).filter((t) => !isLegacySubagentRecord(t));

/** The run's row, through the registry; drawn again only when one of its own steps changed. */
export const StepsRow = memo(
  function StepsRow(p: StepsProps) {
    const tools = [...p.messages.flatMap(callsOf), ...(p.live?.tools ?? [])];
    return <Row kind="steps" props={p} data={{ kind: "steps", index: p.index, message: p.messages[0], tools }} />;
  },
  (a, b) => a.index === b.index && a.live === b.live && a.messages.length === b.messages.length && a.messages.every((m, i) => m === b.messages[i] && a.of[i] === b.of[i]),
);

/** An unbroken run of thoughts and tool calls: one quiet row, opened to the steps in order. While the agent is on it
 *  the row says in plain words what it does (./words.tsx), then how many steps it took: it neither grows nor moves. */
function StepsRun({ messages, of, index, live }: StepsProps) {
  const chat = useContext(RowChat);
  const open = useRowOpen((s) => !!s.open[rowKey(index, "steps", chat)!]);
  // Where the live calls will be once they are done: a message of their own after the run's last.
  const liveAt = of.length ? of[of.length - 1]! + 1 : index;
  const count = messages.reduce((n, m) => n + callsOf(m).length, 0) + (live?.tools.length ?? 0);
  const running = !!live;
  const words = live ? workingWords(live.tools) : count ? stepsWords(count) : "Thought";
  return (
    <OpenRow index={index} part="steps" className="group/steps" attrs={{ "data-el": count ? "tool-calls" : "thinking", ...(running ? { "data-live": "1" } : {}), ...rowAttr(index), "data-rows": of.join(" ") }}>
      <summary className={STEP}>
        <Words text={words} live={running} className={LINE} el={running ? (words === "Thinking" ? "live-thinking" : "live-tool") : undefined} />
        <Caret className={cn("group-open/steps:rotate-90", running && !open && "opacity-0")} />
      </summary>
      {open && (
        <div className="mt-2 space-y-2 pl-[1.125rem]" data-el="steps">
          {messages.map((m, k) => (
            <MessageSteps key={of[k]} message={m} index={of[k]!} />
          ))}
          {live && live.tools.length > 0 && <MessageSteps message={{ role: "assistant", content: "", toolCalls: live.tools as ChatMessage["toolCalls"] }} index={liveAt} />}
          {live?.reasoning && <Thought text={live.reasoning} />}
        </div>
      )}
    </OpenRow>
  );
}

/** One message's steps: its thought, then each call, a line of its own that opens. */
function MessageSteps({ message, index }: { message: ChatMessage; index: number }) {
  return (
    <>
      {message.thinking && <Thought text={message.thinking} index={index} />}
      {callsOf(message).map((t, j) => {
        const data: RowData = { kind: "tool-call", index, message, tool: t };
        const chain = chainFor(toolChain(t.name), data);
        // A plugin draws this call its own way: as it is, not folded away.
        if (chain[0] && !chain[0].builtin) return <Part key={t.id ?? j} chain={chain} props={{ tool: t }} data={data} />;
        if (isReminderCall(t.name)) return <ReminderStep key={t.id ?? j} name={t.name} />;
        return (
          <OpenRow key={t.id ?? j} index={index} part={`call:${j}`} className="group" attrs={{ "data-el": "tool-step" }}>
            <summary className={STEP}>
              <span className="shrink-0 max-w-full truncate">{toolPhrase(t.name, t.input)}</span>
              <Caret />
              <span className="truncate opacity-70">{toolSummary(t.input)}</span>
            </summary>
            <div className="mt-1.5 pl-[1.125rem]">
              <Part chain={chain} props={{ tool: t, bare: true }} data={data} />
            </div>
          </OpenRow>
        );
      })}
    </>
  );
}

/** The agent setting itself a reminder: that it did, with nothing to open (its words are its own). */
const ReminderStep = ({ name }: { name: string }) => (
  <div className="text-[11px] text-muted-foreground" data-el="tool-step">{toolPhrase(name)}</div>
);

type ToolCallProps = { tool: NonNullable<ChatMessage["toolCalls"]>[number]; bare?: boolean };
/** One tool call inside a reply's "N tool calls" (`bare`: its name is already on the line that opened it). */
function ToolCallRow({ tool: t, bare }: ToolCallProps) {
  if (isReminderCall(t.name)) return <ReminderStep name={t.name} />;
  return (
    <div className="space-y-1">
      {!bare && <div className="text-[11px] font-mono text-primary">{t.name}</div>}
      <pre className="text-[10.5px] font-mono bg-muted/60 border border-border/40 rounded p-2 max-h-[140px] overflow-auto whitespace-pre-wrap break-all">
        {JSON.stringify(t.input, null, 2)}
      </pre>
      {t.result && (
        <pre className="text-[10.5px] font-mono bg-muted/30 border border-border/40 rounded p-2 max-h-[200px] overflow-auto whitespace-pre-wrap break-all text-muted-foreground">
          {t.result.length > 1200 ? `${t.result.slice(0, 1200)}…` : t.result}
        </pre>
      )}
    </div>
  );
}

/** One tool call: its renderer chain for this call (a plugin's `when` may step aside for it). */
function ToolPart({ tool, index, message }: { tool: ToolCallProps["tool"]; index?: number; message: ChatMessage }) {
  const data: RowData = { kind: "tool-call", index, message, tool };
  return <Part chain={chainFor(toolChain(tool.name), data)} props={{ tool }} data={data} />;
}

// The plan: where it shows is the plan renderer's own choice (its `placement` option, settable live through
// app/chat-rows: src/plugins/chat-rows/options.ts), not the chat pane's. The pane offers two places, under the reply
// that wrote it (PlanRow) and above the composer (PinnedPlan); each draws only when the plan is placed there.

/** A plan's card is drawn under the reply that wrote it. */
export const planShowsInline = (todos: TodoItem[]): boolean => rowOption<PlanPlacement>("plan", "placement") === "inline" && !(planDone(todos) && rowOption<PlanDone>("plan", "done") === "hidden");

/** The plan card under the reply that wrote it (placement "inline"). */
export function PlanRow({ todos, index }: { todos: TodoItem[]; index?: number }) {
  useSyncExternalStore(subscribeRows, rowsVersion, rowsVersion);
  if (rowOption<PlanPlacement>("plan", "placement") !== "inline") return null;
  return <Row kind="plan" props={{ todos, index }} data={{ kind: "plan", index, todos, placement: "inline" }} />;
}

/** The current plan above the composer (placement "pinned"): while the agent works or a step is left. */
export function PinnedPlan({ todos, busy }: { todos: TodoItem[]; busy: boolean }) {
  useSyncExternalStore(subscribeRows, rowsVersion, rowsVersion);
  if (rowOption<PlanPlacement>("plan", "placement") !== "pinned" || todos.length === 0) return null;
  if (!busy && !todos.some((t) => t.status !== "completed")) return null;
  return (
    <div className="mb-1.5 max-h-40 overflow-auto" data-el="todos-pinned">
      <Row kind="plan" props={{ todos }} data={{ kind: "plan", todos, placement: "pinned" }} />
    </div>
  );
}

function PlanCardRow({ todos }: { todos: TodoItem[] }) {
  return <AgentTodoList todos={todos} done={rowOption<PlanDone>("plan", "done")} />;
}

// ---------------------------------------------------------------- the dispatcher

/** The plain row: whatever has no renderer (or whose renderers all threw) still shows its text. */
function FallbackRow({ data }: { data: RowData }) {
  const m = (data.message ?? {}) as Partial<ChatMessage>;
  const t = data.tool as { name?: string } | undefined;
  const tools = data.tools as { name?: string; result?: string }[] | undefined;
  const live = tools ? tools.find((x) => !x.result) ?? tools[tools.length - 1] : undefined;
  const text =
    data.kind === "plan" ? `Plan · ${(data.todos as unknown[] | undefined)?.length ?? 0} steps`
    : t ? toolPhrase(String(t.name ?? ""))
    : data.src ? String(data.alt || data.src)
    : typeof data.text === "string" ? data.text
    : live ? workingWords(tools as LiveTool[])
    : data.kind === "thinking-indicator" ? "Working…"
    : String(m.display ?? m.content ?? "");
  if (!text.trim()) return null;
  return (
    <div className="flex items-start gap-1.5 text-[11px] leading-snug text-muted-foreground whitespace-pre-wrap break-words" data-el="row-fallback" data-kind={data.kind} {...partAttr(data)}>
      {m.role === "user" ? "You: " : ""}
      {text}
    </div>
  );
}

/** A plugin's renderer: a plain block element it draws into (redrawn when the row's data changes). A throw is the row's. */
function DomRow({ renderer, data }: { renderer: RowRenderer; data: RowData }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [err, setErr] = useState<unknown>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !renderer.dom) return;
    let undo: void | (() => void);
    try {
      undo = renderer.dom(el, data);
    } catch (e) {
      setErr(e ?? new Error("the renderer threw"));
    }
    return () => {
      try {
        if (typeof undo === "function") undo();
      } catch {
        /* its cleanup's problem */
      }
      el.replaceChildren();
    };
  }, [renderer, data]);
  if (err) throw err;
  return <div ref={ref} data-el="row-plugin" data-kind={data.kind} data-renderer={renderer.id} {...partAttr(data)} />;
}

type ChainProps = { chain: readonly RowRenderer[]; props: object; data: RowData };
/** Draws the chain's first renderer; one that throws hands the row to the next, the last to the fallback row. */
class RowBoundary extends Component<ChainProps, { level: number; chain: readonly RowRenderer[]; data: RowData }> {
  state = { level: 0, chain: this.props.chain, data: this.props.data };
  static getDerivedStateFromProps(p: ChainProps, s: { level: number; chain: readonly RowRenderer[]; data: RowData }) {
    // Another renderer or another row: start again from the best one.
    return p.chain !== s.chain || p.data.message !== s.data.message || p.data.tool !== s.data.tool || p.data.todos !== s.data.todos ? { level: 0, chain: p.chain, data: p.data } : null;
  }
  static getDerivedStateFromError() {
    return null;
  }
  componentDidCatch(err: unknown) {
    const r = this.props.chain[this.state.level];
    if (r) noteRowFailure(r.id, err);
    console.warn(`[chat] row renderer ${r?.id ?? "fallback"} failed (${this.props.data.kind}):`, err);
    this.setState((s) => ({ level: s.level + 1 }));
  }
  render(): ReactNode {
    return drawRenderer(this.props.chain[this.state.level], this.props.props, this.props.data);
  }
}

function drawRenderer(r: RowRenderer | undefined, props: object, data: RowData): ReactNode {
  if (!r) return <FallbackRow data={data} />;
  if (r.dom) return <DomRow renderer={r} data={data} />;
  const C = r.component as ComponentType<object>;
  return <C {...props} />;
}

/** A row of the transcript (or of the live tail, ./tail.tsx): follows the registry live (a plugin's renderer on or off redraws it). */
export function Row({ kind, props, data }: { kind: string; props: object; data: RowData }) {
  useSyncExternalStore(subscribeRows, rowsVersion, rowsVersion);
  return <RowBoundary chain={chainFor(rowChain(kind), data)} props={props} data={data} />;
}

/** A part of a row (a tool call): the built-in draws as before (the row's own boundary covers it); a plugin's renderer
 *  gets a boundary of its own, so its throw falls back to the built-in for that part only. */
function Part({ chain, props, data }: ChainProps) {
  if (chain.length === 1 && chain[0]!.builtin) return <>{drawRenderer(chain[0], props, data)}</>;
  return <RowBoundary chain={chain} props={props} data={data} />;
}

/** A vault .html shown inline (in image syntax): its renderer, live. */
function InlineHtmlPart(props: { src: string; alt?: string; sizeHint?: string }) {
  useSyncExternalStore(subscribeRows, rowsVersion, rowsVersion);
  const data: RowData = { kind: "inline-html", src: props.src, alt: props.alt };
  return <Part chain={chainFor(rowChain("inline-html"), data)} props={props} data={data} />;
}
/** The app's own inline page. Its options (src/plugins/chat-rows/options.ts) decide: live in the chat or only a line
 *  that opens it in the viewer, whether it folds to that line while the viewer shows it, and its frame's size when the
 *  page asks none. */
function InlineHtmlRow({ src, alt, sizeHint }: { src: string; alt?: string; sizeHint?: string }) {
  return (
    <InlineHtmlFrame
      src={src}
      alt={alt}
      sizeHint={sizeHint}
      placement={rowOption<InlinePlacement>("inline-html", "placement")}
      foldInViewer={rowOption<boolean>("inline-html", "foldInViewer")}
      size={rowOption<string>("inline-html", "size")}
    />
  );
}


// A line said on a voice call looks like the thread around it (Carl, 2026-10-21): his is the bubble a typed one is, with
// no mic on it (Carl 12-26); the voice's own line (chats from before the voice was the agent) is agent text with a tiny
// mic. The mic sits in a box exactly one text line tall (13px type, leading-relaxed = 1.625em), centred on the first
// line; the text keeps at least that height, so an empty or "…" line, or one still streaming, never shifts it.
function VoiceLine({ message, cont, index }: { message: ChatMessage; cont: boolean; index?: number }) {
  if (message.role === "user") {
    return (
      <div className={cn(cont && "-mt-1")} data-el="voice-line" data-role="user">
        <UserBubble message={message} index={index} />
      </div>
    );
  }
  return (
    <div className={cn("w-full flex items-start gap-1.5 text-[13px] leading-relaxed", cont && "-mt-1")} data-el="voice-line" data-role={message.role} {...rowAttr(index)}>
      <span className="flex h-[1.625em] w-2.5 shrink-0 items-center" data-el="voice-mic">
        <Mic className="block h-2.5 w-2.5 text-muted-foreground/70" aria-label="said aloud" />
      </span>
      <div className="min-w-0 flex-1 min-h-[1.625em]">
        <Markdown source={message.display ?? message.content} profile="chat" components={chatComponents} />
      </div>
    </div>
  );
}

// The agent's work on something Carl said on a call (server/voice.ts Ask), shown as its own — one agent (Carl,
// 2026-10-22: "we are all one agent"): working (a spinner, the time it has run), then the tools it ran and what
// came back, collapsed like a tool row; the spoken reply is the line after it. Never a "voice asked" row.
function VoiceAskRow({ ask, index }: { ask: NonNullable<ChatMessage["voiceAsk"]>; index?: number }) {
  const line = ask.result.replace(/\s+/g, " ").trim();
  // Handed over and still working: said at once (Carl, 2026-10-22: no feedback until the result read as nothing
  // happening) — a spinner, what was asked, and how long it has run; the result replaces it in place.
  if (ask.running) {
    return (
      <div data-el="voice-ask" data-running="1" {...rowAttr(index)} className="flex items-center gap-1.5 text-[11px] text-muted-foreground min-w-0">
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
        <span className="shrink-0">Working</span>
        <span className="truncate opacity-80">· {ask.request}</span>
        {ask.startedAt ? <Elapsed since={ask.startedAt} /> : null}
      </div>
    );
  }
  return (
    <OpenRow index={index} part="voice-ask" className="group" attrs={{ "data-el": "voice-ask", ...rowAttr(index) }}>
      <summary className={cn("flex items-center gap-1.5 text-[11px] cursor-pointer hover:text-foreground list-none select-none min-w-0", ask.failed ? "text-destructive/90" : "text-muted-foreground")}>
        <ChevronDown className="h-3 w-3 shrink-0 transition-transform group-open:rotate-0 -rotate-90" />
        <Wrench className="h-3 w-3 shrink-0" />
        <span className="shrink-0">{ask.failed ? "Couldn't finish" : `Worked${ask.ms ? ` ${workedFor(ask.ms)}` : ""}`}</span>
        <span className="truncate opacity-80">· {ask.failed ? line : ask.tools?.length ? ask.tools.join(", ") : ask.request}</span>
      </summary>
      <div className="mt-2 space-y-1.5 pl-4 border-l border-border text-[11.5px]">
        <div className="text-muted-foreground">
          <span className="font-medium">You said:</span> {ask.request}
        </div>
        <div className="prose-chat text-foreground/90">
          <Markdown source={ask.result || "(nothing came back)"} profile="chat" components={chatComponents} />
        </div>
      </div>
    </OpenRow>
  );
}

// A background job that ended: one quiet row like a tool row ("Job finished · safety copies"), an x when
// it failed; its last output lines when opened. (The agent gets the whole wake: exit code and output.)
function JobRow({ job, index }: { job: NonNullable<ChatMessage["job"]>; index?: number }) {
  // A background task's end: the row only (the agent's next message tells the result).
  const icon: NoticeIcon = job.failed ? "x" : job.status === "finished" ? "check" : "clock";
  if (job.task) return <BoxLine icon={icon} text={`Background task ${job.status} · ${job.name}`} attrs={{ "data-el": "task-end", "data-failed": job.failed ? "1" : "0", ...rowAttr(index) }} />;
  const Icon = NOTICE_ICONS[icon];
  return (
    <OpenRow index={index} part="job" className="group" attrs={{ "data-el": "job-end", ...rowAttr(index) }}>
      <summary className="flex items-center gap-1.5 text-[11px] text-muted-foreground cursor-pointer hover:text-foreground list-none select-none min-w-0" title={job.id}>
        <ChevronDown className="h-3 w-3 shrink-0 transition-transform group-open:rotate-0 -rotate-90" />
        <Icon className="h-3 w-3 shrink-0" data-icon={icon} />
        <span className="shrink-0">Job {job.status}</span>
        <span className="truncate opacity-80">· {job.name}</span>
      </summary>
      <pre className="mt-2 pl-4 border-l border-border text-[11px] text-muted-foreground whitespace-pre-wrap break-all font-mono">{job.output || "(no output)"}</pre>
    </OpenRow>
  );
}

/** "for 34 s", "for 2 min". */
const workedFor = (ms: number) => (ms < 90_000 ? `for ${Math.max(1, Math.round(ms / 1000))} s` : `for ${Math.round(ms / 60_000)} min`);

/** "0:12": how long something has run, ticking each second. */
function Elapsed({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  return <span className="shrink-0 tabular-nums opacity-70">{`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`}</span>;
}

const tokens = (n: number) => (n >= 1000 ? `${+(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));
/** A compaction says it compacted, with the runtime's own sizes when it gave them ("182k → 14.2k tokens"); a roll-over
 *  reads as before. */
export function dividerLabel(m: ChatMessage): string {
  const c = m.compaction;
  if (!c || m.rollover) return COMPACTION_DIVIDER_TEXT;
  const sizes = c.before && c.after ? ` · ${tokens(c.before)} → ${tokens(c.after)} tokens` : c.before ? ` · from ${tokens(c.before)} tokens` : "";
  return `Conversation compacted${sizes}`;
}

// Where the earlier conversation was summarized: one quiet line. A compaction says it all there; only an old roll-over,
// which carries a recap, opens.
function CompactionDivider({ message, index }: { message: ChatMessage; index?: number }) {
  if (!message.rollover) {
    return (
      <div data-el="divider" {...rowAttr(index)} className="py-2 text-center text-[11px] text-muted-foreground">
        <span className="italic">{dividerLabel(message)}</span>
      </div>
    );
  }
  return (
    <OpenRow index={index} part="divider" className="group py-2" attrs={{ "data-el": "divider", ...rowAttr(index) }}>
      <summary className="flex items-center justify-center gap-2 text-[11px] text-muted-foreground cursor-pointer hover:text-foreground list-none select-none">
        <ChevronDown className="h-3 w-3 transition-transform group-open:rotate-0 -rotate-90" />
        <span className="italic">{dividerLabel(message)}</span>
      </summary>
      <div className="mt-2 pl-4 border-l border-border prose-chat text-[12px] text-muted-foreground">
        <Markdown source={dividerSummary(message)} profile="chat" components={chatComponents} />
      </div>
    </OpenRow>
  );
}

// Compact visual of the agent's current plan. Shows one row per todo,
// uses different glyphs/styles for pending / in_progress / completed.
// The agent maintains this list via the TodoWrite tool.
export function AgentTodoList({ todos, done: whenDone = "line" }: { todos: TodoItem[]; done?: PlanDone }) {
  const done = todos.filter((t) => t.status === "completed").length;
  const [open, setOpen] = useState(false);
  // Every step done: one quiet line (click for the steps), or nothing, or the steps as they are (the plan's `done`).
  if (planDone(todos) && whenDone === "hidden") return null;
  if (planDone(todos) && !open && whenDone === "line") {
    return (
      <button data-offer="app/chat-rows.toolRows"
        onClick={() => setOpen(true)}
        data-el="todos-done"
        className="flex items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground"
        title="Show the plan's steps"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-600/70" />
        Plan · {done}/{todos.length} done
      </button>
    );
  }
  return (
    <div className="rounded-md border border-border/60 bg-muted/30 p-2.5 space-y-1" data-el="todos">
      <div className="flex items-center justify-between text-[10.5px] text-muted-foreground">
        <span>Plan</span>
        <span className="font-mono">
          {done}/{todos.length}
        </span>
      </div>
      <ul className="space-y-0.5">
        {todos.map((t, i) => {
          const label =
            t.status === "in_progress" && t.activeForm ? t.activeForm : t.content;
          return (
            <li
              key={i}
              className="flex items-start gap-2 text-[12px] leading-relaxed"
            >
              <span
                className={cn(
                  "mt-[5px] h-2 w-2 shrink-0 rounded-full",
                  t.status === "completed" && "bg-emerald-600",
                  t.status === "in_progress" && "bg-primary animate-pulse",
                  t.status === "pending" && "bg-muted-foreground/40",
                )}
              />
              <span
                className={cn(
                  "min-w-0 flex-1",
                  t.status === "completed" && "line-through text-muted-foreground",
                  t.status === "in_progress" && "text-foreground",
                  t.status === "pending" && "text-muted-foreground",
                )}
              >
                {label}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}


// ---------------------------------------------------------------- the built-in layer

registerBuiltin("divider", CompactionRow);
registerBuiltin("job", JobEndRow);
registerBuiltin("working", WorkingRow);
registerBuiltin("notice", NoticeRow);
registerBuiltin("voice-ask", VoiceAskMessageRow);
registerBuiltin("voice", VoiceMessageRow);
registerBuiltin("user", UserBubble);
registerBuiltin("assistant", AssistantBubble);
registerBuiltin("steps", StepsRun);
registerBuiltin("tool-call", ToolCallRow);
registerBuiltin("plan", PlanCardRow);
registerBuiltin("inline-html", InlineHtmlRow);
registerRowOptions("plan", planOptionDefs);
registerRowOptions("inline-html", inlineHtmlOptionDefs);
