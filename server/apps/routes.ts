// The apps' routes on the box (server/apps/host.ts), asked by the app's window (never by a page itself: a page's calls come
// through src/apps/bridge.ts, which says which app it is). The agent has the same through box:apps (server/model/apps.ts).
//   POST /api/v2/apps/page   {app}                             → {text}
//   POST /api/v2/apps/home   {app}                             → {home, state, page}  where its state is, and it now
//   POST /api/v2/apps/act    {app, action, args, who, from?…}  → {result, state, id}
//   POST /api/v2/apps/undo   {app, id?, who}                   → {undone, state}
//   POST /api/v2/apps/wait   {client, subs: [{app, after}], ms} → {changes}           a long poll
//   POST /api/v2/apps/leave  {client}                          → {ok}
//   POST /api/v2/apps/set    {app, on?, memoryMB?, perHour?} → {apps}                 its switches
//   POST /api/v2/apps/run    {app, version?, again?}           → {state, port, path, at…}  an app's program
//   POST /api/v2/apps/good   {app, text?}                      → {text}               the last version that ran (kept with text)
//   POST /api/v2/apps/bad    {app, why}                        → {ok}                 a window says its page broke
//   POST /api/v2/apps/may    {app, name}                       → {path}               a file its page declares
//   POST /api/v2/apps/ask    {app, text, ui}                   → {text}               Carl's question from inside it
//   POST /api/v2/apps/copy   {app, data, as?, vault?}          → {app, name}          vault: another one's name
//   POST /api/v2/apps/vaults {}                                → {vaults}             where a copy may go
//   POST /api/v2/apps/bookmark   {url, title?}                 → {bookmarks}          Carl's bookmarks (server/bookmarks.ts)
//   POST /api/v2/apps/unbookmark {url}                         → {bookmarks}
//   POST /api/v2/apps/order  {apps}                            → {ok}                 the menu's order
import type { AppHost, Sub } from "./host";

export const APPS_ROUTE = /^\/api\/v2\/apps\/(page|home|act|undo|wait|leave|set|run|good|bad|may|ask|copy|vaults|order|bookmark|unbookmark)$/;
/** `who` in a request only says whose doing the record names ("carl", the agent): nothing is refused by it. */
export async function appsRoute(host: AppHost, method: string, path: string, body: () => Promise<any>, vaults: Record<string, string> = {}): Promise<{ status: number; body: unknown } | null> {
  const m = APPS_ROUTE.exec(path);
  if (!m) return null;
  if (method !== "POST") return { status: 405, body: { error: "POST only" } };
  const b = (await body()) ?? {};
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const who = b.who === "carl" ? "carl" : "agent", app = String(b.app ?? "");
  const ok = (v: unknown) => ({ status: 200, body: v });
  try {
    switch (m[1]) {
      case "page": return ok({ text: host.page(app) });
      case "home": { const l = host.find(app), r = await host.stateOf(l.id); return ok({ ...r, page: host.version(l.id) }); }
      case "good": return ok(host.good(app, typeof b.text === "string" ? b.text : undefined));
      case "bad": return host.bad(app, String(b.why ?? "")), ok({ ok: true });
      case "may": return ok({ path: host.may(app, String(b.name ?? "")) });
      case "undo": return ok(await host.undo(app, Number(b.id) || null, who));
      case "leave": return host.leave(String(b.client ?? "")), ok({ ok: true });
      case "set": return host.set(app, JSON.parse(JSON.stringify({ on: b.on, memoryMB: b.memoryMB, perHour: b.perHour }))), ok({ apps: host.list() });
      case "order": return host.order((Array.isArray(b.apps) ? b.apps : []).map(String)), ok({ ok: true });
      case "bookmark": return host.bookmarks.add(b.url, b.title), ok({ bookmarks: host.bookmarks.list() });
      case "unbookmark": return host.bookmarks.remove(b.url), ok({ bookmarks: host.bookmarks.list() });
      case "vaults": return ok({ vaults: Object.keys(vaults) });
      case "copy": {
        const vault = str(b.vault) ? (Object.hasOwn(vaults, b.vault) ? vaults[b.vault as string] : undefined) : undefined;
        if (str(b.vault) && !vault) throw new Error(`there is no vault “${b.vault}”`);
        return ok(host.copy(app, { data: b.data !== false, ...(str(b.as) ? { as: b.as as string } : {}), ...(vault ? { vault } : {}) }));
      }
      // Its program: started when a window shows it (which asks again every few seconds; it ends when nobody does).
      case "run": return ok(host.run(app, { again: b.again === true, ...(str(b.version) ? { version: b.version as string } : {}) }));
      case "ask": return ok({ text: await host.ask(app, String(b.text ?? ""), String(b.ui ?? "")) });
      case "wait": return ok({ changes: await host.wait(String(b.client ?? "?"), (Array.isArray(b.subs) ? b.subs : []).slice(0, 100) as Sub[], Math.min(25_000, Math.max(0, Number(b.ms ?? 0)))) });
      default: {
        const c = { who, ...(str(b.tz) ? { tz: b.tz as string } : {}), ...(Number(b.now) ? { now: Number(b.now) } : {}), ...(Number(b.seed) ? { seed: Number(b.seed) } : {}) };
        return ok(str(b.from) ? await host.actFrom(b.from, app, String(b.action ?? ""), b.args, c) : await host.act(app, String(b.action ?? ""), b.args, c));
      }
    }
  } catch (e) {
    // Said to whoever asked, in words: the action did not happen.
    return { status: 422, body: { error: String((e as Error)?.message ?? e) } };
  }
}
