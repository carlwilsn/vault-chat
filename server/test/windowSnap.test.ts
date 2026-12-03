// The window resized hard (Carl 12-02: "vault chat isn't robust for when I try to do split screen with the window"):
// Windows Snap to half the screen and back, maximize / restore, a quarter, a monitor of another density. Before: the
// PDF's pages kept the width they were fitted to at load (half a window wide they ran off the pane, and centred by
// justify-content their left part was cut off where no scrollbar reached; back at full they were drawn for the old
// size and density), and the outer columns never came back (Allotment gave every pixel lost to the side columns'
// minimums and every pixel gained to the tiles: Files and the docked chat stayed at their minimums for good).
//
// The real desktop frontend in the preview harness (preview/serve.mjs) in the box's headless Chromium: a 2-page PDF
// filling the tiles at 177% zoom beside Files and the docked chat, the viewport snapped 1536 -> 768 -> 1536 several
// times in quick succession (60 ms apart, as a snap animation's resizes), a quarter, a density change. After each it
// must settle to: the columns the window had before (when they fit), pages fitted to the pane at that zoom, a page
// drawn on screen at the current density, its left edge reachable. Skipped where there is no browser.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmp, cleanup, ROOT } from "./helpers";
import { findBrowser } from "../headless";
import { launch, evalIn } from "../../scripts/typing-bench.mjs";

const browser = findBrowser();
const ZOOM = 1.77;
/** The bitmap width src/PdfView.tsx draws page 1 (US Letter) at, fitted to `fit` CSS px. */
const drawnWidth = (fit: number, dpr: number) => {
  let w = fit * 1.5 * Math.min(ZOOM, 3) * dpr;
  const area = w * w * (792 / 612);
  if (area > 4096 * 4096) w *= Math.sqrt((4096 * 4096) / area);
  return Math.floor(w);
};

const freePort = () =>
  new Promise<number>((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dir = "";
let serve: ChildProcess | null = null;
let origin = "";

beforeAll(async () => {
  if (!browser) return;
  dir = tmp("vc-window-snap-");
  const data = join(dir, "vault");
  mkdirSync(join(data, "hw"), { recursive: true });
  execFileSync(process.execPath, [join(ROOT, "preview/fixtures/synthetic/make-big-pdf.mjs"), "--pages", "2", "--out", join(data, "hw", "hw8.pdf")], { stdio: "ignore" });
  const bases = { snap: { vaultName: "snap", dirs: [join(ROOT, "demo-vault"), join(ROOT, "preview/fixtures/synthetic/vault"), data] } };
  const [port, bp, ap] = [await freePort(), await freePort(), await freePort()];
  serve = spawn(process.execPath, [join(ROOT, "preview/serve.mjs"), "--port", String(port), "--before-port", String(bp), "--after-port", String(ap)], {
    cwd: ROOT,
    env: { ...process.env, VC_PREVIEW_BASES: JSON.stringify(bases) },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let stderr = "";
  serve.stderr?.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  origin = `http://127.0.0.1:${port}/before`;
  for (let t = Date.now(); ; await sleep(500)) {
    const ok = await fetch(`${origin}/`).then((r) => r.ok, () => false);
    if (ok) break;
    if (Date.now() - t > 150_000) throw new Error(`the preview harness did not start\n${stderr}`);
  }
}, 180_000);

afterAll(() => {
  if (serve?.pid) {
    try {
      process.kill(-serve.pid);
    } catch {
      serve.kill();
    }
  }
  if (dir) cleanup(dir);
});

// What the screen shows: the outer columns, and the PDF pane's pages.
const PROBE = `(() => {
  const outer = document.querySelector(".split-view-horizontal, .split-view");
  const cols = [...outer.querySelectorAll(":scope > .split-view-container > .split-view-view")].map((v) => Math.round(v.getBoundingClientRect().width));
  const sc = document.querySelector("[data-look-scroll]");
  const sr = sc.getBoundingClientRect();
  const wrap = document.querySelector('.pdf-page-wrap[data-page="1"]');
  const c = wrap.querySelector("canvas.pdf-page");
  const cr = c ? c.getBoundingClientRect() : null;
  return {
    cols,
    pane: sr.width,
    wrapCss: parseFloat(wrap.style.width),
    wrapShown: wrap.getBoundingClientRect().width,
    canvasW: c ? c.width : 0,
    onScreen: !!cr && cr.width > 0 && cr.bottom > sr.top && cr.top < sr.bottom && cr.right > sr.left && cr.left < sr.right,
    canvases: document.querySelectorAll('.pdf-page-wrap[data-page="1"] canvas').length,
    scrollW: sc.scrollWidth,
    dpr: devicePixelRatio,
  };
})()`;

type Probe = { cols: number[]; pane: number; wrapCss: number; wrapShown: number; canvasW: number; onScreen: boolean; canvases: number; scrollW: number; dpr: number };

describe("a hard window resize (Windows Snap, maximize / restore, another monitor), headless Chromium", () => {
  it.skipIf(!browser)(
    "columns come back, the PDF refits and is drawn on screen at the current density, its left edge reachable",
    async () => {
      const { cdp, close } = await launch();
      const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
      const { sessionId: sid } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      const size = (width: number, height: number, deviceScaleFactor = 1.25) =>
        cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false }, sid);
      const probe = (): Promise<Probe> => evalIn(cdp, sid, PROBE);
      // Settled: what a page at this pane width, zoom and density looks like.
      const settled = async (what: string, cols?: number[]) => {
        let p = await probe();
        for (let t = Date.now(); Date.now() - t < 8000; await sleep(200)) {
          p = await probe();
          const fit = Math.max(0.8 * 612, p.pane - 64);
          if (Math.abs(p.wrapCss - fit) < 3 && p.onScreen && p.canvases === 1 && Math.abs(p.canvasW - drawnWidth(fit, p.dpr)) <= 3 && (!cols || cols.every((w, i) => Math.abs(w - p.cols[i]!) <= 2))) break;
        }
        const fit = Math.max(0.8 * 612, p.pane - 64);
        expect(Math.abs(p.wrapCss - fit), `${what}: the page fits the pane (${JSON.stringify(p)})`).toBeLessThan(3);
        expect(p.onScreen, `${what}: page 1 drawn on screen (${JSON.stringify(p)})`).toBe(true);
        expect(p.canvases, `${what}: one drawing per page (${JSON.stringify(p)})`).toBe(1);
        expect(Math.abs(p.canvasW - drawnWidth(fit, p.dpr)), `${what}: drawn at this size and density (${JSON.stringify(p)})`).toBeLessThanOrEqual(3);
        // Page wider than the pane: all of it reachable by scrolling (its left part was cut off).
        expect(p.scrollW, `${what}: the whole page scrolls into view (${JSON.stringify(p)})`).toBeGreaterThanOrEqual(Math.floor(p.wrapShown));
        if (cols) for (let i = 0; i < cols.length; i++) expect(Math.abs(p.cols[i]! - cols[i]!), `${what}: the columns as before (${p.cols} vs ${cols})`).toBeLessThanOrEqual(2);
        return p;
      };
      try {
        await cdp.send("Page.enable", {}, sid);
        await size(1536, 960);
        await cdp.send("Page.navigate", { url: `${origin}/?scenario=conv-a&base=snap&narrate=0` }, sid);
        let ready = false;
        for (let t = Date.now(); !ready && Date.now() - t < 150_000; await sleep(300))
          ready = await evalIn(cdp, sid, `!!(window.__preview && __preview.ready && __preview.stepsDone && document.querySelector("[data-el=tile-grid]") && document.querySelector("[data-el=chat-dock]"))`).catch(() => false);
        if (!ready) throw new Error("the app did not come up");
        const P = new URL(origin).pathname;
        const opened = await evalIn(
          cdp,
          sid,
          `(async () => {
            const { useStore } = await import("${P}/src/store.ts");
            const T = await import("${P}/src/tiles.ts");
            const Z = await import("${P}/src/plugins/viewer/zoom.ts");
            const file = useStore.getState().vaultPath + "/hw/hw8.pdf";
            T.openFilling({ file, text: "" });
            for (let t = performance.now(); performance.now() - t < 60000; await new Promise((r) => setTimeout(r, 100)))
              if (document.querySelector('canvas.pdf-page[data-page="1"]')) {
                Z.setZoomOf(file, ${ZOOM});
                // The docked chat as wide as Carl had it (587 px), as dragging its edge does.
                const L = await import("${P}/src/layoutOps.ts");
                L.resizeColumns({ chat: 587 });
                return true;
              }
            return false;
          })()`,
        );
        if (!opened) throw new Error("the PDF did not open");
        const before = await settled("at full width");
        expect(before.cols.every((w) => w > 0), `three columns on screen: ${before.cols}`).toBe(true);
        expect(Math.abs(before.cols[2]! - 587), `the chat as dragged: ${before.cols}`).toBeLessThanOrEqual(2);

        // Snap to half and back, fast, several times (a snap animation, Win+Left / Win+Right / maximize).
        for (const [w, h] of [[768, 960], [1536, 960], [768, 960], [1536, 960], [400, 960], [1536, 960], [768, 480], [1536, 960]] as const) {
          await size(w, h);
          await sleep(60);
        }
        await settled("back at full width after fast snaps", before.cols);

        await size(768, 960);
        const half = await settled("snapped to half");
        expect(half.cols.reduce((a, b) => a + b, 0), "the columns fill the half window").toBeLessThanOrEqual(768 + 2);
        expect(half.cols[1]!, "the tiles keep their minimum").toBeGreaterThanOrEqual(198);

        await size(768, 480);
        await settled("a quarter");

        // Another monitor: a density change with the move.
        await size(760, 960, 1);
        await settled("half, on a 100% monitor");

        await size(1536, 960, 1.25);
        await settled("maximized again", before.cols);
      } finally {
        await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        await close();
      }
    },
    300_000,
  );
});
