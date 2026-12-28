// A daily backup of what has no other copy: every vault's event log (.vault-chat/events: conversations, signals,
// offer events, session transcripts written there) and the engine's own transcripts (Claude Code's projects folder).
// The sync never carries the event log (it is the box's alone) and GitHub never sees it; before this, the last copy
// was a hand-made one (2026-10-30). Once a day, into <stateDir>/backups/daily/<YYYY-MM-DD>/<label>/: a file unchanged
// since yesterday's copy (same size and mtime) is a hard link to that copy, a changed or new one is copied, so a day
// costs only what changed. The newest KEEP_DAYS days are kept.
//
// The copying is a process of its own at the lowest priority (`vault-chat-server.mjs daily-backup`), resting between
// chunks: 2.5 GB copied in the server's own thread kept it from answering anything for about two minutes every evening.
// The files change meanwhile, so a copy is one moment of each: a log (.jsonl, only ever added to) up to its last whole
// line, any other file read again when it changed under the copy. In one folder checkpoints go before the logs they point
// into, the reserved seq after them, and subfolders (the transcripts logs point into) last, so nothing copied points past
// what is there. A day has its name only once all of it is on the disk: anything cut short stays `.partial` and is
// thrown away by the next try, and the days before it are not touched.
//
// Back again: `vault-chat-server.mjs restore-backup <backups/daily/DAY/LABEL> <an empty folder>`, with the server off that
// folder. A plain copy is not enough: a checkpoint names its log's identity on the disk (convlog/reader.ts Position).
import { spawn } from "node:child_process";
import { closeSync, existsSync, fdatasyncSync, fstatSync, fsyncSync, ftruncateSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { constants, setPriority } from "node:os";
import { join } from "node:path";
import { position } from "./convlog/reader";

export const KEEP_DAYS = 14;
export type BackupSource = { label: string; dir: string };
export type BackupReport = { day: string; files: number; copied: number; linked: number; bytesCopied: number; skipped: boolean; error?: string };

const CHUNK = 4 << 20;
/** The disk is the copy's a third of the time: after each chunk is on it, twice as long of nothing. */
const REST = 2;
/** A copy still going after this long is ended (its day is tried again within the hour). */
const LIMIT_MS = 50 * 60_000;
/** Between chunks: a copy whose server is gone ends there, or it would meet the next server's (dailyBackupMain). */
let orphaned = () => {};
const nap = (ms: number) => void (ms >= 1 && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** One file or folder that could not be copied: gone meanwhile is fine (the next day has it), any other failure is said and
 * the rest goes on. A full or read-only disk ends this try: a day with holes is not kept in place of a good one. */
function missed(e: unknown, r: BackupReport): void {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return;
  if (code === "ENOSPC" || code === "EDQUOT" || code === "EROFS") throw e;
  r.error ??= (e as Error)?.message ?? String(e);
}

const onDisk = (dir: string): void => {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/** `s` as it is at one moment, at `d` and on the disk; its size there. */
function copyWhole(s: string, d: string, rest: number): number {
  const log = s.endsWith(".jsonl");
  for (let tries = 0; ; tries++) {
    const from = openSync(s, "r");
    try {
      const st = fstatSync(from);
      const to = openSync(d, "w");
      let at = 0;
      let whole = 0;
      try {
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(1, st.size)));
        while (at < st.size) {
          const t0 = performance.now();
          const n = readSync(from, buf, 0, Math.min(buf.length, st.size - at), at);
          if (!n) break;
          const nl = buf.subarray(0, n).lastIndexOf(0x0a);
          if (nl >= 0) whole = at + nl + 1;
          for (let w = 0; w < n; ) w += writeSync(to, buf, w, n - w);
          at += n;
          fdatasyncSync(to);
          orphaned();
          nap((performance.now() - t0) * rest);
        }
      } finally {
        closeSync(to);
      }
      const now = fstatSync(from);
      // One written in place may be caught empty or half there: touched this moment, it is read again.
      const settling = !log && tries < 4 && Math.abs(Date.now() - st.mtimeMs) < 100;
      const same = !settling && now.size === st.size && now.mtimeMs === st.mtimeMs && at === st.size;
      // A log's line still being written is the next day's.
      if (log && at === st.size && whole < at) {
        const w = openSync(d, "r+");
        try {
          ftruncateSync(w, whole);
          fdatasyncSync(w);
        } finally {
          closeSync(w);
        }
        at = whole;
      }
      if (same || (log && now.size >= st.size)) {
        utimesSync(d, st.atimeMs / 1000, st.mtimeMs / 1000);
        return at;
      }
    } finally {
      closeSync(from);
    }
    nap(120);
    if (tries >= 4) throw new Error(`it kept changing while it was copied: ${s}`);
  }
}

/** The order that keeps a folder's copy consistent (the head of this file). */
const rank = (name: string, dir: boolean): number => (dir ? 3 : name === "_seq" ? 2 : name.endsWith(".jsonl") ? 1 : 0);

function copyTree(src: string, dst: string, prev: string | null, r: BackupReport, rest: number): void {
  mkdirSync(dst, { recursive: true });
  const names = readdirSync(src, { withFileTypes: true }).filter((e) => !e.name.endsWith(".tmp"));
  for (const { name } of names.sort((x, y) => rank(x.name, x.isDirectory()) - rank(y.name, y.isDirectory()))) {
    const s = join(src, name);
    let st;
    try {
      st = statSync(s);
    } catch (e) {
      missed(e, r);
      continue;
    }
    const d = join(dst, name);
    const p = prev ? join(prev, name) : null;
    if (st.isDirectory()) {
      try {
        copyTree(s, d, p && existsSync(p) ? p : null, r, rest);
      } catch (e) {
        missed(e, r);
      }
      continue;
    }
    if (!st.isFile()) continue;
    r.files++;
    try {
      const ps = p && existsSync(p) ? statSync(p) : null;
      // (A copy's time is its file's to within a rounding: compared by whole milliseconds, half of all files looked changed.)
      if (ps && ps.size === st.size && Math.abs(ps.mtimeMs - st.mtimeMs) < 1) {
        linkSync(p!, d);
        r.linked++;
      } else {
        r.bytesCopied += copyWhole(s, d, rest);
        r.copied++;
      }
    } catch (e) {
      rmSync(d, { force: true }); // never half a file
      missed(e, r);
    }
  }
  onDisk(dst);
}

/** Make today's backup unless it exists; drop days past KEEP_DAYS. Never throws: `error` says what failed. */
export function runDailyBackup(root: string, sources: BackupSource[] | (() => BackupSource[]), now = Date.now(), rest = 0): BackupReport {
  const today = day(now);
  const r: BackupReport = { day: today, files: 0, copied: 0, linked: 0, bytesCopied: 0, skipped: false };
  try {
    mkdirSync(root, { recursive: true });
    const days = readdirSync(root).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    if (days.includes(today)) return { ...r, skipped: true };
    const prev = days.length ? join(root, days[days.length - 1]!) : null;
    // What a try that was cut short left.
    for (const n of readdirSync(root)) if (/^\.\d{4}-\d{2}-\d{2}\.partial$/.test(n)) rmSync(join(root, n), { recursive: true, force: true });
    const tmp = join(root, `.${today}.partial`);
    for (const s of typeof sources === "function" ? sources() : sources) if (existsSync(s.dir)) copyTree(s.dir, join(tmp, s.label), prev && existsSync(join(prev, s.label)) ? join(prev, s.label) : null, r, rest);
    onDisk(tmp);
    renameSync(tmp, join(root, today));
    onDisk(root);
    for (const old of [...days, today].sort().slice(0, -KEEP_DAYS)) rmSync(join(root, old), { recursive: true, force: true });
  } catch (e) {
    r.error = (e as Error)?.message ?? String(e);
  }
  return r;
}

/** `vault-chat-server.mjs daily-backup <{root, sources, now}>`: the copy, and its report as the last line. */
export function dailyBackupMain(arg: string): number {
  try {
    setPriority(constants.priority.PRIORITY_LOW);
  } catch {
    /* as it is, then */
  }
  const server = process.ppid;
  orphaned = () => void (process.ppid !== server && process.exit(1));
  const a = JSON.parse(arg) as { root: string; sources: BackupSource[]; now: number };
  const r = runDailyBackup(a.root, a.sources, a.now, REST);
  process.stdout.write(`${JSON.stringify(r)}\n`);
  return r.error ? 1 : 0;
}

/** One backed-up folder put back into `to` (empty or not there), its logs' checkpoints pointing at the logs as they now are. */
export function restoreBackup(from: string, to: string): { files: number; checkpoints: number } {
  if (existsSync(to) && readdirSync(to).length) throw new Error(`not empty: ${to}`);
  const out = { files: 0, checkpoints: 0 };
  const put = (src: string, dst: string): void => {
    mkdirSync(dst, { recursive: true });
    const all = readdirSync(src, { withFileTypes: true });
    for (const e of all) {
      if (e.isDirectory()) put(join(src, e.name), join(dst, e.name));
      else if (e.isFile()) copyWhole(join(src, e.name), join(dst, e.name), 0), out.files++;
    }
    for (const e of all) {
      const log = join(dst, e.name.replace(/\.ckpt\.json$/, ".jsonl"));
      if (!e.name.endsWith(".ckpt.json") || !existsSync(log)) continue;
      const file = join(dst, e.name);
      const ck = JSON.parse(readFileSync(file, "utf8")) as { position?: { offset: number; seq: number } };
      if (!ck.position) continue;
      if (ck.position.offset > statSync(log).size) throw new Error(`${log} is shorter than its checkpoint says`);
      writeFileSync(file, JSON.stringify({ ...ck, position: position(log, ck.position.offset, ck.position.seq) }));
      out.checkpoints++;
    }
  };
  put(from, to);
  return out;
}

export type BackupRun = { done: Promise<BackupReport>; stop: () => void };

/** The day's backup in a process of its own. */
export function backupApart(root: string, sources: BackupSource[], now: number, command = [process.execPath, process.argv[1] ?? "", "daily-backup"], limitMs = LIMIT_MS): BackupRun {
  const p = spawn(command[0]!, [...command.slice(1), JSON.stringify({ root, sources, now })], { stdio: ["ignore", "pipe", "pipe"] });
  const limit = setTimeout(() => p.kill("SIGKILL"), limitMs);
  const done = new Promise<BackupReport>((ok) => {
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err = `${err}${d}`.slice(-2000)));
    const end = (why: string) => {
      clearTimeout(limit);
      try {
        ok(JSON.parse(out.trim().split("\n").pop()!) as BackupReport);
      } catch {
        ok({ day: day(now), files: 0, copied: 0, linked: 0, bytesCopied: 0, skipped: false, error: `cut short (${why}) ${err.trim().split("\n").pop() ?? ""}`.trim() });
      }
    };
    p.once("error", (e) => end(e.message));
    p.once("close", (code, sig) => end(sig ?? `exit ${code}`));
  });
  return { done, stop: () => void p.kill("SIGKILL") };
}

/** Check every hour; back up once a day, never two at once. Returns the stop (a copy under way ends, and is no backup). */
export function startDailyBackup(stateDir: string, sources: () => BackupSource[], log: (s: string) => void = console.log, run: typeof backupApart = backupApart): () => void {
  const root = join(stateDir, "backups", "daily");
  let going: BackupRun | null = null;
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (going || stopped) return;
    const now = Date.now();
    try {
      if (existsSync(join(root, day(now)))) return;
      const mine = (going = run(root, sources(), now));
      const r = await mine.done;
      if (!r.skipped && !stopped) log(`[backup] ${r.day}: ${r.files} files, ${r.copied} copied (${Math.round(r.bytesCopied / 1e6)} MB), ${r.linked} linked in ${Math.round((Date.now() - now) / 1000)} s${r.error ? `; error: ${r.error}` : ""}`);
    } catch (e) {
      log(`[backup] ${day(now)}: error: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      going = null;
    }
  };
  const first = setTimeout(tick, 5 * 60_000);
  const every = setInterval(tick, 3600_000);
  (first as { unref?: () => void }).unref?.();
  (every as { unref?: () => void }).unref?.();
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(every);
    going?.stop();
  };
}
