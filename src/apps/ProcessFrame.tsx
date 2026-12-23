import type { AppInfo } from "./client";
/** A program the box runs, in its tile (server/apps/process.ts). */
export function ProcessFrame({ app }: { app: AppInfo }) {
  return <p className="p-6 text-[13px] text-muted-foreground">{app.name} is not built yet.</p>;
}
