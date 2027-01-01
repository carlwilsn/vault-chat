/** Some native webviews expose copied browser images as HTML instead of File
 * items. Keep only inline supported pixels; never load a clipboard URL. */
export function clipboardImageDataUrls(sources: readonly string[]): string[] {
  return [...new Set(sources.filter(src =>
    src.length <= 20 * 1024 * 1024 && /^data:image\/(png|jpeg|gif|webp);base64,[a-zA-Z0-9+/]+={0,2}$/.test(src)
  ))].slice(0, 8);
}

/** What a paste carries beside plain text: pictures (as files, or inline in copied HTML) and other files. Empty: plain text,
 * left to the text box. Read at once: clipboardData is invalid as soon as the paste handler returns. */
export function pastedParts(data: DataTransfer): { blobs: File[]; inline: string[]; others: File[] } {
  const blobs: File[] = [];
  const others: File[] = [];
  for (const item of Array.from(data.items)) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (!file) continue;
    if (item.type.startsWith("image/")) blobs.push(file);
    else others.push(file);
  }
  // Some native webviews expose copied browser images as HTML, not Files.
  // Parse only to extract inline pixels; no clipboard markup/URLs are rendered.
  const html = blobs.length || others.length ? "" : data.getData("text/html");
  // A detached template stays inert (including remote img/iframe resources).
  const clipboard = document.createElement("template");
  if (html.length <= 20 * 1024 * 1024) clipboard.innerHTML = html;
  const inline = clipboardImageDataUrls(Array.from(clipboard.content.querySelectorAll("img"), (img) => img.getAttribute("src") ?? ""));
  return { blobs, inline, others };
}

/** Pasted picture files as data URLs. */
export async function blobDataUrls(blobs: readonly Blob[]): Promise<string[]> {
  const urls = await Promise.all(
    blobs.map(
      (b) =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(b);
        }),
    ),
  );
  return urls.filter(Boolean);
}

/** File-backed chat media. The supplied box reader is bound to this conversation's log owner;
 * proof paths already contain their original proof/call identity. */
export async function readChatImage<T = ArrayLike<number>>(
  path: string, vault: string | null,
  files: readonly { name: string; path: string; is_dir: boolean }[],
  io: {
    /** What the picture is here: its bytes, or (a video, a sound) an address that streams it. */
    local: (path: string) => Promise<T>;
    box: () => Promise<((path: string) => Promise<T | null>) | null>;
    /** Why the box gave nothing. */
    failed?: (e: unknown) => void;
  },
): Promise<{ path: string; bytes: T } | null> {
  // An explicit Windows path names a client asset, never a Linux server path.
  // Keep the existing native read guard; never remap it to a box/private path.
  if (/^[a-zA-Z]:[\\/]/.test(path)) {
    try { return { path, bytes: await io.local(path) }; } catch { return null; }
  }
  // A box conversation's media is made on the box. Never read the laptop's
  // same-named file first, nor hide an HTTP denial by displaying another image.
  try {
    const box = await io.box();
    if (box) {
      const bytes = await box(path.replace(/^\.\/+/, ""));
      return bytes ? { path, bytes } : null;
    }
  } catch (e) { io.failed?.(e); return null; }
  const absolute = /^([a-zA-Z]:[\/\\]|[\/\\])/.test(path);
  if (!absolute && !vault) return null;
  const primary = absolute ? path : `${vault}${vault?.includes("\\") ? "\\" : "/"}${path.replace(/^\.\/+/, "")}`;
  const candidates = [primary];
  // Basename recovery is only for local-only chat, never box proof identities.
  if (!absolute) {
    const name = path.split(/[\/\\]/).pop();
    for (const f of files.filter(f => !f.is_dir && f.name === name).slice(0, 5)) {
      if (!candidates.includes(f.path)) candidates.push(f.path);
    }
  }
  for (const candidate of candidates) {
    try { return { path: candidate, bytes: await io.local(candidate) }; } catch { /* next */ }
  }
  return null;
}
