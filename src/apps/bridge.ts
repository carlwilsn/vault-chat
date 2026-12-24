// The window's side of an app's frame (src/apps/base.ts is the frame's): it hands the frame its page's source and its
// state, both again whenever they change, and carries what the frame asks to the box (server/apps/routes.ts). Which page
// a frame is is the frame's attribute, set by the app, never what the page says.
import { APP_MSG } from "./base";
import { appOf } from "./model";

export const APP_ATTR = "data-vc-app";

export type AppBridgeHost = {
  /** Which vault is open (what a view had open is kept per vault). */
  vault(): string;
  post(path: string, body: unknown): Promise<{ status: number; json: any }>;
  readFile(path: string): Promise<Uint8Array | null>;
  /** Open a vault file as a click in the file list would, never in place of another tile. */
  open(path: string, o: { as?: string } | null, from: HTMLIFrameElement | null): Promise<unknown>;
  /** The web pages in tiles now, for an app that declares "web". */
  web?: { /** Carl let this app have them. */ allowed(page: string): boolean; tabs(): WebTab[]; on(fn: () => void): () => void; open(url: string, from: HTMLIFrameElement): Promise<void>; close(id: string): void; act(id: string, what: "back" | "forward" | "reload" | "read"): Promise<unknown> };
};
export type WebTab = { id: string; url: string; title: string };
/** What the window itself follows (the file list, the menu): the box's own list of apps. */
type Follow = { v: number; fn: (state: any) => void };
type Live = { page: string; v: number; error?: string; off: () => void; home?: string | null; win: Window; source: string | null; at: string; again: () => void; /** The other apps it reads on screen, each at the version it last heard of. */ sees: Map<string, number>; may?: string };

const follows = new Set<Follow>();
let kick = () => {};
/** Follow the box's list of apps ("box:apps"); returns the undo. */
export function followApps(fn: (list: { apps: any[] }) => void): () => void {
  const f: Follow = { v: -1, fn };
  follows.add(f);
  kick();
  return () => void follows.delete(f);
}

export function installAppBridge(host: AppBridgeHost, doc: Document = document): () => void {
  const win = doc.defaultView!;
  const live = new Map<HTMLIFrameElement, Live>();
  const client = `w${Math.random().toString(36).slice(2)}`;
  const uiKey = (l: { page: string }) => `vc-app-ui:${host.vault()}|${l.page}`;
  const send = (f: HTMLIFrameElement, m: Record<string, unknown>, tr: Transferable[] = []) => { try { f.contentWindow?.postMessage({ [APP_MSG]: 1, ...m }, "*", tr); } catch { /* between documents */ } };
  const call = async (route: string, body: Record<string, unknown>) => {
    const r = await host.post(`/api/v2/apps/${route}`, body);
    if (r.status !== 200) throw new Error(String(r.json?.error ?? `the box did not answer (${r.status})`));
    return r.json;
  };
  // The page as the box has it (this machine's copy of the vault may be behind).
  const text = async (page: string): Promise<string | null> => (await call("page", { app: page }).catch(() => ({ text: null }))).text;

  // ---- one long poll for every app this window shows
  let polling = 0;
  const sweep = () => { for (const [f, l] of [...live]) if (!f.isConnected || f.contentWindow !== l.win) (l.off(), live.delete(f)); };
  const poll = async () => {
    const mine = ++polling;
    let slow = 0;
    while (mine === polling) {
      sweep();
      if (!live.size && !follows.size) return void call("leave", { client }).catch(() => {});
      const subs: Record<string, unknown>[] = [...live.values()].map((l) => ({ app: l.page, after: l.v, page: l.at, ...(l.error ? { error: l.error } : {}) }));
      for (const l of live.values()) for (const [app, after] of l.sees) subs.push({ app, after, peek: true });
      for (const w of follows) subs.push({ app: "box:apps", after: w.v });
      try {
        const t0 = Date.now(), { changes } = await call("wait", { client, subs, ms: 20_000 });
        if (mine !== polling) return;
        // (a server that knows no apps may answer anything at once: never ask again without a pause)
        if (!Array.isArray(changes)) throw new Error("it has no apps");
        slow = 0;
        if (!changes.length && Date.now() - t0 < 1000) await new Promise((r) => setTimeout(r, 1000));
        for (const c of changes) if (c.open) void host.open(`app:${c.open}`, null, null).catch(() => {});
        for (const c of changes) if (c.app === "box:apps" && c.state) for (const w of follows) if (w.v !== c.state.v) (w.v = c.state.v), w.fn(JSON.parse(c.state.text));
        // What an app may read of another one changed (Carl's yes), or the other one did: it asks for it again.
        for (const c of changes) if (c.app === "box:apps" && c.state) for (const a of (JSON.parse(c.state.text).apps ?? []) as { id: string; uses?: unknown }[]) for (const [f, l] of live) {
          const may = JSON.stringify(a.uses ?? []);
          if (l.page === a.id && l.may !== may) (l.may !== undefined && (send(f, { ev: "used" }), void refresh(f, l))), (l.may = may), web(f, l);
        }
        for (const c of changes) if (c.state) for (const [f, l] of live) for (const [name, v] of l.sees) if (c.app === name && c.state.v !== v) l.sees.set(name, c.state.v), send(f, { ev: "used", app: name });
        for (const c of changes) for (const [f, l] of live) {
          if (l.page !== c.app) continue;
          if (c.page !== undefined) (l.at = c.page), l.again();
          else if (c.error !== undefined) (l.error = c.error), send(f, { ev: "state", error: c.error });
          else if (c.state.v !== l.v) (l.v = c.state.v), (l.error = undefined), send(f, { ev: "state", state: c.state });
        }
      } catch (e) {
        if (mine !== polling) return;
        for (const [f, l] of live) if (!l.error) (l.error = " "), send(f, { ev: "state", error: `The box is not answering (${String((e as Error).message)}); your changes wait until it does` });
        await new Promise((r) => setTimeout(r, Math.min(10_000, 500 * 2 ** slow++)));
      }
    }
  };

  kick = () => void poll();
  if (follows.size) kick();

  const hello = async (f: HTMLIFrameElement) => {
    const page = f.getAttribute(APP_ATTR) ?? "", w = f.contentWindow!;
    if (live.get(f)?.win === w) return;
    live.get(f)?.off();
    const l: Live = { page, v: -1, win: w, source: null, at: "", again: () => {}, sees: new Map(), off: () => {} };
    const src = async () => {
      const t = await text(page);
      if (t !== null && t !== l.source && live.get(f) === l) (l.source = t), send(f, { ev: "source", source: t });
    };
    l.again = () => void setTimeout(() => void src(), 20); // (a write in progress ends first)
    live.set(f, l);
    const [source, d] = await Promise.all([text(page), call("home", { app: page }).catch((e) => ({ error: e.message }))]);
    if (live.get(f) !== l) return;
    l.source = source;
    if (d.page) l.at = d.page;
    l.home = d.home;
    if (d.state) l.v = d.state.v;
    let ui = null;
    try { ui = localStorage.getItem(uiKey(l)); } catch { /* none */ }
    send(f, { ev: "env", page, file: d.home, ui, source: source ?? "", state: d.state ?? null, where: "tile" });
    if (d.error) (l.error = d.error), send(f, { ev: "state", error: d.error });
    web(f, l);
    void poll();
  };

  /** It says it shows web pages, and Carl let it: else it does not hear which are open. */
  const surfs = (l: Live) => { try { return !!l.source && appOf(l.source)?.web === true && !!host.web?.allowed(l.page); } catch { return false; } };
  const web = (f: HTMLIFrameElement, l: Live) => { if (surfs(l)) send(f, { ev: "web", tabs: host.web!.tabs() }); };
  /** Carl said yes to what it keeps its state in: that state comes now. */
  const refresh = async (f: HTMLIFrameElement, l: Live) => {
    if (l.v >= 0) return;
    const d = await call("home", { app: l.page }).catch(() => null);
    if (d?.state && live.get(f) === l) (l.home = d.home), (l.v = d.state.v), (l.error = undefined), send(f, { ev: "state", state: d.state });
  };
  const offWeb = host.web?.on(() => { for (const [f, l] of live) web(f, l); });
  const onMessage = (e: MessageEvent) => {
    const m = e.data as Record<string, any> | null;
    if (!m || m[APP_MSG] !== 1 || typeof m.op !== "string" || e.origin !== "null") return;
    const f = Array.from(doc.querySelectorAll<HTMLIFrameElement>(`iframe[${APP_ATTR}]`)).find((x) => x.contentWindow === e.source);
    if (!f) return;
    if (m.op === "hello") return void hello(f);
    const l = live.get(f);
    if (!l) return;
    const at = { app: l.page };
    // While the agent acts in the page (src/webDrive.ts), what the page does is the agent's, and what takes a click of
    // Carl's waits for one.
    const driven = f.hasAttribute("data-vc-driven"), who = driven ? "agent" : "carl", his = !driven && !!win.navigator.userActivation?.isActive;
    const answer = (p: Promise<unknown>) => void p.then((value) => send(f, { id: m.id, value }), (err) => send(f, { id: m.id, error: String(err?.message ?? err) }));
    switch (m.op) {
      case "act":
        // The switches of other apps are Carl's: a page that shows them can turn one only on a click or key of his in it
        // (a click in a frame counts for the window it is in), never by itself.
        if (typeof m.of !== "string" && l.home?.startsWith("box:") && /^(switch|allow|limit|stop)$/.test(String(m.action)) && !his) return answer(Promise.reject(new Error("that takes a click of Carl's")));
        return answer(call("act", typeof m.of === "string" ? { app: m.of, from: l.page, action: m.action, args: m.args, tz: m.tz, who } : { ...at, action: m.action, args: m.args, now: m.now, seed: m.seed, tz: m.tz, who }).then((r) => {
          if (r.state && typeof m.of !== "string") l.v = Math.max(l.v, r.state.v);
          return r;
        }));
      // It shows something of another app: told whenever that one changes (what it may read is the box's to say, each time).
      case "sees": {
        const name = String(m.of), on = l.sees.has(name);
        if (!on && l.sees.size < 8) (l.sees.set(name, -1), void poll());
        return;
      }
      case "undo": return answer(call("undo", { ...at, id: m.undo, who }));
      case "ui":
        if (typeof m.ui === "string" && m.ui.length <= 60_000) try { localStorage.setItem(uiKey(l), m.ui); } catch { /* full */ }
        return;
      case "bad": return void call("bad", { app: l.page, why: String(m.why ?? "").slice(0, 400) }).catch(() => {});
      case "good": return answer(call("good", { app: l.page }));
      case "isgood": return void (m.text === l.source && call("good", { app: l.page, text: m.text }).catch(() => {}));
      // A web address can carry a page's data out: only an app that says it is one for the web opens them, on a click or
      // a key of Carl's.
      case "web":
        if (!host.web || !surfs(l)) return answer(Promise.reject(new Error("Carl has not let this app use the web pages in his tiles yet")));
        // (these name no address, so they carry nothing out: the agent's own steps come this way, by the app's state)
        if (/^(back|forward|reload|read)$/.test(String(m.do))) return answer(host.web.act(String(m.tile), m.do));
        if (!his) return answer(Promise.reject(new Error("that takes a click of Carl's")));
        if (m.do === "close") return answer(Promise.resolve(host.web.close(String(m.tile))));
        return answer(/^https?:\/\/[^\s]+$/i.test(String(m.url)) ? host.web.open(String(m.url), f) : Promise.reject(new Error("that is not a web address")));
      case "open":
        if (/^[a-z][a-z0-9+.-]*:/i.test(String(m.path)) && !/^app:/i.test(String(m.path))) return answer(Promise.reject(new Error("an app opens the vault's own files here")));
        return answer(host.open(String(m.path ?? ""), m.opts ?? null, f));
      // Only on a key or click of Carl's in it: a page does not ask the agent by itself.
      case "agent": return answer(his ? call("ask", { app: l.page, who, text: String(m.text ?? "").slice(0, 8000), ui: String(m.ui ?? "").slice(0, 2000) }).then((r) => r.text) : Promise.reject(new Error("that takes a key or a click of Carl's")));
      case "bytes":
        return void call("may", { app: l.page, name: m.name }).then(async ({ path }) => {
          const b = await host.readFile(path);
          if (!b) throw new Error(`there is no ${m.name} beside this app`);
          const buf = b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer;
          send(f, { id: m.id, value: { buf } }, [buf]);
        }).catch((err) => send(f, { id: m.id, error: String(err?.message ?? err) }));
    }
  };
  win.addEventListener("message", onMessage);
  const gone = () => { polling++; void call("leave", { client }).catch(() => {}); };
  win.addEventListener("pagehide", gone);
  const t = setInterval(() => { const n = live.size; sweep(); if (live.size !== n) void poll(); }, 1000);
  return () => { win.removeEventListener("message", onMessage); offWeb?.(); win.removeEventListener("pagehide", gone); clearInterval(t); gone(); for (const l of live.values()) l.off(); };
}
