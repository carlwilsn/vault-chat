// A notebook's plot on the dark page: the white page it was saved on goes, its black ink (axes, words, black lines) turns
// light, its colours stay as they are. Only for a plot that is ink and full colours on a white page; a picture, a
// heatmap, grey or pale areas, or colours too dark to see on the page keep their own white (null): recolouring would
// change what they say.

const INK = 222;

/** The plot's pixels (RGBA) for the dark page, or null: leave it on white. `px` is not changed. */
export function inkOnDark(px: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray<ArrayBuffer> | null {
  const n = width * height;
  if (!n) return null;
  // R draws its words with coloured fringes (for the screen's subpixels): colour found only against black ink is ink.
  const hi = (at: number) => Math.max(px[at]!, px[at + 1]!, px[at + 2]!);
  const tint = (at: number) => hi(at) - Math.min(px[at]!, px[at + 1]!, px[at + 2]!);
  let tinted = 0, beside = 0;
  for (let i = 0; i < n && tinted < n * 0.005; i++) {
    if (tint(i * 4) < 12 || px[i * 4 + 3] !== 255) continue;
    tinted++;
    const inked = (d: number) => i + d >= 0 && i + d < n && hi((i + d) * 4) < 128 && tint((i + d) * 4) < 40;
    if ([-1, 1, -width, width, -width - 1, -width + 1, width - 1, width + 1].some(inked)) beside++;
  }
  const black = tinted < n * 0.005 && beside >= tinted * 0.95;
  const out = new Uint8ClampedArray(n * 4);
  let white = 0, edge = 0, edgeWhite = 0, between = 0, pale = 0, colour = 0, darkColour = 0;
  for (let i = 0; i < n; i++) {
    const at = i * 4;
    // (Saved with no page of its own, it is seen on white everywhere else.)
    const seen = px[at + 3]! / 255;
    const over = (c: number) => c * seen + 255 * (1 - seen);
    const r = over(px[at]!), g = over(px[at + 1]!), b = over(px[at + 2]!);
    const lo = Math.min(r, g, b), strength = black ? 0 : Math.max(r, g, b) - lo;
    const x = i % width, y = (i / width) | 0;
    const isWhite = lo >= 250;
    if (isWhite) white++;
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) edge++, isWhite && edgeWhite++;
    if (strength >= 60) {
      colour++;
      if (0.2126 * (r / 255) ** 2.2 + 0.7152 * (g / 255) ** 2.2 + 0.0722 * (b / 255) ** 2.2 < 0.09) darkColour++;
    } else if (!isWhite && lo > 40) {
      between++; // grey or pale: the soft edges of ink, or an area that means something
      if (strength >= 12 && lo > 150) pale++; // a tint: on the dark page it would stand out where it was faint
    }
    const keep = Math.min(1, Math.max(0, (strength - 12) / 48));
    const ink = 1 - lo / 255;
    const a = keep + (1 - keep) * ink;
    if (a <= 0) continue;
    const mix = (c: number) => (keep * c + (1 - keep) * ink * INK) / a;
    out[at] = mix(r);
    out[at + 1] = mix(g);
    out[at + 2] = mix(b);
    out[at + 3] = a * 255;
  }
  const plain = edgeWhite >= edge * 0.98 && white >= n * 0.25 && between <= n * 0.06 && pale <= colour * 0.1 && darkColour <= colour * 0.1;
  return plain ? out : null;
}

/** The same for an image's address, as a new address; null: show it as it is. */
export async function plotOnDark(src: string): Promise<string | null> {
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext("2d", { willReadFrequently: true });
    if (!g) return null;
    g.drawImage(img, 0, 0);
    const out = inkOnDark(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
    if (!out) return null;
    g.putImageData(new ImageData(out, c.width, c.height), 0, 0);
    return c.toDataURL("image/png");
  } catch {
    return null;
  }
}
