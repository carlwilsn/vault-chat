// Apps (server/apps/host.ts, src/apps/model.ts), in the real sandbox: actions over a vault file, whoever asks.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppHost, type HostOptions } from "../apps/host";
import { appOf, everyMs, mayHold } from "../../src/apps/model";
import { findBwrap } from "../engine/sandbox-build";

const page = (m: object, code: string) => `<!doctype html><title>x</title><script type="application/json" id="app">${JSON.stringify(m)}</script><script id="actions">${code}</script>`;
const COUNT = `actions({fresh:()=>({n:0,log:[]}),check:s=>typeof s.n==="number"?null:"it has no count",do:{
 add:{about:"Count up",args:{by:"number?: how many",note:"text?"},run(s,a,c){s.n+=a.by??1;if(a.note)s.log.push(a.note);return "now "+s.n;}},
 slow:{about:"",args:{},run(s){const t=Date.now();while(Date.now()-t<300);s.n+=100;}},
 forever:{about:"",args:{},run(){for(;;);}},
 eat:{about:"",args:{},run(s){const a=[];for(;;)a.push(new Array(1e6).fill(7));}},
 reach:{about:"",args:{},async run(s){let out=[];const P=TextEncoder.constructor("return process")();
   const fs=P.getBuiltinModule("node:fs");for(const f of ["/home","/etc/passwd","/run"])try{fs.readdirSync(f);out.push("read "+f)}catch(e){out.push(e.code)}
   const net=P.getBuiltinModule("node:net");out.push(await new Promise(r=>{const s=net.connect(${"PORT"},"127.0.0.1");s.on("connect",()=>r("connected"));s.on("error",e=>r(e.code))}));
   out.push(Object.keys(P.env).filter(k=>k!=="PWD"&&k!=="TZ").join());return out.join(" ");}},
 clockIn:{about:"",args:{},run(s,a,c){s.log.push(c.who);}},
 },read:{count:{about:"The count",args:{},run:s=>s.n}}})`;
const describeBox = findBwrap() ? describe : describe.skip;

describe("an app's declaration", () => {
  it("is read from the page; an ordinary page is no app; a broken one says so", () => {
    expect(appOf("<p>hi</p>")).toBeNull();
    expect(appOf(page({ name: "A", opens: ["ics"], background: { clock: [{ every: "1m", do: "x" }, { every: "soon", do: "x" }] } }, ""))).toMatchObject({ name: "A", opens: [".ics"], background: { clock: [{ every: "1m", do: "x" }] } });
    expect(() => appOf('<script type="application/json" id="app">{oops</script>')).toThrow(/not valid JSON/);
    expect([everyMs("1s"), everyMs("2m"), everyMs("x")]).toEqual([10_000, 120_000, 0]);
  });
  it("keeps state only in a data file", () => {
    expect(["a.ics", "x/b.json"].every(mayHold)).toBe(true);
    expect(["a.md", "a.html", "../a.json", ".git/x.json", "a.sh", "/etc/x.json"].some(mayHold)).toBe(false);
  });
});

describeBox("the apps' host", () => {
  let root: string, vault: string, host: AppHost, at = Date.parse("2026-12-23T12:00:00Z");
  const start = (o: Partial<HostOptions> = {}) => (host = new AppHost({ vault, stateDir: join(root, "state"), now: () => at, ...o }));
  const json = (f: string) => JSON.parse(readFileSync(join(vault, f), "utf8"));
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vc-apps-")); vault = join(root, "vault"); mkdirSync(join(vault, ".apps/Counter"), { recursive: true });
    writeFileSync(join(vault, ".apps/Counter/app.html"), page({ name: "Counter", state: "count.json", opens: [".count.json"], background: { clock: [{ every: "1m", do: "clockIn" }] } }, COUNT));
    start();
  });
  afterEach(() => (host.close(), rmSync(root, { recursive: true, force: true })));
  const me = { who: "carl" }, agent = { who: "agent" };

  it("finds an app by name, says what it does, and does it to the file", async () => {
    expect((await host.describe("counter")).actions.map((a) => a.name)).toContain("add");
    expect((await host.act("Counter", null, "add", { by: 3 }, me)).result).toBe("now 3");
    expect(json(".apps/Counter/count.json")).toEqual({ n: 3, log: [] });
    expect((await host.act(".apps/Counter/app.html", null, "count", {}, agent)).result).toBe(3);
    expect(host.acts("Counter").map((a) => [a.who, a.action])).toEqual([["carl", "add"]]);
  });
  it("says what is wrong, in words, and changes nothing", async () => {
    await expect(host.act("Nope", null, "add", {}, me)).rejects.toThrow(/no app “Nope”.*Counter/);
    await expect(host.act("Counter", null, "ad", {}, me)).rejects.toThrow(/no action “ad”.*add/);
    await expect(host.act("Counter", null, "add", { much: 1 }, me)).rejects.toThrow(/no “much”.*by, note/);
    await expect(host.act("Counter", null, "add", { by: "lots" }, me)).rejects.toThrow(/must be a number/);
    writeFileSync(join(vault, ".apps/Counter/count.json"), '{"n":1,\n oops}');
    await expect(host.act("Counter", null, "add", {}, me)).rejects.toThrow(/not valid JSON \(line 2\)/);
    writeFileSync(join(vault, ".apps/Counter/count.json"), "{}");
    await expect(host.act("Counter", null, "add", {}, me)).rejects.toThrow(/it has no count/);
    expect(readFileSync(join(vault, ".apps/Counter/count.json"), "utf8")).toBe("{}");
  });
  it("loses nothing when many act at once and the agent writes the file meanwhile", async () => {
    await host.act("Counter", null, "add", {}, me);
    const all = [host.act("Counter", null, "slow", {}, me), ...Array.from({ length: 20 }, () => host.act("Counter", null, "add", {}, agent))];
    await new Promise((r) => setTimeout(r, 150)); // the slow one is running on what it read
    writeFileSync(join(vault, ".apps/Counter/count.json"), JSON.stringify({ n: 1000, log: ["the agent's own edit"] }));
    await Promise.all(all);
    expect(json(".apps/Counter/count.json")).toEqual({ n: 1120, log: ["the agent's own edit"] });
  });
  it("takes back one action and keeps the ones after it", async () => {
    await host.act("Counter", null, "add", { by: 1, note: "a" }, me);
    await host.act("Counter", null, "add", { by: 0, note: "b" }, me);
    const n = json(".apps/Counter/count.json");
    writeFileSync(join(vault, ".apps/Counter/count.json"), JSON.stringify({ ...n, more: "agent" }, null, 1) + "\n");
    await host.undo("Counter", null, null, "carl");
    expect(json(".apps/Counter/count.json")).toEqual({ n: 1, log: ["a"], more: "agent" });
  });
  it("ends an action that never ends or eats memory; the next one works", async () => {
    await expect(host.act("Counter", null, "eat", {}, me)).rejects.toThrow(/memory limit \(128 MB\)/);
    await expect(host.act("Counter", null, "forever", {}, me)).rejects.toThrow(/longer than 5 s/);
    expect((await host.act("Counter", null, "add", {}, me)).result).toBe("now 1");
  }, 20_000);
  it("reaches no file, no network, no environment, even out of its script context", async () => {
    const { createServer } = await import("node:net");
    const srv = createServer().listen(0, "127.0.0.1");
    await new Promise((r) => srv.on("listening", r));
    const port = (srv.address() as { port: number }).port;
    writeFileSync(join(vault, ".apps/Counter/app.html"), page({ name: "Counter", state: "count.json" }, COUNT.replace("PORT", String(port))));
    const r = String((await host.act("Counter", null, "reach", {}, me)).result);
    srv.close();
    expect(r.trim()).toMatch(/^ENOENT (ENOENT|ENOTDIR) ENOENT E\w+$/);
  });
  it("runs the background only when switched on, on its clock, inside its hourly cap", async () => {
    await host.tick();
    expect(existsSync(join(vault, ".apps/Counter/count.json"))).toBe(false);
    host.set("Counter", { on: true, perHour: 2 });
    await host.tick(); await host.tick();
    expect(json(".apps/Counter/count.json").log).toEqual(["clock"]);
    at += 60_000; await host.tick(); at += 60_000; await host.tick();
    expect(json(".apps/Counter/count.json").log).toEqual(["clock", "clock"]);
    expect(host.list()[0]).toMatchObject({ on: true, ranHour: 2, last: { ok: false, said: "it has done its 2 actions for this hour" } });
    host.set("Counter", { on: false }); at += 3_600_000; await host.tick();
    expect(json(".apps/Counter/count.json").log).toHaveLength(2);
    host.close(); start();
    expect(host.list()[0]!.on).toBe(false);
  });
  it("lets an app use another only when it says so and Carl allowed it; one that follows hears the change", async () => {
    mkdirSync(join(vault, ".apps/Watcher")); writeFileSync(join(vault, ".apps/Watcher/app.html"), page({ name: "Watcher", state: "w.json", uses: ["Counter"], background: { follow: [{ app: "Counter", do: "saw" }] } },
      `actions({do:{saw:{about:"",args:{},async run(s,a,c){s.seen=await c.use("Counter").read("count");}},bump:{about:"",args:{},run(s,a,c){s.b=1;c.use("Counter").do("add",{by:5});}}}})`));
    await expect(host.act("Watcher", null, "saw", {}, me)).rejects.toThrow(/has not let Watcher use Counter/);
    host.set("Watcher", { on: true, uses: { Counter: true } });
    await host.act("Watcher", null, "bump", {}, me);
    await new Promise((r) => setTimeout(r, 900));
    expect([json(".apps/Counter/count.json").n, json(".apps/Watcher/w.json").seen]).toEqual([5, 5]);
    expect(host.acts("Counter")[0]).toMatchObject({ who: "app:Watcher", action: "add" });
  });
  it("says whose yes is still open, and tells a window that only reads an app when it changes", async () => {
    mkdirSync(join(vault, ".apps/Watcher")); writeFileSync(join(vault, ".apps/Watcher/app.html"), page({ name: "Watcher", state: "w.json", uses: ["Counter"] }, "actions({})"));
    const uses = () => host.list().find((a) => a.name === "Watcher")!.uses;
    expect(uses()).toEqual([{ name: "Counter", allowed: false, asks: true }]);
    host.set("Watcher", { uses: { Counter: false } });
    expect(uses()).toEqual([{ name: "Counter", allowed: false }]);
    host.set("Watcher", { uses: { Counter: true } });
    const was = readFileSync(join(vault, ".apps/Watcher/app.html"), "utf8");
    rmSync(join(vault, ".apps/Watcher"), { recursive: true }); host.make("Watcher", "another"); writeFileSync(join(vault, ".apps/Watcher/app.html"), was + " ");
    expect(uses()).toEqual([{ name: "Counter", allowed: false, asks: true }]);
    const [first] = await host.wait("w", [{ app: "Counter", after: -1, peek: true }, { app: "Nothing", after: -1, peek: true }], 0), w = host.wait("w", [{ app: "Counter", after: first!.state!.v, peek: true }], 5000);
    expect(host.list().find((a) => a.name === "Counter")!.open).toBe(0);
    setTimeout(() => void host.act("Counter", null, "add", {}, me), 50);
    expect((await w)[0]!.app).toBe("Counter");
  });
  it("asks for a new app with no app named", async () => {
    const asked: unknown[] = [];
    (host as unknown as { o: HostOptions }).o.ask = async (q) => (asked.push(q), "ok");
    expect(await host.ask("", null, "a list", "")).toBe("ok");
    expect(asked).toEqual([{ app: "", file: null, text: "a list", ui: "", state: "" }]);
    await expect(host.ask("", null, " ", "")).rejects.toThrow(/nothing asked/);
  });
  it("tells a waiting window of a change at once, and of nothing else", async () => {
    const sub = { app: "Counter", file: null, after: -1 };
    const [first] = await host.wait("w", [sub], 0);
    expect(first!.state).toMatchObject({ missing: true });
    const t = Date.now(), w = host.wait("w", [{ ...sub, after: first!.state!.v }], 5000);
    setTimeout(() => void host.act("Counter", null, "add", {}, agent), 50);
    expect(JSON.parse((await w)[0]!.state!.text!).n).toBe(1);
    expect(Date.now() - t).toBeLessThan(3000);
  });
  it("is its folder: a copy, with or without its data, here or in another vault, is an app of its own", async () => {
    await host.act("Counter", null, "add", { by: 7 }, me);
    host.set("Counter", { on: true });
    expect(host.copy("Counter", { data: true }).name).toBe("Counter 2");
    await host.act("Counter 2", null, "add", {}, me);
    expect([json(".apps/Counter/count.json").n, json(".apps/Counter 2/count.json").n]).toEqual([7, 8]);
    expect(host.list().find((a) => a.name === "Counter 2")!.on).toBe(false);
    const other = join(root, "other"); mkdirSync(other);
    expect(host.copy("Counter", { data: false, vault: other, as: "Tally" })).toEqual({ app: ".apps/Tally/app.html", name: "Tally" });
    expect(existsSync(join(other, ".apps/Tally/count.json"))).toBe(false);
    const there = new AppHost({ vault: other, stateDir: join(root, "state2") });
    try { expect((await there.act("tally", null, "add", {}, me)).result).toBe("now 1"); } finally { there.close(); }
    expect(() => host.copy("Counter", { data: true, as: "../x" })).toThrow(/cannot be an app's name/);
    expect(() => host.copy("Counter", { data: true, as: "Counter 2" })).toThrow(/already an app/);
  });
  it("opens a file of Carl's where it is", async () => {
    writeFileSync(join(vault, "Mine.count.json"), '{"n":4}');
    writeFileSync(join(vault, ".apps/Counter/app.html"), page({ name: "x", state: "count.json", opens: [".json"] }, COUNT));
    expect((await host.act("Counter", "Mine.count.json", "count", {}, me)).result).toBe(4);
    await expect(host.act("Counter", ".git/x.json", "count", {}, me)).rejects.toThrow(/no app may write/);
    await expect(host.act("Counter", ".apps/Z/z.json", "count", {}, me)).rejects.toThrow(/no app may write/);
  });
  it("means the caller's 2 pm, not the box's", async () => {
    mkdirSync(join(vault, ".apps/Z")); writeFileSync(join(vault, ".apps/Z/app.html"), page({ name: "Z", state: "z.json" }, `actions({do:{at:{about:"",args:{t:"time"},run(s,a){s.t=new Date(a.t).toISOString();s.h=new Date(a.t).getHours()}}}})`));
    await host.act("Z", null, "at", { t: "2026-12-23T14:00" }, { who: "carl", tz: "America/New_York" });
    expect(json(".apps/Z/z.json")).toEqual({ t: "2026-12-23T19:00:00.000Z", h: 14 });
    await host.act("Z", null, "at", { t: "2026-12-23T14:00" }, { who: "carl", tz: "America/Chicago" });
    expect(json(".apps/Z/z.json")).toEqual({ t: "2026-12-23T20:00:00.000Z", h: 14 });
  });
});
