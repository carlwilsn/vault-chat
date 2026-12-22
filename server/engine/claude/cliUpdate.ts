// Keeping the box's Claude Code current. A model is only listed by a CLI that was built after it, so a CLI that moves
// only with our releases shows a new model only after a code change. Once a day the box asks npm for the newest CLI,
// and takes it when it is on the same 0.3.x package line (CLI 2.1.x), matches npm's published hash, runs here and
// answers supportedModels() to this server's own SDK. Anything else: the CLI it has stays, and one line says why.
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { downloadCli, packageFor, realDeps, REGISTRY } from "./cliFetch";
import { cliVersion, newerVersion, placeCli, placedCliPath } from "./cliInstall";
import { elfInterpreter, probe, wrapper } from "./install";

export type CliUpdateDeps = {
  fetch: typeof fetch;
  download: (dir: string, pkg: string, version: string) => ReturnType<typeof downloadCli>;
  /** Start `cli` and ask it for its models, as a session would: how many it listed (0: it could not). */
  models: (cli: string) => Promise<number>;
};

/** downloadCli, proving the binary as this box runs it (through the loader on NixOS, where it cannot start directly). */
export const downloadHere: CliUpdateDeps["download"] = (dir, pkg, version) => downloadCli(dir, pkg, version, { ...realDeps(), probe: cliVersion });

/** The npm package's 0.3.N is CLI 2.1.N. */
const patchOf = (v: string, line: "0.3" | "2.1") => (v.startsWith(`${line}.`) && /^\d+$/.test(v.slice(line.length + 1)) ? v.slice(line.length + 1) : null);

/** One check. The new version when it was swapped in, else null. */
export async function updateCli(stateDir: string, d: CliUpdateDeps, log: (s: string) => void): Promise<string | null> {
  const placed = placedCliPath(stateDir);
  const dir = join(stateDir, "claude", "update");
  try {
    const have = cliVersion(placed);
    const pkg = packageFor(process.platform, process.arch);
    if (!have || !pkg) return null;
    const res = await d.fetch(`${REGISTRY}/${pkg}/latest`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`npm answered ${res.status}`);
    const latest = String(((await res.json()) as { version?: string }).version ?? "");
    const patch = patchOf(latest, "0.3");
    if (!patch) throw new Error(`npm's latest is ${latest || "unnamed"}, not on the 0.3.x line this server speaks`);
    const current = patchOf(have, "2.1");
    if (!current || !newerVersion(`2.1.${patch}`, have)) return null;

    const got = await d.download(dir, pkg, latest);
    // Run it as sessions will (through the loader where needed) and ask it for its models.
    const loader = probe(got.unpacked) ? null : elfInterpreter(process.execPath);
    const run = loader && existsSync(loader) ? wrapper(dir, "claude-try", [loader, got.unpacked]) : got.unpacked;
    if (!(await d.models(run))) throw new Error(`${latest} listed no models to this server`);
    copyFileSync(placed, `${placed}.prev`);
    const r = placeCli({ from: got.unpacked, stateDir });
    if ("error" in r) throw new Error(r.error);
    log(`Claude Code updated ${have} -> ${r.install.version} (the old one is ${placed}.prev)`);
    return r.install.version;
  } catch (e) {
    log(`Claude Code not updated, keeping the one here: ${(e as Error).message}`);
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
