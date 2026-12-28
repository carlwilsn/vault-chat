// The pictures that go with a Ctrl+K question, so the agent sees what Carl is asking about: the images on the
// lines he selected (the editor shows those lines as source, so they are not on screen as images), and every image, open
// image file and PDF page his pane shows now, read off the screen (src/screenLook.ts). Files are read as the note's own
// image widgets read them, and only inside the vault.
import { fitCapture } from "../../activity";
import { imageBlobUrl, resolveImageSrc } from "../../livePreview";
import { drawPicture, focusedPane, imageKey, MAX_LOOK_IMAGES, picturesInPane, type LookEl } from "../../screenLook";
import type { CapturedExtra } from "./request";

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
/** `![alt](src "title")` and `![[src|alt]]`. */
const IMAGE_REF = /!\[[^\]\n]*\]\((<[^>\n]+>|[^)\n]+?)\)|!\[\[([^\]\n|#]+)[^\]\n]*\]\]/g;

/** The file's path in the vault, or null: outside it, or in its private folder (.vault-chat, but for pasted images). */
export function inVault(vault: string, path: string): string | null {
  const drive = /^[a-z]:/i.test(vault);
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const v = norm(vault), p = norm(path);
  const under = drive ? p.toLowerCase().startsWith(v.toLowerCase() + "/") : p.startsWith(v + "/");
  if (!under) return null;
  const rel = p.slice(v.length + 1);
  if (rel.split("/").some((x) => x === ".." || x === ".git")) return null;
  return /(^|\/)\.vault-chat\//.test(rel) && !/^\.vault-chat\/(captures|attachments)\//.test(rel) ? null : rel;
}

/** The image files named on the lines the selection (or the cursor) is on. */
export function imagesOnLines(doc: { text: string; from: number; to: number }, file: string): string[] {
  const start = doc.text.lastIndexOf("\n", doc.from - 1) + 1;
  const nl = doc.text.indexOf("\n", doc.to);
  const out = new Set<string>();
  for (const m of doc.text.slice(start, nl < 0 ? undefined : nl).matchAll(IMAGE_REF)) {
    const src = (m[1] ?? m[2]!).trim().replace(/\s+"[^"]*"$/, "").replace(/^<|>$/g, "");
    if (!/^(https?|data|blob):/i.test(src)) out.add(resolveImageSrc(file, src));
  }
  return [...out].filter((p) => IMAGE_FILE.test(p));
}

/** An image file's picture. */
async function readPicture(path: string): Promise<string> {
  const img = document.createElement("img");
  img.src = await imageBlobUrl(path);
  return drawPicture(img as unknown as LookEl);
}

/** A vault image as a picture on the box (the agent's way to what Carl pastes). */
export async function vaultPicture(vault: string, path: string): Promise<CapturedExtra> {
  const abs = path.replace(/\\/g, "/").startsWith(`${vault}/`) ? path : `${vault}/${path.replace(/^\.?\//, "")}`;
  const rel = inVault(vault, abs);
  if (!rel || !IMAGE_FILE.test(rel)) throw new Error(`${path} is not an image in the vault`);
  return { imageDataUrl: await readPicture(abs), sourcePath: rel, caption: rel };
}

export type AskImagesFrom = {
  vault: string;
  file: string | null;
  doc?: { text: string; from: number; to: number };
  /** Files he @mentioned. */
  mentioned?: string[];
  /** Pictures this box already sent (their keys): never twice. */
  given: Set<string>;
};

/** The pictures for this question, each fit for a model request; what cannot be read is left out. */
export async function askImages(o: AskImagesFrom): Promise<CapturedExtra[]> {
  const out: CapturedExtra[] = [];
  const add = async (dataUrl: string, caption: string) => {
    const key = imageKey(dataUrl);
    if (o.given.has(key) || out.length >= MAX_LOOK_IMAGES) return;
    o.given.add(key);
    out.push({ imageDataUrl: await fitCapture(dataUrl), caption });
  };
  const files = [
    ...(o.mentioned ?? []).filter((p) => IMAGE_FILE.test(p)).map((p) => [p, "mentioned with @"] as const),
    ...(o.doc && o.file ? imagesOnLines(o.doc, o.file).map((p) => [p, "on the selected line(s)"] as const) : []),
  ];
  for (const [path, why] of files) {
    const rel = inVault(o.vault, path);
    if (!rel || out.length >= MAX_LOOK_IMAGES) continue;
    try {
      await add(await readPicture(path), `${rel} (${why})`);
    } catch (e) {
      console.warn("[ask] image not attached:", rel, e);
    }
  }
  const pane = focusedPane(o.file);
  if (pane && out.length < MAX_LOOK_IMAGES) {
    const shown = pane.getAttribute("data-file") ?? "";
    const name = inVault(o.vault, shown) ?? shown.split(/[\\/]/).pop();
    for (const im of (await picturesInPane(pane)).images) await add(im.dataUrl, `${im.label}, on screen now in ${name}`);
  }
  return out;
}
