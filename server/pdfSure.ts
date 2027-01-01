// Whether a page of a PDF can be said from its text layer alone: only when that text is all there is on the page. A picture, a
// drawing, a table, handwriting, a scan, a formula set in pieces, columns out of order: its text says less than the page
// shows, or says it wrong, and it has to be looked at (server/model/voice.ts say). No kinds of page are told apart: what is
// drawn is held against what is written.
type Box = [number, number, number, number];
const mul = (a: number[], b: number[]): number[] => [a[0]! * b[0]! + a[2]! * b[1]!, a[1]! * b[0]! + a[3]! * b[1]!, a[0]! * b[2]! + a[2]! * b[3]!, a[1]! * b[2]! + a[3]! * b[3]!, a[0]! * b[4]! + a[2]! * b[5]! + a[4]!, a[1]! * b[4]! + a[3]! * b[5]! + a[5]!];
const boxOf = (m: number[], x0: number, y0: number, x1: number, y1: number): Box => {
  const p = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => [m[0]! * x! + m[2]! * y! + m[4]!, m[1]! * x! + m[3]! * y! + m[5]!]);
  const xs = p.map((q) => q[0]!), ys = p.map((q) => q[1]!);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
/** More of the page than this drawn beside its text: something to see. */
const DRAWN = 0.004;

/** What there is on a page beside its text ("": nothing: its text can be said as it is). */
export async function beside(page: any, ops: Record<string, number>): Promise<string> {
  const [px0, py0, px1, py1] = page.view as Box;
  const W = px1 - px0, H = py1 - py0;
  const items = ((await page.getTextContent()).items as any[]).filter((i) => typeof i.str === "string" && i.str.trim());
  const letters = items.reduce((n, i) => n + (i.str.match(/\p{L}/gu)?.length ?? 0), 0);
  const list = await page.getOperatorList();
  let m = [1, 0, 0, 1, 0, 0];
  const st: number[][] = [];
  const drawn: Box[] = [];
  const add = (b: Box) => {
    const c: Box = [Math.max(b[0], px0), Math.max(b[1], py0), Math.min(b[2], px1), Math.min(b[3], py1)];
    const w = c[2] - c[0], h = c[3] - c[1];
    // A rule, an underline, a frame's side; the page's own ground.
    if (w <= 0 || h <= 0 || Math.min(w, h) < 1.5 || (w > W * 0.95 && h > H * 0.95 && letters > 40)) return;
    drawn.push(c);
  };
  list.fnArray.forEach((f: number, i: number) => {
    const a = list.argsArray[i];
    if (f === ops.save) st.push(m);
    else if (f === ops.restore) m = st.pop() ?? m;
    else if (f === ops.transform) m = mul(m, a);
    else if (f === ops.paintFormXObjectBegin) (st.push(m), a?.[0] && (m = mul(m, a[0])));
    else if (f === ops.paintFormXObjectEnd) m = st.pop() ?? m;
    else if (f === ops.paintImageXObject || f === ops.paintInlineImageXObject || f === ops.paintImageMaskXObject) add(boxOf(m, 0, 0, 1, 1));
    else if (f === ops.constructPath && a?.[2]?.length === 4 && a[0] !== ops.endPath && a[0] !== ops.clip && a[0] !== ops.eoClip) add(boxOf(m, a[2][0], a[2][1], a[2][2], a[2][3]));
  });
  if (!letters) return drawn.length ? "no text" : "";
  // What is drawn, on a grid of the page; what lies under its text (a highlight, a box round a paragraph) counts too: it is seen.
  const N = 100, grid = new Uint8Array(N * N);
  for (const b of drawn) for (let y = Math.floor(((b[1] - py0) / H) * N); y <= Math.min(N - 1, ((b[3] - py0) / H) * N); y++) for (let x = Math.floor(((b[0] - px0) / W) * N); x <= Math.min(N - 1, ((b[2] - px0) / W) * N); x++) grid[y * N + x] = 1;
  if (grid.reduce((n, v) => n + v, 0) / (N * N) > DRAWN) return "something drawn";
  // Its text in lines: pieces above or below the line they belong to (a power, an index, a fraction), and a jump back up the page
  // more often than columns do.
  const size = (i: any) => Math.hypot(i.transform[2], i.transform[3]);
  let off = 0, up = 0, turned = 0, last: any = null;
  for (const i of items) {
    if (Math.abs(i.transform[1]) > 0.1 * size(i)) turned++;
    if (last) {
      const dy = i.transform[5] - last.transform[5], s = Math.max(size(i), size(last));
      const next = i.transform[4] - (last.transform[4] + last.width);
      if (Math.abs(dy) > 0.12 * s && Math.abs(dy) < 0.8 * s && Math.abs(next) < s) off++;
      if (dy > 3 * s) up++;
    }
    last = i;
  }
  if (turned > 1) return "turned text";
  if (up > 3) return "text out of order";
  // (What its signs say depends on where they stand: a power, an index and a fraction are plain letters in the text.)
  if (off > 6 + letters / 250 || items.reduce((n, i) => n + (i.str.match(/\p{Sm}/gu)?.length ?? 0), 0) > 4) return "formulas";
  return "";
}
