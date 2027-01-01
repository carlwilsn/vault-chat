import { CACHE_PREFIX, encodeBoxCache, pruneBoxCaches, type CacheFile } from "./boxCache";
import { aloud } from "./speakAloud";
import { saveBeforeSend } from "./saveBeforeSend";
import type { EditProposal } from "./complete";
import { INTENT_BACKOFF_MS, ONE_RETRY_MS, withRetry } from "./boxRetry";
// Box-mode chat. When a vault's `.vault-chat/sync.json` names a box, every
// agent turn runs on the box and the box's event log is the conversation
// (src/convlog/protocol.ts). This client writes nothing: it sends intents
// (send / steer / queue / take back / stop / answer / delete) and folds the log
// with the one reducer (src/convlog/reduce.ts), exactly like the popout and the
// phone. What the store shows for a box conversation is a pure projection of
// that fold (src/convlog/view.ts), plus this client's own messages still on
// their way (shown under the id the box will echo back, and confirmed in place).
//
// - The list: GET /api/v2/conversations (rows folded up to `seq`), then every
//   record after it from /poll?after=N, kept current with reduceRow.
// - A conversation: its checkpoint (the box's fold, equal to folding its
//   records) the first time it is opened, then its records from the same poll.
// - Reconnect: /poll?after=<cursor> answers exactly what was missed. Only a
//   cursor from another log (`reset`) starts over.
// - A small cache in localStorage (rows, the recent pictures, the cursor) shows
//   the last state at once and lets a reconnect fetch only the tail.
//
// Never active headless (the server bundles this module and IS the box).
//
// The app log follows one message across laptop → box → pi by the ids the box's
// turn log carries too (server/engine/turnLog.ts): `box.intent` (conv, cmid,
// outcome, ms) when this client sends, `box.turn` (conv, turn: start / end)
// and `box.shown` (conv, cmid, pi's entry id) when the feed brings them back,
// and `box.feed` for the poll itself (connect, drop, reset, resync, cursor).
import { LAPTOP_IDLE_MS, startAttentionBeat, type AttentionBeat } from "./attentionBeat";
import { invoke } from "@tauri-apps/api/core";
import { imageMime } from "./imageMime";
import type { BoxReplies } from "./boxReplies";
import { vlog } from "./debugLog";
import { agentActs } from "./agentStep";
import { projectForSend } from "./projects";
import { useStore, type ChatAttachment, type ChatMessage, type FileUpload, type LiveTool } from "./store";
import { readBoxConfig, boxSyncNow } from "./vaultSync";
import { boxFileChanged } from "./liveReload";
import { foldSupervisorRecords } from "./pluginSupervisorApp";
import { foldAppPluginRecords, loadAppPluginStates } from "./appPluginState";
import type { Conversation } from "./conversations";
import type { LogRecord, PollAnswer } from "./convlog/protocol";
import { emptyPicture, emptyRow, foldInto, isOpen, pendingOf, reduceRow, type Picture, type RowState } from "./convlog/reduce";
import { RETRY_TEXT, makeChatView, type ChatView } from "./convlog/view";
import { subscribeTranslators } from "./convlog/translators";
import { MAIN_ID, threadKindOf } from "./threads";
import { startOfferHistory } from "./offerHistory";
import { pushLayoutChanges, restoreKeptTiles } from "./layoutOps";
import { isPopout, isSecondWindow, windowNo } from "./windowKind";
import { openWindow, setWindowBoxPost, windowClosing } from "./newWindow";
import { probeLaptopReleaseHealth } from "./laptopReleaseHealth";

export const BOX_UNREACHABLE = "Box unreachable";
/** The calm words while the app (re)connects to the box: no error, a message sent now waits for it. */
export const CONNECTING = "Connecting to the box…";
const cleaned = new WeakMap<ChatMessage[], ChatMessage[]>();
/** A chat without the messages other chats' agents posted into it ("↗", src/convlog/view.ts): the agents' own talk, which
 *  Carl does not want to see (12-26). The one that started a chat stays: it says what the chat is about. */
export function withoutAgentPosts(messages: ChatMessage[]): ChatMessage[] {
  let out = cleaned.get(messages);
  if (!out) {
    out = messages.filter((m, i) => i === 0 || !(m.role === "user" && m.system && m.content.startsWith("↗ ")));
    if (out.length === messages.length) out = messages;
    cleaned.set(messages, out);
  }
  return out;
}

/** How long a waiting message may be missing from both the log's pending and its transcript before it is called dropped. */
const DROP_GRACE_MS = 3000;
/** No box for this vault, and none could be run here: the chat has nothing to run on. */
export const NO_BOX = "Connect your box to chat";
/** No box, but the app is starting the server for this vault itself. */
export const STARTING = "Starting this vault's server";
export const STARTING_STATE: BoxChatState = { on: false, reachable: null, reason: "", starting: true };

/** Why the box did not answer, in words (the raw error from the request). */
export function unreachableWhy(raw: string, tailscale?: { installed: boolean; connected: boolean } | null): string {
  if (tailscale && tailscale.installed && !tailscale.connected) return "Tailscale is not connected";
  if (/timed? ?out|timeout|deadline/i.test(raw)) return "the box did not answer in time";
  if (/refused|reset|closed|502|503|504/i.test(raw)) return "the box is down or restarting";
  if (/dns|resolve|no route|unreachable|network|connect/i.test(raw)) return "no route to the box (is Tailscale connected?)";
  // The transport's own words ("error sending request for url (…)", "Failed to fetch") stay in the reason, for
  // diagnostics (the line's tooltip, the gate's state); the line says it plainly.
  if (/error sending request|fetch|request|http|url/i.test(raw)) return "the box is not answering";
  return raw.trim() && raw.length <= 80 ? raw.trim() : "the box is not answering";
}

/** The store's `boxChat`: null until the vault's box is known; `on: false`, no box (the chat says so). */
export type BoxChatState = {
  on: boolean;
  /** null = not known yet (first contact pending). */
  reachable: boolean | null;
  reason: string;
  /**
   * This machine has no box and the app is starting the server for this vault
   * itself. Not yet on, but "connect a box" is the wrong thing to say: it is
   * doing the thing that makes a box unnecessary, and a cold server takes a
   * moment (src-tauri/src/local_server.rs).
   */
  starting?: boolean;
};

/** `vault`: this vault's name on the box (sync.json); every request carries it, so the box runs it in that vault's own engine. */
export type Link = { url: string; token: string | null; vault?: string | null };
type HttpResult = { status: number; body: string };

const POLL_TIMEOUT_MS = 35_000;
/** A quick "are you there" after a failed poll: /poll?after=latest answers at once, so the link counts as up the moment
 *  the box answers, not when the next long poll (held up to 25 s) returns. */
const PROBE_TIMEOUT_MS = 8_000;
/**
 * How the feed reconnects. A failed poll first shows "Connecting to the box…" (reachable null, the raw error kept as
 * the reason for diagnostics); only after `graceMs` of awake time still failing is the box called unreachable.
 * Measured on Carl's laptop (box app.jsonl box.feed, 11-23): a wake from sleep drops the feed and it comes back by
 * itself; the old "unreachable" windows clustered at 26-30 s, which was ~1 s of retry plus the 25 s long poll that had
 * to return before the app noticed. `retryMs` is the backoff cap while connecting (each attempt itself may take up to
 * the 10 s connect timeout); `slowRetryMs` after the grace. Tests shorten them.
 */
export const connectTiming = { graceMs: 30_000, retryMs: 2_000, slowRetryMs: 15_000, sleepGapMs: 10_000, tickMs: 2_000 };
const CACHE_MAX_PICTURES = 12;

function headless(): boolean {
  return !!(globalThis as { __VC_HEADLESS__?: unknown }).__VC_HEADLESS__;
}

export function newClientId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** The box this vault's chat runs on, or null (not box mode / headless). */
/**
 * Hand the laptop's keys to a server we just connected to. Set by boxKeys at
 * import time rather than imported here: boxKeys already imports this module,
 * and a cycle between the two is not worth the convenience.
 */
let pushKeys: ((url: string) => Promise<string | null>) | null = null;
export function onKeysPushable(fn: (url: string) => Promise<string | null>): void {
  pushKeys = fn;
}
function pushVaultKeys(url: string): Promise<string | null> {
  return pushKeys ? pushKeys(url) : Promise.resolve(null);
}

/**
 * The server this app is running itself for a vault with no box. Started only by
 * ensureLocalServer, never by boxLinkFor: boxLinkFor is asked constantly, by
 * every caller that wants to reach the box, and starting a process from there
 * would spawn one as a side effect of an incidental question.
 */
const localServers = new Map<string, Promise<Link | null>>();
const localLinks = new Map<string, Link>();

/**
 * Run the server here for a vault that has no box, and remember where it is so
 * boxLinkFor can hand it out (src-tauri/src/local_server.rs). Called where the
 * app settles on a vault; asking twice joins the first attempt rather than
 * racing it into two servers. Loopback needs no token — the server authorises a
 * direct 127.0.0.1 caller by that alone.
 */
export async function ensureLocalServer(vault: string | null): Promise<Link | null> {
  if (!vault || headless()) return null;
  const have = localLinks.get(vault);
  if (have) return have;
  // A box of his own wins: nothing is started for a vault that has one.
  const cfg = await readBoxConfig(vault);
  if (cfg?.box) return null;
  let pending = localServers.get(vault);
  if (!pending) {
    pending = invoke<{ url: string }>("local_server_start", { vault })
      .then((r) => (r?.url ? { url: r.url.replace(/\/+$/, ""), token: null, vault: null } : null))
      .catch(() => null);
    localServers.set(vault, pending);
  }
  const local = await pending;
  // A failed attempt is not remembered: a later try (a vault chosen, a build
  // that carries the server) should still be able to succeed.
  localServers.delete(vault);
  if (local) localLinks.set(vault, local);
  return local;
}

/** The server this app runs itself for `vault` (no box), if it started one. */
export function localServerLink(vault: string | null): Link | null {
  return vault ? localLinks.get(vault) ?? null : null;
}

/**
 * Where this vault's server is: his box when one is configured, else the one
 * this app started for it (ensureLocalServer). Asks nothing and starts nothing.
 */
export async function boxLinkFor(vault: string | null): Promise<Link | null> {
  if (!vault || headless()) return null;
  const cfg = await readBoxConfig(vault);
  if (cfg?.box) return { url: cfg.box.replace(/\/+$/, ""), token: useStore.getState().boxToken || null, vault: cfg.vault || null };
  return localLinks.get(vault) ?? null;
}

/** `path` scoped to the link's vault (`?vault=`). A box from before vaults ignores it. */
export function vaultPath(link: Link, path: string): string {
  if (!link.vault) return path;
  return `${path}${path.includes("?") ? "&" : "?"}vault=${encodeURIComponent(link.vault)}`;
}

async function httpGet(link: Link, path: string, timeoutMs = 20_000): Promise<any> {
  const r = await invoke<HttpResult>("box_get_json", { url: `${link.url}${vaultPath(link, path)}`, token: link.token, timeoutMs });
  if (r.status < 200 || r.status >= 300) {
    const e = new Error(`HTTP ${r.status}${r.body ? `: ${r.body.slice(0, 200)}` : ""}`);
    (e as Error & { status?: number }).status = r.status;
    throw e;
  }
  return JSON.parse(r.body || "{}");
}

/** Current bytes via the authenticated file route. Chat callers name their conversation;
 * the backend resolves its existing log owner independently of the viewed vault. */
export async function fetchBoxFile(link: Link, rel: string, convId?: string): Promise<Uint8Array | null> {
  const chat = convId ? `&convId=${encodeURIComponent(convId)}` : "";
  return fileBytes(await httpGet(link, `/api/v1/vault/file?path=${encodeURIComponent(rel)}${chat}`, 10_000));
}
/** Where a player streams a file on the box from, whatever its size (GET /file: byte ranges, the same login and path
 *  checks as fetchBoxFile). The box is asked for it first, so a missing or refused file throws why (boxFileWhy). */
export async function boxMediaUrl(link: Link, rel: string, convId?: string): Promise<string> {
  const q = `path=${encodeURIComponent(rel)}${convId ? `&convId=${encodeURIComponent(convId)}` : ""}`;
  const at = await httpGet(link, `/api/v1/vault/file?${q}&stat=1`, 10_000);
  // `v`: a file written again is another address, so the player never mixes two of them.
  return `${link.url}${vaultPath(link, `/file?${q}&v=${Math.round(at.mtimeMs)}-${at.size}`)}`;
}
/** Why a file on the box can't be shown, in plain words; null: it is not there. */
export function boxFileWhy(e: unknown): string | null {
  const status = (e as { status?: number } | null)?.status;
  if (status === 404) return null;
  if (status === 401 || status === 403) return "access denied";
  if (status === 413) return /Too large[^"]*/.exec(String((e as Error).message))?.[0] ?? "too large to show";
  return "the box did not answer";
}
/** The box's copy of an open file, or null when it is no news to a disk that has the text `have` (server/fileNews.ts). */
export async function fetchBoxNews(link: Link, rel: string, have: string | null): Promise<Uint8Array | null> {
  const r = await httpGet(link, `/api/v1/vault/file?path=${encodeURIComponent(rel)}${have ? `&have=${have}` : ""}`, 10_000);
  return r?.news === false ? null : fileBytes(r);
}
function fileBytes(r: any): Uint8Array | null {
  if (typeof r?.base64 !== "string") return null;
  const bin = atob(r.base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Where a file a chat names is: in the vault that owns the conversation (the box says which, as for its pictures), never
 *  the open one by default. `here`: that vault is the open one. Throws when the box does not answer. */
export async function statChatFile(link: Link, rel: string, convId: string): Promise<{ path: string | null; here: boolean }> {
  const r = await invoke<HttpResult>("box_get_json", { url: `${link.url}${vaultPath(link, `/api/v1/vault/file?path=${encodeURIComponent(rel)}&convId=${encodeURIComponent(convId)}&stat=1`)}`, token: link.token, timeoutMs: 10_000 });
  if (r.status !== 200 && r.status !== 403 && r.status !== 404) throw new Error(`HTTP ${r.status}`);
  let d: { path?: unknown; here?: unknown } = {};
  try {
    d = JSON.parse(r.body || "{}") as typeof d;
  } catch {
    /* no JSON: not found */
  }
  return { path: r.status === 200 && typeof d.path === "string" ? d.path : null, here: d.here === true };
}

async function httpPost(link: Link, path: string, payload: Record<string, unknown>, retry: readonly number[] = ONE_RETRY_MS): Promise<{ ok: boolean; error?: string; data?: Record<string, unknown>; network?: boolean; status?: number }> {
  let r: HttpResult;
  try {
    const body = JSON.stringify(payload);
    r = await withRetry(() => invoke<HttpResult>("box_post_json", { url: `${link.url}${vaultPath(link, path)}`, body, token: link.token }), retry);
  } catch (e) {
    return { ok: false, network: true, error: String((e as Error)?.message ?? e) };
  }
  let d: Record<string, unknown> = {};
  try {
    d = JSON.parse(r.body) as Record<string, unknown>;
  } catch {
    /* non-JSON body */
  }
  if (r.status < 200 || r.status >= 300 || d.error || d.ok === false) {
    return { ok: false, error: String(d.error || `HTTP ${r.status}${r.body ? `: ${r.body.slice(0, 200)}` : ""}`), data: d, status: r.status };
  }
  return { ok: true, data: d };
}

/** The process a side request needs, started while Carl types it. */
export async function boxSideAhead(req: Record<string, unknown>, vaultPath: string | null): Promise<void> {
  const link = await boxLinkFor(vaultPath);
  if (link) await httpPost(link, "/api/v1/side", { ...req, warm: true });
}

/** A side request on this vault's box (src/complete.ts; server/engine/pi/side.ts): POST /api/v1/side starts it,
 *  then long polls follow pi's text until it is done (`onText`: the text so far). Aborting stops it on the box.
 *  Throws with the reason when there is no box or it does not answer. */
export async function boxSide(
  req: Record<string, unknown>,
  o: { onText?: (text: string, proposals?: EditProposal[], drawing?: { link: string; svg: string; file?: string }, doing?: { name: string; input?: unknown }) => void; signal?: AbortSignal; vaultPath?: string | null } = {},
): Promise<{ text: string; side: string; proposals?: EditProposal[]; acted?: "app" | "shown" | "chat" | "full"; closed?: string }> {
  // Capture before the first await: changing the viewer or active project must
  // not move a running side thread (or its abort) to another conversation.
  const convId = typeof req.convId === "string" ? req.convId : null;
  const link = await boxLinkFor(o.vaultPath !== undefined ? o.vaultPath : useStore.getState().vaultPath);
  if (!link) throw new Error(`${NO_BOX}.`);
  const context = convId ? `convId=${encodeURIComponent(convId)}` : "";
  const sidePath = (suffix = "") => `/api/v1/side/${encodeURIComponent(id)}${suffix}`;
  const unreachable = (raw: string) => new Error(`${BOX_UNREACHABLE}: ${unreachableWhy(raw)}.`);
  const r = await httpPost(link, "/api/v1/side", req);
  if (!r.ok) throw r.network ? unreachable(r.error ?? "") : new Error(`The box could not answer: ${r.error}`);
  const id = String(r.data?.id ?? "");
  let v = Number(r.data?.v ?? 0);
  const stop = () => void httpPost(link, `${sidePath("/stop")}${context ? `?${context}` : ""}`, {});
  o.signal?.addEventListener("abort", stop, { once: true });
  if (o.signal?.aborted) stop();
  try {
    for (;;) {
      let s: { text?: string; v?: number; done?: boolean; error?: string | null; proposals?: EditProposal[]; drawing?: { link: string; svg: string; file?: string }; doing?: { name: string; input?: unknown }; acted?: "app" | "shown" | "chat" | "full"; closed?: string };
      try {
        s = await httpGet(link, `${sidePath()}?after=${v}&wait=20000${context ? `&${context}` : ""}`, 35_000);
      } catch (e) {
        const status = (e as { status?: number }).status;
        throw status ? new Error(`The box could not answer: ${(e as Error).message}`) : unreachable(String((e as Error)?.message ?? e));
      }
      v = Number(s.v ?? v);
      const text = String(s.text ?? "");
      if (!o.signal?.aborted) o.onText?.(text, s.proposals, s.drawing, s.doing);
      if (s.done) {
        if (s.error && !o.signal?.aborted) throw new Error(`The box could not answer: ${s.error}`);
        return { text, side: id, ...(s.proposals?.length ? { proposals: s.proposals } : {}), ...(s.acted ? { acted: s.acted } : {}), ...(s.closed ? { closed: s.closed } : {}) };
      }
    }
  } finally {
    o.signal?.removeEventListener("abort", stop);
  }
}

/** A GET to the box (projects, notifications). Throws on failure. A route in BoxReplies answers by its shared type. */
export function boxGet<P extends keyof BoxReplies>(link: Link, path: P | `${P}?${string}`, timeoutMs?: number): Promise<BoxReplies[P]>;
export function boxGet(link: Link, path: string, timeoutMs?: number): Promise<any>;
export function boxGet(link: Link, path: string, timeoutMs = 15_000): Promise<any> {
  return httpGet(link, path, timeoutMs);
}

/** A POST to the box (projects, notifications). Never throws. */
export function boxPost(link: Link, path: string, payload: Record<string, unknown>) {
  return httpPost(link, path, payload);
}

// ---------- this client's own messages on their way ----------

/** A message this client sent that the log does not hold yet (or that the box refused). */
type Outgoing = {
  id: string;
  text: string;
  role?: "user" | "assistant";
  attachments?: ChatAttachment[];
  /** Not delivered: why, and the log's message it followed (it stays there). */
  failed?: string;
  after?: string | null;
  /** A voice line (it starts no turn). */
  line?: boolean;
  /** Sent while a turn ran (pi's steer): waiting for the agent's next step until the log has it. */
  steer?: boolean;
  /** The log held it as pending (so its going away without delivery means it was dropped: a Stop). */
  seen?: boolean;
  /** "Send now" asked: the step is being cut and it starts the next turn. */
  now?: boolean;
};
/** A line only this client shows (the box was unreachable): it stays where it was said, after the log's messages it followed. */
type Notice = { id: string; text: string; after: string | null };

// ---------- the cache ----------

function cacheKey(vault: string): string {
  return CACHE_PREFIX + vault;
}

export function readBoxCache(vault: string): CacheFile | null {
  try {
    const raw = localStorage.getItem(cacheKey(vault));
    if (!raw) return null;
    const v = JSON.parse(raw) as CacheFile;
    return v && typeof v.epoch === "string" && Array.isArray(v.rows) && Array.isArray(v.pictures) ? v : null;
  } catch {
    return null;
  }
}

type Deletable = RowState & { deleted?: boolean };

// ---------- the session ----------

class BoxChatSession {
  stopped = false;
  /** The log this client follows, and the last record of it applied. */
  private epoch: string | null = null;
  private cursor: number | null = null;
  private rows = new Map<string, RowState>();
  private pics = new Map<string, Picture>();
  /** Conversations being fetched: the records that arrive meanwhile wait here. */
  private loading = new Map<string, LogRecord[]>();
  private views = new Map<string, (p: Picture) => ChatView>();
  private outgoing = new Map<string, Outgoing[]>();
  private notices = new Map<string, Notice[]>();
  private unsub: (() => void) | null = null;
  private wake: (() => void) | null = null;
  private cacheUnavailable = false;
  private cacheTimer: ReturnType<typeof setTimeout> | null = null;
  /** The poll is down since (ms), false when up, null before the first answer. */
  private down: number | false | null = null;
  /** The grace's start: the first failure of this outage, or the wake from sleep after it (awake time only). */
  private downSince: number | null = null;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastReason = "";
  private backoff = 1000;
  /** The clock ticks to see a wake from sleep (a gap far longer than the tick), and the window/network events. */
  private lastTick = Date.now();
  private offResume: (() => void) | null = null;
  /** The ids this client sent (a delivered steer or queued message drops its chip). */
  private sent = new Set<string>();
  /** Clear on this surface (src/viewClear.ts): each conversation shows only what came after this device's own Clear. */
  /** Says to the box whether Carl is looking at the laptop (server/pushGate.ts: the phone stays quiet while he is). */
  private beat: AttentionBeat | null = null;
  private unsubTranslators: (() => void) | null = null;
  /** Offer events to the box's log (src/offerHistory.ts). */
  private unsubHistory: (() => void) | null = null;

  constructor(
    public vault: string,
    public link: Link,
  ) { this.cacheHome = `box:${link.url}`; }

  // Device view/cutoff/cache belongs to the conversation connection, not subsequent file workspaces.
  private readonly cacheHome: string;

  selectWorkspace(vault: string, link: Link): void {
    this.vault = vault;
    this.link = link;
    this.kick();
  }

  start(): void {
    this.applyCache();
    if (!headless() && !isPopout) {
      // The offer events are the main window's (a New window's own layout reaches the box below).
      const offH = isSecondWindow ? () => {} : startOfferHistory((events) => httpPost(this.link, "/api/v2/offer-events", { events, client: "laptop" }, []));
      // The layout as it changes by hand: box:workspace's state and watch (src/layoutOps.ts), each window's its own
      // (a New window says which it is: src/newWindow.ts).
      // The tiles the box kept for this window come back first; then the layout as it is now, and as it changes.
      const which = isSecondWindow ? { window: windowNo } : {};
      setWindowBoxPost((body) => httpPost(this.link, "/api/v2/layout", body, []));
      let offL = () => {};
      let offU = () => {};
      let gone = false;
      let kept: { windows?: unknown } | null = null;
      void restoreKeptTiles(async () => (kept = await httpGet(this.link, `/api/v2/layout${isSecondWindow ? `?window=${windowNo}` : ""}`, 8_000)), this.vault)
        .then((how) => {
          vlog("layout", `start: ${how}`);
          // The main window opens again the New windows that were open when the app last closed (their tiles kept).
          const others = (kept as { windows?: unknown } | null)?.windows;
          if (!isSecondWindow && Array.isArray(others)) for (const n of others) if (typeof n === "number" && n > 1) void openWindow(n, true);
        })
        .finally(() => {
          if (gone) return;
          void import("./unsentChats").then((m) => void (gone || (offU = m.keepUnsent()))).catch(() => {});
          offL = pushLayoutChanges((layout, migratedFrom) => {
            if (windowClosing()) return;
            void httpPost(this.link, "/api/v2/layout", { layout, ...which, ...(migratedFrom !== undefined ? { migratedFrom } : {}) }, []).catch(() => {});
          }, undefined, true);
        });
      this.unsubHistory = () => (offH(), (gone = true), offL(), offU());
    }
    let lastActive = useStore.getState().activeConversationId;
    this.unsub = useStore.subscribe((s) => {
      if (s.activeConversationId !== lastActive) {
        lastActive = s.activeConversationId;
        if (lastActive) this.open(lastActive);
        this.beat?.poke();
      }
    });
    if (lastActive) this.open(lastActive);
    // Another translator (an in-process page's on or off, the agent's choice): the chats are translated again, at once.
    this.unsubTranslators = subscribeTranslators(() => this.projectAll());
    void this.loop();
    this.offResume = this.watchResume();
    try {
      this.beat = startAttentionBeat({
        device: "laptop",
        idleMs: LAPTOP_IDLE_MS,
        convId: () => useStore.getState().activeConversationId,
        // A New window is the same laptop: it says only that he is looking (its beats lapse on the box when he is
        // not); "not looking" is the main window's to say.
        post: (b) => (isSecondWindow && !b.looking ? undefined : httpPost(this.link, "/api/v1/attention", b)),
      });
    } catch {
      /* no window here (tests): nothing to say */
    }
  }

  stop(): void {
    this.stopped = true;
    this.offResume?.();
    this.offResume = null;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.beat?.stop();
    this.beat = null;
    this.unsub?.();
    this.unsubTranslators?.();
    this.unsubHistory?.();
    this.unsubHistory = null;
    if (this.cacheTimer) clearTimeout(this.cacheTimer);
    this.wake?.();
  }

  private live(): boolean {
    return !this.stopped;
  }

  /** Chats the box says it does not have: dropped from the screen and the cache. */
  forget(ids: string[]): void {
    for (const id of ids) { this.deletedIds.add(id); this.rows.delete(id); this.pics.delete(id); }
    this.project(new Set(ids));
  }

  isKnown(id: string): boolean {
    return this.rows.has(id);
  }

  row(id: string): RowState | undefined {
    return this.rows.get(id);
  }

  picture(id: string): Picture | undefined {
    return this.pics.get(id);
  }

  private setReach(reachable: boolean, reason = ""): void {
    const cur = useStore.getState().boxChat;
    if (cur && cur.on && cur.reachable === reachable && cur.reason === reason) return;
    useStore.getState().setBoxChat({ on: true, reachable, reason });
  }

  /** Reconnect now (a send while marked unreachable, the window back in front, the network back, or tests). */
  kick(): void {
    this.backoff = 1000;
    this.wake?.();
  }

  /**
   * A failed attempt. Within the grace (awake time since this outage began) the chat says "Connecting to the box…"
   * (reachable null, the raw error kept as the reason); after it, the box is out of reach (reachable false).
   */
  private failed(reason: string): void {
    this.lastReason = reason;
    const now = Date.now();
    if (this.downSince === null) this.downSince = now;
    const left = this.downSince + connectTiming.graceMs - now;
    if (left > 0) {
      const cur = useStore.getState().boxChat;
      if (!(cur?.on && cur.reachable === null && cur.reason === reason)) useStore.getState().setBoxChat({ on: true, reachable: null, reason });
      if (!this.graceTimer) this.graceTimer = setTimeout(() => this.graceOver(), left);
      return;
    }
    this.setReach(false, reason);
  }

  private graceOver(): void {
    this.graceTimer = null;
    if (this.stopped || this.downSince === null) return;
    // A timer that fires late because the laptop slept is a wake, not a grace run out.
    if (Date.now() - this.lastTick > connectTiming.sleepGapMs) return this.resumed();
    this.failed(this.lastReason);
  }

  /** The box answered: up now, the outage over. */
  private markUp(): void {
    if (this.down !== false) vlog("box.feed", { state: "connected", cursor: this.cursor, epoch: this.epoch, ...(this.down ? { downMs: Date.now() - this.down } : {}) });
    // Back after an outage (a wake from sleep, the network back, a box restart): the core follow looks now
    // (src/coreFollow.ts), not on its 5-minute look, whatever records the outage hid.
    if (typeof this.down === "number" && typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new CustomEvent("vc-box-back"));
    this.down = false;
    this.downSince = null;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.backoff = 1000;
    this.setReach(true);
    for (const id of this.unanswered) if (this.rows.has(id) && !this.pics.has(id)) void this.load(id);
  }

  /** Back from sleep: a fresh grace for an outage still going (Tailscale takes a moment), and try again now. */
  private resumed(): void {
    this.lastTick = Date.now();
    if (this.down === false) return;
    if (this.downSince !== null) {
      this.downSince = Date.now();
      if (this.graceTimer) clearTimeout(this.graceTimer);
      this.graceTimer = null;
      if (this.lastReason) this.failed(this.lastReason);
    }
    this.kick();
  }

  /** Wake from sleep (the clock jumped), the window back in front, the network back: retry at once, never on a long timer. */
  private watchResume(): () => void {
    const offs: (() => void)[] = [];
    const tick = setInterval(() => {
      const now = Date.now();
      const slept = now - this.lastTick > connectTiming.sleepGapMs;
      this.lastTick = now;
      if (slept) this.resumed();
    }, connectTiming.tickMs);
    (tick as { unref?: () => void }).unref?.();
    offs.push(() => clearInterval(tick));
    const nudge = () => {
      if (this.down !== false) this.kick();
    };
    try {
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("focus", nudge);
        window.addEventListener("online", nudge);
        offs.push(() => (window.removeEventListener("focus", nudge), window.removeEventListener("online", nudge)));
      }
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        const vis = () => !document.hidden && nudge();
        document.addEventListener("visibilitychange", vis);
        offs.push(() => document.removeEventListener("visibilitychange", vis));
      }
    } catch {
      /* no window here (tests) */
    }
    return () => offs.forEach((f) => f());
  }

  /** Resolves true once the box answers, false when it is called out of reach (the grace ran out) or the chat stops. */
  whenReachable(): Promise<boolean> {
    const now = () => {
      const b = useStore.getState().boxChat;
      if (this.stopped || !b?.on || b.reachable === false) return false;
      return b.reachable === true ? true : null;
    };
    const first = now();
    if (first !== null) return Promise.resolve(first);
    this.kick();
    return new Promise((res) => {
      const off = useStore.subscribe(() => {
        const v = now();
        if (v === null) return;
        off();
        res(v);
      });
    });
  }

  private async loop(): Promise<void> {
    while (this.live()) {
      try {
        // A cache gave the screen its first picture; the box's own list is read once before the feed is followed
        // from the cache's cursor, so a chat the cache holds that the box deleted (or no longer lists) goes now,
        // whatever the feed after that cursor says.
        let fresh = false;
        if (this.cursor === null || this.reconcile) {
          await this.resync();
          fresh = true;
        }
        if (!this.live()) return;
        // Not known to be up (the launch, or after a failure): ask the box's head, which answers at once, so the
        // chat is up the moment the box answers rather than when the long poll below returns.
        if (this.down !== false) {
          if (!fresh) await httpGet(this.link, "/poll?after=latest&client=laptop", PROBE_TIMEOUT_MS);
          if (!this.live()) return;
          this.markUp();
        }
        const pollLink = this.link;
        const r = (await httpGet(pollLink, `/poll?after=${this.cursor}${this.epoch ? `&epoch=${encodeURIComponent(this.epoch)}` : ""}&client=laptop`, POLL_TIMEOUT_MS)) as PollAnswer & { epoch?: string };
        if (!this.live()) return;
        if (pollLink !== this.link) continue; // old workspace file signals must not reach the new viewer
        this.markUp();
        void probeLaptopReleaseHealth(this.vault, this.link);
        if (r.reset || (r.epoch && this.epoch && r.epoch !== this.epoch)) {
          // Another log than the cursor's (the box's log was reset): start over from it.
          vlog("box.feed", { state: "reset", cursor: this.cursor, epoch: this.epoch, boxEpoch: r.epoch ?? null });
          this.cursor = null;
          continue;
        }
        this.apply(Array.isArray(r.events) ? r.events : []);
        if (Number.isFinite(r.next)) this.cursor = Math.max(this.cursor ?? 0, r.next);
      } catch (e) {
        if (!this.live()) return;
        if (!this.down) {
          this.down = Date.now();
          vlog("box.feed", { state: "dropped", cursor: this.cursor, error: String((e as Error)?.message ?? e).slice(0, 200) });
        }
        this.failed(String((e as Error)?.message ?? e));
        // The cursor stays: when the box answers again, /poll gives exactly what was missed.
        const wait = this.backoff;
        await new Promise<void>((res) => {
          const t = setTimeout(res, wait);
          this.wake = () => {
            clearTimeout(t);
            res();
          };
        });
        this.wake = null;
        // Quick retries while connecting (a wake from sleep, a box restart); slower once it is truly out of reach.
        this.backoff = Math.min(this.backoff * 2, this.downSince !== null && Date.now() - this.downSince < connectTiming.graceMs ? connectTiming.retryMs : connectTiming.slowRetryMs);
      }
    }
  }

  /** The list from the box (rows folded up to `seq`); the open conversations again from their checkpoints. */
  /** Chats the box says are deleted (the list's `deleted` ids): dropped from the screen and the cache. */
  private deletedIds = new Set<string>();
  /** Chats this client knew only from its local cache, until the box's list has been read. */
  private cachedIds = new Set<string>();
  /** The screen was filled from the cache: the box's list is still to be read (resync clears it). */
  private reconcile = false;
  /** The box's own list was read since this start: a chat it lacks is not on the box. */
  listRead = false;

  private async resync(): Promise<void> {
    const r = await httpGet(this.link, "/api/v2/conversations", 20_000);
    if (!this.live()) return;
    this.setReach(true);
    // Carl's settings as the box has them (src/settings.ts); the feed carries every change after this.
    const link = this.link;
    void import("./settings").then((m) => m.loadBoxSettings(link)).catch(() => {});
    // The app plugins' own state (src/appPluginState.ts: app/chat-rows' choices); the feed carries every change after.
    void loadAppPluginStates(link);
    this.epoch = String(r.epoch ?? "");
    this.rows = new Map((Array.isArray(r.rows) ? r.rows : []).map((x: RowState) => [x.id, x]));
    this.deletedIds = new Set((Array.isArray(r.deleted) ? r.deleted : []).filter((x: unknown): x is string => typeof x === "string"));
    // The box's list is the whole truth: a chat this client only knew from its cache, that the list neither has nor
    // names, is gone too (never a chat this client is sending or just made: those have outgoing lines or notices).
    for (const id of this.cachedIds) if (!this.rows.has(id) && !this.outgoing.has(id) && !this.notices.has(id)) this.deletedIds.add(id);
    this.cachedIds.clear();
    for (const id of this.deletedIds) { this.pics.delete(id); this.rows.delete(id); }
    this.reconcile = false;
    this.cursor = Number(r.seq) || 0;
    vlog("box.feed", { state: "resync", cursor: this.cursor, epoch: this.epoch, rows: this.rows.size });
    // Pictures from another log (or an older cursor) are not this one's: fetched again.
    const reload = [...this.pics.keys()];
    this.pics.clear();
    this.projectAll();
    this.listRead = true;
    this.restoreOrStartFresh();
    const active = useStore.getState().activeConversationId;
    await Promise.all([...new Set([...reload, ...(active ? [active] : [])])].filter((id) => this.rows.has(id)).map((id) => this.load(id)));
  }

  private checkedRestore = false;
  /**
   * The app reopened on the chat Carl was last in (src/store.ts savedActiveConvId). Once the box's list
   * is here: if that chat is gone (deleted, or an older chat that is not continued), a new
   * chat under Main instead. Main itself always stands, and so does a new chat with nothing sent yet that this window
   * carried over (src/unsentChats.ts: in the list, never on the box).
   */
  private restoreOrStartFresh(): void {
    if (this.checkedRestore) return;
    this.checkedRestore = true;
    const id = useStore.getState().activeConversationId;
    if (!id || id === MAIN_ID) return;
    const row = this.rows.get(id) as Deletable | undefined;
    if (!row && !this.deletedIds.has(id) && useStore.getState().conversations.some((c) => c.id === id)) return;
    const gone = !row || row.deleted || threadKindOf({ id, kind: (row as { kind?: unknown }).kind }) === "older";
    if (!gone) return;
    vlog("box.feed", { state: "restore-gone", convId: id });
    useStore.getState().newConversation();
  }

  /** Chats opened here that the box has not answered for yet: a chat tile asks once, so markUp asks again. */
  private unanswered = new Set<string>();

  /** Open a conversation: its picture from the box (a checkpoint), unless it is here already. */
  open(id: string): void {
    if (this.deletedIds.has(id) || (this.rows.get(id) as Deletable | undefined)?.deleted) {
      // Never opened from a cache: it is gone on the box.
      this.project(new Set([id]));
      if (useStore.getState().activeConversationId === id) this.leaveDeleted(id);
      return;
    }
    if (this.pics.has(id) || this.loading.has(id) || !this.rows.has(id) || this.cursor === null) {
      if (!this.pics.has(id)) this.unanswered.add(id);
      this.project(new Set([id]));
      return;
    }
    void this.load(id);
  }

  private async load(id: string): Promise<void> {
    if (this.loading.has(id)) return;
    this.loading.set(id, []);
    this.unanswered.add(id);
    try {
      const r = await httpGet(this.link, `/api/v2/conversations/${encodeURIComponent(id)}/checkpoint`, 20_000);
      this.unanswered.delete(id);
      if (!this.live() || !r?.picture) return;
      // What arrived while it loaded (the reducer skips what the checkpoint already holds).
      this.pics.set(id, foldInto(r.picture as Picture, this.loading.get(id) ?? []));
    } catch (e) {
      if ((e as { status?: number }).status) this.unanswered.delete(id);
      if ((e as { status?: number }).status !== 404) console.warn("[box-chat] open failed:", e);
    } finally {
      this.loading.delete(id);
    }
    this.project(new Set([id]));
  }

  /** Records from /poll: the rows, the open pictures, the signals. */
  apply(records: LogRecord[]): void {
    const touched = new Set<string>();
    const byConv = new Map<string, LogRecord[]>();
    // The plugins' desired-state records (src/pluginSupervisorApp.ts): every view of a plugin follows them.
    foldSupervisorRecords(records);
    // The app plugins' plugin.state records (src/appPluginState.ts): the same choices in every window.
    foldAppPluginRecords(records);
    for (const r of records) {
      if (r.conv === null) {
        this.signal(r.type === "signal" ? r.signal : {}, r.seq);
        continue;
      }
      logRecord(r);
      let row = this.rows.get(r.conv);
      // A conversation born while this client follows the log: every record of it comes here,
      // so its picture folds from nothing (no fetch).
      if (!row) this.pics.set(r.conv, emptyPicture(r.conv));
      // An older conversation's placeholder row gives way to its records.
      if (!row || row.legacy) row = emptyRow(r.conv);
      this.rows.set(r.conv, reduceRow(row, r));
      touched.add(r.conv);
      const buf = this.loading.get(r.conv);
      if (buf) buf.push(r);
      else if (this.pics.has(r.conv)) {
        const list = byConv.get(r.conv) ?? [];
        list.push(r);
        byConv.set(r.conv, list);
      }
    }
    for (const [id, rs] of byConv) this.pics.set(id, foldInto(this.pics.get(id)!, rs));
    // The open conversation (or one with this client's messages on their way) is never shown without its picture.
    const active = useStore.getState().activeConversationId;
    for (const id of touched) if (!this.pics.has(id) && !this.loading.has(id) && (id === active || this.outgoing.has(id))) void this.load(id);
    if (touched.size) this.project(touched);
  }

  private signal(e: Record<string, unknown>, seq?: number): void {
    // The agent's requests to the laptop's screen go to one window: the one they name (window: 2, a New window), else
    // the main window. A New window leaves the vault's sync to the main window too.
    if (SCREEN_SIGNALS.has(String(e.type)) && (typeof e.window === "number" ? e.window : 1) !== windowNo) return;
    if (isSecondWindow && e.type === "vault_changed") return;
    switch (e.type) {
      case "setting":
        // One of Carl's settings changed (the agent's box:settings, the phone, another window): shown here now.
        void import("./settings").then((m) => m.settingSignal(e, seq)).catch(() => {});
        return;
      case "file_changed":
        // The agent on the box just wrote this file: a pane showing it shows the box's bytes now.
        if (typeof e.path === "string") boxFileChanged({ vault: this.vault, rel: e.path, fetch: (rel, have) => fetchBoxNews(this.link, rel, have) });
        return;
      case "show": {
        // pi's Show: open it here (the file tree's way, scrolled to its target) and tell the box what happened.
        const id = typeof e.id === "string" ? e.id : "";
        if (e.to !== "laptop" || !id) return;
        const link = this.link;
        void import("./showOnLaptop")
          .then((m) => m.showOnLaptop(e as unknown as import("./showOnLaptop").ShowSignal, { sync: () => boxSyncNow(this.vault, { pull: true }), boxFile: (rel, vault) => fetchBoxFile(vault ? { ...link, vault } : link, rel), boxPlays: (rel, vault) => boxMediaUrl(vault ? { ...link, vault } : link, rel).then(() => true) }))
          .then((ack) => httpPost(link, `/api/v1/show/${encodeURIComponent(id)}/ack`, ack))
          .catch((err) => console.warn("[box-chat] show failed:", err));
        return;
      }
      case "layout": {
        // The agent's Layout tool: arrange the screen through the host's layout ops, ack with the layout read back.
        const id = typeof e.id === "string" ? e.id : "";
        if (e.to !== "laptop" || !id) return;
        const link = this.link;
        void import("./layoutOnLaptop")
          .then((m) => m.layoutOnLaptop(e as unknown as import("./layoutOnLaptop").LayoutSignal, { sync: () => boxSyncNow(this.vault, { pull: true }), boxFile: (rel) => fetchBoxFile(link, rel) }))
          .then((ack) => httpPost(link, `/api/v1/show/${encodeURIComponent(id)}/ack`, ack))
          .catch((err) => console.warn("[box-chat] layout failed:", err));
        return;
      }
      case "plugin": {
        // The agent's PluginRead / PluginAct (server/pluginOffersTool.ts): answered from the offers of the plugins
        // mounted here (src/pluginOffers.ts), acked on Show's channel.
        const id = typeof e.id === "string" ? e.id : "";
        if (e.to !== "laptop" || !id) return;
        const link = this.link;
        void import("./pluginOffers")
          .then((m) => m.answerPluginSignal(e as unknown as import("./pluginOffers").PluginSignal))
          .then((ack) => httpPost(link, `/api/v1/show/${encodeURIComponent(id)}/ack`, ack))
          .catch((err) => console.warn("[box-chat] plugin call failed:", err));
        return;
      }
      case "capture": {
        // The agent's Screen tool: the app draws its own window (the laptop's `capture` service) and acks with the picture.
        const id = typeof e.id === "string" ? e.id : "";
        if (e.to !== "laptop" || !id) return;
        const link = this.link;
        void import("./captureOnLaptop")
          .then((m) => m.captureOnLaptop(e as unknown as import("./captureOnLaptop").CaptureSignal))
          .then((ack) => httpPost(link, `/api/v1/show/${encodeURIComponent(id)}/ack`, ack))
          .catch((err) => console.warn("[box-chat] capture failed:", err));
        return;
      }
      case "build": {
        // The agent's LaptopBuild (server/hostBuild.ts): which build this app runs, acked on Show's channel.
        const id = typeof e.id === "string" ? e.id : "";
        if (e.to !== "laptop" || !id) return;
        const link = this.link;
        void import("./hostBuild")
          .then((m) => m.buildOnLaptop(e as unknown as import("./hostBuild").BuildSignal, { link }))
          .then((ack) => httpPost(link, `/api/v1/show/${encodeURIComponent(id)}/ack`, ack as unknown as Record<string, unknown>))
          .catch((err) => console.warn("[box-chat] build failed:", err));
        return;
      }
      case "laptopRun": {
        // A program the agent runs on this laptop (server/laptopRun.ts): the box holds what to run, src/laptopRun.ts carries it.
        const id = typeof e.id === "string" ? e.id : "";
        if (e.to !== "laptop" || !/^laptop-[0-9a-f]{18}$/.test(id)) return;
        const link = this.link;
        void import("./laptopRun")
          .then((m) =>
            m.runOnLaptop(id, {
              post: async (b) => {
                const r = await httpPost(link, `/api/v1/laptop-run/${id}`, b, []);
                if (r.ok) return r.data ?? {};
                if (r.status === 404) return null;
                throw new Error(r.error);
              },
              native: (cmd, args) => invoke(cmd, args),
              able: () => invoke<{ commands?: unknown }>("core_status").then((s) => Array.isArray(s?.commands) && s.commands.includes("laptop_start"), () => false),
            }),
          )
          .catch((err) => console.warn("[box-chat] laptop run failed:", err));
        return;
      }
      case "follow": {
        // Carl asked to work in another thread (box:chats openProject, server/projectRoutes.ts): this screen follows.
        if (typeof e.convId !== "string" || !e.convId) return;
        const to = e.convId;
        const title = typeof e.title === "string" && e.title ? e.title : undefined;
        if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new CustomEvent("vc-projects-changed"));
        if (useStore.getState().activeConversationId !== to) void import("./projects").then((m) => m.openThread(to, title)).catch((err) => console.warn("[box-chat] follow failed:", err));
        return;
      }
      case "project": {
        // Carl renamed or deleted a project (here or on another surface): the list re-reads; a screen on a
        // deleted project's thread lands on Main (the row going away does it too, if this signal was missed).
        if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new CustomEvent("vc-projects-changed"));
        if (e.deleted && typeof e.convId === "string") this.leaveDeleted(e.convId);
        return;
      }
      case "core.flag":
        // The ship's slow checks failed behind an accepted change (server/coreBundles.ts flags): the Ready card says so.
        if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new CustomEvent("vc-core-flag"));
        return;
      case "plugin.change":
        // The box landed or switched the app's core bundle (src/coreFollow.ts looks at its offer now).
        if (e.plugin === "app/core" && typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new CustomEvent("vc-core-changed"));
        return;
      case "vault_changed":
        // The agent on the box edited files and published them: fetch and merge them now.
        void boxSyncNow(this.vault, { pull: true });
        return;
      default:
        return;
    }
  }

  // ---------- the projection: the fold → the store ----------

  private viewOf(id: string): (p: Picture) => ChatView {
    let v = this.views.get(id);
    if (!v) this.views.set(id, (v = makeChatView()));
    return v;
  }

  private projectAll(): void {
    this.project(new Set([...this.rows.keys(), ...useStore.getState().conversations.map((c) => c.id)]));
  }

  /** What the store shows for these conversations: their rows and pictures, plus this client's own messages on their way. */
  project(ids: Set<string>): void {
    if (!this.live()) return;
    useStore.setState((s) => {
      const index = new Map(s.conversations.map((c, i) => [c.id, i]));
      let conversations: Conversation[] | null = null;
      const put = (c: Conversation) => {
        conversations ??= s.conversations.slice();
        const i = index.get(c.id);
        if (i === undefined) {
          index.set(c.id, conversations.length);
          conversations.push(c);
        } else conversations[i] = c;
      };
      const patch: Record<string, unknown> = {};
      // A chat the box deleted that the screen still holds (from its cache): the list is rebuilt without it.
      if (this.deletedIds.size && s.conversations.some((c) => this.deletedIds.has(c.id))) conversations ??= s.conversations.slice();
      let runtime: Record<string, NonNullable<(typeof s.convRuntime)[string]>> | null = null;
      for (const id of ids) {
        const row = this.rows.get(id) as Deletable | undefined;
        const i = index.get(id);
        const prev = i === undefined ? undefined : s.conversations[i];
        if (!row) {
          // Not on the box (yet): a new local chat, or this client's message creating it.
          if (!prev || (!this.outgoing.has(id) && !this.notices.has(id))) continue;
          const messages = this.overlay(id, prev.messages.filter((m) => !m.boxPending && !m.boxLocal));
          const running = (this.outgoing.get(id) ?? []).some((o) => !o.failed && !o.line);
          put({ ...prev, messages, status: running ? "running" : "idle" });
          if (s.activeConversationId === id) Object.assign(patch, { messages, busy: running });
          continue;
        }
        if (row.deleted) {
          // Gone (a project Carl deleted): the list is rebuilt without it, even when nothing else changed.
          if (prev) conversations ??= s.conversations.slice();
          continue;
        }
        const p = this.pics.get(id);
        const view = p ? this.viewOf(id)(p) : null;
        // What this surface cleared is not shown here (the conversation, and every other surface, still has it).
        const base = (view?.messages ?? prev?.messages.filter((m) => !m.boxPending && !m.boxLocal) ?? []) as ChatMessage[];
        const waiting = view?.pending ?? (p ? pendingOf(p) : []);
        const messages = this.overlay(id, withoutAgentPosts(base), waiting.filter((x) => x.via !== "handoff"), !!(view ? view.running : row.running));
        // Sending: running as far as this client knows, until the log says so. One the box holds (sent while
        // it summarizes the conversation) is waiting, not running: that line is what is under way.
        const held = new Set(waiting.map((x) => x.id));
        const sending = (this.outgoing.get(id) ?? []).some((o) => !o.failed && (o.role ?? "user") === "user" && !o.line && (!o.steer || !!o.now) && !held.has(o.id));
        const running = (view ? view.running : row.running) || sending;
        const next = {
          ...(prev ?? { unread: false }),
          id,
          title: row.title,
          source: row.source as Conversation["source"],
          createdAt: row.createdAt,
          lastActivityAt: row.lastActivityAt,
          messages,
          status: running ? "running" : "idle",
          runStartedAt: running ? (view?.startedAt ?? prev?.runStartedAt ?? Date.now()) : undefined,
          project: row.project,
          kind: row.kind,
          clearing: row.clearing,
          state: row.state as Conversation["state"],
          working: row.working,
          nextWakeAt: row.nextWakeAt,
          costUsd: row.costUsd,
          queued: (view?.pending ?? []).filter((x) => x.via !== "handoff").map((x) => ({ id: x.id, text: x.text, kind: x.kind })),
          ...(p
            ? { todos: view?.todos ?? undefined, subagents: (p.meta.subagents ?? []) as Conversation["subagents"], contextWindow: view?.window ?? prev?.contextWindow, contextUsed: view ? (view.context ?? 0) : prev?.contextUsed, threadId: p.meta.threadId, model: p.meta.model as Conversation["model"], effort: p.meta.effort as Conversation["effort"], voiceCall: p.meta.voiceCall === true, voiceCue: (p.meta.voiceCue ?? undefined) as Conversation["voiceCue"], saying: (p.meta.saying ?? undefined) as Conversation["saying"] }
            : {}),
        } as Conversation;
        if (prev && s.activeConversationId !== id && next.lastActivityAt > prev.lastActivityAt && messages.length > prev.messages.length) next.unread = true;
        put(next);
        if (s.activeConversationId === id) {
          const live = view?.live;
          Object.assign(patch, {
            messages,
            busy: running,
            busyStartedAt: running ? (next.runStartedAt ?? Date.now()) : null,
            streamingText: live?.text ?? "",
            streamingSaid: live?.said ?? "",
            streamingReasoning: live?.reasoning ?? "",
            liveTools: (live?.tools ?? []) as LiveTool[],
            // 0 after a compaction whose size is not known: the old figure is not shown (the dial waits for the next reply).
            ...(view && view.context !== null ? { lastContext: view.context } : {}),
          });
        }
        // A background run's live view (the chats list's dot, a switch back to it).
        if (view && running && s.activeConversationId !== id) {
          runtime ??= { ...s.convRuntime };
          runtime[id] = { streamingText: view.live.text, streamingSaid: view.live.said, streamingReasoning: view.live.reasoning, liveTools: view.live.tools as LiveTool[], ...(view.startedAt ? { startedAt: view.startedAt } : {}), ...(view.context !== null ? { lastContext: view.context } : {}), ...(view.window ? { contextWindow: view.window } : {}) };
        } else if (id in (runtime ?? s.convRuntime)) {
          runtime ??= { ...s.convRuntime };
          delete runtime[id];
        }
      }
      if (runtime) patch.convRuntime = runtime;
      if (conversations) {
        const gone = new Set([...this.rows.values()].filter((r) => (r as Deletable).deleted).map((r) => r.id).concat([...this.deletedIds]));
        if (s.activeConversationId && gone.has(s.activeConversationId)) queueMicrotask(() => this.leaveDeleted(s.activeConversationId!));
        patch.conversations = (conversations as Conversation[]).filter((c) => !gone.has(c.id)).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
      }
      return Object.keys(patch).length ? patch : {};
    });
    this.scheduleCache();
  }

  /** The open thread was deleted (a project Carl deleted): this screen, and a voice call on it, go to Main. */
  private leaveDeleted(id: string): void {
    const still = () => useStore.getState().activeConversationId === id;
    if (!still()) return;
    // Checked again once the module is in: the signal and the row both call this, and he may have opened
    // another thread meanwhile — a late move to Main must never take him from it.
    void import("./projects")
      .then((m) => still() && m.openThread(MAIN_ID))
      .catch((err) => console.warn("[box-chat] to Main failed:", err));
  }

  /**
   * The log's messages, then this client's own still on their way (by id: one the log holds is the log's).
   * A message sent while the agent works shows at once as sent, marked `waiting` until pi takes it at the
   * agent's next step (the log's `pending`); one another surface sent shows the same way. Delivered, it is
   * the log's message where pi put it.
   */
  private overlay(id: string, base: ChatMessage[], pending: { id: string; text: string }[] = [], running = false): ChatMessage[] {
    const out = this.outgoing.get(id) ?? [];
    const notes = this.notices.get(id) ?? [];
    if (!out.length && !notes.length && !pending.length) return base;
    const have = new Set(base.map((m) => m.mid));
    const still = out.filter((o) => !have.has(o.id));
    if (still.length !== out.length) {
      if (still.length) this.outgoing.set(id, still);
      else this.outgoing.delete(id);
    }
    const waitingIds = new Set(pending.map((x) => x.id));
    for (const o of still) {
      if (!o.steer || o.failed) continue;
      if (waitingIds.has(o.id)) o.seen = true;
      // Held as pending, then gone without being delivered, with nothing running: a Stop dropped it (pi's queue is
      // cleared). Said on it after a moment (the delivered message may still be on its way in the feed).
      else if (o.seen && !o.now && !running) this.checkDropped(id, o.id);
    }
    const mineIds = new Set(still.map((o) => o.id));
    const others = pending.filter((x) => !have.has(x.id) && !mineIds.has(x.id));
    if (!still.length && !notes.length && !others.length) return base;
    // What never reached the box (a notice, a message not delivered) stays after the log's message
    // it followed (by id); this client's messages on their way come last.
    const anchored = new Map<string | null, ChatMessage[]>();
    const anchor = (after: string | null | undefined, ms: ChatMessage[]) => anchored.set(after ?? null, [...(anchored.get(after ?? null) ?? []), ...ms]);
    for (const n of notes) anchor(n.after, [{ role: "assistant", system: true, boxLocal: true, content: n.text, mid: n.id }]);
    const mine: ChatMessage[] = [];
    for (const o of still) {
      // Waiting: sent into a running turn, or held by the box (a message sent while it summarizes the conversation).
      const waiting = (!!o.steer || waitingIds.has(o.id)) && !o.failed && !o.now;
      const msg: ChatMessage = { role: o.role ?? "user", content: o.text, mid: o.id, ...(o.failed ? { boxLocal: true } : { boxPending: true }), ...(waiting ? { waiting: true } : {}), ...(o.attachments?.length ? { attachments: o.attachments } : {}) };
      if (o.failed) anchor(o.after, [msg, { role: "assistant", system: true, boxLocal: true, content: o.failed, mid: `${o.id}:failed` }]);
      else mine.push(msg);
    }
    for (const x of others) mine.push({ role: "user", content: x.text, mid: x.id, boxPending: true, waiting: true });
    if (!anchored.size) return [...base, ...mine];
    const out2: ChatMessage[] = [...(anchored.get(null) ?? [])];
    const placed = new Set<string | null>([null]);
    for (const m of base) {
      out2.push(m);
      if (m.mid && anchored.has(m.mid)) {
        placed.add(m.mid);
        out2.push(...anchored.get(m.mid)!);
      }
    }
    for (const [k, ms] of anchored) if (!placed.has(k)) out2.push(...ms);
    return [...out2, ...mine];
  }

  private dropChecks = new Set<string>();
  /** A waiting message that left the log's pending without being delivered: still not there after a moment, it is said. */
  private checkDropped(convId: string, id: string): void {
    if (this.dropChecks.has(id)) return;
    this.dropChecks.add(id);
    setTimeout(() => {
      this.dropChecks.delete(id);
      const o = (this.outgoing.get(convId) ?? []).find((x) => x.id === id);
      if (!o || o.failed || o.now) return;
      const p = this.pics.get(convId);
      // Not while the conversation is being summarized either: the runtime takes what was queued once the summary lands.
      if (p && (p.items.some((x) => x.id === id) || pendingOf(p).some((x) => x.id === id) || p.meta.running || p.inflight.some((x) => x.kind === "compaction" && isOpen(x)))) return;
      this.failOutgoing(convId, id, "Not delivered: the turn was stopped before the agent read it.");
    }, DROP_GRACE_MS);
  }

  /** A waiting message's state: "Send now" asked (it starts the next turn), or taken back (gone). */
  markNow(convId: string, id: string): void {
    const o = (this.outgoing.get(convId) ?? []).find((x) => x.id === id);
    if (o) o.now = true;
    this.project(new Set([convId]));
  }

  dropOutgoing(convId: string, id: string): Outgoing | null {
    const all = this.outgoing.get(convId) ?? [];
    const o = all.find((x) => x.id === id) ?? null;
    if (o) this.outgoing.set(convId, all.filter((x) => x !== o));
    this.project(new Set([convId]));
    return o;
  }

  /** This client's message, shown at once under the id the box will echo. */
  addOutgoing(convId: string, o: Outgoing): void {
    this.outgoing.set(convId, [...(this.outgoing.get(convId) ?? []), o]);
    this.sent.add(o.id);
    this.project(new Set([convId]));
  }

  failOutgoing(convId: string, id: string, why: string): void {
    const after = this.lastLogged(convId);
    this.outgoing.set(convId, (this.outgoing.get(convId) ?? []).map((o) => (o.id === id ? { ...o, failed: why, after } : o)));
    this.project(new Set([convId]));
  }

  /** The id of the log's last message shown for a conversation (where a local line is anchored). */
  private lastLogged(convId: string): string | null {
    const shown = useStore.getState().conversations.find((c) => c.id === convId)?.messages.filter((m) => !m.boxLocal && !m.boxPending) ?? [];
    return shown[shown.length - 1]?.mid ?? null;
  }

  notice(convId: string, text: string): void {
    this.notices.set(convId, [...(this.notices.get(convId) ?? []), { id: newClientId(), text, after: this.lastLogged(convId) }]);
    this.project(new Set([convId]));
  }

  /** A local chat moved to another id (a voice session's conversation the box created). */
  rekey(from: string, to: string): void {
    const o = this.outgoing.get(from);
    if (o) {
      this.outgoing.delete(from);
      this.outgoing.set(to, [...(this.outgoing.get(to) ?? []), ...o]);
    }
    this.project(new Set([to]));
  }

  // ---------- the cache ----------

  private applyCache(): void {
    const c = readBoxCache(this.cacheHome) ?? readBoxCache(this.vault);
    if (!c) return;
    this.epoch = c.epoch;
    this.cursor = c.cursor;
    this.rows = new Map(c.rows.filter((r) => !(r as Deletable).deleted).map((r) => [r.id, r]));
    this.cachedIds = new Set(this.rows.keys());
    this.reconcile = this.cachedIds.size > 0;
    for (const p of c.pictures) if (this.rows.has(p.id)) this.pics.set(p.id, p);
    this.projectAll();
  }

  private scheduleCache(): void {
    // This is a best-effort warm-start replica, not the log. Wait for a quiet
    // feed instead of serializing the entire history every 1.5s during a run.
    // The previous snapshot keeps its own exact cursor until this one lands.
    if (this.cacheUnavailable) return;
    if (this.cacheTimer) clearTimeout(this.cacheTimer);
    this.cacheTimer = setTimeout(() => {
      this.cacheTimer = null;
      this.writeCache();
    }, 1500);
  }

  private writeCache(): void {
    try {
      // The cursor is exact for every row and picture kept: each holds every record up to it.
      if (!this.epoch || this.cursor === null || this.loading.size) return;
      const active = useStore.getState().activeConversationId;
      const pics = [...this.pics.values()]
        .filter((p) => !this.deletedIds.has(p.id) && !(this.rows.get(p.id) as Deletable | undefined)?.deleted)
        .sort((a, b) => Number(b.id === active) - Number(a.id === active) || (this.rows.get(b.id)?.lastActivityAt ?? 0) - (this.rows.get(a.id)?.lastActivityAt ?? 0))
        .slice(0, CACHE_MAX_PICTURES);
      const file: CacheFile = { epoch: this.epoch, cursor: this.cursor, rows: [...this.rows.values()].filter((r) => !(r as Deletable).deleted && !this.deletedIds.has(r.id)), pictures: pics };
      const body = encodeBoxCache(file);
      if (body === null) return; // Keep the last complete offline picture and its exact cursor.
      try {
        pruneBoxCaches(cacheKey(this.cacheHome));
        localStorage.setItem(cacheKey(this.cacheHome), body);
      } catch {
        // Storage is optional. A full/denied origin must not repeatedly encode
        // history after every quiet feed. A new connection can try again.
        this.cacheUnavailable = true;
      }
    } catch {
      /* best effort: never affect the live fold or its UI */
    }
  }
}

/** The feed's signals that act on one window's screen (src/boxChat.ts signal). */
const SCREEN_SIGNALS = new Set(["show", "layout", "plugin", "capture", "build", "follow", "laptopRun"]);

let session: BoxChatSession | null = null;

/** Start (or keep) the box chat for the open vault. No-op outside box mode. */
let starting: { vault: string; p: Promise<boolean> } | null = null;
export function startBoxChat(vault: string): Promise<boolean> {
  if (session && !session.stopped && session.vault === vault) return Promise.resolve(true);
  if (starting && starting.vault === vault) return starting.p;
  const p = (async () => {
    // His box if he has one; otherwise this is the moment to run one here, which
    // is what makes a machine with no box able to chat at all.
    const own = await boxLinkFor(vault);
    // Starting one takes a moment. Say that, rather than leaving the pane on
    // "connect a box" while the app makes one unnecessary.
    if (!own && !(session && !session.stopped)) useStore.getState().setBoxChat(STARTING_STATE);
    const link = own ?? (await ensureLocalServer(vault));
    if (useStore.getState().vaultPath !== vault) return false;
    if (!link) {
      if (session && !session.stopped) return true; // file-only workspace cannot take away the global conversation
      useStore.getState().setBoxChat(NO_BOX_STATE);
      return false;
    }
    if (session && !session.stopped && session.link.url === link.url && session.link.token === link.token) {
      session.selectWorkspace(vault, link);
      return true;
    }
    // Changing a file workspace is not an instruction to move this conversation to another server.
    if (session && !session.stopped) return true;
    session = new BoxChatSession(vault, link);
    const cur = useStore.getState().boxChat;
    if (!cur?.on) useStore.getState().setBoxChat({ on: true, reachable: null, reason: "" });
    session.start();
    // Carl signs in ONCE, on his laptop. Every connect hands the server the keys
    // again, so a box added after he signed in — or one rebuilt, restarted or
    // updated since — has his Claude sign-in without him doing anything, and a
    // server the app just started for a vault with no box gets it too (that one
    // begins with an empty key store). It is the existing push, so the token
    // still travels only that way and is never logged.
    void pushVaultKeys(link.url);
    return true;
  })();
  starting = { vault, p };
  void p.finally(() => {
    if (starting?.p === p) starting = null;
  });
  return p;
}

export function stopBoxChat(): void {
  session?.stop();
  session = null;
  useStore.getState().setBoxChat(NO_BOX_STATE);
}

const NO_BOX_STATE: BoxChatState = { on: false, reachable: null, reason: "" };

/** Is the open vault's chat on the box right now? */
export function boxChatOn(): boolean {
  const s = useStore.getState();
  return !!session && !session.stopped && !!s.boxChat?.on;
}

/** For tests: the live session. */
export function _boxChatSession(): BoxChatSession | null {
  return session;
}

/** Pasted / captured images as the box's intents take them. */
export function boxImages(atts: ChatAttachment[] | undefined): { name?: string; mime: string; dataBase64: string }[] {
  const out: { name?: string; mime: string; dataBase64: string }[] = [];
  for (const a of atts ?? []) {
    const m = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(a.imageDataUrl ?? "");
    if (!m || !m[2]) continue;
    const name = a.capturedFilePath?.split("/").pop() ?? a.sourcePath?.split("/").pop();
    out.push({ ...(name ? { name } : {}), mime: m[1] || "image/png", dataBase64: m[2] });
  }
  return out.slice(0, 8);
}

/** A pending capture may have only its local disk pointer (e.g. after a
 * popout handoff). Upload its actual bytes, not a client filename for pi. */
export async function boxImageAttachments(atts: ChatAttachment[] | undefined, vault: string): Promise<ReturnType<typeof boxImages>> {
  const ready: ChatAttachment[] = [];
  for (const a of (atts ?? []).slice(0, 8)) {
    if (a.imageDataUrl) { ready.push(a); continue; }
    if (!a.capturedFilePath) throw new Error("The attached image has no pixels or saved capture.");
    const p = a.capturedFilePath;
    const path = /^([a-zA-Z]:[\\/]|[\\/])/.test(p) ? p : `${vault.replace(/[\\/]$/, "")}/${p}`;
    const mime = imageMime(path);
    if (!mime) throw new Error("The saved capture is not a supported image.");
    const bytes = await invoke<number[]>("read_binary_file", { path });
    if (!bytes.length || bytes.length > 15 * 1024 * 1024) throw new Error("The saved capture is empty or too large.");
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.slice(i, i + 0x8000));
    ready.push({ ...a, imageDataUrl: `data:${mime};base64,${btoa(binary)}` });
  }
  return boxImages(ready);
}

/** One intent to the box (POST /api/v2/intent), in the app log under the ids the box logs it with. */
async function intent(sess: BoxChatSession, body: Record<string, unknown>, link: Link = sess.link) {
  const t0 = Date.now();
  // `rid` keys this request on the box: a retry after a dropped connection never applies it twice.
  const r = await httpPost(link, "/api/v2/intent", { ...body, client: "laptop", rid: newClientId() }, INTENT_BACKOFF_MS);
  const d = r.data ?? {};
  vlog("box.intent", {
    type: body.type,
    conv: body.convId ?? d.convId ?? null,
    cmid: body.clientId ?? body.id ?? null,
    ok: r.ok,
    ms: Date.now() - t0,
    ...(r.ok ? { outcome: ["steered", "queued", "duplicate", "unqueued"].filter((k) => d[k]).join(",") || "ok" } : { error: r.error, network: !!r.network }),
  });
  return r;
}

/** A record from the box's feed, in the app log when it says something about a turn or a message of Carl's. */
function logRecord(r: LogRecord): void {
  try {
    if (r.type === "meta" && "running" in r.patch) {
      const run = r.patch.running as { turn?: string; kind?: string } | null;
      vlog("box.turn", run ? { conv: r.conv, turn: run.turn, kind: run.kind, state: "start", seq: r.seq } : { conv: r.conv, state: "end", to: r.patch.state ?? null, seq: r.seq });
    } else if (r.type === "entry" && r.clientId) {
      vlog("box.shown", { conv: r.conv, cmid: r.clientId, entry: r.entry?.id ?? null, via: r.via ?? null, seq: r.seq });
    }
  } catch {
    /* logging never breaks the feed */
  }
}

/**
 * Send one chat turn to the box. Returns false when this isn't box mode (the
 * caller then runs its own path). While a turn runs it goes into it (pi's steer,
 * at the agent's next step — or at the turn's end if no step comes), shown at
 * once as sent. `uploads`: files from
 * outside the vault — their bytes go to the box first (boxUploadFile), and the
 * message names them by their path there.
 */
/** The box plugin drafts this app's windows try now ({"box/<name>": version}); src/changeReady.ts provides it. */
let newChatTries: () => Record<string, string> = () => ({});
export function provideNewChatTries(fn: () => Record<string, string>): void {
  newChatTries = fn;
}
/** What a new chat sent now would try (tests). */
export const newChatTriesNow = () => newChatTries();

export async function boxSend(opts: { text: string; contextPreamble?: string; attachments?: ChatAttachment[]; uploads?: FileUpload[]; convId?: string | null }): Promise<boolean> {
  if (!boxChatOn() || !session) return false;
  // Nothing the agent does in the window sends as Carl, whatever control it came through (src/appDrive.ts refuses the known ones).
  if (agentActs()) return false;
  const sess = session;
  const s = useStore.getState();
  const vault = s.vaultPath!;
  // Capture before uploads or any other asynchronous work. No mutable current-viewer lookup at send time.
  const selectedLink = boxLinkFor(vault);
  const trimmed = opts.text.trim();
  // No conversation named: Main, the default everywhere.
  const convId = opts.convId ?? s.activeConversationId ?? MAIN_ID;
  let images: ReturnType<typeof boxImages>;
  try { images = await boxImageAttachments(opts.attachments, vault); }
  catch (e) {
    const id = newClientId();
    sess.addOutgoing(convId, { id, text: trimmed || "(image)", attachments: opts.attachments });
    sess.failOutgoing(convId, id, `⚠️ The image was NOT sent: ${String((e as Error).message ?? e)}`);
    return true;
  }
  const uploads = opts.uploads ?? [];
  const selected = await selectedLink;
  const requestLink = selected?.url === sess.link.url ? selected : { ...sess.link, vault: null };
  if (!trimmed && !images.length && !uploads.length) return true;
  const shown = trimmed || (uploads.length ? uploads.map((u) => u.name).join(", ") : "(image)");
  const clientId = newClientId();
  if (s.boxChat?.reachable === false) {
    // Kept on screen as Carl's, marked as not sent (never dropped).
    sess.kick();
    sess.addOutgoing(convId, { id: clientId, text: shown, attachments: opts.attachments });
    sess.failOutgoing(convId, clientId, `⚠️ ${BOX_UNREACHABLE}. The message was NOT sent.`);
    return true;
  }
  // Still connecting (the app just opened, or woke from sleep): the message is shown and waits here, and goes the
  // moment the box answers. Only if the box stays out of reach past the grace is it marked not sent.
  if (s.boxChat?.reachable !== true) {
    sess.addOutgoing(convId, { id: clientId, text: shown, attachments: opts.attachments });
    if (!(await sess.whenReachable())) {
      sess.failOutgoing(convId, clientId, `⚠️ ${BOX_UNREACHABLE}. The message was NOT sent.`);
      return true;
    }
    sess.dropOutgoing(convId, clientId);
  }
  const row = sess.row(convId);
  const conv = useStore.getState().conversations.find((c) => c.id === convId);
  // (A chat read aloud has no queue: the message cuts in, server/engine/engine.ts cutIn.)
  const kind: "steer" | "send" = (row?.running || conv?.status === "running") && aloud().chat !== convId ? "steer" : "send";
  // Shown at once, under the id the box echoes back; a message into a running turn waits for the agent's next step.
  sess.addOutgoing(convId, { id: clientId, text: shown, attachments: opts.attachments, ...(kind === "steer" ? { steer: true } : {}) });
  const refused = (r: { network?: boolean; error?: string }, what: string) =>
    r.network ? `⚠️ ${BOX_UNREACHABLE}: ${r.error}. The ${what} was NOT delivered.` : `⚠️ The box refused the ${what}: ${r.error}`;
  // Set when the box may not have his latest edit: the message goes all the same, and both he and the agent are told.
  let behind: string | null;
  try { behind = await saveBeforeSend(vault); }
  catch (e) {
    sess.failOutgoing(convId, clientId, `⚠️ Edited files are not ready on the box: ${String((e as Error).message ?? e)}. The message was NOT sent.`);
    return true;
  }
  // Attached files go up first (never a path on this laptop in the prompt: the box cannot open it).
  const files: string[] = [];
  for (const u of uploads) {
    // Imported image files (including a pasted path) use pi's image input,
    // not only a text attachment note. PDFs/markdown keep the file path flow.
    const mime = imageMime(u.name);
    if (mime && images.length < 8) {
      images.push({ name: u.name, mime, dataBase64: u.dataBase64 });
      continue;
    }
    const up = await boxUploadFile(u.name, fromBase64(u.dataBase64), requestLink);
    if (!up.ok) {
      sess.failOutgoing(convId, clientId, `⚠️ ${u.name} did not reach the box: ${up.error} The message was NOT sent.`);
      return true;
    }
    files.push(up.path);
  }
  const ctx = [(opts.contextPreamble ?? "").trim(), behind && `[File sync: ${behind}]`].filter(Boolean).join("\n\n");
  const base: Record<string, unknown> = {
    convId,
    clientId,
    text: trimmed,
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {}),
    ...(ctx ? { context: ctx } : {}),
  };
  if (kind === "send" && conv?.project && !row) base.project = projectForSend(conv.project);
  // A chat started while Carl tries a box plugin's draft keeps trying it: its tools and prompt reach that chat's
  // session only, never another turn (server/boxPlugins.ts). Only a chat the box has not made yet takes it.
  if (kind === "send" && !row && convId !== MAIN_ID) {
    const tries = newChatTries();
    if (Object.keys(tries).length) base.tries = tries;
  }
  const r = await intent(sess, { ...base, type: kind }, requestLink);
  if (!r.ok) {
    sess.failOutgoing(convId, clientId, refused(r, "message"));
    if (r.network) sess.kick();
  } else if (behind) sess.notice(convId, `⚠️ Message sent. ${behind}`);
  return true;
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64.replace(/^data:[^,]*,/, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Take a waiting message back from the box before pi delivers it. */
export async function boxUnqueue(convId: string, id: string): Promise<boolean> {
  if (!boxChatOn() || !session) return false;
  const r = await intent(session, { type: "unqueue", convId, id });
  if (r.ok) session.dropOutgoing(convId, id);
  return r.ok;
}

/**
 * "Send now" on a waiting message (Claude Code's interrupt-and-send): the box cuts the agent's
 * current step and the message starts the next turn at once. False: it was already taken.
 */
export async function boxSendNow(convId: string, id: string): Promise<boolean> {
  if (!boxChatOn() || !session) return false;
  const sess = session;
  sess.markNow(convId, id);
  const r = await intent(sess, { type: "now", convId, id });
  if (!r.ok && r.network) sess.kick();
  return r.ok;
}

/** The biggest file an attachment may be (server/attachments.ts ATTACH_MAX_BYTES). */
export const ATTACH_MAX_BYTES = 25 * 1024 * 1024;

/**
 * A file from outside the vault, uploaded to the box with the message (Claude Code reads an attached
 * file itself; the box cannot open a path on this laptop). Saved in the vault's hidden attachments
 * area; returns its path there, or why not.
 */
export async function boxUploadFile(name: string, bytes: Uint8Array, capturedLink?: Link): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  if (!boxChatOn() || !session) return { ok: false, error: "no box connected" };
  if (bytes.length > ATTACH_MAX_BYTES) return { ok: false, error: tooBig(name, bytes.length) };
  const t0 = Date.now();
  const r = await httpPost(capturedLink ?? session.link, "/api/v2/attachment", { name, dataBase64: toBase64(bytes) });
  vlog("box.attach", { name: name.slice(0, 80), bytes: bytes.length, ok: r.ok, ms: Date.now() - t0, ...(r.ok ? {} : { error: r.error }) });
  if (!r.ok || typeof r.data?.path !== "string") return { ok: false, error: r.error ?? "the box did not take it" };
  return { ok: true, path: r.data.path };
}

export function tooBig(name: string, size: number): string {
  return `${name} is ${(size / (1024 * 1024)).toFixed(1)} MB; an attachment can be at most ${ATTACH_MAX_BYTES / (1024 * 1024)} MB.`;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Stop the box's turn on this conversation. False = not box mode. */
export async function boxStop(convId: string | null): Promise<boolean> {
  if (!boxChatOn() || !session) return false;
  if (!convId) return true;
  const sess = session;
  const r = await intent(sess, { type: "stop", convId });
  if (!r.ok) {
    sess.notice(convId, `⚠️ Couldn't stop it on the box: ${r.error}`);
    if (r.network) sess.kick();
  }
  return true;
}

/** Try again on a turn that ended on a failed request: a new turn that continues (a quiet "↻ Trying again" line). */
export async function boxRetry(conv: string | null): Promise<boolean> {
  if (!boxChatOn() || !session) return false;
  const sess = session;
  const convId = conv ?? MAIN_ID;
  const r = await intent(sess, { type: "send", convId, clientId: newClientId(), text: RETRY_TEXT, via: "retry" });
  if (!r.ok) {
    sess.notice(convId, `⚠️ Couldn't try again: ${r.error}`);
    if (r.network) sess.kick();
  }
  return true;
}

/**
 * Lines brought into the open chat as they are (a Ctrl+K exchange, a note
 * opened for discussion): the box writes them (an intent), this client shows
 * them at once under the same ids. False = not box mode.
 */
export async function boxLines(lines: { role: "user" | "assistant"; text: string; hidden?: boolean; attachments?: ChatAttachment[] }[], title?: string): Promise<boolean> {
  if (!boxChatOn() || !session) return false;
  const sess = session;
  const s = useStore.getState();
  const convId = s.activeConversationId ?? MAIN_ID;
  const clientId = newClientId();
  lines.forEach((l, i) => {
    if (!l.hidden) sess.addOutgoing(convId, { id: `${clientId}:${i}`, text: l.text, role: l.role, line: true, attachments: l.attachments });
  });
  const r = await intent(sess, {
    type: "lines",
    convId,
    ...(title ? { title } : {}),
    clientId,
    lines: lines.map((l) => ({ role: l.role, text: l.text, ...(l.hidden ? { hidden: true } : {}), ...(l.attachments?.length ? { images: l.attachments.map((a) => a.imageDataUrl).filter(Boolean) } : {}) })),
  });
  if (!r.ok) {
    lines.forEach((l, i) => {
      if (!l.hidden) sess.failOutgoing(convId, `${clientId}:${i}`, `⚠️ ${r.network ? BOX_UNREACHABLE : "The box refused it"}: ${r.error}. Not saved in the chat.`);
    });
  }
  return true;
}

/** /compact [focus]: the engine compacts the conversation's context now (server/engine/engine.ts compact). A refusal is said in the thread. */
export async function boxCompact(convId: string, focus: string): Promise<boolean> {
  if (!boxChatOn() || !session) return false;
  const sess = session;
  const r = await intent(sess, { type: "compact", convId, ...(focus.trim() ? { focus: focus.trim() } : {}) });
  if (!r.ok) {
    sess.notice(convId, `⚠️ ${r.network ? BOX_UNREACHABLE : "Not compacted"}: ${r.error}`);
    if (r.network) sess.kick();
  } else if (r.data?.compacted === false) sess.notice(convId, "Nothing to compact yet.");
  return true;
}



/** Delete a conversation on the box (a record in its log; every client drops it). False = not box mode. */
export async function boxDelete(convId: string): Promise<boolean> {
  if (!boxChatOn() || !session) return false;
  if (!session.isKnown(convId)) return true;
  const r = await intent(session, { type: "delete", convId });
  return r.ok;
}

/** Delete several chats on the box at once: recoverable, a mark in each one's log. */
export async function boxDeleteMany(convIds: string[]): Promise<{ ok: boolean; error?: string; localOnly: string[] }> {
  if (!boxChatOn() || !session) return { ok: false, error: "the box isn't connected", localOnly: [] };
  const known = convIds.filter((id) => session!.isKnown(id));
  const localOnly = convIds.filter((id) => !known.includes(id));
  if (!known.length) return { ok: true, localOnly };
  const r = await intent(session, { type: "delete", convIds: known });
  // A chat the box answers "no such chat" for is gone already: dropped from the list and the cache, not an error.
  const refused = Array.isArray(r.data?.refused) ? (r.data!.refused as { id?: unknown; why?: unknown }[]) : [];
  const gone = refused.filter((x) => typeof x.id === "string" && (x.why === "no such chat" || x.why === "already deleted")).map((x) => x.id as string);
  if (gone.length) session.forget(gone);
  if (r.ok) return { ok: true, localOnly };
  const other = refused.filter((x) => !gone.includes(x.id as string));
  if (refused.length && !other.length) return { ok: true, localOnly };
  return { ok: false, error: other.length ? other.map((x) => String(x.why)).join("; ") : r.error, localOnly };
}

/** Bring back a deleted chat (the chat list plugin's restore; box:chats restore does the same on the box). */
export async function boxRestore(convId: string): Promise<{ ok: boolean; error?: string }> {
  if (!boxChatOn() || !session) return { ok: false, error: "the box isn't connected" };
  const r = await intent(session, { type: "restoreConversation", convId });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/** Carl's Rename on a chat: his title on the box (every surface's list follows the row). */
export async function boxRename(convId: string, title: string): Promise<{ ok: boolean; error?: string; local?: boolean }> {
  if (!boxChatOn() || !session) return { ok: false, error: "the box isn't connected" };
  if (!session.isKnown(convId)) return { ok: true, local: true };
  const r = await intent(session, { type: "renameConversation", convId, title });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/** Carl's "Move to project…" on a chat: into a project (its slug), or out of one (null). The box moves it (the same
 *  as box:chats move: same id and transcript, nothing running is cut); every surface's list follows the row. */
export async function boxMove(convId: string, project: string | null): Promise<{ ok: true; project: string | null; local?: boolean } | { ok: false; error?: string }> {
  if (!boxChatOn() || !session) return { ok: false, error: "the box isn't connected" };
  if (!session.isKnown(convId)) return { ok: true, project, local: true };
  const r = await intent(session, { type: "moveConversation", convId, project: project ?? "main" });
  return r.ok ? { ok: true, project: typeof r.data?.project === "string" ? r.data.project : null } : { ok: false, error: r.error };
}

/** Steer or stop one running subagent of a box conversation. Returns an error
 *  line, or null on success (also null when this isn't box mode: nothing to do). */
export async function boxSubagent(convId: string, sid: string, op: "steer" | "stop", text?: string): Promise<string | null> {
  if (!boxChatOn() || !session) return "Subagents run on the box — it isn't connected.";
  const r = await httpPost(session.link, `/api/v1/conversations/${encodeURIComponent(convId)}/subagents/${encodeURIComponent(sid)}/${op}`, op === "steer" ? { text: text ?? "" } : {});
  if (!r.ok) return r.error ?? "the box refused";
  return null;
}

/** A voice line, shown at once on this client and written by the box under the same id (server/voice.ts). */
export function boxOutgoingLine(convId: string, id: string, text: string, role: "user" | "assistant" = "user"): void {
  session?.addOutgoing(convId, { id, text, role, line: true });
}

/** The box's id for a local chat (a voice session's conversation it just created). */
export function boxRekey(from: string, to: string): void {
  session?.rekey(from, to);
}

// A file workspace changes the file signal subscription, never the conversation projection or call.
useStore.subscribe((state, previous) => {
  if (state.vaultPath && state.vaultPath !== previous.vaultPath && session && !session.stopped) {
    void startBoxChat(state.vaultPath).catch(e => console.warn("[box-chat] workspace subscription:", e));
  }
});
