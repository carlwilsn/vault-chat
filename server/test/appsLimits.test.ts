// What an app may not do, and what happens to a broken one, one that came by a sync, a vault with none (server/apps).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Apps } from "../apps";
import { AppHost } from "../apps/host";
import { appsRoute } from "../apps/routes";
import { agentsSource } from "../apps/workers";
import { appsBwrap } from "../engine/sandbox-build";
import { madeUp } from "./workersFixture";

const page = (m: object, code = "", rest = "") => `<!doctype html><script type="application/json" id="app">${JSON.stringify(m)}</script><script id="actions">${code}</script>${rest}`;
const N = `actions({fresh:()=>({n:0}),do:{add:{about:"Count up",args:{},run(s,a,c){s.n++;s.who=c.who;}}},read:{glance:{about:"",args:{},run:s=>"at "+s.n}}})`;
const COUNTER = page({ name: "Counter", about: "counts", state: "n.json", background: { clock: [{ every: "10s", do: "add" }] } }, N);
let root = "", vault = "", host: AppHost;
const put = (name: string, text: string, v = vault) => { mkdirSync(join(v, ".apps", name), { recursive: true }); writeFileSync(join(v, ".apps", name, "app.html"), text); };
const n = (v = vault) => { try { return JSON.parse(readFileSync(join(v, ".apps/Counter/n.json"), "utf8")).n as number; } catch { return 0; } };
const until = async (f: () => unknown) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 100)); expect(f()).toBeTruthy(); };
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "vc-appl-")); vault = join(root, "One"); mkdirSync(vault); host = new AppHost({ vault, stateDir: join(root, "state") }); });
afterEach(() => { host.close(); rmSync(root, { recursive: true, force: true }); });
const box = appsBwrap() ? describe : describe.skip;

box("limits", () => {
  it("a vault with no apps has an empty list, and says so to whoever names one", async () => {
    expect(host.list()).toEqual([]);
    expect(() => host.find("Doom")).toThrow(/There is: none/);
    const [c] = await host.wait("w", [{ app: "box:apps", after: -1 }], 0);
    expect(JSON.parse(c!.state!.text!)).toEqual({ apps: [] });
    expect(existsSync(join(vault, ".apps"))).toBe(false);
  });
  it("a broken app says why and stops nothing else; its last good page is kept", async () => {
    put("Counter", COUNTER);
    host.good(".apps/Counter/app.html", COUNTER);
    put("Bad words", "<script type=\"application/json\" id=\"app\">{oops</script>");
    put("Bad code", page({ name: "Bad code", about: "x", state: "s.json" }, "actions({do:{go:"));
    put("Bad start", page({ name: "Bad start", about: "x", state: "s.json" }, "throw new Error('no wheels')"));
    put("Bad place", page({ name: "Bad place", about: "x", state: "../Counter/app.html" }, N));
    const rows = Object.fromEntries(host.list().map((a) => [a.name, a]));
    expect(rows["Bad words"]!.error).toMatch(/not valid JSON/);
    expect(rows["Bad place"]!.error).toMatch(/no app may write/);
    for (const [app, why] of [["Bad code", /.+/], ["Bad start", /no wheels/], ["Bad place", /no app may write/], ["Bad words", /not valid JSON|no app/]] as const) {
      const r = await host.check(app);
      expect([r.ok, r.problems.join()]).toEqual([false, expect.stringMatching(why)]);
      await expect(host.act(app, "add", {})).rejects.toThrow();
    }
    expect((await host.act("Counter", "glance", {})).result).toBe("at 0");
    put("Counter", COUNTER.replace("s.n++", "s.n++}}"));
    await expect(host.act("Counter", "add", {})).rejects.toThrow();
    expect(host.good(".apps/Counter/app.html").text).toBe(COUNTER);
    expect(() => host.good("../../etc/passwd")).toThrow(/there is no/);
  });
  it("big files beside a page: only the ones it declares, only in its own folder", () => {
    put("Game", page({ name: "Game", about: "x", files: ["game.wasm", "../Counter/app.html", ".env", "a/../../x", "link.bin"] }));
    writeFileSync(join(vault, ".apps/Game/game.wasm"), Buffer.alloc(30 << 20));
    writeFileSync(join(root, "outside.bin"), "outside"); symlinkSync(join(root, "outside.bin"), join(vault, ".apps/Game/link.bin"));
    expect(host.may("Game", "game.wasm")).toBe(".apps/Game/game.wasm");
    for (const f of ["other.wasm", "../Counter/app.html", ".env", "a/../../x", "link.bin"]) expect(() => host.may("Game", f), f).toThrow(/does not say|no app may|outside/);
  });
  it("a link in an app's folder leads the server nowhere", async () => {
    writeFileSync(join(root, "secret.json"), '{"n":41}');
    put("Counter", COUNTER); symlinkSync(join(root, "secret.json"), join(vault, ".apps/Counter/n.json"));
    await expect(host.act("Counter", "add", {})).rejects.toThrow(/outside/);
    expect(readFileSync(join(root, "secret.json"), "utf8")).toBe('{"n":41}');
    mkdirSync(join(root, "Else")); writeFileSync(join(root, "Else/app.html"), COUNTER); symlinkSync(join(root, "Else"), join(vault, ".apps/Else"));
    expect(host.list().map((a) => a.name)).toEqual(["Counter"]);
    const c = host.copy("Counter", { data: true });
    expect(existsSync(join(vault, ".apps", c.name, "n.json"))).toBe(false);
  });
  it("an app that comes by a sync does nothing by itself; one that takes a gone app's name does not get its switch", async () => {
    put("Counter", COUNTER);
    await host.tick();
    expect([n(), host.list()[0]!.on]).toEqual([0, false]);
    host.set("Counter", { on: true });
    await host.tick();
    expect(n()).toBe(1);
    rmSync(join(vault, ".apps/Counter"), { recursive: true });
    host.gone(); host.gone();
    put("Counter", COUNTER);
    await host.tick();
    expect([n(), host.list()[0]!.on]).toEqual([0, false]);
    host.set("Counter", { on: true });
    rmSync(join(vault, ".apps/Counter/app.html")); host.gone(); put("Counter", COUNTER); host.gone(); // (replaced: away for a moment)
    expect(host.list()[0]!.on).toBe(true);
  });
  it("nothing is asked and nobody is refused for who they are; what a page does not declare is refused, and the caps hold", async () => {
    put("Counter", COUNTER.replace('"about"', '"web":true,"about"'));
    put("Tool", page({ name: "Tool", about: "x", process: { command: "sleep 9", path: "/", memoryMB: 200 } }));
    put("Agents", page({ name: "Agents", about: "x", state: "box:apps" }, "actions({read:{names:{about:'',args:{},run:s=>s.apps.map(a=>a.name).join()}}})"));
    put("Nosy", page({ name: "Nosy", about: "x", state: "s.json" }, "actions({read:{look:{about:'',args:{},run:(s,a,c)=>c.use('Counter').read('glance')}}})"));
    const ask = (route: string, body: object, method = "POST") => appsRoute(host, method, `/api/v2/apps/${route}`, async () => body);
    expect(await ask("run", { app: "Tool" })).toMatchObject({ status: 200, body: { state: "starting" } });
    expect(await ask("act", { app: "Agents", action: "names" })).toMatchObject({ status: 200, body: { result: "Agents,Counter,Nosy,Tool" } });
    expect(await ask("act", { app: "Nosy", action: "look" })).toMatchObject({ status: 422, body: { error: expect.stringMatching(/does not say it uses Counter/) } });
    expect(await ask("set", { app: "Counter", memoryMB: 9999, perHour: 1e9 })).toMatchObject({ status: 200 });
    expect(host.list().find((a) => a.name === "Counter")).toMatchObject({ memoryCap: 512, perHour: 2000, uses: ["box:web"] });
    expect(JSON.stringify(host.list())).not.toMatch(/asks|allowed/);
    await ask("act", { app: "Counter", action: "add" });
    expect(host.acts("Counter").at(-1)!.who).toBe("agent");
    expect(await ask("copy", { app: "Counter", vault: "constructor" })).toMatchObject({ status: 422 });
    expect(await ask("home", { app: "Counter" }, "GET")).toMatchObject({ status: 405 });
    expect(await ask("nothing", {})).toBeNull();
  });
  it("an address app is its address: only http or https, with no name in it; what it had as a program goes", async () => {
    put("Site", page({ name: "Site", about: "x", url: "https://example.com/a", bar: true }));
    expect(host.list()[0]).toMatchObject({ name: "Site", url: "https://example.com/a", bar: true, file: null });
    expect(await host.check("Site")).toMatchObject({ ok: true });
    expect(() => host.run("Site", {})).toThrow(/not a program/);
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "//x", "https://me:pw@example.com/", "", 7]) {
      put("Site", page({ name: "Site", about: "x", url }));
      expect([url, host.list()[0]!.url, host.list()[0]!.error]).toEqual([url, undefined, expect.stringMatching(/not a web address/)]);
    }
    put("Site", page({ name: "Site", about: "x", url: "https://example.com/", process: { command: "true" } }));
    expect((await host.check("Site")).problems.join()).toMatch(/never shown/);
    put("Tool", page({ name: "Tool", about: "x", process: { command: "sleep 9", path: "/", memoryMB: 200 } }));
    host.run("Tool", {});
    expect(host.programs.known()).toEqual([".apps/Tool/app.html"]);
    put("Tool", page({ name: "Tool", about: "x", url: "https://example.com/" }));
    host.gone();
    expect([host.programs.known(), host.programs.running(".apps/Tool/app.html")]).toEqual([[], null]);
  });
});

box("every vault's apps", () => {
  it("an app switched on works with no window open, also after the server starts again; the other vaults cost nothing", async () => {
    const two = join(root, "Two"); mkdirSync(two); put("Counter", COUNTER); put("Counter", COUNTER, two);
    const wrote: string[] = [], make = () => new Apps({ stateDir: join(root, "srv"), vaults: () => [{ name: "One", path: vault }, { name: "Two", path: two }, { name: "Gone", path: join(root, "Gone") }], wrote: (v, p) => void wrote.push(`${v.name}:${p[0]}`) });
    let apps = make();
    apps.start();
    expect(existsSync(join(root, "srv/apps"))).toBe(false);
    apps.at(vault)!.set("Counter", { on: true });
    await until(() => n() === 1);
    apps.close();
    expect(apps.at(vault)).toBeNull();
    apps = make();
    try {
      apps.start();
      await until(() => n() === 2);
      expect([n(two), existsSync(join(root, "srv/apps/Two")), apps.at(join(root, "nowhere"))]).toEqual([0, false, null]);
      expect(new Set(wrote)).toEqual(new Set(["One:.apps/Counter/n.json"]));
    } finally { apps.close(); }
  }, 30_000);
});

it("the agents at work are read in a process of their own, which ends with its reader", async () => {
  const f = madeUp(root, Date.now()), { write: _w, put: _p, told: _t, use: _u, back: _b, says: _s, start: _st, asked: _a, ship: _sh, ...o } = f;
  const src = agentsSource([process.execPath, "--import", "tsx", "--input-type=module", "-e", `const m = await import(${JSON.stringify(join(import.meta.dirname, "../apps/workers.ts"))}); m.agentsCli(process.argv[1]);`], () => o);
  expect((src.read() as { workers: unknown[] }).workers).toEqual([]);
  const off = src.watch(() => {});
  await src.fresh!();
  expect((src.read() as { workers: { id: string }[] }).workers.map((w) => w.id).sort()).toEqual(["a01", "a02", "a03", "a04", "a05", "a06", "a07"]);
  off();
}, 20_000);
