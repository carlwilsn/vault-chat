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
const ahead: { dictation?: Ahead; call?: Ahead } = {};
type Ahead = { url: Promise<string>; at: number; failed?: boolean };
const AHEAD_MS = 14 * 60_000;
/** Kept ahead while he may dictate: asked for again this long after the last, sooner after a refusal. */
const RENEW_MS = 12 * 60_000;
const RETRY_MS = 60_000;
export function address(of: "dictation" | "call"): Promise<string> {
  const ask = () => listen(of);
  const kept = ahead[of];
  const had = kept && Date.now() - kept.at < AHEAD_MS ? kept.url.catch(ask) : ask();
  keep(of);
  return had;
}
const listen = (of: "dictation" | "call"): Promise<string> => askBox("listen", { for: of }).then((r) => String(r.url));
function keep(of: "dictation" | "call"): void {
  const a: Ahead = (ahead[of] = { url: listen(of), at: Date.now() });
  a.url.catch(() => (a.failed = true));
}
/** His first dictation has an address ahead too, however long ago the last one was. */
export function aheadFor(of: "dictation"): void {
  const a = ahead[of];
  if (!a || Date.now() - a.at > (a.failed ? RETRY_MS : RENEW_MS)) keep(of);
}
