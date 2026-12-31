// The windows open on this laptop, known only while something wants them (a window tile, the list to pick one from): one
// program tells them for all (./lister.ts), and ends a moment after the last one stopped asking.
import { listerCommand, type OpenWindow } from "./lister";
import { runHere } from "./run";

/** Null: not known (yet). */
let open: readonly OpenWindow[] | null = null;
const icons = new Map<string, string>();
const fns = new Set<() => void>();
let stop: (() => void) | null = null;
let ending: ReturnType<typeof setTimeout> | undefined;

const tell = () => [...fns].forEach((f) => f());

function start(): void {
  let text = "";
  const read = new TextDecoder();
  stop = runHere(listerCommand(), {
    out: (b) => {
      const lines = (text + read.decode(b, { stream: true })).split("\n");
      text = lines.pop()!;
      for (const l of lines.filter((x) => x.trim())) {
        const say = JSON.parse(l) as { windows: OpenWindow[]; icons: Record<string, string> };
        for (const [program, png] of Object.entries(say.icons)) if (png) icons.set(program, `data:image/png;base64,${png}`);
        open = say.windows;
      }
      tell();
    },
    end: (e) => {
      console.warn("[windows] the list ended:", e.said);
      stop = null;
      open = null;
      tell();
      setTimeout(() => fns.size && !stop && start(), 3_000);
    },
  });
}

export function watchWindows(fn: () => void): () => void {
  fns.add(fn);
  clearTimeout(ending);
  if (!stop) start();
  return () => {
    fns.delete(fn);
    if (fns.size) return;
    clearTimeout(ending);
    ending = setTimeout(() => {
      stop?.();
      stop = null;
      open = null;
    }, 1_500);
  };
}
export const windowsNow = (): readonly OpenWindow[] | null => open;
export const windowIcon = (program: string): string | undefined => icons.get(program);

/** The list, once it is known (the agent naming a window). */
export function windowsOnce(ms = 8_000): Promise<readonly OpenWindow[]> {
  return new Promise((ok, no) => {
    const done = () => {
      if (!open) return;
      clearTimeout(late);
      off();
      ok(open);
    };
    const off = watchWindows(done);
    const late = setTimeout(() => (off(), no(new Error("the laptop's windows could not be read"))), ms);
    done();
  });
}
