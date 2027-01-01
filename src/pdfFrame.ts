// What the view shows of a PDF while a voice speaks of a place in it (./PdfView.tsx): a page made to be looked at (a slide, a
// figure) stands there whole and alone, and the mark does the pointing; only for what is too small to read so does the view go
// closer, within that page. A page of running text has no such whole: it is scrolled as it is read (./voiceMark.ts).

/** All in CSS pixels at zoom 1, but `area` (parts of the page: x, y, w, h). `chars`: how much is written on it. */
export type Look = { page: { w: number; h: number }; chars: number; view: { w: number; h: number }; area: number[] | null; /** how tall the letters spoken of are; null: none known */ letters: number | null; fill?: boolean };

/** Letters smaller than this on screen are too small to read; brought closer, they are this tall. */
export const SMALL = 9;
const CLOSE = 13;
/** This much writing on an upright page is a text to be read, not a picture. */
const TEXT = 700;
const MARGIN = 12;

/** The zoom at which all of the page is in view. */
export const wholeZoom = (l: Pick<Look, "page" | "view">): number => Math.min((l.view.w - 2 * MARGIN) / l.page.w, (l.view.h - 2 * MARGIN) / l.page.h);

/** Made to be looked at as a whole: wider than tall, or hardly a word on it and not made much smaller by it than its width allows
 *  (a scanned text has no words to count). */
export function isPicture(l: Pick<Look, "page" | "view" | "chars">): boolean {
  if (l.page.w >= l.page.h) return true;
  return l.chars < TEXT && wholeZoom(l) >= 0.6 * ((l.view.w - 2 * MARGIN) / l.page.w);
}

/** The zoom for what is spoken of: the whole page, or closer. */
export function lookZoom(l: Look): { zoom: number; close: boolean } {
  const whole = wholeZoom(l);
  if (!l.area) return { zoom: whole, close: false };
  const [, , w, h] = l.area as [number, number, number, number];
  const fits = Math.min((l.view.w * 0.94) / (l.page.w * w), (l.view.h * 0.8) / (l.page.h * h));
  let zoom = whole;
  if (l.fill) zoom = Math.min(fits, 2 * Math.max(1, whole));
  // (All of it in view, unless it is then still too small: then its beginning.)
  else if (l.letters && l.letters * whole < SMALL) zoom = Math.max(Math.min(CLOSE / l.letters, fits), SMALL / l.letters);
  return zoom > whole * 1.1 ? { zoom, close: true } : { zoom: whole, close: false };
}

/** Where the page's edge stands from the view's, one way: in the middle when it all fits, else `from`..`to` of it in the middle (its
 *  beginning, when that does not fit) and nothing beyond the page in view. */
export function edge(page: number, view: number, from: number, to: number): number {
  if (page <= view) return (view - page) / 2;
  const at = to - from > view ? from - MARGIN : (from + to - view) / 2;
  return -Math.max(0, Math.min(page - view, at));
}
