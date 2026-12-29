// The laptop's half of the box's laptop programs (server/laptopRun.ts): a {type: "laptopRun", id} signal says one waits.
// This fetches what to run from the box over the app's own link, starts it hidden through the shell
// (src-tauri/src/laptop_run.rs), posts what it writes and brings it its input, until it ends. The signal carries no
// command, and no page, app or plugin reaches this: it is not an offer (src/pluginOffers.ts), only the box's own feed
// calls it. A box that no longer knows the run (it was restarted) gets no output: one that would stay is stopped.
type Spec = { program: string; args: string[]; cwd?: string; stdin: boolean; limitMs?: number };
type Piece = { out: string; err: string; running: boolean; code: number | null; why: string | null };
export type LaptopRunDeps = {
  /** One request about the run: its answer, or null when the box has no such run. Throws when it can't be reached. */
  post: (b: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  native: <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;
  /** Whether the installed shell can (its command list). */
  able: () => Promise<boolean>;
  pause?: (ms: number) => Promise<unknown>;
  /** Tests: how long a sign of life may go unanswered before the next is sent. */
  beatMs?: number;
};

const said = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 500);

export async function runOnLaptop(id: string, d: LaptopRunDeps): Promise<void> {
  const pause = d.pause ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  /** Its end has reached the box, or this gave up. */
  let closed = false;
  /** Requests under way: each is sent again when the link comes back, as its answer may be lost. The box takes each once. */
  const again = new Set<() => void>();
  /** Through a short loss of the link; past it (about 40 s) the run is given up. */
  const post = (b: Record<string, unknown>) =>
    new Promise<Record<string, unknown> | null>((ok, no) => {
      let [open, tries, done] = [0, 0, false];
      const finish = () => ((done = true), again.delete(go));
      const go = () => {
        if (done || open >= 4) return;
        open++;
        d.post(b).then(
          (r) => (finish(), ok(r)),
          async (e) => {
            open--;
            if (done || open) return;
            if (tries >= 8) return void (finish(), no(e));
            await pause(Math.min(8_000, 400 * 2 ** tries++));
            if (!open) go();
          },
        );
      };
      again.add(go);
      go();
    });
  /** While the run is open the box hears from here every few seconds, whatever the program does. The box holds each request
   *  a moment, which sets the pace; one that stays unanswered does not hold up the next. */
  const alive = async () => {
    const beat = d.beatMs ?? 5_000;
    let [answered, known] = [Date.now(), true];
    while (!closed && known) {
      await new Promise<void>((next) => {
        wake = next;
        d.post({ op: "alive" }).then(
          (r) => {
            if (!r) known = false;
            if (Date.now() - answered > 2 * beat) for (const go of [...again]) go();
            answered = Date.now();
            wake();
          },
          () => void pause(1_000).then(() => wake()),
        );
        void pause(beat).then(() => next());
      });
    }
  };
  let wake = () => {};
  if (!(await d.able())) return void (await d.post({ op: "refuse", error: "the installed laptop app is from before this: it needs its update" }));
  // Once: an answer lost on the way is not asked for again, so nothing runs twice.
  const spec = (await d.post({ op: "take", alive: true }))?.spec as Spec | undefined;
  if (!spec) return;
  void alive();
  try {
    await d.native("laptop_start", { id, program: spec.program, args: spec.args, cwd: spec.cwd ?? null, stdin: spec.stdin, limitMs: spec.limitMs ?? null });
  } catch (e) {
    await post({ op: "refuse", error: said(e) }).finally(() => (closed = true));
    return;
  }
  let over = false;
  const stop = () => d.native("laptop_stop", { id }).catch(() => {});
  const output = async () => {
    for (let n = 1; !over; n++) {
      const p = await d.native<Piece>("laptop_poll", { id, waitMs: 20_000 });
      if (!p.running) over = true;
      if (!p.out && !p.err && p.running) {
        n--;
        continue;
      }
      if (!(await post({ op: "out", n, ...p })) && !spec.limitMs) await stop();
    }
  };
  const input = async () => {
    for (let have = 0; !over; ) {
      const r = await post({ op: "in", have });
      if (over) return;
      if (!r) return void (spec.limitMs ? null : await stop());
      if (r.stop === true) return void (await stop());
      if (r.ended === true) return;
      const from = Number(r.from) || have + 1;
      for (const [i, x] of ((r.input ?? []) as { data: string; close: boolean }[]).entries()) {
        if (from + i <= have) continue;
        // (Closed or ended: its end is on its way out.)
        await d.native("laptop_write", { id, data: x.data, close: x.close }).catch(() => {});
        have = from + i;
      }
    }
  };
  // The box out of reach: the shell ends a program nobody asks after.
  await post({ op: "started" })
    .then(() => Promise.all([output(), input()]))
    .catch(async (e) => {
      over = true;
      console.warn("[laptop-run] given up:", said(e));
      await stop();
    })
    .finally(() => (closed = true));
}
