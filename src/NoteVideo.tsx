import { createElement, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { VideoPlayer } from "./VideoPlayer";
import { boxFileWhy } from "./boxChat";
import { mediaUrlAt } from "./boxFiles";
import { changedRev, useChangedFiles } from "./changedFiles";
import { isAudio } from "./fileKind";

type Props = {
  /** The file; null: `src` is a web address. */
  path: string | null;
  src: string;
  alt?: string;
  /** What it shows may have another height now. */
  onSize?: () => void;
};

/** A video or a sound in a note's image syntax (edit mode: src/livePreview.ts VideoWidget; view mode: the viewer's image
 *  renderer): the player a chat shows, streaming this disk's file or, until the sync brings it, the box's. */
export function NoteVideo({ path, src, alt, onSize }: Props) {
  const rev = useChangedFiles((s) => (path ? changedRev(s, path) : 0));
  const [url, setUrl] = useState<string | null>(path ? null : src);
  const [failed, setFailed] = useState("");
  const el = useRef<HTMLSpanElement>(null);
  const kind = isAudio(src) ? "audio" : "video";

  useEffect(() => {
    // One he has started is left alone when its file lands or changes.
    if (!path || el.current?.querySelector("video")?.currentTime) return;
    let gone = false;
    void (async () => {
      // The box may not answer for a moment: asked again, as a chat does.
      for (const wait of [0, 1000, 3000, 8000]) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        if (gone) return;
        try {
          const at = await mediaUrlAt(path);
          // (A file written again is another address.)
          if (!gone) setUrl(rev ? `${at}#${rev}` : at);
          return;
        } catch (e) {
          if (gone) return;
          const why = boxFileWhy(e);
          setUrl(null);
          setFailed(why ? `can't show ${src}: ${why}` : `${kind} not found: ${src}`);
          if (!why) return;
        }
      }
    })();
    return () => void (gone = true);
  }, [path, src, kind, rev]);

  useEffect(() => onSize?.(), [url, failed, onSize]);

  return (
    <span ref={el} onLoadedMetadata={onSize}>
      {url ? (
        <VideoPlayer
          src={url}
          stateId={path ?? src}
          title={alt}
          audio={kind === "audio"}
          dataEl="note-video"
          onError={() => {
            setUrl(null);
            setFailed(`can't show ${src}: this app can't play it (its format, or the connection to it)`);
          }}
        />
      ) : failed ? (
        <span className="text-muted-foreground italic text-[12px] border border-dashed border-border/60 rounded px-1.5 py-0.5 inline-block" data-el="video-missing">
          {failed}
          {alt ? ` (${alt})` : ""}
        </span>
      ) : null}
    </span>
  );
}

/** NoteVideo in an element of its own (the live editor's widget). */
export function mountNoteVideo(el: HTMLElement, props: Props): { unmount(): void } {
  const root = createRoot(el);
  root.render(createElement(NoteVideo, props));
  return root;
}
