export type FileKind =
  | "markdown"
  | "notebook"
  | "pdf"
  | "tex"
  | "html"
  | "image"
  | "video"
  | "unsupported"
  | "code";

const IMAGE_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp", "tif", "tiff", "heic", "svg",
]);

// What the app's player plays (src/VideoPlayer.tsx), streamed, never read whole. WebView2
// natively decodes H.264/AAC, so the common extensions Just Work; exotic
// codecs (HEVC, AV1) may fail to decode and the player will show its
// built-in error state.
const VIDEO_EXTS = new Set([
  "mp4", "mov", "m4v", "webm", "mkv",
]);

// Binary formats we don't display inline. Falls through to
// UnsupportedView + "open with default app".
/** Sound alone: the same player, without a picture. */
const AUDIO_EXTS = new Set(["mp3", "wav", "flac", "ogg", "oga", "opus", "m4a", "aac"]);
export function isAudio(path: string): boolean {
  return AUDIO_EXTS.has(/\.([a-z0-9]+)(?:[?#].*)?$/i.exec(path)?.[1]?.toLowerCase() ?? "");
}

/** In image syntax (`![label](clip.mp4)`, a chat or a note), what the app's player plays. */
export const isPlayable = (src: string | undefined): src is string => !!src && !/^data:/i.test(src) && fileKind(src.replace(/[?#].*$/, "")).kind === "video";

const UNSUPPORTED_EXTS = new Set([
  "avi", "wmv", "flv",
  "wma",
  "zip", "rar", "7z", "tar", "gz", "xz", "bz2", "tgz",
  "docx", "doc", "xlsx", "xls", "pptx", "ppt", "odt", "ods", "odp",
  "psd", "ai", "sketch", "fig",
  "dmg", "msi", "deb", "rpm", "iso", "jar", "app",
  "db", "sqlite", "sqlite3",
]);

export function fileKind(path: string): { kind: FileKind; ext: string } {
  const dot = path.lastIndexOf(".");
  const ext = dot > 0 ? path.slice(dot + 1).toLowerCase() : "";
  if (ext === "md" || ext === "markdown") return { kind: "markdown", ext };
  if (ext === "ipynb") return { kind: "notebook", ext };
  if (ext === "pdf") return { kind: "pdf", ext };
  if (ext === "tex") return { kind: "tex", ext };
  if (ext === "html" || ext === "htm") return { kind: "html", ext };
  if (IMAGE_EXTS.has(ext)) return { kind: "image", ext };
  if (VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)) return { kind: "video", ext };
  if (UNSUPPORTED_EXTS.has(ext)) return { kind: "unsupported", ext };
  return { kind: "code", ext };
}

// True for any file we should not try to load as UTF-8 text. Used by the
// file opener to short-circuit the read and let the viewer show a stub.
export function isUnreadableAsText(path: string): boolean {
  const { kind } = fileKind(path);
  return (
    kind === "pdf" ||
    kind === "image" ||
    kind === "video" ||
    kind === "unsupported"
  );
}
