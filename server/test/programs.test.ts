import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Programs, type RunState } from "../apps/process";
let dir = "", ps: Programs;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vc-prog-")); mkdirSync(join(dir, "app")); mkdirSync(join(dir, "st")); ps = new Programs({ stateDir: join(dir, "st"), keepMs: 1200, changed: () => {} }); });
afterEach(() => { ps.close(); rmSync(dir, { recursive: true, force: true }); });
const until = async (f: () => RunState, s: string) => { let r = f(); for (let i = 0; i < 60 && r.state !== s; i++) { await new Promise((x) => setTimeout(x, 100)); r = f(); } return r; };
const prog = (command: string, reads: string[] = []) => ({ command, path: "/", reads, memoryMB: 256 });

test("asks first, runs, answers through its port, ends when nobody shows it", async () => {
  writeFileSync(join(dir, "app", "s.mjs"), `import{createServer}from"http";createServer((q,r)=>r.end("hi "+process.env.PORT)).listen(process.env.PORT,"127.0.0.1")`);
  const p = prog("exec node s.mjs"), open = (o = {}) => ps.open("a", join(dir, "app"), p, o);
  expect(open()).toMatchObject({ state: "ask", command: p.command });
  expect(open({ yes: true }).state).toBe("starting");
  const up = await until(open, "up");
  expect(await (await fetch(`http://127.0.0.1:${up.port}/`)).text()).toBe("hi 8000");
  expect(ps.running("a")).not.toBeNull();
  await new Promise((r) => setTimeout(r, 3600));
  expect(ps.running("a")).toBeNull();
  await expect(fetch(`http://127.0.0.1:${up.port}/`)).rejects.toThrow();
  expect(ps.open("a", join(dir, "app"), prog("exec node other.mjs")).state).toBe("ask");
}, 20_000);
test("no network, no files but its own, no environment", async () => {
  const outside = createServer((_q, r) => r.end("secret")).listen(0, "127.0.0.1");
  await new Promise((r) => outside.once("listening", r));
  const port = (outside.address() as { port: number }).port;
  writeFileSync(join(dir, "private.txt"), "private");
  writeFileSync(join(dir, "app", "s.mjs"), `import{createServer}from"http";import fs from"fs";
const t=async f=>{try{return String(await f())}catch(e){return "no"}};
const out={box:await t(async()=>(await fetch("http://127.0.0.1:${port}/")).text()),net:await t(async()=>(await fetch("http://1.1.1.1/",{signal:AbortSignal.timeout(1500)})).status),file:await t(()=>fs.readFileSync(${JSON.stringify(join(dir, "private.txt"))},"utf8")),home:await t(()=>fs.readdirSync("/home")),page:await t(()=>fs.writeFileSync(process.env.APP+"/x","1")??"wrote"),data:await t(()=>fs.writeFileSync(process.env.DATA+"/x","1")??"wrote"),env:Object.keys(process.env).filter(k=>/KEY|TOKEN|SECRET/.test(k)).join()};
createServer((q,r)=>r.end(JSON.stringify(out))).listen(process.env.PORT,"127.0.0.1")`);
  const p = prog("exec node s.mjs"), up = await until(() => ps.open("b", join(dir, "app"), p, { yes: true }), "up");
  expect(await (await fetch(`http://127.0.0.1:${up.port}/`)).json()).toEqual({ box: "no", net: "no", file: "no", home: "no", page: "no", data: "wrote", env: "" });
  expect(existsSync(join(dir, "app", "data", "x"))).toBe(true);
  outside.close();
}, 20_000);
test("a program that breaks says why; folders that hold keys are refused", async () => {
  const p = prog("echo the reason; exit 3");
  ps.open("c", join(dir, "app"), p, { yes: true });
  expect(await until(() => ps.open("c", join(dir, "app"), p), "ended")).toMatchObject({ state: "ended", why: "it ended by itself (3)", log: "the reason\n" });
  expect(ps.open("d", join(dir, "app"), prog("true", ["/home/someone/.ssh"]), { yes: true }).why).toMatch(/keys|not there/);
}, 20_000);
