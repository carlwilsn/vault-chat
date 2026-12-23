// Signing in with Claude, and the two places it shows: the one line at the top
// of Settings, and the small prompt a blocked AI surface draws in place of
// itself.
//
// Signing in is a token, not a password: `claude setup-token` on a machine with
// a browser prints a long-lived one. Carl runs that command himself, in a real
// terminal, and pastes what it prints — the app drove it for him once, through
// a pty, and it broke four different ways on his Windows laptop before he said
// to stop. There is no other way in ("I don't want the other sign on options").
//
// On a Mac a new user pastes nothing: "Sign in with Claude" runs that command
// in the app (src-tauri/src/claude_signin.rs), the browser opens, one Authorize
// click, and the token goes from the command's output straight into the
// keychain without ever reaching this webview's screen. If that cannot finish
// (no `claude`, a refusal, a timeout, Cancel) the paste flow below shows with
// the one-line reason. Windows and Linux keep the paste flow only.
//
// Either way the token is kept in this machine's keychain like every other key
// and travels to the box the same way (src/keystore.ts), where only the Claude
// Code process is given it — never anything the agent runs (src/keyEnv.ts
// NOT_FOR_COMMANDS). Signing out removes it from the keychain and from the
// store, and the key push that follows removes it from the box too (the box
// makes its store exactly what is pushed: src/boxKeys.ts).
import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Button, Input } from "./ui";
import { openUrl } from "./opener";
import { IS_MAC } from "./shortcuts";
import { useStore } from "./store";
import { boxLinkFor } from "./boxChat";
import { pushKeysToBox } from "./boxKeys";
import { keychainDelete, keychainGet, KEY } from "./keychain";
import { claudeAuthOf, SIGN_IN_BUTTON, SIGN_IN_LINE, type SignInSurface } from "./claudeAuth";
import { claudeTokenRefused, forgetClaudeHealth, useClaudeSignedIn } from "./claudeAuthLive";

/**
 * Everything the sign-in needs from outside itself. Named so the flow below can
 * be driven in a test without Tauri, a browser or a box.
 */
export type SignInIo = {
  /** Make sure this machine has Claude Code at all, fetching the pinned one if
   *  it has none: the command Carl runs has to exist, and so does the server the
   *  app starts for a vault with no box. Immediate where one is installed. */
  ensureCli: () => Promise<{ cli: string; version: string }>;
  /** The keychain's copy, which is the only place the token exists on this machine. */
  storedToken: () => Promise<string | null>;
  /** Mirror it into the store, which is what the box push reads. */
  remember: (token: string) => void;
  /** Push the whole key set to the open vault's box; null, or why not. */
  push: () => Promise<string | null>;
  /** Take the token off this machine (signing out). */
  forget: () => Promise<void>;
  /** macOS: run `claude setup-token` in the app and keep its token in the
   *  keychain (never handed back here). Throws the one-line reason it could not. */
  runSignIn?: () => Promise<void>;
};

/** Token-shaped text taken out of anything shown. */
export const redactTokens = (s: string): string => s.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]");

/**
 * The one-click path: the native side runs the command and keeps the token; this
 * reads it back from the keychain into the store (what the box push reads) and
 * pushes, exactly as a pasted token would be. `why` is one line to show above
 * the paste flow; no answer carries the token.
 */
export async function signInWithClaude(io: SignInIo): Promise<{ ok: true; pushError?: string } | { ok: false; why: string }> {
  if (!io.runSignIn) return { ok: false, why: "not available here" };
  try {
    await io.runSignIn();
  } catch (e) {
    const line = redactTokens(why(e)).split("\n")[0].trim().slice(0, 300);
    return { ok: false, why: line || "the sign-in did not finish" };
  }
  const token = await io.storedToken().catch(() => null);
  if (!token) return { ok: false, why: "the sign-in finished but nothing was kept in the keychain" };
  io.remember(token);
  const err = await io.push().catch(why);
  return err ? { ok: true, pushError: redactTokens(err) } : { ok: true };
}

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The paste field's path: a token the user minted themselves. */
export async function saveTypedToken(io: SignInIo, token: string): Promise<string | null> {
  // Whatever came along with it (spaces, a line break, the prompt text) is not
  // part of it: the token is the one run that starts sk-ant-oat.
  const trimmed = token.match(/sk-ant-oat[A-Za-z0-9_-]+/)?.[0] ?? token.trim();
  if (!trimmed) return "Paste the token first";
  if (!/^sk-ant-oat[A-Za-z0-9_-]{80,}$/.test(trimmed)) {
    return "That doesn't look like the whole token. Copy the full line that starts with sk-ant-oat01-.";
  }
  io.remember(trimmed);
  const err = await io.push().catch(why);
  return err ? `saved on this machine, but the box did not take it: ${err}` : null;
}

/**
 * Sign out: the token off this machine, then the set pushed again so the box
 * drops it too. A push that fails is worth saying — the box can still run turns
 * until something else pushes — but this machine is signed out either way, so
 * it must not read as a failed sign-out.
 */
export async function signOut(io: SignInIo): Promise<string | null> {
  try {
    await io.forget();
  } catch (e) {
    return `could not remove the token from this machine's keychain: ${why(e)}`;
  }
  const err = await io.push().catch(why);
  return err ? `signed out here, but the box kept its copy: ${err}` : null;
}

// The one-click run's state, shared by every SignInFlow on screen (the chat's
// prompt, Settings, voice): a surface that mounts or remounts mid-run (the
// composer swaps its fallback for the plugin) shows the same run, not a fresh
// button.
type RunState = { state: "idle" | "running" | "failed"; why: string | null; url: string | null };
let runState: RunState = { state: "idle", why: null, url: null };
const runSubs = new Set<() => void>();
function setRunState(next: RunState | ((r: RunState) => RunState)): void {
  runState = typeof next === "function" ? next(runState) : next;
  runSubs.forEach((f) => f());
}
function useRunState(): RunState {
  return useSyncExternalStore(
    (f) => (runSubs.add(f), () => void runSubs.delete(f)),
    () => runState,
    () => runState,
  );
}

/** The sign-in driven over Tauri, for the real app. */
function liveIo(vault: string | null, remember: (token: string) => void, forget: () => void): SignInIo {
  const push = async () => {
    const link = await boxLinkFor(vault);
    // No box yet is not an error to recover from: the whole set goes over on
    // connect anyway (src/boxKeys.ts).
    if (!link) return null;
    return pushKeysToBox(link.url);
  };
  return {
    ensureCli: () => invoke<{ cli: string; version: string }>("claude_cli_ensure"),
    runSignIn: () => invoke<void>("claude_signin_run"),
    storedToken: () => keychainGet(KEY.claudeCode),
    remember,
    push,
    forget: async () => {
      // The store first: it is what the push reads, and the keychain delete is
      // best-effort (keychain.ts swallows its own failures).
      forget();
      await keychainDelete(KEY.claudeCode);
    },
  };
}

/** The command that mints the token, shown with a copy button. */
export const SETUP_COMMAND = "claude setup-token";

/**
 * The same command for a machine where `claude` is not on the PATH — the one the
 * app fetched itself. A path with a space in it is quoted, because Carl pastes
 * this into a real shell.
 */
export const setupCommandFor = (cli: string | null): string => (cli ? `${/\s/.test(cli) ? `"${cli}"` : cli} setup-token` : SETUP_COMMAND);

/**
 * The flow itself. Carl, after a day of the button driving `claude setup-token`
 * in a hidden Windows console and breaking four different ways: run the command
 * in a real terminal and paste what it prints. Claude does its own sign-in
 * there, so nothing here can break it. The token lasts about a year and is kept
 * in this machine's keychain and pushed to the box like every key. `onDone`
 * fires once it is saved.
 */
function SignInFlow({ onDone }: { onDone?: () => void }) {
  const vault = useStore((s) => s.vaultPath);
  const setServiceKey = useStore((s) => s.setServiceKey);
  const clearServiceKey = useStore((s) => s.clearServiceKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [copied, setCopied] = useState(false);
  // Whether there is a `claude` on this machine to run the command with, and
  // the one the app fetched if it had to get one.
  const [cli, setCli] = useState<{ have: boolean | null; path: string | null; getting: boolean; pct: number; error: string | null }>({ have: null, path: null, getting: false, pct: 0, error: null });

  const io = liveIo(
    vault,
    (t) => setServiceKey("claudeCode", t),
    () => clearServiceKey("claudeCode"),
  );

  // Is there one at all? Asked once, and never fetching by itself: 350 MB is
  // Carl's decision, not a side effect of opening Settings.
  useEffect(() => {
    let alive = true;
    void invoke<{ version: string } | null>("claude_setup_token_cli")
      .then((r) => alive && setCli((c) => ({ ...c, have: !!r })))
      .catch(() => alive && setCli((c) => ({ ...c, have: null })));
    return () => {
      alive = false;
    };
  }, []);

  // macOS: the one-click sign-in (src-tauri/src/claude_signin.rs); elsewhere the
  // paste flow is all there is. The platform answers at once (no flash of the
  // other flow); the native side has the last word.
  const [auto, setAuto] = useState<boolean>(IS_MAC);
  const run = useRunState();
  const setRun = setRunState;
  const [pasteChosen, setPasteChosen] = useState(false);
  useEffect(() => {
    let alive = true;
    void invoke<boolean>("claude_signin_available")
      .then((r) => alive && setAuto(r === true))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const signInHere = async () => {
    if (runState.state === "running") return;
    setRun({ state: "running", why: null, url: null });
    setError(null);
    const off = await listen<string>("claude-signin-url", (e) => setRun((r) => (r.state === "running" ? { ...r, url: e.payload } : r))).catch(() => null);
    const r = await signInWithClaude(io).finally(() => off?.());
    void import("./appStatus").then((m) => m.noteSignInError(r.ok ? null : r.why)).catch(() => {});
    if (!r.ok) return setRun({ state: "failed", why: r.why, url: null });
    setRun({ state: "idle", why: null, url: null });
    forgetClaudeHealth();
    if (r.pushError) setError(`saved on this machine, but the box did not take it: ${r.pushError}`);
    onDone?.();
  };

  const command = setupCommandFor(cli.path);

  const copy = () => {
    void navigator.clipboard?.writeText(command).then(
      () => setCopied(true),
      () => {},
    );
  };

  /** Get the pinned Claude Code for this machine, so the command above exists. */
  const getCli = async () => {
    setCli((c) => ({ ...c, getting: true, pct: 0, error: null }));
    const off = await listen<[number, number]>("claude-cli-progress", (e) => {
      const [done, total] = e.payload;
      setCli((c) => ({ ...c, pct: total > 0 ? Math.round((done / total) * 100) : c.pct }));
    }).catch(() => null);
    try {
      const r = await io.ensureCli();
      setCli({ have: true, path: r.cli, getting: false, pct: 100, error: null });
      setCopied(false);
    } catch (e) {
      setCli((c) => ({ ...c, getting: false, error: why(e) }));
    } finally {
      off?.();
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    const err = await saveTypedToken(io, token);
    setBusy(false);
    if (err) return setError(err);
    setToken("");
    // The box's answer about Claude is now stale (src/claudeAuth.ts).
    forgetClaudeHealth();
    onDone?.();
  };

  // The one click, before anything about terminals or tokens.
  if (auto && run.state !== "failed" && !pasteChosen) {
    return (
      <div className="space-y-1.5" data-carl-only data-el="claude-signin-flow">
        {run.state === "running" ? (
          <>
            <p className="text-[11.5px] text-foreground/90" data-el="claude-signin-waiting">
              Waiting for you to click Authorize in your browser…
            </p>
            <div className="flex items-center gap-3 text-[10.5px] text-muted-foreground">
              {run.url && (
                <button data-carl-only data-offer-exempt="the Claude sign-in: it handles a credential, kept out of the agent's reach on purpose" onClick={() => void openUrl(run.url!).catch(() => {})} className="underline hover:text-foreground" data-el="claude-signin-open-page">
                  Browser didn't open? Open the sign-in page
                </button>
              )}
              <button data-carl-only data-offer-exempt="the Claude sign-in: it handles a credential, kept out of the agent's reach on purpose" onClick={() => void invoke("claude_signin_cancel").catch(() => {})} className="underline hover:text-foreground" data-el="claude-signin-cancel">
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <Button data-carl-only data-offer-exempt="the Claude sign-in: it handles a credential, kept out of the agent's reach on purpose" size="sm" onClick={() => void signInHere()} data-el="claude-signin-auto">
              {SIGN_IN_BUTTON}
            </Button>
            <p className="text-[10.5px] text-muted-foreground">
              Opens your browser: click Authorize there. Nothing to copy or paste.{" "}
              <button data-carl-only data-offer-exempt="the Claude sign-in: it handles a credential, kept out of the agent's reach on purpose" onClick={() => setPasteChosen(true)} className="underline hover:text-foreground" data-el="claude-signin-paste-instead">
                Paste a token instead
              </button>
            </p>
          </>
        )}
        {error && <p className="text-[10.5px] text-amber-500/90 break-words">{error}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-1.5" data-carl-only data-el="claude-signin-flow">
      {run.state === "failed" && (
        <p className="text-[11px] text-amber-500/90 break-words" data-el="claude-signin-auto-failed">
          Couldn't sign in automatically: {run.why}.{" "}
          <button data-carl-only data-offer-exempt="the Claude sign-in: it handles a credential, kept out of the agent's reach on purpose" onClick={() => void signInHere()} className="underline hover:text-foreground" data-el="claude-signin-retry">
            Try again
          </button>{" "}
          or paste a token:
        </p>
      )}
      <p className="text-[11px] text-muted-foreground">
        Run this in a terminal, sign in in the browser it opens, then paste the token it prints.
      </p>
      <div className="flex items-center gap-2">
        <code className="font-mono text-[11.5px] px-2 py-1 rounded border border-border/60 select-all break-all" data-el="claude-signin-command">
          {command}
        </code>
        <button data-carl-only data-offer-exempt="the Claude sign-in: it handles a credential, kept out of the agent's reach on purpose" onClick={copy} className="text-[10.5px] text-muted-foreground hover:text-foreground underline" data-el="claude-signin-copy">
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <div className="flex gap-2">
        <Input
          type="password"
          value={token}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
            setToken(e.target.value);
            setError(null);
          }}
          onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => e.key === "Enter" && void save()}
          placeholder="sk-ant-oat01-…"
          className="font-mono text-[11.5px]"
          data-carl-only data-el="claude-signin-token"
        />
        <Button data-carl-only data-offer-exempt="the Claude sign-in: it handles a credential, kept out of the agent's reach on purpose" size="sm" onClick={() => void save()} disabled={busy} data-el="claude-signin-save">
          {busy ? "Saving…" : SIGN_IN_BUTTON}
        </Button>
      </div>
      {/* Setup is install vault-chat, sign in, pick a vault: a machine with no
          Claude Code is given one here rather than sent away to install it. */}
      {cli.have === false && !cli.path && (
        <p className="text-[10.5px] text-muted-foreground" data-el="claude-cli-missing">
          {cli.getting ? (
            `Getting Claude Code… ${cli.pct}%`
          ) : (
            <>
              There is no <code className="font-mono">claude</code> on this machine to run it with.{" "}
              <button data-carl-only data-offer-exempt="the Claude sign-in: it handles a credential, kept out of the agent's reach on purpose" onClick={() => void getCli()} className="underline hover:text-foreground" data-el="claude-cli-get">
                Get it
              </button>{" "}
              (about 350 MB, once).
            </>
          )}
        </p>
      )}
      {cli.error && <p className="text-[10.5px] text-amber-500/90 break-words">{cli.error}</p>}
      {error && <p className="text-[10.5px] text-amber-500/90 break-words">{error}</p>}
    </div>
  );
}

/**
 * The one line at the top of Settings: signed in, with Sign out; or the button.
 * Nothing else about Claude belongs anywhere else in Settings.
 */
export function ClaudeAccountLine() {
  const vault = useStore((s) => s.vaultPath);
  const setServiceKey = useStore((s) => s.setServiceKey);
  const clearServiceKey = useStore((s) => s.clearServiceKey);
  const live = useClaudeSignedIn();
  // Settings is the one surface that must not wait for ever: with no vault open
  // there is no box and no server of this app's own, so nothing could answer
  // and "Checking your Claude sign-in…" was all a fresh install ever showed.
  // claudeAuthOf turns that into an answer; a vault whose server has not
  // answered yet is still a wait, which is what the live hook says.
  const { signedIn, known } = live.known ? live : claudeAuthOf(useStore.getState().serviceKeys.claudeCode, vault, null);
  const [error, setError] = useState<string | null>(null);

  // Not known yet (something is being asked and has not answered): one quiet
  // line, never a button that may be wrong a moment later.
  if (!known) {
    return (
      <div className="text-[12px] text-muted-foreground" data-carl-only data-el="claude-account">
        Checking your Claude sign-in…
      </div>
    );
  }

  if (signedIn) {
    const out = async () => {
      setError(null);
      const io = liveIo(
        vault,
        (t) => setServiceKey("claudeCode", t),
        () => clearServiceKey("claudeCode"),
      );
      const err = await signOut(io);
      forgetClaudeHealth();
      if (err) setError(err);
    };
    return (
      <div className="space-y-1" data-carl-only data-el="claude-account">
        <div className="flex items-center gap-2 text-[12px]">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden />
          <span className="text-foreground/90">Signed in to Claude</span>
          <span className="text-muted-foreground/50">·</span>
          <button data-carl-only data-offer-exempt="the Claude sign-in: it handles a credential, kept out of the agent's reach on purpose" onClick={() => void out()} className="text-[11.5px] text-muted-foreground hover:text-foreground underline" data-el="claude-sign-out">
            Sign out
          </button>
        </div>
        {error && <p className="text-[10.5px] text-amber-500/90 break-words">{error}</p>}
      </div>
    );
  }

  // Refused, not merely absent: Carl asked to be told plainly rather than left
  // to read 401s in his chat. The reason is the API's own words, in a tooltip;
  // the line itself says what to do about it.
  const refused = claudeTokenRefused();
  return (
    <div className="space-y-1" data-carl-only data-el="claude-account">
      {refused && (
        <p className="text-[11px] text-amber-500/90" title={refused} data-el="claude-token-refused">
          Claude would not take the sign-in this box has. Sign in again.
        </p>
      )}
      <SignInFlow />
    </div>
  );
}

/**
 * What a blocked AI surface draws in place of itself: one sentence and one
 * button. Signed in, or not known yet, it draws nothing and the surface shows
 * as it always did (see src/claudeAuth.ts on why `known` must hold it back).
 */
export function ClaudeSignInPrompt({ surface }: { surface: SignInSurface }) {
  const { signedIn, known } = useClaudeSignedIn();
  if (signedIn || !known) return null;
  return (
    <div
      className="rounded-2xl border border-border bg-background px-3.5 py-3 space-y-2"
      data-carl-only data-el="claude-signin-prompt"
      data-surface={surface}
    >
      <p className="text-[12.5px] text-foreground/90">{SIGN_IN_LINE[surface]}</p>
      <SignInFlow />
    </div>
  );
}

/** Whether a surface should draw ClaudeSignInPrompt instead of itself. */
export function useAiBlocked(): boolean {
  const { signedIn, known } = useClaudeSignedIn();
  return known && !signedIn;
}
