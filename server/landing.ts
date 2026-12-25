// "Landed" means running where Carl uses it (Practice.md: done means seen working where the user uses it). An accepted
// ship (ship-results/<name>.result: exit=0, "Accepted <sha>") is not landed until every part it changed runs it:
//   core    src/, index.html, vite/tailwind/postcss config: the laptop's core bundle (its launch report, host-builds.json
//           core.commit) has the accepted commit in its history (Carl pressed OK on the Ready card, the window reloaded);
//   server  server/, phone/: the box's running server (SERVER_REV) has it;
//   native  src-tauri/: the laptop's installed app (nativeVersion v<x>, whose tag's parent is the main it was built
//           from) has it.
// A ship that changed none of them (tests, docs, CI) is landed on acceptance.
// The box checks each open ship every minute (startLanding) and, once all its parts run it, writes
// <results>/<name>.landed ("landed=<time>" and one line per part): the shipping session waits for that file in the
// background as it waited for the .result. Read it: box:jobs state `ships` (every recent ship, landed or what it still
// waits on; its watch fires when one lands), or the .landed file itself. Shipped / landed is said only once it exists.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coreFlags, flagFixed } from "./coreBundles";

export type Part = "core" | "server" | "native";
export const PART_NAMES: Record<Part, string> = { core: "laptop core", server: "box server", native: "laptop app (installer)" };

/** The parts a changed file needs running before the ship has landed (none: a test, doc or CI file). */
export function partOf(file: string): Part | null {
  // A test or its fixture changes nothing that runs (a box server build need not even follow it).
  if (/(^|\/)(test|tests|__snapshots__|fixtures)\//.test(file) || /\.test\.tsx?$/.test(file)) return null;
  if (file.startsWith("src-tauri/")) return "native";
  if (file.startsWith("src/") || /^(index\.html|vite\.config\.ts|tailwind\.config\.js|postcss\.config\.js)$/.test(file)) return "core";
  if (file.startsWith("server/") || file.startsWith("phone/")) return "server";
  return null;
}

export type Running = { core?: string | null; server?: string | null; native?: string | null };
export type ShipLanding = {
  name: string;
  sha: string;
  acceptedAt: number;
  parts: Part[];
  /** Per part: the revision running there now, and whether it has the accepted commit. */
  live: Partial<Record<Part, { rev: string | null; ok: boolean }>>;
  landed: boolean;
  /** When the .landed file was written (landed ships only). */
  landedAt?: string;
};

type Git = (args: string[]) => string | null;
export const gitIn = (repo: string): Git => (args) => {
  try {
    return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).trim();
  } catch {
    return null;
  }
};
const has = (git: Git, sha: string, rev: string | null | undefined): boolean => !!rev && git(["merge-base", "--is-ancestor", sha, rev]) !== null;

/** The accepted commit and the main range it added, from a .result body; null when it is not an accepted ship. */
export function parseAccepted(body: string): { sha: string; range: string } | null {
  if (!/^exit=0$/m.test(body)) return null;
  const sha = /Accepted ([0-9a-f]{7,40})/.exec(body)?.[1];
  if (!sha) return null;
  // The publish line "   b8143f01..05d2203a  main -> main" names what this ship added to main.
  const push = /([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})\s+main -> main/.exec(body);
  return { sha, range: push && sha.startsWith(push[2]) ? `${push[1]}..${sha}` : `${sha}^..${sha}` };
}

/** The revisions running now: the laptop's core and native app (its last report), the box's own server. */
export function runningNow(o: { stateDir: string; serverRev: string; git: Git }): Running {
  type Report = { core?: { commit?: string }; revision?: string; nativeVersion?: string };
  let laptop: Report | null = null;
  try {
    laptop = (JSON.parse(readFileSync(join(o.stateDir, "host-builds.json"), "utf8")) as Record<string, Report>).laptop ?? null;
  } catch {
    /* no report yet */
  }
  const nv = laptop?.nativeVersion;
  return {
    core: laptop?.core?.commit ?? null,
    server: o.serverRev || null,
    // The release tag is a version-only child of the main it was built from.
    native: nv && /^[\w.-]+$/.test(nv) ? o.git(["rev-parse", "--verify", "-q", `v${nv}^{commit}^`]) : null,
  };
}

/** One accepted ship's landing now. */
export function landingOf(name: string, body: string, acceptedAt: number, running: Running, git: Git): ShipLanding | null {
  const acc = parseAccepted(body);
  if (!acc) return null;
  const files = (git(["diff", "--name-only", acc.range]) ?? "").split("\n").filter(Boolean);
  // No diff readable (the commit is not in this repo): every part, so nothing is called landed unchecked.
  const parts = files.length ? [...new Set(files.map(partOf).filter((p): p is Part => !!p))] : (["core", "server", "native"] as Part[]);
  const live: ShipLanding["live"] = {};
  for (const p of parts) live[p] = { rev: running[p] ?? null, ok: has(git, acc.sha, running[p]) };
  return { name, sha: acc.sha, acceptedAt, parts, live, landed: parts.every((p) => live[p]!.ok) };
}

export type LandingOptions = { workDir: string; stateDir: string; repo: string; serverRev: string; now?: number; days?: number; since?: number };

/** Every accepted ship of the last `days` (default 3), newest first, with its landing now. */
export function shipLandings(o: LandingOptions): ShipLanding[] {
  const dir = join(o.workDir, "ship-results");
  if (!existsSync(dir)) return [];
  const now = o.now ?? Date.now(), from = Math.max(now - (o.days ?? 3) * 86_400_000, o.since ?? 0);
  const git = gitIn(o.repo);
  let running: Running | null = null;
  const out: ShipLanding[] = [];
  for (const n of readdirSync(dir)) {
    if (!n.endsWith(".result") || n.startsWith("nightly-")) continue;
    const p = join(dir, n);
    const at = statSync(p).mtimeMs;
    if (at < from) continue;
    const body = readFileSync(p, "utf8");
    if (!parseAccepted(body)) continue;
    const name = n.slice(0, -".result".length);
    const landedFile = join(dir, `${name}.landed`);
    const acc = parseAccepted(body)!;
    // A .landed of an earlier ship of the same name (names are reused on a retry or a later change) does not count.
    const landedText = existsSync(landedFile) ? readFileSync(landedFile, "utf8") : "";
    if (landedText && /^sha=(\w+)$/m.exec(landedText)?.[1] === acc.sha) {
      out.push({ name, sha: acc.sha, acceptedAt: at, parts: [], live: {}, landed: true, landedAt: /^landed=(.*)$/m.exec(landedText)?.[1] });
      continue;
    }
    running ??= runningNow({ stateDir: o.stateDir, serverRev: o.serverRev, git });
    const l = landingOf(name, body, at, running, git);
    if (l) out.push(l);
  }
  return out.sort((a, b) => b.acceptedAt - a.acceptedAt);
}

const listeners = new Set<() => void>();
/** A ship's slow checks failed after it was accepted, or main fixed that: the box:jobs watch fires. */
export const shipsChanged = (): void => listeners.forEach((fn) => fn());
/** Called each time a ship lands or shipsChanged says so (box:jobs watch). Returns the undo. */
export function onLanded(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Write <name>.landed for each open ship that now runs everywhere it must; returns the names written. */
export function markLanded(o: LandingOptions): string[] {
  const written: string[] = [];
  const now = o.now ?? Date.now();
  for (const l of shipLandings(o)) {
    if (l.landedAt || !l.landed) continue;
    const lines = l.parts.length
      ? l.parts.map((p) => `live: ${PART_NAMES[p]} runs ${l.live[p]!.rev!.slice(0, 12)} (has ${l.sha.slice(0, 12)})`)
      : ["nothing to install: the ship changed no core, server or native file"];
    const mins = Math.max(0, Math.round((now - l.acceptedAt) / 60_000));
    writeFileSync(join(o.workDir, "ship-results", `${l.name}.landed`), `landed=${new Date(now).toISOString()}\nsha=${l.sha}\nafter=${mins} min from acceptance\n${lines.join("\n")}\n`);
    written.push(l.name);
  }
  if (written.length) shipsChanged();
  return written;
}

/** box:jobs state `ships`: one line per recent accepted ship. */
export function shipsText(o: LandingOptions): string {
  const all = shipLandings(o);
  if (!all.length) return "No accepted ships in the last 3 days.";
  // As the Ready card says it: slow checks that failed after acceptance, until a later main fixes them.
  const flags = coreFlags(o.stateDir).filter((f) => all.some((l) => l.sha === f.commit) && !flagFixed(f, o.repo, "refs/heads/main"));
  const flag = (sha: string) => {
    const f = flags.find((x) => x.commit === sha);
    return f ? `; LATER CHECKS FAILED, not fixed on main yet: ${f.why}` : "";
  };
  const ago = (t: number) => `${Math.max(0, Math.round(((o.now ?? Date.now()) - t) / 60_000))} min ago`;
  return all
    .map((l) => {
      const head = `${l.name} (${l.sha.slice(0, 8)}, accepted ${ago(l.acceptedAt)})`;
      if (l.landed) return `${head}: LANDED${l.landedAt ? ` ${l.landedAt}` : ""}${l.parts.length ? "" : " (nothing to install)"}${flag(l.sha)}`;
      const waits = l.parts.filter((p) => !l.live[p]!.ok).map((p) => `${PART_NAMES[p]} (runs ${l.live[p]!.rev?.slice(0, 8) ?? "unknown"}${p === "core" ? "; Carl's OK on the Ready card, or the laptop is closed" : p === "native" ? "; the installer release (windows-check, ship.yml), then Install & restart" : "; the box's server swap"})`);
      return `${head}: NOT LANDED, waiting on ${waits.join(", ")}${flag(l.sha)}`;
    })
    .join("\n");
}

let config: LandingOptions | null = null;
/** What this server follows (null: none, e.g. the laptop's own server or a test). */
export const landingConfig = (): LandingOptions | null => config;

/** The box: follow its ships' landing. Ships accepted before the first start are not followed (no flood of old ones). */
export function startLanding(o: Omit<LandingOptions, "since">): { tick: () => string[] } | null {
  if (!existsSync(join(o.workDir, "ship-results"))) return null;
  const file = join(o.stateDir, "landing.json");
  let since = Date.now();
  try {
    since = Number(JSON.parse(readFileSync(file, "utf8")).since) || since;
  } catch {
    mkdirSync(o.stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ since }));
  }
  config = { ...o, since };
  const tick = () => {
    try {
      return markLanded({ ...config!, now: Date.now() });
    } catch (e) {
      console.error(`[landing] ${(e as Error)?.message ?? e}`);
      return [];
    }
  };
  setInterval(tick, 60_000).unref();
  return { tick };
}
