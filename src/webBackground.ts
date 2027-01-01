// Web pages in the background: a page kept playing (music, a talk) with no tile. Its native view (src-tauri/src/
// web_embed.rs, the same shared profile, so a site Carl is signed in to stays signed in) lives on, hidden
// (web_embed_place visible: false), and the app reads its audio / video every few seconds. The workspace noun's
// `background` action is the only way in (Carl asks the agent; there is no control on screen): open a url straight
// into the background, send a pane's page there (its view leaves the pane as it is, still playing), play / pause,
// show it in a pane again (the same view, adopted by the pane: nothing reloads), close it. The list is the store's
// webBackground, so the layout carries it (layout.background) and the noun's watch hears a change (a track ending,
// the next title).
// A page can also be opened there only to be read and used (open with play: false; e.g. a list of Carl's liked videos):
// the agent's webPage {id} reads, clicks, types and scrolls in it as in a pane's page (backgroundHandle), and nothing
// of it is on Carl's screen. Browsing for him happens here, never in a tile he did not ask for.
//
// "Playing" means heard: the element is not paused or ended, not muted, its volume above 0, no media error, and its
// time moves between two reads. A paused flag alone lies: a page whose view has never been shown loads no media
// (Chromium defers a hidden frame's media load until it is first shown), so YouTube's player says "Pause" at 0:00 for
// ever and nothing is heard (2026-12-02, Carl's laptop). So a page opened straight into the background starts in a view
// that is shown but placed off the window (nothing of it on screen), and is hidden only once its media is heard moving;
// from then on it plays hidden, as a page sent from a pane does.
//
// Across a core swap the views live on: the list is kept in the window's sessionStorage and the new bundle's first
// view spares them (src/webView.ts ready), then picks them up again (restoreBackground, src/main.tsx).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useStore } from "./store";
import { holdView, inOrder, letGo, native, newId, ready, viewGone, viewMade } from "./webView";
import { answerOf, seenOf, type DriveOp } from "./webDrive";
import { shellReach, viewDrive } from "./webFrames";
import { BACKGROUND_KEY, publicWebUrl, WEB_EMBED_EVENT, type WebEmbedEvent } from "./inlineWeb";
import { isWebAddress, openWebInPane, paneAt, webPaneHandle, type WebPaneHandle } from "./webPane";
import type { BackgroundPage, PaneSide } from "./layoutTypes";

export const BACKGROUND_DO = ["open", "send", "play", "pause", "show", "close"] as const;
export type BackgroundDo = (typeof BACKGROUND_DO)[number];
type Done = { ok: boolean; note?: string; error?: string };

/** How often a page in the background is read (its media, address and title). */
export const POLL_MS = 2_000;
/** A view opened straight into the background has this size (a player picks its quality from it), at this place: off
 *  the window's right and bottom edges, so it counts as shown (its media loads) with nothing of it on screen. */
const OPEN_SIZE = { width: 1280, height: 720 };
const OFF_WINDOW = { x: 20_000, y: 20_000 };

/** The page's media, read in the page: the element playing, else the first with a source. */
const PICK = `const m=[...document.querySelectorAll("video,audio")];const a=m.find(x=>!x.paused&&!x.ended)||m.find(x=>x.currentSrc)||m[0];`;
/** The page's state: its address, title and the media's own state, with whether its time moved since the last read
 *  (kept in the page: a read is one script, it cannot wait). */
export const STATE_SCRIPT = `(()=>{try{${PICK}let s=null;if(a){const t=a.currentTime,now=Date.now(),src=a.currentSrc||"",l=window.__vcBgLast;window.__vcBgLast={t,now,src};s={paused:a.paused,ended:a.ended,muted:a.muted,volume:a.volume,t,ready:a.readyState,error:a.error?a.error.code:0,moved:l&&l.src===src&&now-l.now>=300?t>l.t:null}}return JSON.stringify({url:location.href,title:document.title,media:m.length,state:s,blocked:window.__vcBgBlocked||null})}catch(e){return JSON.stringify({error:String(e)})}})()`;
export const PLAY_SCRIPT = `(()=>{try{${PICK}if(!a)return JSON.stringify({error:"no audio or video on the page"});window.__vcBgBlocked=null;const p=a.play();if(p&&p.catch)p.catch(e=>{window.__vcBgBlocked=String(e&&e.name||e)});return JSON.stringify({did:"play"})}catch(e){return JSON.stringify({error:String(e)})}})()`;
export const PAUSE_SCRIPT = `(()=>{try{const m=[...document.querySelectorAll("video,audio")];let n=0;for(const x of m)if(!x.paused){x.pause();n++}return JSON.stringify({did:"pause",n})}catch(e){return JSON.stringify({error:String(e)})}})()`;

/** The media's state as STATE_SCRIPT reads it. */
export type MediaState = { paused: boolean; ended: boolean; muted: boolean; volume: number; t: number; ready: number; error: number; moved: boolean | null };

const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** Whether the media is heard, and why not: playing true only when nothing keeps it silent and its time moves (on a
 *  first read, with nothing to compare, when it has data and has moved off 0). null: no audio or video on the page. */
export function heard(s: MediaState | null, refused?: string | null): { playing: boolean | null; why?: string } {
  if (!s) return { playing: null };
  if (s.error) return { playing: false, why: `the page's media failed to play (media error ${s.error})` };
  if (s.ended) return { playing: false, why: "it ended" };
  if (s.paused) return refused ? { playing: false, why: blockedWhy(refused) } : { playing: false };
  if (s.muted) return { playing: false, why: "muted in the page: nothing is heard" };
  if (!(s.volume > 0)) return { playing: false, why: "its volume in the page is 0: nothing is heard" };
  if (s.moved === true) return { playing: true };
  if (s.moved === null && s.ready >= 3 && s.t > 0) return { playing: true };
  if (s.ready === 0 && s.t === 0) return { playing: false, why: "not started: its media has not loaded (nothing is heard)" };
  return { playing: false, why: `stuck at ${clock(s.t)} (loading or buffering: nothing is heard)` };
}

/** A page's state after its read (unchanged when the read failed). blocked: why it is not heard. */
export function pageAfterRead(p: BackgroundPage, a: Record<string, unknown> | null): BackgroundPage {
  if (!a || a.error) return p;
  const url = typeof a.url === "string" && isWebAddress(a.url) ? a.url : p.url;
  const title = typeof a.title === "string" && a.title.trim() ? a.title.trim().slice(0, 200) : p.title;
  const s = a.state && typeof a.state === "object" ? (a.state as MediaState) : null;
  const { playing, why } = heard(s, typeof a.blocked === "string" ? a.blocked : null);
  const { blocked: _b, title: _t, ...rest } = p;
  return { ...rest, url, ...(title ? { title } : {}), playing, ...(why ? { blocked: why } : {}) };
}
const blockedWhy = (name: string) =>
  name === "NotAllowedError" ? "the browser would not start it without a click on the page (show it in a pane, press play, then send it back)" : `the page would not play it (${name.slice(0, 120)})`;

/** Which page an action means: id, or the one there. all: pause / close reach every page when id is left out. */
export function pickPages(list: readonly BackgroundPage[], id: string | undefined, all: boolean): BackgroundPage[] | string {
  if (id !== undefined) {
    const p = list.find((x) => x.id === id);
    return p ? [p] : `no page "${id}" in the background (${list.length ? list.map((x) => x.id).join(", ") : "none"})`;
  }
  if (!list.length) return "no page is in the background";
  if (all || list.length === 1) return [...list];
  return `${list.length} pages are in the background: say which (id: ${list.map((x) => `${x.id} ${x.title ?? x.url}`).join("; ")})`;
}

const list = () => useStore.getState().webBackground;
function save(next: BackgroundPage[]): void {
  useStore.getState().setWebBackground(next);
  try {
    if (next.length) sessionStorage.setItem(BACKGROUND_KEY, JSON.stringify(next));
    else sessionStorage.removeItem(BACKGROUND_KEY);
  } catch {
    /* no storage: they do not outlive a core swap */
  }
  if (next.length) start();
}
/** The steps in each page (src/webFrames.ts), kept from one action to the next. */
const drives = new Map<string, ReturnType<typeof viewDrive>>();
const update = (id: string, f: (p: BackgroundPage) => BackgroundPage) => {
  const cur = list();
  const next = cur.map((p) => (p.id === id ? f(p) : p));
  if (JSON.stringify(next) !== JSON.stringify(cur)) save(next);
};
const drop = (id: string) => {
  drives.delete(id);
  if (list().some((p) => p.id === id)) save(list().filter((p) => p.id !== id));
};

const evalIn = async (id: string, js: string) => answerOf(await inOrder(id, () => invoke<string>("web_embed_eval", { id, js })));

/** Views shown off the window until their media is heard (then hidden: from then on they play hidden). */
const offWindow = new Set<string>();
const place = (id: string, visible: boolean) => inOrder(id, () => invoke("web_embed_place", { id, ...OFF_WINDOW, ...OPEN_SIZE, visible }));

/** Read one page again (its media, address, title) into the list. */
async function readPage(id: string): Promise<void> {
  const a = await evalIn(id, STATE_SCRIPT).catch(() => null);
  update(id, (p) => pageAfterRead(p, a));
  if (offWindow.has(id) && list().find((p) => p.id === id)?.playing) {
    offWindow.delete(id);
    await place(id, false).catch(() => undefined);
  }
}

let polling: ReturnType<typeof setInterval> | null = null;
let listening = false;
/** Pages whose load runs now (their view said so): a step's read waits for it to end. */
const loadingNow = new Set<string>();
/** Pages opened here that should start playing once loaded (open: the player may come a moment after the load). */
const wantPlay = new Set<string>();
function start(): void {
  if (!polling) {
    polling = setInterval(() => {
      if (!list().length) {
        clearInterval(polling!);
        polling = null;
        return;
      }
      for (const p of list()) void readPage(p.id);
    }, POLL_MS);
  }
  if (listening) return;
  listening = true;
  void listen<WebEmbedEvent>(WEB_EMBED_EVENT, (e) => {
    const ev = e.payload;
    if (!ev || !list().some((p) => p.id === ev.id)) return;
    if (ev.kind === "gone") {
      viewGone(ev.id);
      offWindow.delete(ev.id);
      loadingNow.delete(ev.id);
      return drop(ev.id);
    }
    if (ev.kind === "title" && ev.title?.trim()) update(ev.id, (p) => ({ ...p, title: ev.title!.trim().slice(0, 200) }));
    if (ev.kind === "load") {
      if (ev.loading) loadingNow.add(ev.id);
      else loadingNow.delete(ev.id);
    }
    if (ev.kind === "load" && !ev.loading) {
      if (ev.url && isWebAddress(ev.url)) update(ev.id, (p) => ({ ...p, url: ev.url! }));
      if (wantPlay.has(ev.id)) void startPlaying(ev.id);
    }
  }).catch(() => {
    listening = false;
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A page just opened in the background: play its media once it has some (a player draws a moment after the load). */
async function startPlaying(id: string, tries = 8): Promise<void> {
  if (!wantPlay.delete(id)) return;
  for (let i = 0; i < tries; i++) {
    const a = await evalIn(id, STATE_SCRIPT).catch(() => null);
    if (pageAfterRead({ id, url: "", playing: null, since: "" }, a).playing) break;
    if (typeof a?.media === "number" && a.media > 0) {
      await evalIn(id, PLAY_SCRIPT).catch(() => null);
      await wait(800);
      break;
    }
    await wait(1_000);
  }
  await readPage(id);
}

/** Wait (at most `ms`) until the page is heard, or refuses for a reason waiting does not change. */
async function settle(id: string, ms: number): Promise<BackgroundPage | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    await readPage(id);
    const p = list().find((x) => x.id === id);
    if (!p || p.playing || (p.blocked && !/^(not started|stuck at)/.test(p.blocked)) || Date.now() >= end) return p;
    await wait(500);
  }
}

const say = (p: BackgroundPage | undefined) =>
  !p ? "it is gone" : `${p.title ? `"${p.title}" ` : ""}${p.url}: ${p.playing ? "playing (heard)" : p.playing === false ? `NOT playing: ${p.blocked ?? "paused"}` : "no audio or video found on it yet"} (id ${p.id})`;

/** Views a pane is about to take back (show): by address, the view's id. The pane (src/plugins/viewer/WebPane.tsx)
 *  takes it instead of making a new view. */
const adoptions = new Map<string, string>();
export function takeAdoption(url: string): string | null {
  const id = adoptions.get(url);
  if (id === undefined) return null;
  adoptions.delete(url);
  return id;
}

/** Open a public page straight into the background: to start what it plays, or (play: false) only to read it and act in
 *  it (webPage {id}), with no tile and nothing on Carl's screen. */
async function openUrl(url: string | undefined, play = true): Promise<Done> {
  if (!url || !isWebAddress(url)) return { ok: false, error: "open needs url: an http(s) address" };
  if (!publicWebUrl(url)) return { ok: false, error: "only public pages play in the background (not the box, the laptop or the local network)" };
  if (!native()) return { ok: false, error: "web pages live only in the Windows or macOS app" };
  const id = newId();
  await ready();
  holdView(id); // until it is on the list below
  viewMade(id);
  try {
    // Shown (off the window), not hidden: a view never shown loads no media at all.
    await inOrder(id, () => invoke("web_embed_open", { id, url: url.trim(), ...OFF_WINDOW, ...OPEN_SIZE, visible: true }));
    offWindow.add(id);
  } catch (e) {
    return { ok: false, error: `the page could not be opened: ${e instanceof Error ? e.message : String(e)}` };
  }
  save([...list(), { id, url: url.trim(), playing: null, since: new Date().toISOString() }]);
  if (!play) {
    // Kept shown off the window: a page to read renders as on screen (lazy lists, timers), and nothing plays from here.
    offWindow.delete(id);
    loadingNow.add(id);
    const h = backgroundHandle(id);
    if (typeof h !== "string") await h.read?.(true).catch(() => undefined);
    const p = list().find((x) => x.id === id);
    return { ok: true, note: `in the background, to read (nothing on screen): ${p?.title ? `"${p.title}" ` : ""}${p?.url ?? url} (id ${id}): its page is in background[].page; act in it with webPage {id}` };
  }
  wantPlay.add(id);
  // In case its load ended before the listener heard it.
  setTimeout(() => void startPlaying(id), 6_000);
  const p = await settle(id, 12_000);
  return { ok: true, note: `in the background: ${say(p)}` };
}

/** The page in a pane goes to the background: its view leaves the pane (still playing), the pane closes. */
async function send(side: PaneSide | undefined): Promise<Done> {
  const at = paneAt(side);
  if ("error" in at) return { ok: false, error: at.error };
  if (!isWebAddress(at.file)) return { ok: false, error: `${side ? `the ${side} pane` : "the viewer"} shows ${at.file ? "a file" : "nothing"}, not a web page` };
  const h = webPaneHandle(at.key);
  const got = h?.detach?.() ?? null;
  if (!got) return { ok: false, error: h?.live === false ? `that page has no live view here${h.why ? ` (${h.why})` : ""}` : "only a public page's live view can go to the background (a dev server's page cannot)" };
  const title = useStore.getState().webTitles[at.file] ?? undefined;
  save([...list(), { id: got.id, url: got.url, ...(title ? { title } : {}), playing: null, since: new Date().toISOString() }]);
  const s = useStore.getState();
  if (at.paneId) s.closePane(at.paneId);
  else s.setCurrentFile(null, "");
  await readPage(got.id);
  return { ok: true, note: `sent to the background: ${say(list().find((p) => p.id === got.id))}` };
}

/** Show a page in a pane again: the pane takes its view as it is (nothing reloads). */
async function show(p: BackgroundPage, side: PaneSide | undefined): Promise<Done> {
  await readPage(p.id);
  const cur = list().find((x) => x.id === p.id) ?? p;
  const s = useStore.getState();
  if ([s.currentFile, ...s.panes.map((x) => x.file)].includes(cur.url)) return { ok: false, error: `${cur.url} is open in a pane already: close that pane first` };
  adoptions.set(cur.url, cur.id);
  offWindow.delete(cur.id);
  holdView(cur.id); // until its pane is on screen
  drop(cur.id);
  const r = openWebInPane(cur.url, side);
  if (cur.title) useStore.getState().setWebTitle(cur.url, cur.title);
  // The pane takes it as it mounts; one that never does leaves it in the background.
  for (let i = 0; i < 40 && r.error === undefined && adoptions.get(cur.url) === cur.id; i++) await wait(50);
  if (adoptions.get(cur.url) === cur.id) {
    adoptions.delete(cur.url);
    save([...list(), cur]);
    return { ok: false, error: r.error ?? "no pane took it: it stays in the background" };
  }
  return { ok: true, note: "landed" in r ? r.landed : "" };
}

/** The workspace noun's background action (src/layoutOps.ts op background). */
export async function backgroundAct(what: BackgroundDo, a: { url?: string; play?: boolean; pane?: PaneSide; id?: string } = {}): Promise<Done> {
  if (!BACKGROUND_DO.includes(what)) return { ok: false, error: `background do is ${BACKGROUND_DO.join(", ")}, not "${String(what)}"` };
  if (what === "open") return openUrl(a.url, a.play !== false);
  if (what === "send") return send(a.pane);
  const pages = pickPages(list(), a.id, what === "pause" || what === "close");
  if (typeof pages === "string") return { ok: false, error: pages };
  if (what === "show") return show(pages[0]!, a.pane);
  if (what === "close") {
    for (const p of pages) {
      wantPlay.delete(p.id);
      offWindow.delete(p.id);
      loadingNow.delete(p.id);
      drop(p.id);
    }
    await letGo(...pages.map((p) => p.id));
    return { ok: true, note: `closed ${pages.map((p) => p.title ?? p.url).join("; ")}` };
  }
  const notes: string[] = [];
  for (const p of pages) {
    // A page not heard yet may never have been shown (no media loaded): shown off the window until it is heard.
    if (what === "play" && !p.playing) {
      offWindow.add(p.id);
      await place(p.id, true).catch(() => undefined);
    }
    const r = await evalIn(p.id, what === "play" ? PLAY_SCRIPT : PAUSE_SCRIPT).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
    if (r?.error) {
      notes.push(`${p.title ?? p.url}: ${String(r.error)}`);
      continue;
    }
    await wait(what === "play" ? 700 : 200);
    notes.push(say(what === "play" ? await settle(p.id, 2_500) : (await readPage(p.id), list().find((x) => x.id === p.id))));
  }
  const failed = pages.length === 1 && /: no audio or video|did not answer|no such inline page/.test(notes[0] ?? "");
  return failed ? { ok: false, error: notes[0] } : { ok: true, note: notes.join("; ") };
}

/** After a core swap (src/main.tsx): the pages that were in the background, still alive, are this run's again. */
export async function restoreBackground(): Promise<void> {
  let kept: BackgroundPage[] = [];
  try {
    const v = JSON.parse(sessionStorage.getItem(BACKGROUND_KEY) ?? "[]") as unknown;
    kept = Array.isArray(v) ? (v as BackgroundPage[]).filter((p) => p && typeof p.id === "string" && typeof p.url === "string") : [];
  } catch {
    kept = [];
  }
  if (!kept.length || !native()) return;
  const alive: BackgroundPage[] = [];
  for (const p of kept) {
    const at = await invoke<string>("web_embed_url", { id: p.id }).then(() => true, () => false);
    if (at) alive.push(p);
  }
  save(alive);
  // One the earlier run still showed off the window is hidden (one not heard yet is shown again by play).
  for (const p of alive) void place(p.id, false).catch(() => undefined);
  for (const p of alive) void readPage(p.id);
}

/** A page in the background as a pane's page (src/webPane.ts webPageAct with id): read, click, type, scroll, select (by
 *  ref: Select, where Carl clicks, needs the page on screen), back / forward / reload, browser. Its read lands in the
 *  page's background[].page, as a pane's in panes[].page. A string: why there is none. */
export function backgroundHandle(id: string): (WebPaneHandle & { url: string }) | string {
  const p = list().find((x) => x.id === id);
  if (!p) return `no page "${id}" in the background (${list().length ? list().map((x) => x.id).join(", ") : "none"})`;
  if (!drives.has(id)) drives.set(id, viewDrive(shellReach(id, (js) => evalIn(id, js))));
  const drive = (op: DriveOp & { hold?: string }) => drives.get(id)!(op);
  const read = async (settled?: boolean) => {
    if (settled) {
      await wait(350);
      for (let i = 0; i < 40 && loadingNow.has(id); i++) await wait(200);
    }
    const a = await drive({ op: "read" });
    if (a.error) throw new Error(String(a.error));
    const at = typeof a.url === "string" && isWebAddress(a.url) ? a.url : undefined;
    const title = typeof a.title === "string" && a.title.trim() ? a.title.trim().slice(0, 200) : undefined;
    update(id, (x) => ({ ...x, ...(at ? { url: at } : {}), ...(title ? { title } : {}), page: seenOf(a) }));
  };
  return {
    live: true,
    url: p.url,
    async act(what, other) {
      if (what === "browser") return void (await (await import("./opener")).openUrl(other ?? list().find((x) => x.id === id)?.url ?? p.url));
      await inOrder(id, () => invoke("web_embed_go", { id, action: what }));
    },
    drive,
    read,
    look: async () => (await import("./viewPicture")).lookAtView(id),
    async pick(on: boolean) {
      if (on) throw new Error("Select waits for Carl's click on the page, and this page is not on his screen: select by ref or text instead");
    },
  };
}
