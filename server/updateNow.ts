// The box's server swap starts when a ship is accepted, not at the updater's next 10-minute turn (12-22..25: that wait
// was the largest part of accepted -> running, median 4 min, p90 9). When main moves (coreBundles.ts watchMain), and
// once at boot (a ship accepted while the last swap ran), the box asks systemd for the updater's ordinary pass as soon
// as accepted main has a server change this server lacks and the ship's finished build of it. Everything about the
// swap stays the updater's (server/deploy/vault-chat-update.sh): the gap between turns, the hand-over, readiness, the
// switch back. A pass already running is waited for (a start then would be merged into it), a build that failed here is
// never asked for again, and each main is asked for once: whatever this misses, the timer still brings.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { access, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { watchMain } from "./coreBundles";
import { partOf } from "./landing";

export const UPDATE_UNIT = "vault-chat-update.service";
export const RETRY_MS = 5_000;
/** A main still without its build after this is the timer's. */
export const WAIT_MAX_MS = 30 * 60_000;

type Run = (cmd: string, args: string[]) => Promise<{ ok: boolean; out: string }>;
const run: Run = (cmd, args) =>
  new Promise((done) => execFile(cmd, args, { timeout: 15_000, maxBuffer: 16 << 20 }, (e, out) => done({ ok: !e, out: String(out).trim() })));

export type UpdateNow = { repo: string; stateDir: string; serverRev: string; shipRuns: string; run?: Run };

/** What the looks at one main have found, so a look while waiting repeats none of it: whether it changed the server
 *  here, and the ship's runs that hold it (of ~900 on the disk). */
type Seen = { main: string; server?: boolean; runs?: string[] };

/** The ship's finished server build of `seen.main`, by the updater's own test (vault-chat-update.sh box_build). */
async function built(shipRuns: string, seen: Seen): Promise<boolean> {
  const rev = seen.main;
  const there = (p: string) => access(p).then(() => true, () => false);
  if (!seen.runs?.length) {
    const all = await readdir(shipRuns).catch(() => [] as string[]);
    const has = await Promise.all(all.map((r) => there(join(shipRuns, r, rev))));
    seen.runs = all.filter((_, i) => has[i]);
  }
  for (const r of seen.runs) {
    const dist = join(shipRuns, r, rev, "dist-server");
    if (!(await there(join(shipRuns, r, `${rev}-build-server.log`))) || !(await there(join(dist, "vault-chat-server.mjs")))) continue;
    try {
      if (JSON.parse(await readFile(join(dist, "server-version.json"), "utf8")).rev === rev) return true;
    } catch {
      /* not finished */
    }
  }
  return false;
}

/** One look at `main`: "asked" (the pass was started), "wait" (look again soon: its build or a running pass is not
 *  finished) or "nothing" (this main needs no pass from here). */
export async function askForUpdate(o: UpdateNow, main: string, seen: Seen = { main }): Promise<"asked" | "wait" | "nothing"> {
  const exec = o.run ?? run;
  const git = (...a: string[]) => exec("git", ["-C", o.repo, ...a]);
  if (main === o.serverRev || existsSync(join(o.stateDir, "failed", main))) return "nothing";
  if (seen.server === undefined) {
    const diff = (await git("merge-base", "--is-ancestor", o.serverRev, main)).ok ? await git("diff", "--name-only", o.serverRev, main) : null;
    seen.server = !!diff?.ok && diff.out.split("\n").some((f) => partOf(f) === "server");
  }
  if (!seen.server) return "nothing";
  // A oneshot unit is "activating" for its whole pass.
  const state = (await exec("systemctl", ["--user", "show", "-p", "ActiveState", "--value", UPDATE_UNIT])).out;
  if (state === "activating" || state === "deactivating") return "wait";
  if (!(await built(o.shipRuns, seen))) return "wait";
  if (!(await exec("systemctl", ["--user", "start", "--no-block", UPDATE_UNIT])).ok) return "nothing";
  console.log(`[update] main ${main.slice(0, 12)} changed the server: its swap starts now`);
  return "asked";
}

/** On the box's own server only (main.ts). Returns the stop. */
export function startUpdateNow(d: Omit<UpdateNow, "shipRuns"> & { shipRuns?: string; retryMs?: number }): () => void {
  const o: UpdateNow = { ...d, shipRuns: d.shipRuns ?? join(homedir(), "agent-work", "vault-chat", "host-ship-runs") };
  const retry = d.retryMs ?? RETRY_MS;
  if (!/^[0-9a-f]{40}$/.test(o.serverRev) || !existsSync(join(o.repo, ".git")) || !existsSync(o.shipRuns)) return () => {};
  let settled = "", waiting: Seen & { since: number } = { main: "", since: 0 }, looking = false, again = false, stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const later = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void look(), retry);
    timer.unref?.();
  };
  const look = async () => {
    if (stopped) return;
    // Main moved during a look: one more after it.
    if (looking) return void (again = true);
    looking = true;
    try {
      const head = (await (o.run ?? run)("git", ["-C", o.repo, "rev-parse", "--verify", "refs/heads/main^{commit}"])).out;
      if (/^[0-9a-f]{40}$/.test(head) && head !== settled) {
        if (waiting.main !== head) waiting = { main: head, since: Date.now() };
        if ((await askForUpdate(o, head, waiting)) === "wait" && Date.now() - waiting.since < WAIT_MAX_MS) later();
        else settled = head;
      }
    } catch (e) {
      console.error(`[update] ${(e as Error).message}`);
    } finally {
      looking = false;
      if (again) {
        again = false;
        later();
      }
    }
  };
  const unwatch = watchMain(o.repo, () => void look());
  later();
  return () => {
    stopped = true;
    unwatch();
    if (timer) clearTimeout(timer);
  };
}
