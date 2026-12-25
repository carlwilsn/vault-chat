// The connected box gets this laptop's keys. One rule: the laptop's keychain
// is the source. On connect the whole set goes to the box (POST /api/v1/keys,
// {name: value}, over the tailnet); any add / change / removal under
// Settings → Keys pushes the set again (a key gone here is removed there).
// The box keeps them in its own key store, never in the vault or git.
import { useStore } from "./store";
import { KEY, keyEntry } from "./keychain";
import { boxLinkFor, boxPost, onKeysPushable } from "./boxChat";

/** Every key this laptop has (user.<name>, each alike) and the Claude sign-in. */
export async function laptopKeys(): Promise<Record<string, string>> {
  const s = useStore.getState();
  const out: Record<string, string> = {};
  for (const [n, v] of Object.entries(s.keys ?? {})) if (v) out[keyEntry(n)] = v;
  // The box makes its store exactly what is pushed, so a key left out here is a
  // key removed from the box — Claude Code's sign-in included.
  if (s.serviceKeys.claudeCode) out[KEY.claudeCode] = s.serviceKeys.claudeCode;
  return out;
}

// The last push's failure, for one quiet line + Retry in Settings → Box.
let failure: string | null = null;
const listeners = new Set<(f: string | null) => void>();
function setFailure(f: string | null): void {
  failure = f;
  for (const l of listeners) l(f);
}
export function subscribeKeyPush(fn: (f: string | null) => void): () => void {
  listeners.add(fn);
  fn(failure);
  return () => listeners.delete(fn);
}

/**
 * Whether the keychain has been read into the store. Before that the store's
 * keys are empty, and the box makes its store exactly what is pushed, so a push
 * then removes every key from the box. Carl's Claude sign-in was wiped exactly
 * so: the app restarted for an update and pushed on connect before its keys had
 * loaded. Waits for the load; false if it never comes (nothing is sent then).
 */
export function keysLoaded(ms = 20_000): Promise<boolean> {
  if (useStore.getState().keysLoaded) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      stop();
      resolve(false);
    }, ms);
    // Under node (the harness tests) waiting for keys does not keep a finished process open; the app's timers are numbers.
    (timer as { unref?: () => void }).unref?.();
    const stop = useStore.subscribe((s) => {
      if (!s.keysLoaded) return;
      clearTimeout(timer);
      stop();
      resolve(true);
    });
  });
}

/** Push the whole set to the box at `url`. Null on success, else the error. */
export async function pushKeysToBox(url: string): Promise<string | null> {
  if (!(await keysLoaded())) {
    const err = "this machine's keys have not loaded, so nothing was sent to the box";
    setFailure(err);
    return err;
  }
  const r = await boxPost({ url, token: useStore.getState().boxToken || null }, "/api/v1/keys", { keys: await laptopKeys() });
  const err = r.ok ? null : r.error || "the box refused the keys";
  setFailure(err);
  return err;
}

/**
 * A key changed: give it to whatever server serves the open vault — his box, or
 * the one the app runs itself when there is no box (boxChat.boxLinkFor).
 *
 * The local one matters as much as a box: it starts with an empty key store, so
 * without this a sign-in on a machine with no box would leave the AI still
 * asking to sign in.
 */
export async function keysChanged(): Promise<void> {
  const link = await boxLinkFor(useStore.getState().vaultPath);
  if (link) await pushKeysToBox(link.url);
}

// boxChat hands a newly connected server its keys through this, so a sign-in
// made before a box existed reaches that box the moment it connects.
onKeysPushable(pushKeysToBox);
