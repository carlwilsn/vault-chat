// What the box answers on these routes: one type per answer, used by the server that sends it (server/http.ts reply) and
// by the laptop that reads it (src/boxChat.ts boxGet), so a field renamed, dropped or misspelt on one side does not
// compile. Types only. The laptop can be newer than its box: a reader still allows for a field that is not there yet.
import type { ReleaseHealthChallenge } from "./shippingProtocol";

export type MasterVault = {
  name: string;
  path: string;
  /** The box's main vault (it is never deleted: server/folderOps.ts), so the laptop offers no Delete on it. */
  main?: boolean;
};
export type MasterProject = { name: string; path: string; branch: string | null; origin: string | null; syncing: boolean; ok: boolean | null; error: string | null; lastOkAt: number | null };
/** The vault-chat folder on the box: its layout, its vaults and its projects (the laptop clones what it lacks). */
export type MasterInfo = {
  master: string | null;
  layout: { vaults: string; projects: string; hub: string } | null;
  vaults: MasterVault[];
  projects: MasterProject[];
};

/** A project; `rel`: its folder's display path (null outside the vault-chat folder). */
export type ProjectRow = { slug: string; name: string; folder: string; rel: string | null };

export type UsageWindow = { percent: number; resetsAt: number | null };
/** A scoped weekly limit (one model's, e.g. "Opus"), as Anthropic names it. */
export type UsageScoped = UsageWindow & { label: string };
/** Extra usage (paid past the plan): spent and the monthly cap, in the currency's major unit. */
export type UsageExtra = { enabled: boolean; used: number | null; limit: number | null; percent: number | null; currency: string };
export type PlanUsage = {
  fiveHour: UsageWindow | null;
  weekly: UsageWindow | null;
  /** Per-model weekly limits, when the plan has them. */
  scoped?: UsageScoped[];
  extra?: UsageExtra | null;
  /** When the box last read it all from Anthropic (0: only a turn's figures so far). */
  at: number;
  /** When a turn's rate-limit event last updated a figure. */
  turnAt?: number;
  /**
   * What Anthropic reported, for the record (names only): the rate-limit headers of the last header read
   * (anthropic-ratelimit-unified-…, e.g. "7d-utilization") and the windows the last turn's event carried. With no
   * "5h-…" in either, the 5-hour window is not reported to this sign-in: fiveHour is null and the popover shows no 5-hour row.
   */
  reported?: { headers?: string[]; turn?: string[] };
  source: "usage" | "headers" | null;
  error?: string;
};

/** Each route's answer (GET, status 200). */
export type BoxReplies = {
  "/api/v1/master": MasterInfo;
  "/api/v1/models": { models: { id: string; name: string; efforts: string[] }[]; default?: string; effort: string | null };
  "/api/v1/release-health/challenge": { challenge: ReleaseHealthChallenge | null };
  "/api/v1/usage": PlanUsage;
  "/projects": { projects: ProjectRow[] };
};

/** `Got` with every field `Want` does not have turned to never: TypeScript lets an object carry fields its type lacks,
 *  and a renamed optional field is exactly that. */
export type Exact<Want, Got> = Got extends readonly (infer G)[]
  ? NonNullable<Want> extends readonly (infer W)[] ? Exact<W, G>[] : never
  : Got extends object
    ? { [K in keyof Got]: K extends keyof NonNullable<Want> ? Exact<NonNullable<Want>[K], Got[K]> : never }
    : Got;
