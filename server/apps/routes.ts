// The apps' routes on the box (server/apps/host.ts). Asked by the app (never by a page itself: a page's calls come
// through src/liveBridge.ts, which says which page and which file it is) and by the agent.
//   POST /api/v2/apps/list     {}                                     → {apps}
//   POST /api/v2/apps/describe {app}                                  → {id, name, about, state, actions}
//   POST /api/v2/apps/act      {app, file?, action, args, who, …}     → {result, state, id}
//   POST /api/v2/apps/wait     {client, subs: [{app, file, after}], ms} → {changes}   a long poll
//   POST /api/v2/apps/undo     {app, file?, id?, who}                 → {undone, state}
//   POST /api/v2/apps/acts     {app}                                  → {acts}
//   POST /api/v2/apps/set      {app, on?, uses?, memoryMB?, …}        → {apps}        Carl's switches
//   POST /api/v2/apps/opener   {file}                                 → {app}
//   POST /api/v2/apps/home     {app, file?}                           → {home, state}  where its state is, and it now
//   POST /api/v2/apps/good     {app, text?}                           → {text}        the last version that ran (kept with text)
//   POST /api/v2/apps/may      {app, name}                            → {path}        a file its page declares
//   POST /api/v2/apps/copy     {app, data, as?, vault?}               → {app, name}   its folder, copied; vault: another one's name
//   POST /api/v2/apps/vaults   {}                                     → {vaults}      where a copy may go
//   POST /api/v2/apps/run      {app, yes?, version?, again?}          → {state, port, path, …}  an app's program
//   POST /api/v2/apps/show     {app | file}                           → {shown}       on Carl's screen, beside what is open
//   POST /api/v2/apps/make     {name, about}                          → {app}         a new app's folder
//   POST /api/v2/apps/draft    {app, text}                            → {ok}          its page as far as it is written
//   POST /api/v2/apps/check    {app}                                  → {ok, problems, actions, seen}
//   POST /api/v2/apps/bad      {app, why}                             → {ok}          a window says its page broke
//   POST /api/v2/apps/ask      {app, file?, text, ui}                 → {text}        Carl's question from inside it (app "": a new app he asks for), answered by the agent
import type { AppHost, Sub } from "./host";

export async function appsRoute(host: AppHost, method: string, path: string, body: () => Promise<any>, vaults: Record<string, string> = {}): Promise<{ status: number; body: unknown } | null> {
  const m = /^\/api\/v2\/apps\/(list|describe|home|act|wait|leave|undo|acts|set|opener|good|may|copy|vaults|order|page|run|show|draft|bad|check|make|ask)$/.exec(path);
  if (!m) return null;
  if (method !== "POST") return { status: 405, body: { error: "POST only" } };
  const b = (await body()) ?? {};
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const who = str(b.who) ?? "agent";
  try {
    switch (m[1]) {
      case "list": return { status: 200, body: { apps: host.list() } };
      case "describe": return { status: 200, body: await host.describe(String(b.app ?? "")) };
      case "home": {
        const home = host.home(host.find(String(b.app ?? "")), str(b.file));
        return { status: 200, body: { home, state: home ? host.state(home) : null, page: host.version(host.find(String(b.app ?? "")).id) } };
      }
      case "good": return { status: 200, body: host.good(String(b.app ?? ""), typeof b.text === "string" ? b.text : undefined) };
      case "may": return { status: 200, body: { path: host.may(String(b.app ?? ""), String(b.name ?? "")) } };
      case "opener": return { status: 200, body: { app: host.opener(String(b.file ?? "")) } };
      case "acts": return { status: 200, body: { acts: host.acts(String(b.app ?? "")).slice(-50) } };
      case "undo": return { status: 200, body: await host.undo(String(b.app ?? ""), str(b.file), Number(b.id) || null, who) };
      case "leave": return host.leave(String(b.client ?? "")), { status: 200, body: { ok: true } };
      case "set": {
        const { on, uses, memoryMB, perHour, asksPerDay } = b;
        host.set(String(b.app ?? ""), JSON.parse(JSON.stringify({ on, uses, memoryMB, perHour, asksPerDay })));
        return { status: 200, body: { apps: host.list() } };
      }
      case "copy": {
        const vault = str(b.vault) ? vaults[b.vault as string] : undefined;
        if (str(b.vault) && !vault) throw new Error(`there is no vault “${b.vault}”`);
        return { status: 200, body: host.copy(String(b.app ?? ""), { data: b.data !== false, ...(str(b.as) ? { as: b.as as string } : {}), ...(vault ? { vault } : {}) }) };
      }
      case "order": return host.order((Array.isArray(b.apps) ? b.apps : []).map(String)), { status: 200, body: { ok: true } };
      case "page": return { status: 200, body: { text: host.page(String(b.app ?? "")) } };
      // Its program: started when a window shows it (which asks again every few seconds; it ends when nobody does).
      case "run": return { status: 200, body: host.run(String(b.app ?? ""), { yes: b.yes === true, again: b.again === true, ...(str(b.version) ? { version: b.version as string } : {}) }) };
      // Carl asks the agent from inside an app (Ctrl+K there).
      case "ask": return { status: 200, body: { text: await host.ask(String(b.app ?? ""), str(b.file), String(b.text ?? ""), String(b.ui ?? "")) } };
      case "show": return { status: 200, body: await host.show({ ...(str(b.app) ? { app: b.app as string } : {}), ...(str(b.file) ? { file: b.file as string } : {}) }) };
      case "draft": return host.draft(String(b.app ?? ""), String(b.text ?? "")), { status: 200, body: { ok: true } };
      case "bad": return host.bad(String(b.app ?? ""), String(b.why ?? "")), { status: 200, body: { ok: true } };
      case "check": return { status: 200, body: await host.check(String(b.app ?? "")) };
      case "make": return { status: 200, body: host.make(String(b.name ?? ""), String(b.about ?? "")) };
      case "vaults": return { status: 200, body: { vaults: Object.keys(vaults) } };
      case "wait": return { status: 200, body: { changes: await host.wait(String(b.client ?? "?"), (Array.isArray(b.subs) ? b.subs : []).slice(0, 100) as Sub[], Math.min(25_000, Math.max(0, Number(b.ms ?? 0)))) } };
      default: {
        const c = { who, ...(str(b.tz) ? { tz: b.tz as string } : {}), ...(Number(b.now) ? { now: Number(b.now) } : {}), ...(Number(b.seed) ? { seed: Number(b.seed) } : {}) };
        const r = str(b.from) ? await host.actFrom(b.from, String(b.app ?? ""), String(b.action ?? ""), b.args, c) : await host.act(String(b.app ?? ""), str(b.file), String(b.action ?? ""), b.args, c);
        return { status: 200, body: r };
      }
    }
  } catch (e) {
    // Said to whoever asked, in words: the action did not happen.
    return { status: 422, body: { error: String((e as Error)?.message ?? e) } };
  }
}
