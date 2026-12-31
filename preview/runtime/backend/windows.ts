// A laptop with a few open windows, for the window tile (src/windows): the shell's runner answers the two programs the
// tile starts, the window list and ffmpeg (a real stream, ../../scenarios/window.flv.txt, in its own time). The scenario
// is changed while it runs through window.__vcpWindows: set(), running() and ffmpeg.
import STREAM from "../../scenarios/window.flv.txt?raw";

type Win = { id: string; program: string; name: string; title: string; minimized: boolean; w: number; h: number; view: number[] | null };
type Run = { program: string; out: Uint8Array[]; running: boolean; code: number | null; wake: () => void; end?: () => void };
const runs = new Map<string, Run>();
let wins: Win[] | null = null;
let icons: Record<string, string> = {};
const b64 = (b: Uint8Array) => btoa(Array.from(b, (c) => String.fromCharCode(c)).join(""));
const listLine = () => new TextEncoder().encode(JSON.stringify({ windows: wins, icons }) + "\n");
const push = (r: Run, b: Uint8Array) => (r.out.push(b), r.wake());

export function setPreviewWindows(on: boolean | undefined): void {
  if (!on) return void (wins = null);
  const win = (id: string, program: string, name: string, title: string, view: number[] | null = null): Win => ({ id, program, name, title, minimized: false, w: 1600, h: 1114, view });
  wins = [win("101.1", "Game", "Game Studio", "Bring the Dawn - Game Studio", [4, 196, 1000, 625]), win("102.2", "notepad", "Notepad", "shopping.txt - Notepad"), win("103.3", "chrome", "Google Chrome", "Lecture 4 - Google Chrome")];
  const square = (color: string) => {
    const c = document.createElement("canvas");
    c.width = c.height = 32;
    const g = c.getContext("2d")!;
    g.fillStyle = color;
    g.fillRect(3, 3, 26, 26);
    return c.toDataURL("image/png").split(",")[1]!;
  };
  icons = { Game: square("#e5484d"), notepad: square("#3e63dd"), chrome: square("#30a46c") };
  const api = {
    ffmpeg: true,
    windows: () => wins!,
    set(next: Win[]) {
      wins = next;
      for (const r of runs.values()) if (r.program !== "ffmpeg" && r.running) push(r, listLine());
    },
    running: () => [...runs.values()].filter((r) => r.running).map((r) => r.program),
  };
  (window as unknown as { __vcpWindows: typeof api }).__vcpWindows = api;
}
export const previewShell = () => (wins ? { commands: ["laptop_start", "laptop_poll", "laptop_stop"] } : null);

function stream(r: Run): void {
  const b = Uint8Array.from(atob(STREAM.trim()), (c) => c.charCodeAt(0));
  const tags: { at: number; data: Uint8Array }[] = [];
  for (let i = 13; i + 11 < b.length; ) {
    const n = 11 + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) + 4;
    tags.push({ at: (b[i + 4]! << 16) | (b[i + 5]! << 8) | b[i + 6]!, data: b.subarray(i, i + n) });
    i += n;
  }
  push(r, b.subarray(0, 13));
  let k = 0, t0 = performance.now();
  const t = setInterval(() => {
    for (; k < tags.length && tags[k]!.at <= performance.now() - t0; k++) push(r, tags[k]!.data);
    if (k >= tags.length) (k = 0), (t0 = performance.now());
  }, 10);
  r.end = () => clearInterval(t);
}

export const windowCommands: Record<string, (a: Record<string, any>) => unknown> = {
  laptop_start: ({ id, program, args }) => {
    if (program === "ffmpeg" && !(window as any).__vcpWindows.ffmpeg) throw "ffmpeg could not start: program not found";
    const r: Run = { program, out: [], running: true, code: null, wake: () => {} };
    runs.set(id, r);
    if (program !== "ffmpeg") setTimeout(() => push(r, listLine()), 300);
    else if (args.includes("mjpeg")) setTimeout(() => ((r.running = false), r.wake()), 200);
    else setTimeout(() => r.running && stream(r), 400);
    return null;
  },
  laptop_poll: async ({ id, waitMs }) => {
    const r = runs.get(id);
    if (!r) throw `no program ${id}`;
    if (!r.out.length && r.running) await new Promise<void>((ok) => ((r.wake = ok), setTimeout(ok, waitMs)));
    const all = new Uint8Array(await new Blob(r.out.splice(0) as BlobPart[]).arrayBuffer());
    if (!r.running) runs.delete(id);
    return { out: b64(all), err: "", running: r.running, code: r.code };
  },
  laptop_stop: ({ id }) => {
    const r = runs.get(id);
    if (r) (r.end?.(), (r.running = false), r.wake());
    return null;
  },
};
