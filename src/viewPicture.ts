// A picture of a public page, which lives in the desktop shell's native view (src-tauri/src/web_embed.rs): the view's own
// picture (web_embed_picture: WebView2's CapturePreview), as the browser draws it. Where there is none (an app installed
// before that command, a view hidden under a menu or in the background, a Mac) the page draws itself as our own pages do
// (src/pageSnap.ts), run in it by the app: right in its layout, text and canvases, without other sites' images.
// A key or token shown in plain text is covered in either.
import { invoke } from "@tauri-apps/api/core";
import { inOrder } from "./inlineWeb";
import { answerOf, driveScript } from "./webDrive";
import { LOOK_WIDTH, selfDrawStart, selfDrawTake, type Look } from "./pageSnap";

type Seen = { view: { width: number; height: number }; secrets: number[][] };
/** A picture, and the size of the page's view in its own pixels. */
export type ViewPicture = { url: string; view: Seen["view"]; /** the page drew it itself */ own: boolean };

/** The shell answers within 3 s, or this is not waited for. */
const SHELL_MS = 4_000;
const OWN_MS = 3_000;
const PNG = "data:image/png;base64,";
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const run = (id: string, js: string) => inOrder(id, () => invoke<string>("web_embed_eval", { id, js }));

async function seen(id: string): Promise<Seen> {
  const a = answerOf(await run(id, driveScript({ op: "secrets" })));
  const v = a?.view as Seen["view"] | undefined;
  if (!a || !Array.isArray(a.secrets) || !v || !(v.width > 0) || !(v.height > 0)) throw new Error("the page did not answer (it may be between pages)");
  return { view: { width: v.width, height: v.height }, secrets: (a.secrets as unknown[]).filter((r): r is number[] => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite)) };
}

async function ownPicture(id: string, width?: number): Promise<string | null> {
  const n = `v${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  await run(id, selfDrawStart(n, width));
  for (const end = Date.now() + OWN_MS; Date.now() < end; ) {
    await sleep(80);
    const r = answerOf(await run(id, selfDrawTake(n)));
    if (r) return typeof r.dataUrl === "string" && r.dataUrl.startsWith(PNG) && r.dataUrl.length < 12_000_000 ? r.dataUrl : null;
  }
  return null;
}

async function drawn(url: string, width: number | undefined, at: Seen[]): Promise<string> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement("canvas");
  const { view } = at[0]!;
  c.width = width ?? img.naturalWidth;
  c.height = Math.max(1, Math.round((c.width * img.naturalHeight) / img.naturalWidth));
  const g = c.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(img, 0, 0, c.width, c.height);
  const k = c.width / view.width;
  g.fillStyle = "#888";
  for (const s of at) for (const [x, y, w, h] of s.secrets) g.fillRect(x! * k, y! * k, w! * k, h! * k);
  return c.toDataURL("image/png");
}

/** The page in view `id` as it is now; width: a small picture, no wider than that or than its view. A string: why not. */
export async function viewPicture(id: string, width?: number): Promise<ViewPicture | string> {
  try {
    const before = await seen(id);
    const w = width ? Math.min(width, before.view.width) : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const png = await Promise.race([invoke<string>("web_embed_picture", { id }).catch(() => null), new Promise<null>((r) => (timer = setTimeout(() => r(null), SHELL_MS)))]);
    clearTimeout(timer);
    const raw = png ? PNG + png : await ownPicture(id, w);
    if (!raw) return "the page's view gave no picture, and the page could not draw itself";
    // (Asked before and after: one that moved meanwhile is covered where it was and where it is.)
    const after = await seen(id);
    return { url: await drawn(raw, w, [before, after]), view: before.view, own: !png };
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** A step's picture (webPage look) of a public page, as src/pageSnap.ts lookAt gives one of ours. */
export async function lookAtView(id: string): Promise<Look | string> {
  const p = await viewPicture(id, LOOK_WIDTH);
  if (typeof p === "string") return p;
  return {
    data: p.url.slice(PNG.length),
    mimeType: "image/png",
    scale: Math.max(1, Math.round((p.view.width / LOOK_WIDTH) * 100) / 100),
    ...(p.own ? { note: "drawn by the page itself: other sites' images and frames may be missing" } : {}),
  };
}
