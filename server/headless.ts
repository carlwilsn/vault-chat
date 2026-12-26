// A headless Chromium on the box, with one page its caller drives over the DevTools protocol: RecordUI (server/recordUI.ts)
// and the tests that need a real browser.
//
// The browser: $VC_HEADLESS_BROWSER (on the box the launcher every test browser goes through: server/testBrowsers.ts), else chromium / google-chrome / chrome /
// msedge on PATH, the Nix store, or the usual Windows and macOS locations.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

let found: string | null | undefined;
/** The browser binary, or null when there is none (cached; `fresh` looks again). */
export function findBrowser(fresh = false): string | null {
  if (found !== undefined && !fresh) return found;
  const env = process.env.VC_HEADLESS_BROWSER;
  if (env !== undefined) return (found = env && isFile(env) ? env : null);
  const names = process.platform === "win32" ? ["chrome.exe", "msedge.exe", "chromium.exe"] : ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome", "chrome", "microsoft-edge"];
  for (const d of (process.env.PATH ?? "").split(delimiter)) for (const n of names) if (d && isFile(join(d, n))) return (found = join(d, n));
  const fixed =
    process.platform === "win32"
      ? [
          join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
          join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
          join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
          join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
        ]
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
        : ["/run/current-system/sw/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  for (const p of fixed) if (isFile(p)) return (found = p);
  if (process.platform === "linux") {
    try {
      const hit = readdirSync("/nix/store")
        .filter((n) => /-chromium-\d[\d.]*$/.test(n))
        .map((n) => join("/nix/store", n, "bin", "chromium"))
        .filter(isFile)
        .sort()
        .pop();
      if (hit) return (found = hit);
    } catch {
      /* no store */
    }
  }
  return (found = null);
}

function flags(profile: string, w: number, h: number): string[] {
  return [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-component-update",
    "--mute-audio",
    "--hide-scrollbars",
    // A sandboxed frame (a vault page as the viewer shows it, server/recordUI.ts viewerPage) stays in the page's own
    // process, so the one DevTools session reads and drives it.
    "--disable-features=IsolateSandboxedIframes",
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    `--user-data-dir=${profile}`,
    `--window-size=${Math.round(w)},${Math.round(h)}`,
    "--remote-debugging-port=0",
    "about:blank",
  ];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The browser, started; a failed spawn shows up as a DevTools port that never comes, never as a crash. */
function launch(bin: string, profile: string, w: number, h: number): ChildProcess {
  const p = spawn(bin, flags(profile, w, h), { windowsHide: true, stdio: "ignore" });
  p.on("error", () => {});
  return p;
}

/** The launcher's exit 75, once it has waited 20 s for room (server/deploy/test-browser.sh). */
const NO_ROOM = "the box already has as many test browsers open as it allows; try again when one has closed";

/** The DevTools port a browser started with `--remote-debugging-port=0` wrote into its profile, once it has. */
function portOf(profile: string): number | null {
  try {
    return Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]) || null;
  } catch {
    return null; // not yet
  }
}

/** A browser that opened its DevTools port, on a profile of its own in `dir`. A cold first start sometimes never opens it
 *  (seen on Windows), and on a busy box a good one can take longer than any guess: after `secondAfter` another is started
 *  beside it, and the first of the two to open is used. The first is not ended for being slow (2026-12-26: it was, at
 *  15 s, and the second had only 15 s too, so a full box failed recordings and ships). */
export async function startBrowser(bin: string, dir: string, w: number, h: number, deadline: number, secondAfter = 15_000): Promise<{ proc: ChildProcess; port: number }> {
  const start = (name: string) => ({ profile: join(dir, name), proc: launch(bin, join(dir, name), w, h) });
  const tries = [start("profile")], second = Date.now() + secondAfter;
  const end = (but?: object) => tries.forEach((t) => t !== but && t.proc.kill("SIGKILL"));
  for (;;) {
    for (const t of tries) {
      const port = portOf(t.profile);
      if (port) return end(t), { proc: t.proc, port };
    }
    const full = tries.every((t) => t.proc.exitCode === 75);
    if (full || Date.now() > deadline) {
      end();
      throw new Error(full ? NO_ROOM : "the headless browser did not start");
    }
    if (tries.length === 1 && Date.now() > second) tries.push(start("profile2"));
    await sleep(100);
  }
}

/** One DevTools websocket: calls (each bounded by `deadline`), events, and flat sessions on a browser-level socket. */
class Conn {
  private seq = 0;
  private pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  private listeners = new Map<string, ((p: any) => void)[]>();
  private closed = false;
  private constructor(private ws: WebSocket) {
    ws.onmessage = (m) => {
      let msg: any;
      try {
        msg = JSON.parse(String(m.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message));
        else p.res(msg.result);
      } else if (msg.method) for (const fn of this.listeners.get(`${msg.sessionId ?? ""}|${msg.method}`) ?? []) fn(msg.params);
    };
    ws.onclose = () => {
      this.closed = true;
      for (const p of this.pending.values()) p.rej(new Error("the headless browser went away"));
      this.pending.clear();
    };
  }
  static open(url: string): Promise<Conn> {
    const ws = new WebSocket(url);
    return new Promise((res, rej) => {
      ws.onopen = () => res(new Conn(ws));
      ws.onerror = () => rej(new Error("could not reach the headless browser"));
    });
  }
  call(method: string, params: object = {}, sessionId?: string, deadline = Date.now() + 45_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("the headless browser went away"));
    const id = ++this.seq;
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`the page did not answer in time (${method})`));
      }, Math.max(1, deadline - Date.now()));
      t.unref?.();
      this.pending.set(id, { res: (v) => (clearTimeout(t), res(v)), rej: (e) => (clearTimeout(t), rej(e)) });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  on(ev: string, fn: (p: any) => void, sessionId?: string): void {
    const k = `${sessionId ?? ""}|${ev}`;
    this.listeners.set(k, [...(this.listeners.get(k) ?? []), fn]);
  }
  close(): void {
    try {
      this.ws.close();
    } catch {
      /* gone */
    }
  }
}

/** A DevTools connection to the browser's first page. */
async function connectPage(port: number, deadline: number): Promise<Conn> {
  let page: any = null;
  while (!page) {
    if (Date.now() > deadline) throw new Error("the headless browser has no page");
    try {
      page = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as any[]).find((t) => t.type === "page");
    } catch {
      /* not yet */
    }
    if (!page) await sleep(100);
  }
  return Conn.open(page.webSocketDebuggerUrl);
}

/**
 * A browser of its own with one page, for a caller that drives the page itself (server/recordUI.ts): `call` and
 * `on` speak to that page over the DevTools protocol; `close` ends the browser and removes its profile.
 */
export async function openPage(w: number, h: number, timeoutMs = 60_000): Promise<{ call: (method: string, params?: object, deadlineMs?: number, sessionId?: string) => Promise<any>; on: (ev: string, fn: (p: any) => void, sessionId?: string) => void; close: () => Promise<void> }> {
  const bin = findBrowser();
  if (!bin) throw new Error("no headless browser on this machine (install Chromium, or set VC_HEADLESS_BROWSER)");
  const dir = mkdtempSync(join(tmpdir(), "vc-page-"));
  const deadline = Date.now() + timeoutMs;
  let proc: ChildProcess | null = null;
  let cdp: Conn;
  try {
    const b = await startBrowser(bin, dir, w, h, deadline);
    proc = b.proc;
    cdp = await connectPage(b.port, deadline);
  } catch (e) {
    proc?.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  const c = cdp;
  return {
    call: (m, p, ms = 45_000, sessionId) => c.call(m, p ?? {}, sessionId, Date.now() + ms),
    on: (ev, fn, sessionId) => c.on(ev, fn, sessionId),
    close: async () => {
      await c.call("Browser.close", {}, undefined, Date.now() + 1000).catch(() => {});
      c.close();
      try {
        proc?.kill("SIGKILL");
      } catch {
        /* gone */
      }
      await sleep(300);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
