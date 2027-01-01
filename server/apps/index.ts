// The apps of every vault on the box (server/apps/host.ts is one vault's): a host per vault, started when a window or the
// agent asks for its apps, and at the server's start for a vault where Carl switched a background part on.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AppHost, type HostOptions } from "./host";

export type AppVault = { name: string; path: string };
export type AppsOptions = {
  stateDir: string;
  vaults: () => AppVault[];
  /** Files apps wrote in a vault (vault-relative): shown and synced like any the agent writes. */
  wrote: (vault: AppVault, paths: string[]) => void;
  look?: HostOptions["look"];
  ask?: (vault: AppVault, q: Parameters<NonNullable<HostOptions["ask"]>>[0]) => Promise<string>;
  sources?: HostOptions["sources"];
  programs?: HostOptions["programs"];
};

export class Apps {
  private hosts = new Map<string, AppHost>();
  private shut = false;
  constructor(private o: AppsOptions) {}
  private dir(v: AppVault): string { return join(this.o.stateDir, "apps", v.name); }
  /** A vault's apps; null: no such vault, or the server is ending. */
  at(path: string): AppHost | null {
    const p = resolve(path), had = this.hosts.get(p);
    if (had || this.shut) return this.shut ? null : had!;
    const v = this.o.vaults().find((x) => resolve(x.path) === p);
    if (!v || !/^[A-Za-z0-9_][\w. -]{0,63}$/.test(v.name)) return null;
    mkdirSync(this.dir(v), { recursive: true, mode: 0o700 });
    const ask = this.o.ask;
    const h = new AppHost({
      vault: p, stateDir: this.dir(v), wrote: (paths) => this.o.wrote(v, paths), sources: this.o.sources, look: this.o.look,
      ...(ask ? { ask: (q) => ask(v, q) } : {}),
      programs: { ...this.o.programs, protect: () => [this.o.stateDir, ...this.o.vaults().map((x) => x.path)] },
    });
    h.start();
    this.hosts.set(p, h);
    return h;
  }
  /** At the server's start: the vaults with something switched on. */
  start(): void {
    for (const v of this.o.vaults()) {
      const f = join(this.dir(v), "switches.json");
      try { if (existsSync(f) && Object.values(JSON.parse(readFileSync(f, "utf8")) as Record<string, { on?: boolean }>).some((s) => s.on)) this.at(v.path); } catch (e) { console.error(`[apps] ${v.name}: ${(e as Error).message}`); }
    }
  }
  /** Every wait answered, every process and program ended. */
  close(): void { this.shut = true; for (const h of this.hosts.values()) h.close(); this.hosts.clear(); }
}

let live: Apps | null = null;
export const setApps = (a: Apps | null): void => void (live = a);
/** The apps of the vault at this path, for the agent's tools (none: a server without them). */
export const appsAt = (path: string): AppHost | undefined => live?.at(path) ?? undefined;
