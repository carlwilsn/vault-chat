// A viewer pane can hold a web page instead of a vault file: a public site, or the agent's dev server through the box
// (server/devProxy.ts: https on the box's tailnet name). The pane's `file` (the store's panes / currentFile) is then
// the page's http(s) address, so everything that already places, swaps, closes and reports panes (src/paneLayout.ts,
// src/layoutOps.ts, the workspace noun) does it for pages too. A public page is drawn by the desktop shell's native
// browser view laid over the pane (most sites refuse to be framed, src/webView.ts).
// The box's dev server is an iframe in the app's own page (its proxy lets the app frame it and reports where the page
// is: server/devProxy.ts FRAME_SCRIPT), so it moves and resizes with the app and its own frames work. Where neither can
// be made, the pane shows a link and why (src/plugins/viewer/WebPane.tsx).
//
// This file: which addresses are pages and how each opens, putting one in a pane, and the live panes' buttons (Back,
// Forward, Reload, Open in browser) as one action the layout op `webPage` and the pane's own title row both call.
import { useStore } from "./store";
import { placeInPane, type PaneSide } from "./paneLayout";
import { fileTilesInPlace, findSlot, leaveApp, placeKeeping, sideOfPane, tileAtSide, useTiles } from "./tiles";
import { publicWebUrl } from "./inlineWeb";
import type { Look } from "./pageSnap";
import { pickOf, RUN_MAX, stepText, webStepOf, webStepsOf, WEB_STEP_DO, type DriveOp, type Spot, type WebStep } from "./webDrive";

/** A pane's content is a web page when its `file` is an http(s) address. */
export const isWebAddress = (s: string | null | undefined): s is string => typeof s === "string" && /^https?:\/\//i.test(s.trim());

/** The agent's dev server through the box's tailnet proxy: https, no credentials, a `*.ts.net` name (the same rule as
 *  web_embed.rs box_dev_url, which decides). */
export function boxDevUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return false; }
  const host = u.hostname.replace(/\.$/, "").toLowerCase();
  return u.protocol === "https:" && !u.username && !u.password && host.endsWith(".ts.net") && host.length > ".ts.net".length;
}

/** How a pane shows this address: a public page (the native view, web_embed_open), the box's dev server (an iframe),
 *  or a link with the reason it can't be shown here. */
export function embedKind(url: string): { kind: "public" | "dev" } | { link: string } {
  if (publicWebUrl(url)) return { kind: "public" };
  if (boxDevUrl(url)) return { kind: "dev" };
  return { link: "only public pages and the agent's dev servers (opened through the box) show in the viewer" };
}

/** An iframe pane's own history (the app can't read a cross-origin frame's): where the page has been, and where it is.
 *  Back / Forward replace the frame's page with the entry beside it, so panes never share the window's history. */
export type FrameHistory = { stack: string[]; at: number };
export const frameHistory = (url: string): FrameHistory => ({ stack: [url], at: 0 });
/** The page says it is at `url`. `replacing`: the pane just sent it somewhere (a redirect lands elsewhere: that entry
 *  becomes where it landed). Otherwise Carl went there: one step back / forward when it is the entry beside, else a
 *  new entry after this one (any forward entries go, as in a browser). */
export function frameArrived(h: FrameHistory, url: string, replacing = false): FrameHistory {
  const cur = h.stack[h.at];
  if (cur === url) return h;
  if (replacing) return { stack: h.stack.map((u, i) => (i === h.at ? url : u)), at: h.at };
  if (h.stack[h.at - 1] === url) return { ...h, at: h.at - 1 };
  if (h.stack[h.at + 1] === url) return { ...h, at: h.at + 1 };
  return { stack: [...h.stack.slice(0, h.at + 1), url], at: h.at + 1 };
}
/** One step back (-1) or forward (1): the new history and the address to load, or null at the end. */
export function frameStep(h: FrameHistory, by: -1 | 1): { h: FrameHistory; url: string } | null {
  const url = h.stack[h.at + by];
  return url === undefined ? null : { h: { ...h, at: h.at + by }, url };
}

export type WebPageDo = "back" | "forward" | "reload" | "browser";
export const WEB_PAGE_DO: readonly WebPageDo[] = ["back", "forward", "reload", "browser"];
/** What the agent (and Select) do inside a page (src/webDrive.ts): one step, or several in order (steps). */
export type WebDriveDo = "read" | "select" | "steps" | WebStep["do"];
export const WEB_DRIVE_DO: readonly WebDriveDo[] = ["read", ...WEB_STEP_DO, "select", "steps"];

/** A web pane on screen: its buttons, and whether a live view is behind them (false: the pane shows a link). Its page
 *  can also be driven (a public page through the native view, a dev server's through the box's script in it): drive runs one step of the page script, read reads the page into the store (the
 *  workspace noun's panes[].page; settled: after the page had a moment, and its load, to answer a step), pick turns
 *  Select on (Carl clicks an element) or off. */
export type WebPaneHandle = {
  live: boolean;
  /** What a run is in, when it is not a page ("window": the app's own, src/appDrive.ts). */
  what?: string;
  why?: string;
  act(what: WebPageDo, url?: string): Promise<void>;
  drive?: (op: DriveOp & { hold?: string }) => Promise<Record<string, unknown>>;
  read?: (settled?: boolean) => Promise<void>;
  pick?: (on: boolean) => Promise<void>;
  /** A small picture of the page as it is now: a page that draws itself (src/pageSnap.ts lookAt), or a public one's view
   *  (src/viewPicture.ts). A string: why there is none. */
  look?: () => Promise<Look | string | null>;
  /** A public page's live view leaves the pane, hidden and still running (src/webBackground.ts): its id and where it
   *  is; the pane then closes without closing it. null: no live view to hand over. */
  detach?: () => { id: string; url: string } | null;
};

/** Panes whose Select is on (waiting for Carl's click on the page), by pane key: the workspace noun reads it. */
const picking = new Set<string>();
export const isPicking = (key: string) => picking.has(key);
export function setPickingPane(key: string, on: boolean): void {
  if (on) picking.add(key);
  else picking.delete(key);
}
const handles = new Map<string, WebPaneHandle>();
/** A pane's key: its id in a split, "main" for the one viewer. */
export const paneKey = (paneId: string | null | undefined) => paneId ?? "main";
export function registerWebPane(key: string, h: WebPaneHandle): () => void {
  handles.set(key, h);
  return () => {
    if (handles.get(key) === h) handles.delete(key);
  };
}
export const webPaneHandle = (key: string): WebPaneHandle | null => handles.get(key) ?? null;

/** The pane a side means now (src/tiles.ts tileAtSide: with two or more files, the first / second file tile in place
 *  order; left out: the active one; with one, the one viewer), and the address it holds. */
export function paneAt(side?: PaneSide, tile?: string): { key: string; file: string | null; paneId: string | null } | { error: string } {
  const s = useStore.getState();
  const named = tile ? fileTilesInPlace().find((l) => l.id === tile) : undefined;
  if (tile && !named) return { error: `no tile "${tile}" with a file or page in it (see the layout's tiles)` };
  if (s.panes.length >= 2) {
    const t = named ?? (side ? tileAtSide(side) : null);
    const id = t ? (t.content as { paneId: string | null }).paneId : side ? undefined : (s.panes.find((x) => x.id === s.activePaneId) ?? s.panes[0])?.id;
    const p = id ? s.panes.find((x) => x.id === id) : undefined;
    return p ? { key: paneKey(p.id), file: p.file, paneId: p.id } : { error: "no such pane" };
  }
  return { key: paneKey(null), file: s.currentFile, paneId: null };
}

/** The side a pane is on, for the agent's own actions (undefined: no split, the one viewer). */
export function paneSideOf(paneId: string | null | undefined): PaneSide | undefined {
  return sideOfPane(paneId) ?? undefined;
}

/** a web tile goes to another address (its address bar's Enter; the workspace's openInPane {tile,
 *  url}): the store's pane (or the single page) changes, so the page, the noun and Files follow. */
export function navigateWebPane(paneId: string | null | undefined, to: string): void {
  const s = useStore.getState();
  if (paneId) s.setPaneFile(paneId, to, "");
  else useStore.setState({ currentFile: to, currentContent: "" });
}

/** Put a web page in the viewer: in the `pane` side (turning the split on when one other thing is open, as a file
 *  does), or in place of what the active pane shows. A page already there only becomes the active pane. */
export function openWebInPane(url: string, pane?: PaneSide): { landed: string; error?: undefined } | { error: string } {
  const st = useStore.getState();
  // The viewer must be on screen: the full-screen chat has none.
  if (st.chatFullscreen) st.toggleChatFullscreen();
  if (pane) {
    const r = placeInPane(pane, url, "");
    const split = useStore.getState().panes.length >= 2;
    return { landed: `${r.opened ? "opened" : "showing"} ${url}${split ? ` in the ${pane} pane` : " (alone: a split needs a second file or page)"}` };
  }
  const s = useStore.getState();
  const active = s.panes.length >= 2 ? s.panes.find((p) => p.id === s.activePaneId)?.file : s.currentFile;
  if (active === url) return { landed: `${url} is open (it already was)` };
  // Asked for in a chat tile: beside it, as a file (src/showOnLaptop.ts).
  const t = useTiles.getState();
  if (findSlot(t.slots, t.focused)?.content?.type === "chat") {
    if (!placeKeeping({ file: url, text: "" })) return { error: "no free place on screen: nothing was opened, nothing of his was closed. Give pane (left or right) for the place it may take, or ask him which" };
  } else s.setCurrentFile(url, "");
  return { landed: `opened ${url} in the viewer` };
}

/** Back / Forward / Reload / Open in browser on the page in a pane (the title row's buttons, the layout op webPage).
 *  `url` with browser: another address (a link the page could not open here) instead of the page's own. */
export async function webPageAct(what: WebPageDo | WebDriveDo, side?: PaneSide | "app", url?: string, args: DriveArgs & { id?: unknown; tile?: unknown } = {}): Promise<Did> {
  if (!WEB_PAGE_DO.includes(what as WebPageDo) && !WEB_DRIVE_DO.includes(what as WebDriveDo)) return { ok: false, error: `webPage do is ${[...WEB_PAGE_DO, ...WEB_DRIVE_DO].join(", ")}, not "${String(what)}"` };
  // The app's own window (src/appDrive.ts, loaded when used).
  if (side === "app") {
    if (!WEB_DRIVE_DO.includes(what as WebDriveDo) || what === "select") return { ok: false, error: `${what} is for a web page in a pane, not the app's own window` };
    return drivePage((await import("./appDrive")).appHandle, what as WebDriveDo, args, "vault-chat", "app");
  }
  // A page in the background (src/webBackground.ts, loaded when used: it imports this file): the same steps, no tile.
  if (args.id !== undefined) {
    const bg = await import("./webBackground");
    const h = bg.backgroundHandle(String(args.id));
    if (typeof h === "string") return { ok: false, error: h };
    if (what === "browser") {
      if (url !== undefined && !isWebAddress(url)) return { ok: false, error: "url must be an http(s) address" };
      await h.act("browser", url);
      return { ok: true, note: `opened ${url ?? h.url} in the browser` };
    }
    if (WEB_DRIVE_DO.includes(what as WebDriveDo)) return drivePage(h, what as WebDriveDo, args, h.url, String(args.id));
    await h.act(what as WebPageDo);
    await h.read?.(true).catch(() => undefined);
    return { ok: true };
  }
  const at = paneAt(side, typeof args.tile === "string" ? args.tile : undefined);
  // An address of its own and no page named or shown (a link Carl clicked: src/LinkChoice.tsx): to the browser.
  if (what === "browser" && url !== undefined && side === undefined && ("error" in at || !isWebAddress(at.file))) {
    if (!isWebAddress(url)) return { ok: false, error: "url must be an http(s) address" };
    await (await import("./opener")).openUrl(url);
    return { ok: true, note: `opened ${url} in the browser` };
  }
  if ("error" in at) return { ok: false, error: at.error };
  const h = webPaneHandle(at.key);
  if (!isWebAddress(at.file)) {
    // A vault HTML page in its frame (src/HtmlView.tsx): the same steps; it has no title row of its own.
    if (at.file && h?.live && WEB_DRIVE_DO.includes(what as WebDriveDo)) return drivePage(h, what as WebDriveDo, args, at.file, at.key);
    return { ok: false, error: `${side ? `the ${side} pane` : "the viewer"} shows ${at.file ? "a file" : "nothing"}, not a web page${at.file && WEB_DRIVE_DO.includes(what as WebDriveDo) ? ' (a file\'s viewer or editor is part of the app\'s own window: pane: "app")' : ""}` };
  }
  if (what === "browser") {
    if (url !== undefined && !isWebAddress(url)) return { ok: false, error: "url must be an http(s) address" };
    if (h) await h.act("browser", url);
    else await (await import("./opener")).openUrl(url ?? at.file);
    return { ok: true, note: `opened ${url ?? at.file} in the browser` };
  }
  if (!h || !h.live) return { ok: false, error: `the page in ${side ? `the ${side} pane` : "the viewer"} is a link here, not a live view${h?.why ? ` (${h.why})` : ""}` };
  if (WEB_DRIVE_DO.includes(what as WebDriveDo)) return drivePage(h, what as WebDriveDo, args, at.file, at.key);
  await h.act(what as WebPageDo);
  return { ok: true };
}

/** How long a step waits for the agent's cursor to reach its place, when the page does not say (150 to 450 ms, by how
 *  far it glides: src/webDrive.ts point). */
export const POINT_MS = 150;

export type DriveArgs = { ref?: unknown; text?: unknown; value?: unknown; enter?: unknown; by?: unknown; x?: unknown; y?: unknown; to?: unknown; key?: unknown; times?: unknown; speed?: unknown; ms?: unknown; steps?: unknown; keys?: unknown; wait?: unknown; code?: unknown; goal?: unknown; look?: unknown };
type Did = { ok: boolean; note?: string; error?: string; /** the picture asked for with look */ image?: Look };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Carl's own click or key in the page ended the run. */
class TookOver extends Error {}
/** Pages with a run going (by pane key or background id): one hand at a time. */
const running = new Set<string>();
let runs = 0;

/** Act inside a page, then read it again (the noun's panes[].page carries it back). */
async function drivePage(h: WebPaneHandle, what: WebDriveDo, a: DriveArgs, pageUrl: string, key: string): Promise<Did> {
  if (!h.drive || !h.read) return { ok: false, error: "this page's view can't be driven here" };
  try {
    if (what === "read") {
      const image = a.look === true ? await h.look?.() : null;
      await h.read();
      return { ok: true, ...(a.look === true ? pictured(image) : {}) };
    }
    if (what === "select") {
      if (a.ref === undefined && a.text === undefined) {
        if (!h.pick) return { ok: false, error: "Select is for web pages: with ref it takes an element of this page" };
        await h.pick(true);
        return { ok: true, note: "Select is on: Carl clicks an element on the page and it goes to the composer as a chip (Esc stops)" };
      }
      const at = webStepOf({ do: "click", ref: a.ref, text: a.text });
      if (typeof at === "string") return { ok: false, error: at.replace("click", "select") };
      const { ref, text } = at as Spot;
      const ans = await h.drive({ op: "describe", ...(ref ? { ref } : { text }) } as DriveOp);
      const p = pickOf(ans.picked, pageUrl);
      if (!p) return { ok: false, error: String(ans.error ?? "the page did not describe it") };
      // The composer's draft, loaded when used (a static import would cycle through the box chat).
      (await import("./plugins/composer/draft")).addPick(p);
      return { ok: true, note: `selected ${p.ref} <${p.tag}> "${p.label}": a chip in the composer` };
    }
    const many = what === "steps";
    const one = many ? null : webStepOf({ ...a, do: what });
    if (typeof one === "string") return { ok: false, error: one };
    const steps = one ? [one] : webStepsOf(a.steps);
    if (typeof steps === "string") return { ok: false, error: steps };
    if (running.has(key)) return { ok: false, error: "another run is still going in this page: wait for its answer" };
    running.add(key);
    try {
      return await runSteps(h, steps, many, a.look === true);
    } finally {
      running.delete(key);
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

const pictured = (image: Look | string | null | undefined): { note: string; image?: Look } =>
  image && typeof image !== "string" ? { note: `picture: x and y are its pixels times ${image.scale}${image.note ? ` (${image.note})` : ""}`, image } : { note: `no picture of this page here (${image || "Screen draws the window"})` };

/** The steps in order, stopping at the first that fails or when Carl takes over; the page is read afterwards either way. */
async function runSteps(h: WebPaneHandle, steps: WebStep[], many: boolean, look: boolean): Promise<Did> {
  const hold = `r${Date.now().toString(36)}-${++runs}`;
  const until = Date.now() + RUN_MAX.ms;
  const did: string[] = [];
  const it = h.what ?? "page";
  let failed: string | null = null;
  for (const [i, s] of steps.entries()) {
    try {
      did.push(await runStep(h, s, hold, until));
      if (i < steps.length - 1) await sleep(120);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      const at = many ? `step ${i + 1} of ${steps.length} (${stepText(s)})` : stepText(s);
      failed = e instanceof TookOver ? `Carl took over at ${at}: his own click or key in the ${it}. The rest did not run; leave the ${it} to him until he says so` : many ? `${at}: ${why}` : why;
      break;
    }
  }
  await h.drive!({ op: "release" }).catch(() => undefined);
  // (Only a word to a routine: nothing to settle, so the answer comes at once.)
  // (look: he acts by what he sees, so a moment for the page to draw what the step did, not the wait for it to settle.)
  let image: Look | string | undefined;
  if (look) {
    await sleep(60);
    image = (await h.look?.().catch(() => null)) ?? undefined;
  }
  const seen = await h.read!(!look && steps.some((s) => s.do !== "tell")).then(() => "", (e: unknown) => ` (the page could not be read afterwards: ${e instanceof Error ? e.message : String(e)})`);
  const done = many ? did.map((d, i) => `${i + 1}. ${d}`).join("; ") : (did[0] ?? "");
  if (failed) return { ok: false, error: `${failed}${many ? `. ${done ? `Done before it: ${done}` : "Nothing ran before it"}; the ${it} now is in ${h.what ? "app.page" : "panes[].page"}` : ""}${seen}`, ...(image && typeof image !== "string" ? { image } : {}) };
  const p = look ? pictured(image) : null;
  return { ok: true, ...p, note: `${done}${p ? `; ${p.note}` : ""}${seen}` };
}

async function runStep(h: WebPaneHandle, s: WebStep, hold: string, until: number): Promise<string> {
  const send = async (op: DriveOp) => {
    if (Date.now() > until) throw new Error(`stopped: the run was over its ${RUN_MAX.ms / 1000} s`);
    const a = await h.drive!({ ...op, hold });
    if (a.took) throw new TookOver();
    if (a.error) throw new Error(String(a.error));
    return a;
  };
  // The step before may have sent the page elsewhere: it answers again once the next one is there. Only this question is
  // asked twice, never a click or a key.
  for (let t = 0; ; t++) {
    try {
      await send({ op: "keep" });
      break;
    } catch (e) {
      if (e instanceof TookOver || t >= 4) throw e;
      await sleep(400);
    }
  }
  // Carl sees it coming: the agent's cursor glides there first, then it acts.
  const glide = async (at: Spot) => {
    const a = await send({ op: "point", ...at });
    await sleep(typeof a.ms === "number" ? Math.min(1000, a.ms) : POINT_MS);
    return { x: Number(a.x) || 0, y: Number(a.y) || 0 };
  };
  const spot: Spot = "ref" in s && s.ref ? { ref: s.ref } : "text" in s && s.text !== undefined ? { text: s.text } : "x" in s && s.x !== undefined ? { x: s.x, y: s.y } : {};
  const placed = Object.keys(spot).length > 0;
  // A click (or two) as a hand makes it: down, a moment for the page to act on it, up.
  const press = async (count: number) => {
    let at: Spot = spot;
    let did = "";
    for (let n = 1; n <= count; n++) {
      const a = await send({ op: "click", ...at, count, press: n });
      if (n === 1) did = String(a.did ?? "clicked");
      // (A page whose script is from before this did the whole of it.)
      if (!a.pressed) return did;
      at = { x: Number(a.x) || 0, y: Number(a.y) || 0 };
      await sleep(30);
      await send({ op: "up", ...at, count: n });
    }
    return `${count === 2 ? "double-clicked" : "clicked"} ${did}`;
  };
  switch (s.do) {
    case "click":
    case "doubleClick":
    case "rightClick": {
      await glide(spot);
      if (s.do === "rightClick") return String((await send({ op: "click", ...spot, button: 2 })).did ?? s.do);
      return await press(s.do === "doubleClick" ? 2 : 1);
    }
    case "hover": {
      await glide(spot);
      return `over ${String((await send({ op: "over", ...spot })).did ?? "it")}`;
    }
    case "drag": {
      const from = await glide(spot);
      await send({ op: "over", ...from });
      await send({ op: "down", ...from });
      const w = await send({ op: "where", ...s.to });
      const to = { x: Number(w.x) || 0, y: Number(w.y) || 0 };
      const n = Math.max(8, Math.min(40, Math.round(Math.hypot(to.x - from.x, to.y - from.y) / 12)));
      for (let i = 1; i <= n; i++) {
        // Slow at both ends, as a hand.
        const k = (1 - Math.cos((Math.PI * i) / n)) / 2;
        await send({ op: "drag", x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k });
        await sleep(16);
      }
      await send({ op: "up", ...to });
      return `dragged to ${String(w.on ?? "there")}`;
    }
    case "type":
      await glide(spot);
      return String((await send({ op: "type", ...spot, value: s.value, ...(s.enter ? { enter: true } : {}) })).did ?? "typed");
    case "write": {
      // (Text selected in that very field, by the step before, is typed over: a click there would drop the selection.)
      if (placed && !(spot.x === undefined && (await h.drive!({ op: "selected", ...spot, hold }).catch(() => null))?.selected)) {
        await glide(spot);
        await press(1);
        if (spot.x === undefined) await send({ op: "caretEnd" });
      }
      for (const c of s.value.replace(/\r\n?/g, "\n")) {
        const t = Date.now();
        await send({ op: "write", char: c });
        // A person's pace: uneven, a little longer after a line or a sentence.
        await sleep(Math.max(0, (1000 / s.speed) * (0.6 + Math.random() * 0.8) * (/[\n.!?]/.test(c) ? 1.8 : 1) - (Date.now() - t)));
      }
      return `wrote ${s.value.length} characters`;
    }
    case "press": {
      let last = "";
      for (let i = 0; i < s.times; i++) {
        if (i) await sleep(60);
        last = String((await send({ op: "key", key: s.key })).did ?? "");
      }
      return `${last || stepText(s)}${s.times > 1 ? ` x${s.times}` : ""}`;
    }
    case "hold": {
      const t = Date.now();
      await send({ op: "keys", keys: s.keys, ms: s.ms });
      // The page lifts them itself; Carl's hand is heard meanwhile.
      while (s.wait && Date.now() - t < s.ms) {
        await sleep(Math.min(200, Math.max(0, s.ms - (Date.now() - t))));
        await send({ op: "keep" });
      }
      return s.wait ? `held ${stepText(s).slice(5)}` : `holding ${stepText(s).slice(5)}`;
    }
    case "routine":
      return String((await send({ op: "routine", code: s.code, ms: s.ms, ...(s.goal !== undefined ? { goal: s.goal } : {}), ...(s.ref ? { ref: s.ref } : {}) })).did);
    case "tell":
      return String((await send({ op: "tell", goal: s.goal })).did);
    case "stop":
      return String((await send({ op: "stop" })).did);
    case "scroll":
      if (s.ref) await glide({ ref: s.ref });
      return String((await send({ op: "scroll", ...(s.ref ? { ref: s.ref } : {}), ...(s.by !== undefined ? { by: s.by } : {}) })).did ?? "scrolled");
    case "wait": {
      const end = Date.now() + s.ms;
      for (;;) {
        // A page between two loads does not answer: it is asked again until the time is up.
        const a = await send(s.text !== undefined ? { op: "has", text: s.text } : { op: "keep" }).catch((e: unknown) => {
          if (e instanceof TookOver || Date.now() >= end) throw e;
          return {} as Record<string, unknown>;
        });
        if (s.text !== undefined && a.has) return `the page shows "${s.text}"`;
        if (Date.now() >= end) break;
        await sleep(Math.min(200, Math.max(0, end - Date.now())));
      }
      if (s.text !== undefined) throw new Error(`the page did not show "${s.text}" within ${s.ms / 1000} s`);
      return `waited ${s.ms} ms`;
    }
  }
}

/** What was typed in a pane's address bar, as the address to open: an http(s) address as it is; one word with a dot
 *  (or localhost), as a host, gets https://; anything else is a web search. Null: nothing typed. */
export function addressFor(typed: string): string | null {
  const t = typed.trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) return t;
  if (!/\s/.test(t) && /^(localhost|[^/?#.]+(\.[^/?#.]+)*\.[a-z]{2,})(:\d+)?([/?#]|$)/i.test(t)) return `https://${t}`;
  return `https://www.google.com/search?q=${encodeURIComponent(t)}`;
}

/** A pane's address bar: Enter goes to what was typed IN THAT TILE (navigateWebPane, as the agent's openInPane {tile,
 *  url} and the page's own links): the same tile, its spot and every other tile kept. Never through openInPane {url,
 *  pane} (Carl 12-09): with no side for the tile (its only file tile beside a chat, or a third file tile) that opened
 *  the page as a new thing (setCurrentFile -> src/tiles.ts placeTile), which filled the viewer and closed the other
 *  tiles. Returns where it landed, or null when nothing was typed (or the pane is gone). */
export function openTyped(typed: string, paneId?: string | null): string | null {
  const to = addressFor(typed);
  if (!to) return null;
  if (paneId && !useStore.getState().panes.some((p) => p.id === paneId)) return null;
  leaveApp(paneId ?? null, to);
  navigateWebPane(paneId ?? null, to);
  return `opened ${to} in its tile`;
}
