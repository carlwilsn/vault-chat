// The noun of the apps in the vault (server/apps/host.ts): the agent sees what each is and says, does what Carl can do
// in it by the same actions, opens one on his screen, and makes one. A page itself it writes and edits with its file
// tools: `.apps/<Name>/app.html`.
import type { AppHost } from "../apps/host";
import type { ActResult, Noun } from "./index";

const app = { type: "string", description: "its name" };
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
const say = async (f: () => unknown): Promise<ActResult> => {
  try { const r = await f(); return { ok: true, text: typeof r === "string" ? r : r == null ? "Done." : JSON.stringify(r) }; }
  catch (e) { return { ok: false, text: String((e as Error)?.message ?? e) }; }
};
export function appsNoun(host: AppHost): Noun {
  return {
    id: "apps",
    name: "Apps",
    state: { apps: { description: "the vault's apps: what each is, whether its background part is on, what it did last, its address when it is one. What one can do: action about", read: () => host.list().map((a) => ({ name: a.name, about: a.about, ...(a.url ? { url: a.url } : { file: a.file, runsWhileClosed: a.on, open: a.open > 0, last: a.last }), ...(a.error ? { error: a.error } : {}) })) } },
    actions: {
      about: { description: "what an app keeps and does: its actions with their args", readOnly: true, args: obj({ app }, ["app"]), run: (a) => say(() => host.describe(String(a.app))) },
      do: { description: "one of an app's actions, as Carl's click does it (see about).", args: obj({ app, action: { type: "string" }, args: { type: "object" } }, ["app", "action"]), run: (a) => say(async () => (await host.act(String(a.app), String(a.action), a.args ?? {}, { who: "agent" })).result) },
      undo: { description: "take back the last thing you did in an app (Carl's changes since stay)", args: obj({ app }, ["app"]), run: (a) => say(async () => `${(await host.undo(String(a.app), null, "agent")).undone.action} was taken back`) },
      open: { description: "show an app on Carl's screen beside what is open. Only when he asks to see it", args: obj({ app }, ["app"]), run: (a) => say(async () => { if (!(await host.show(String(a.app))).shown) throw new Error("No window is open to show it."); return "It is on his screen."; }) },
      guide: { description: "how to write an app; read it once before writing or changing a page", readOnly: true, run: () => say(async () => (await import("../apps/GUIDE.md?raw")).default) },
      make: { description: "a new app's folder; then write its app.html (see guide), then check. Only when Carl asks for an app", args: obj({ name: { type: "string" }, about: { type: "string" } }, ["name", "about"]), run: (a) => say(() => `${host.make(String(a.name), String(a.about)).app} is there; write it whole.`) },
      check: { description: "whether an app is sound: its declaration, its actions, and what a window that shows it said", readOnly: true, args: obj({ app }, ["app"]), run: (a) => say(async () => { const r = await host.check(String(a.app)); if (!r.ok) throw new Error(r.problems.join("\n")); return `Sound. Actions: ${r.actions.join(", ")}.${r.seen ? "" : " No window shows it, so its look is not checked."}`; }) },
      run: { description: "start or keep an app's program (again: after it ended; version: the id of one it offers), as its tile does", args: obj({ app, version: { type: "string" }, again: { type: "boolean" } }, ["app"]), run: (a) => say(() => { const r = host.run(String(a.app), { again: a.again === true, ...(typeof a.version === "string" ? { version: a.version } : {}) }); return JSON.stringify({ state: r.state, ...(r.why ? { why: r.why } : {}), ...(r.state === "ended" && r.log ? { log: r.log } : {}), ...(r.version ? { version: r.version.name } : {}), ...(r.versions ? { versions: r.versions.slice(0, 20).map((v) => ({ id: v.id, name: v.name })) } : {}) }); }) },
      background: { description: "switch what an app does while closed on or off. On only when Carl asks", args: obj({ app, on: { type: "boolean" } }, ["app", "on"]), run: (a) => say(() => (host.set(String(a.app), { on: a.on === true }), `${String(a.app)} ${a.on === true ? "runs" : "does nothing"} while closed.`)) },
      copy: { description: "copy an app in this vault (as: its new name; data: false for an empty one). Only when Carl asks", args: obj({ app, as: { type: "string" }, data: { type: "boolean" } }, ["app"]), run: (a) => say(() => `${host.copy(String(a.app), { data: a.data !== false, ...(typeof a.as === "string" ? { as: a.as } : {}) }).name} is there.`) },
    },
    watch: (fn) => host.onList(fn),
  };
}
