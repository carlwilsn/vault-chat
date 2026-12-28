// Asking the server under test: one slow answer (a busy disk, a long copy) is waited out and counted; a server that
// stays silent past the limit, or has exited, still fails the run.
export function patient({ base, tryMs = 10_000, limitMs = 180_000, pauseMs = 1000, exited = () => false, log = () => {} }) {
  const slow = [];
  /** One try, for loops that poll and have their own end. */
  const once = async (path, ms = tryMs) => (await fetch(base + path, { signal: AbortSignal.timeout(ms) })).json();
  /** Tries again until it answers; throws after limitMs without one. */
  const get = async (path) => {
    const t0 = Date.now();
    for (let tries = 1; ; tries++) {
      try {
        const got = await once(path, Math.max(1, Math.min(tryMs, limitMs - (Date.now() - t0))));
        if (tries > 1) { slow.push({ path, ms: Date.now() - t0, tries }); log(`slow answer: ${path} after ${Math.round((Date.now() - t0) / 1000)} s, try ${tries}`); }
        return got;
      } catch (e) {
        if (exited()) throw new Error(`the server exited; ${path} has no answer`);
        if (Date.now() - t0 + pauseMs >= limitMs) throw new Error(`the server is stuck: ${path} had no answer in ${Math.round((Date.now() - t0) / 1000)} s, ${tries} tries (${e?.message ?? e})`);
        await new Promise((r) => setTimeout(r, pauseMs));
      }
    }
  };
  /** Sent once and waited for as long: a second try could send the message twice. */
  const post = async (path, body) => (await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(limitMs) })).json();
  return { once, get, post, slow };
}
