// The noun of the apps in the vault (server/apps/host.ts): the agent sees what each is and says, does what Carl can do
// in it by the same actions, opens one on his screen, and makes one. A page itself it writes and edits with its file
// tools: `.apps/<Name>/app.html`.
import type { AppHost } from "../apps/host";
import { controlDown, laptopElsewhere, vaultName } from "../deviceLink";
import { keptWindows, layoutTool } from "../layoutTool";
import { bookmarkKey } from "../../src/bookmarks";
import type { ActResult, Noun, NounCtx } from "./index";

const app = { type: "string", description: "its name" };
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
const say = async (f: () => unknown): Promise<ActResult> => {
  try { const r = await f(); return { ok: true, text: typeof r === "string" ? r : r == null ? "Done." : JSON.stringify(r) }; }
  catch (e) { return { ok: false, text: String((e as Error)?.message ?? e) }; }
};

/** What a turn is told of the vault's apps (sent again only when it changes): their names, and that one is opened, not looked for. */
export function appsSection(host: AppHost | undefined): string {
  let names: string[] = [];
  try { names = (host?.apps() ?? []).flatMap((l) => (l.m?.name ? [{ name: l.m.name, any: !!l.m.bar }] : [])).sort((a, b) => +a.any - +b.any).slice(0, 40).map((x) => (x.any ? `${x.name} (any web page)` : x.name)); } catch { /* no apps to name */ }
  return names.length ? `<apps>Carl's apps in this vault (apps, not files): ${names.join(", ")}. When his message asks for one, however loosely ("the app"), open the likeliest at once: PluginAct {plugin: "box:apps", action: "open", args: {app}}.</apps>` : "";
}
/** The app he means by a word: "mock-up", "the Mockup app". Its name as it is always wins; two that fit: neither. */
export function appCalled(host: AppHost, word: string): string {
  const bare = (s: string) => s.toLowerCase().replace(/^app:|^the\s+|\s+app$/g, "").replace(/[^\p{L}\p{N}]/gu, "");
  const names = host.apps().flatMap((l) => (l.m?.name ? [l.m.name] : [])), w = word.trim();
  if (names.some((n) => n.toLowerCase() === w.toLowerCase())) return w;
  const fit = names.filter((n) => bare(n) === bare(w));
  return fit.length === 1 ? fit[0]! : w;
}
type Tile = { app?: string; file?: string; spot?: string; empty?: boolean; focused?: boolean };
type OpenCtx = Pick<NounCtx, "vault" | "emit" | "ackMs">;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Open an app on his laptop, and say so only once the laptop's own layout shows its tile: a window takes the request
 *  before it opens anything, and with four tiles open nothing opens. */
async function openApp(host: AppHost, word: string, ctx: OpenCtx): Promise<string> {
  const { id, m } = host.find(appCalled(host, word));
  return onScreen(host, id, m!.name, (x) => x.app === id || x.file === id, ctx);
}
/** A bookmarked page, the same way. (One that went on to another address of its site has the focus.) */
async function openBookmark(host: AppHost, url: string, ctx: OpenCtx): Promise<string> {
  const b = host.bookmarks.find(url), key = bookmarkKey(b.url), site = (u?: string) => { try { return new URL(u!).hostname.split(".").slice(-2).join("."); } catch { return null; } };
  return onScreen(host, b.url, b.title, (x) => bookmarkKey(x.file) === key || (!!x.focused && site(x.file) === site(b.url)), ctx);
}
async function onScreen(host: AppHost, id: string, name: string, is: (t: Tile) => boolean, ctx: OpenCtx): Promise<string> {
  if (!(await host.show(id)).shown) {
    const other = laptopElsewhere(ctx.vault);
    throw new Error(controlDown("laptop") ?? (other ? `Not opened: his laptop has the vault ${vaultName(other)} open, and ${name} is in ${vaultName(ctx.vault)}.` : "Not opened: no window is open to show it."));
  }
  if (!ctx.emit) return `A window was asked to show ${name}; whether it did is not known.`;
  let full = false;
  for (let i = 0; i < 5; i++) {
    if (i) await pause(300);
    const r = await layoutTool({ vault: ctx.vault, emit: ctx.emit, ackMs: ctx.ackMs ?? 5_000, brief: true }, { action: "get" });
    if (!r.ok) throw new Error(`The laptop was asked to show ${name} but did not say what is on its screen, so it is not known to be open.`);
    // (Either window may have taken it: the main one, just read, or a New window, as it last said.)
    const tiles = keptWindows().map((w) => (w.layout as { tiles?: Tile[] } | null)?.tiles).filter(Array.isArray) as Tile[][];
    const t = tiles.flat().find(is);
    if (t) return `${name} is open on his screen${t.spot ? ` (${t.spot})` : ""}.`;
    full = tiles.some((w) => w.filter((x) => !x.empty).length >= 4);
  }
  throw new Error(`${name} did not open${full ? ": four tiles are open, so there is no room. Ask him which to close" : "; its tile is not on his screen"}.`);
}
export function appsNoun(host: AppHost, ctx: Pick<NounCtx, "vault" | "emit" | "ackMs"> = { vault: "" }): Noun {
  return {
    id: "apps",
    name: "Apps",
    state: { bookmarks: { description: "the web pages Carl bookmarked (the rows under the apps in his menu): title, url", read: () => host.bookmarks.list().map(({ title, url }) => ({ title, url })) }, apps: { description: "the vault's apps: what each is, whether its background part is on, what it did last, its address when it is one. What one can do: action about", read: () => host.list().map((a) => ({ name: a.name, about: a.about, ...(a.url ? { url: a.url } : { file: a.file, runsWhileClosed: a.on, open: a.open > 0, last: a.last }), ...(a.error ? { error: a.error } : {}) })) } },
    actions: {
      about: { description: "what an app keeps and does: its actions with their args", readOnly: true, args: obj({ app }, ["app"]), run: (a) => say(() => host.describe(String(a.app))) },
      do: { description: "one of an app's actions, as Carl's click does it (see about).", args: obj({ app, action: { type: "string" }, args: { type: "object" } }, ["app", "action"]), run: (a) => say(async () => (await host.act(String(a.app), String(a.action), a.args ?? {}, { who: "agent" })).result) },
      undo: { description: "take back the last thing you did in an app (Carl's changes since stay)", args: obj({ app }, ["app"]), run: (a) => say(async () => `${(await host.undo(String(a.app), null, "agent")).undone.action} was taken back`) },
      open: { description: "show an app on Carl's screen beside what is open. Only when he asks to see it", args: obj({ app }, ["app"]), run: (a) => say(() => openApp(host, String(a.app), ctx)) },
      guide: { description: "how to write an app; read it once before writing or changing a page", readOnly: true, run: () => say(async () => (await import("../apps/GUIDE.md?raw")).default) },
      make: { description: "a new app's folder; then write its app.html (see guide), then check. Only when Carl asks for an app", args: obj({ name: { type: "string" }, about: { type: "string" } }, ["name", "about"]), run: (a) => say(() => `${host.make(String(a.name), String(a.about)).app} is there; write it whole.`) },
      check: { description: "whether an app is sound: its declaration, its actions, and what a window that shows it said", readOnly: true, args: obj({ app }, ["app"]), run: (a) => say(async () => { const r = await host.check(String(a.app)); if (!r.ok) throw new Error(r.problems.join("\n")); return `Sound. Actions: ${r.actions.join(", ")}.${r.seen ? "" : " No window shows it, so its look is not checked."}`; }) },
      run: { description: "start or keep an app's program (again: after it ended; version: the id of one it offers), as its tile does", args: obj({ app, version: { type: "string" }, again: { type: "boolean" } }, ["app"]), run: (a) => say(() => { const r = host.run(String(a.app), { again: a.again === true, ...(typeof a.version === "string" ? { version: a.version } : {}) }); return JSON.stringify({ state: r.state, ...(r.why ? { why: r.why } : {}), ...(r.state === "ended" && r.log ? { log: r.log } : {}), ...(r.version ? { version: r.version.name } : {}), ...(r.versions ? { versions: r.versions.slice(0, 20).map((v) => ({ id: v.id, name: v.name })) } : {}) }); }) },
      background: { description: "switch what an app does while closed on or off. On only when Carl asks", args: obj({ app, on: { type: "boolean" } }, ["app", "on"]), run: (a) => say(() => (host.set(String(a.app), { on: a.on === true }), `${String(a.app)} ${a.on === true ? "runs" : "does nothing"} while closed.`)) },
      copy: { description: "copy an app in this vault (as: its new name; data: false for an empty one). Only when Carl asks", args: obj({ app, as: { type: "string" }, data: { type: "boolean" } }, ["app"]), run: (a) => say(() => `${host.copy(String(a.app), { data: a.data !== false, ...(typeof a.as === "string" ? { as: a.as } : {}) }).name} is there.`) },
      addBookmark: { description: "bookmark a web page, as the button in its tile's row does (\"bookmark this page\": its address and title are in box:workspace). No title: the page's own", args: obj({ url: { type: "string" }, title: { type: "string" } }, ["url"]), run: (a) => say(() => `${host.bookmarks.add(a.url, a.title).title} is bookmarked.`) },
      removeBookmark: { description: "take a bookmark away", args: obj({ url: { type: "string" } }, ["url"]), run: (a) => say(() => `${host.bookmarks.remove(a.url).title} is no longer bookmarked.`) },
      openBookmark: { description: "show a bookmarked page on Carl's screen beside what is open. Only when he asks to see it", args: obj({ url: { type: "string" } }, ["url"]), run: (a) => say(() => openBookmark(host, String(a.url), ctx)) },
    },
    watch: (fn) => { const a = host.onList(fn), b = host.bookmarks.watch(fn); return () => (a(), b()); },
  };
}
