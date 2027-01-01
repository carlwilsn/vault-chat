// What the box's voice log gets from the laptop about a dictation (<state>/logs/voice.jsonl): times and outcomes, never a
// word of it. How each cleaning went the box writes itself (server/dictation.ts); from here comes only what it can't
// know: that it never answered.
import { useStore } from "../store";
import { VoiceLogShipper } from "../voiceShip";

const ship = new VoiceLogShipper({ device: "laptop", only: /^dictation/ });
ship.post = async (body) => {
  const { boxLinkFor, boxPost } = await import("../boxChat");
  const link = await boxLinkFor(useStore.getState().vaultPath);
  if (!link) throw new Error("no box");
  const r = await boxPost(link, "/api/v1/board/log", body);
  if (!r.ok) throw new Error(r.error ?? "not sent");
};

/** One dictation, when it ends. From the key: `micMs` until the microphone was open, `soundMs` until its first sound was
 *  in (what he said before that is lost), `streamMs` until the transcriber's stream was open, `firstWordMs` until the first word was on the screen; null: it never
 *  came. A microphone that was ready (./mic.ts) has 0 for the first two. */
export type DictationLine = { kind: string; micMs: number | null; soundMs: number | null; streamMs: number | null; firstWordMs: number | null; ms: number; sentences: number; ended: "stopped" | "cancelled" | "failed" };
export function noteDictation(l: DictationLine): void {
  ship.installPageHide();
  ship.add("dictation", l);
}

/** Hold to talk was turned on: `ms` until the microphone was ready. */
export function noteMicReady(ms: number): void {
  ship.installPageHide();
  ship.add("dictation ready", { ms });
}

/** `ask`'s answer; an error when it takes longer than `limit`. `lost` hears of a box that never answered. */
export async function answerWithin<T>(ask: () => Promise<T>, limit: number, lost: (l: { outcome: "never answered" | "unreachable"; ms: number }) => void = (l) => ship.add("dictation clean", l)): Promise<T> {
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => {
      lost({ outcome: "never answered", ms: Math.round(performance.now() - t0) });
      no(new Error("the box did not answer in time"));
    }, limit);
  });
  try {
    return await Promise.race([
      late,
      ask().catch((e: unknown) => {
        if ((e as { unreachable?: boolean }).unreachable && performance.now() - t0 < limit) lost({ outcome: "unreachable", ms: Math.round(performance.now() - t0) });
        throw e;
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
