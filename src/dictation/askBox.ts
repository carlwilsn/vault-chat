// What dictation asks the box for: a transcription stream's address, and a sentence cleaned (server/dictation.ts).
import { useStore } from "../store";

export async function askBox(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { boxLinkFor, boxPost } = await import("../boxChat");
  const link = await boxLinkFor(useStore.getState().vaultPath);
  if (!link) throw new Error("connect your box to dictate");
  const r = await boxPost(link, `/api/v1/dictation/${path}`, body);
  if (!r.ok) throw Object.assign(new Error(r.error ?? "the box did not answer"), { unreachable: r.network });
  return r.data ?? {};
}

/** The next stream's address, asked for as each dictation starts: it is good for 15 minutes, and a dictation that has one
 *  hears its first word sooner. */
let ahead: { url: Promise<string>; at: number } | null = null;
const AHEAD_MS = 14 * 60_000;
export function address(): Promise<string> {
  const ask = () => askBox("listen", {}).then((r) => String(r.url));
  const had = ahead && Date.now() - ahead.at < AHEAD_MS ? ahead.url.catch(ask) : ask();
  const next = ask();
  next.catch(() => {});
  ahead = { url: next, at: Date.now() };
  return had;
}
