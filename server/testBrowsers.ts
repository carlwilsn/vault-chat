// Test browsers on the box: one launcher for all of them, and a sweep for the ones that went around it.
//
// The launcher is server/deploy/test-browser.sh (it says what it does): a stand-in for `chromium` that ends its browser
// and profile with whoever started it, at most six open at once. The server installs it at each start; its own checks
// and RecordUI (server/headless.ts) and every chat's shell get it as $VC_HEADLESS_BROWSER, and the shells as `chromium`
// on the PATH too (engine/claude/cliEnv.ts), with a line about it in the CLAUDE.md every worker reads (claude/memory.ts).
//
// The sweep: a script can still start Chromium by its full path and be killed before it closes it. Such a browser, its
// starter gone, is ended once nothing has been connected to it for ten minutes. Only headless ones, and only in a chat's
// own unit or a unit Chromium made for itself: never the ship gate's (vc-gate-warm.service), a job's or Carl's own.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import SOURCE from "./deploy/test-browser.sh?raw";

/** Install the launcher and make it this server's browser, and its children's. A browser named by hand stays. */
export function installTestBrowser(stateDir: string): void {
  if (process.platform !== "linux" || process.env.VC_HEADLESS_BROWSER !== undefined) return;
  try {
    const dir = join(stateDir, "bin", "test-browser");
    const file = join(dir, "chromium");
    mkdirSync(dir, { recursive: true });
    if (!existsSync(file) || readFileSync(file, "utf8") !== SOURCE) {
      writeFileSync(`${file}.new`, SOURCE);
      chmodSync(`${file}.new`, 0o755);
      renameSync(`${file}.new`, file);
    }
    for (const n of ["google-chrome", "google-chrome-stable"]) if (!existsSync(join(dir, n))) symlinkSync("chromium", join(dir, n));
    process.env.VC_HEADLESS_BROWSER = file;
  } catch (e) {
    console.warn(`[browsers] could not install the test-browser launcher: ${(e as Error).message}`);
  }
}

const IDLE_MS = 10 * 60_000;
const EVERY_MS = 60_000;

type Proc = { pid: number; ppid: number; started: string; args: string[]; unit: string; parent: string };

const text = (f: string): string => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return "";
  }
};

/** Is this process a headless browser a chat's script left behind? (Pure; its starter is gone when the user's systemd took it over.) */
export function isLeftBehind(p: Omit<Proc, "pid" | "started">): boolean {
  const main = /(^|\/)(chromium|chrome|google-chrome|headless_shell|chrome-headless-shell)$/.test(p.args[0] ?? "") && !p.args.some((a) => a.startsWith("--type="));
  const ours = /\/vault-chat-sessions\.slice\//.test(p.unit) || /\/app-[^/]*[Cc]hrom[^/]*\.scope/.test(p.unit);
  return main && ours && p.args.some((a) => a.startsWith("--headless")) && (p.ppid === 1 || /^systemd$/.test(p.parent));
}

function procs(): Proc[] {
  const out: Proc[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    const args = text(`/proc/${d}/cmdline`).split("\0");
    if (!/chrom|headless/.test(args[0] ?? "")) continue;
    // pid (comm) state ppid ... starttime (22nd): a pid used again is another process.
    const st = text(`/proc/${d}/stat`);
    const f = st.slice(st.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(f[1]);
    out.push({ pid: Number(d), ppid, started: f[19] ?? "", args, unit: text(`/proc/${d}/cgroup`).trim(), parent: text(`/proc/${ppid}/comm`).trim() });
  }
  return out;
}

/** Is something connected to the browser's DevTools port? Unknown counts as yes. */
function inUse(pid: number): boolean {
  try {
    const mine = new Set(readdirSync(`/proc/${pid}/fd`).map((n) => {
      try {
        return /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${n}`))?.[1] ?? "";
      } catch {
        return "";
      }
    }));
    const rows = ["tcp", "tcp6"].flatMap((t) => readFileSync(`/proc/${pid}/net/${t}`, "utf8").split("\n").slice(1)).map((l) => l.trim().split(/\s+/)).filter((c) => mine.has(c[9] ?? "-"));
    const ports = new Set(rows.filter((c) => c[3] === "0A").map((c) => c[1]!.split(":")[1]));
    return rows.some((c) => c[3] === "01" && ports.has(c[1]!.split(":")[1]));
  } catch {
    return true;
  }
}

/** Remove an ended browser's profile. Its last processes may still be writing there (ENOTEMPTY): try again,
 *  then leave it. Never throws: this runs in a timer, where a throw ends the server and every chat with it. */
export async function dropProfile(dir: string, remove: typeof rm = rm): Promise<void> {
  try {
    await remove(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (e) {
    console.warn(`[browsers] left ${dir} behind: ${(e as Error).message}`);
  }
}

/** End the left-behind browsers unused for `idleMs`; `seen` keeps since when, between calls. */
export function sweepBrowsers(seen: Map<string, number>, idleMs = IDLE_MS, now = Date.now()): number {
  let ended = 0;
  const left = new Set<string>();
  for (const p of procs()) {
    if (!isLeftBehind(p) || inUse(p.pid)) continue;
    const key = `${p.pid}/${p.started}`;
    left.add(key);
    const since = seen.get(key) ?? now;
    seen.set(key, since);
    if (now - since < idleMs) continue;
    try {
      process.kill(p.pid, "SIGKILL"); // its helpers end when it does
    } catch {
      continue;
    }
    ended++;
    const profile = p.args.find((a) => a.startsWith("--user-data-dir="))?.slice(16) ?? "";
    if (/^\/tmp\/[^/]/.test(profile) && !profile.includes("..")) setTimeout(() => dropProfile(profile), 2000).unref();
    console.log(`[browsers] ended a test browser its script left open (pid ${p.pid}, unused for ${Math.round((now - since) / 60_000)} min, ${dirname(p.unit).split("/").pop()})`);
  }
  for (const k of seen.keys()) if (!left.has(k)) seen.delete(k);
  return ended;
}

/** A headless Chromium started with the session bus moves itself to a unit of its own, out of its chat's limit: it gets one there. */
const limited = new Set<string>();
function limitEscaped(): void {
  for (const p of procs()) {
    const scope = /\/(app-[^/]*[Cc]hrom[^/]*\.scope)/.exec(p.unit)?.[1];
    if (!scope || limited.has(scope) || !p.args.some((a) => a.startsWith("--headless"))) continue;
    limited.add(scope);
    execFile("systemctl", ["--user", "set-property", "--runtime", scope, "MemoryMax=2G", "MemorySwapMax=512M"], () => {});
  }
}

/** Both, once a minute, while this server runs. */
export function startBrowserSweep(): void {
  if (process.platform !== "linux") return;
  const seen = new Map<string, number>();
  setInterval(() => {
    try {
      limitEscaped();
      sweepBrowsers(seen);
    } catch (e) {
      console.warn(`[browsers] sweep: ${(e as Error).message}`);
    }
  }, EVERY_MS).unref();
}
