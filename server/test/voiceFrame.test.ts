import { describe, expect, it } from "vitest";
import { edge, isPicture, lookZoom, wholeZoom } from "../../src/pdfFrame";
import { lettersIn, markTools } from "../../src/voiceMark";

const slide = { w: 960, h: 540 };
const sheet = { w: 800, h: 1035 };
const wide = { w: 1500, h: 860 };
const narrow = { w: 480, h: 860 };
const look = { page: slide, view: wide, chars: 200, area: null, letters: null };

describe("what the view shows of a PDF's page while a voice speaks of it", () => {
  it("is the whole of a slide, in any tile, and the mark points", () => {
    for (const view of [wide, narrow]) {
      const { zoom, close } = lookZoom({ ...look, view, area: [0.1, 0.3, 0.4, 0.1], letters: 28 });
      expect(close).toBe(false);
      expect(zoom).toBe(wholeZoom({ page: slide, view }));
      expect(slide.w * zoom).toBeLessThanOrEqual(view.w);
      expect(slide.h * zoom).toBeLessThanOrEqual(view.h);
    }
  });
  it("goes closer only for what is too small to read there, or is to fill it", () => {
    const small = lookZoom({ ...look, view: narrow, area: [0.1, 0.3, 0.4, 0.05], letters: 10 });
    expect(small.close).toBe(true);
    expect(10 * small.zoom).toBeGreaterThanOrEqual(9);
    const chart = lookZoom({ ...look, area: [0.5, 0.2, 0.4, 0.4], fill: true });
    expect(chart.close).toBe(true);
    expect(chart.zoom).toBeGreaterThan(wholeZoom(look) * 1.1);
  });
  it("is the text as it scrolls on a page written to be read, and the whole page of a figure or handwriting", () => {
    expect(isPicture({ page: sheet, view: wide, chars: 3000 })).toBe(false);
    expect(isPicture({ page: sheet, view: narrow, chars: 30 })).toBe(true);
    // (A tall page made much smaller than it can be read in a low, wide tile.)
    expect(isPicture({ page: sheet, view: { w: 1500, h: 500 }, chars: 30 })).toBe(false);
    expect(isPicture({ page: slide, view: narrow, chars: 3000 })).toBe(true);
  });
  it("never goes past the page's edge while the page is larger than the view", () => {
    expect(edge(500, 800, 0, 500)).toBe(150);
    expect(edge(1000, 800, 0, 50)).toBe(-0);
    expect(edge(1000, 800, 950, 1000)).toBe(-200);
    expect(edge(1000, 800, 450, 550)).toBe(-100);
  });
});

describe("how a mark looks", () => {
  const { tone, line, outline, hug } = markTools();
  it("is one of two colours, the one that can be told from what is behind it", () => {
    expect(tone([1, 1, 1])).toMatchObject({ ink: "dark", edge: false });
    expect(tone([0, 0.01, 0.02])).toMatchObject({ ink: "light", edge: false });
    for (const behind of [[1], [0]]) expect(tone(behind).contrast).toBeGreaterThanOrEqual(4.5);
  });
  it("has a fine edge of the other colour where neither will do along all of it", () => {
    expect(tone([1, 1, 1, 1, 0.2, 0.2, 0.2, 0.2]).edge).toBe(true);
    // (A letter's tail that crosses the line is not what is behind it.)
    expect(tone([...Array(30).fill(1), 0]).edge).toBe(false);
  });
  it("is as thick as the thing is large, within limits", () => {
    expect([line(8), line(300)]).toEqual([1.5, 3]);
    expect(line(30)).toBeCloseTo(2.4);
    expect(outline(60, 20)).toBe(2);
    expect(outline(250, 180)).toBeCloseTo(2.55, 1);
    expect(outline(3000, 2000)).toBe(3);
  });
  it("goes round all of a thing it would cut, and no further", () => {
    // A white sheet, 800 by 400, with one black block on it.
    const doc = (block: [number, number, number, number]) => ({
      createElement: () => ({
        getContext: () => ({
          drawImage: () => undefined,
          getImageData: (_x: number, _y: number, w: number, h: number) => {
            const data = new Uint8ClampedArray(w * h * 4).fill(255);
            for (let y = block[1]; y < block[3]; y++) for (let x = block[0]; x < block[2]; x++) data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3);
            return { data };
          },
        }),
      }),
    }) as unknown as Document;
    const canvas = { width: 1600, height: 800 } as HTMLCanvasElement;
    const at = (a: number[]) => [a[0]! * 800, a[1]! * 400, (a[0]! + a[2]!) * 800, (a[1]! + a[3]!) * 400].map(Math.round);
    // Cut at the right and below; loose at the left and above.
    const got = at(hug(doc([200, 100, 400, 200]), canvas, [180 / 800, 80 / 400, 205 / 800, 110 / 400]));
    for (const [i, x] of [200, 100, 400, 200].entries()) expect(Math.abs(got[i]! - x)).toBeLessThanOrEqual(1);
    // Nothing plain round it: as it was told.
    const photo = { createElement: () => ({ getContext: () => ({ drawImage: () => undefined, getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: Uint8ClampedArray.from({ length: w * h * 4 }, (_, i) => (i * 2654435761) >>> 24) }) }) }) } as unknown as Document;
    expect(hug(photo, canvas, [0.2, 0.2, 0.3, 0.3])).toEqual([0.2, 0.2, 0.3, 0.3]);
  });
  it("runs under all of the words, with the brackets, quotes and stops that belong to them", () => {
    const at = (hay: string, text: string) => ((g) => g && hay.slice(...g))(lettersIn(hay, text));
    expect(at("  win = int(4 * sf)  # four", "win = int(4 * sf)")).toBe("win = int(4 * sf)");
    expect(at("shape: ((201,), (6, 201))", "(201,), (6, 201)")).toBe("(201,), (6, 201)");
    expect(at("He said \u201cno\u00a0way.\u201d Then", '"no way."')).toBe("\u201cno\u00a0way.\u201d");
    // (What is not written there, as the markup of a quote of it, is not waited for.)
    expect(at("f(x) and more", "**f(x)**")).toBe("f(x)");
    expect(at("one (two) three", "two")).toBe("two");
  });
});
