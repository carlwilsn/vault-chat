// One window's picture, live: ffmpeg (on the laptop; the app does not bring it) captures that window alone, covered or
// not, through Windows' own capture, and writes H.264 in FLV, whose tags say how long each frame is, so a frame is drawn
// the moment it is here. Nothing is kept and nothing leaves the laptop.
import type { OpenWindow } from "./lister";
import { runHere, type RunEnd } from "./run";

export const FPS = 30;

type Shape = Pick<OpenWindow, "id" | "w" | "h" | "view">;
/** What part of the window: its view, or all of its inside. Even sizes, as H.264 wants them. */
function source(w: Shape, whole: boolean): string {
  const [x, y, vw, vh] = (!whole && w.view) || [0, 0, w.w, w.h];
  const right = w.w - x - (vw & ~1), bottom = w.h - y - (vh & ~1);
  return `gfxcapture=hwnd=${w.id.split(".")[0]}:capture_cursor=0:max_framerate=${FPS}:crop_left=${x}:crop_top=${y}:crop_right=${right}:crop_bottom=${bottom}`;
}
const QUIET = ["-hide_banner", "-loglevel", "error", "-nostdin", "-filter_complex"];
/** The window as it is now, one JPEG: there about a second before the stream, whose encoder also keeps its first
 *  picture back until the window changes (a still window would stay blank). */
export const stillArgs = (w: Shape, whole: boolean): string[] =>
  [...QUIET, `${source(w, whole)},hwdownload,format=bgra,format=yuvj420p`, "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "mjpeg", "pipe:1"];
export function captureArgs(w: Shape, whole: boolean): string[] {
  return [...QUIET, source(w, whole), "-fps_mode", "passthrough",
    "-c:v", "h264_mf", "-hw_encoding", "1", "-scenario", "display_remoting", "-rate_control", "ld_vbr", "-b:v", "8M", "-g", "60", "-bf", "0",
    "-f", "flv", "-flvflags", "no_duration_filesize", "-flush_packets", "1", "pipe:1"];
}

export type Frame = { key: boolean; at: number; data: Uint8Array };
/** FLV taken apart as it comes, in pieces of any size: the decoder's setup (avcC), then each frame. */
export function flvReader(on: { setup: (avcC: Uint8Array) => void; frame: (f: Frame) => void }): (b: Uint8Array) => void {
  let have = new Uint8Array(0);
  let begun = false;
  return (b) => {
    const all = new Uint8Array(have.length + b.length);
    all.set(have);
    all.set(b, have.length);
    let i = 0;
    if (!begun) {
      if (all.length < 13) return void (have = all);
      begun = true;
      i = 13; // the file's header and the first (empty) tag's size
    }
    while (all.length - i >= 11) {
      const size = (all[i + 1]! << 16) | (all[i + 2]! << 8) | all[i + 3]!;
      if (all.length - i < 11 + size + 4) break;
      const t = all.subarray(i + 11, i + 11 + size);
      // A video tag (9) of H.264 (7): its kind (1: a key frame), setup or frame, the time.
      if (all[i] === 9 && (t[0]! & 15) === 7) {
        if (t[1] === 0) on.setup(t.slice(5));
        else if (t[1] === 1) on.frame({ key: t[0]! >> 4 === 1, at: ((all[i + 7]! << 24) | (all[i + 4]! << 16) | (all[i + 5]! << 8) | all[i + 6]!) >>> 0, data: t.slice(5) });
      }
      i += 11 + size + 4;
    }
    have = all.slice(i);
  };
}

const hex = (n: number) => n.toString(16).padStart(2, "0");

/** Draw the window into `canvas` until stopped. `first`: a picture is there; `end`: the capture ended by itself. */
export function showWindow(canvas: HTMLCanvasElement, w: OpenWindow, whole: boolean, on: { first: () => void; frame: () => void; end: (e: RunEnd) => void }): () => void {
  let drawn = false;
  let waitKey = true;
  let over = false;
  const finish = (e: RunEnd) => {
    if (over) return;
    halt();
    on.end(e);
  };
  const draw = (pic: VideoFrame | ImageBitmap, w: number, h: number) => {
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    canvas.getContext("2d", { alpha: false })?.drawImage(pic, 0, 0);
    if (!drawn) (drawn = true), on.first();
    on.frame();
  };
  const decoder = new VideoDecoder({
    output: (f) => {
      if (!over) draw(f, f.displayWidth, f.displayHeight);
      f.close();
    },
    error: (e) => finish({ said: String(e) }),
  });
  const read = flvReader({
    setup: (c) => decoder.configure({ codec: `avc1.${hex(c[1]!)}${hex(c[2]!)}${hex(c[3]!)}`, description: c, optimizeForLatency: true }),
    frame: (f) => {
      if (decoder.state !== "configured") return;
      // Behind (the app was busy): on from the next whole picture, never later and later.
      if (decoder.decodeQueueSize > FPS / 2) waitKey = true;
      if (waitKey && !f.key) return;
      waitKey = false;
      decoder.decode(new EncodedVideoChunk({ type: f.key ? "key" : "delta", timestamp: f.at * 1000, data: f.data }));
    },
  });
  const stop = runHere({ program: "ffmpeg", args: captureArgs(w, whole) }, { out: (b) => !over && read(b), end: finish });
  const jpeg: Uint8Array<ArrayBuffer>[] = [];
  const stopStill = runHere({ program: "ffmpeg", args: stillArgs(w, whole) }, {
    out: (b) => void jpeg.push(b),
    end: () => void createImageBitmap(new Blob(jpeg, { type: "image/jpeg" })).then((p) => (!drawn && !over && draw(p, p.width, p.height), p.close()), () => {}),
  });
  const halt = () => {
    if (over) return;
    over = true;
    stop();
    stopStill();
    if (decoder.state !== "closed") decoder.close();
  };
  return halt;
}
