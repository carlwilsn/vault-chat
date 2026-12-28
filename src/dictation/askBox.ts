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
type Ahead = { url: Promise<string>; at: number };
const AHEAD_MS = 14 * 60_000;
export function address(of: "dictation" | "call"): Promise<string> {
  const ask = () => askBox("listen", { for: of }).then((r) => String(r.url));
  const kept = ahead[of];
  const had = kept && Date.now() - kept.at < AHEAD_MS ? kept.url.catch(ask) : ask();
  const next = ask();
  next.catch(() => {});
  ahead[of] = { url: next, at: Date.now() };
  return had;
}
