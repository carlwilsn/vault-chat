import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { stageForCommit } from "../git";
import { appsBwrap, findBwrap } from "../engine/sandbox-build";
import { keyFiles, Programs, refuse, type RunState } from "../apps/process";
let dir = "", ps: Programs;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vc-prog-")); mkdirSync(join(dir, "app")); mkdirSync(join(dir, "st")); ps = new Programs({ stateDir: join(dir, "st"), keepMs: 1200, changed: () => {} }); });
afterEach(() => { ps.close(); rmSync(dir, { recursive: true, force: true }); });
// (20 s: under a full ship a start took over the 6 s this once had, and the test went on without its program.)
const until = async (f: () => RunState, s: string) => { let r = f(); for (const end = Date.now() + 20_000; r.state !== s && Date.now() < end; ) { await new Promise((x) => setTimeout(x, 100)); r = f(); } expect(r.state, r.why ?? r.log).toBe(s); return r; };
const prog = (command: string, reads: string[] = []) => ({ command, path: "/", reads, memoryMB: 256 });

test("runs at once with nothing asked, answers through its port, ends when nobody shows it", async () => {
  writeFileSync(join(dir, "app", "s.mjs"), `import{createServer}from"http";createServer((q,r)=>r.end("hi "+process.env.PORT)).listen(process.env.PORT,"127.0.0.1")`);
  const p = prog("exec node s.mjs"), open = (o = {}) => ps.open("a", join(dir, "app"), p, o);
  expect(open().state).toBe("starting");
  const up = await until(open, "up");
  expect(await (await fetch(`http://127.0.0.1:${up.port}/`)).text()).toBe("hi 8000");
  expect(ps.running("a")).not.toBeNull();
  await new Promise((r) => setTimeout(r, 3600));
  expect(ps.running("a")).toBeNull();
  await expect(fetch(`http://127.0.0.1:${up.port}/`)).rejects.toThrow();
  // Its page changed: what ended before is not said of the new command.
  ps.open("a", join(dir, "app"), prog("exit 4")); await until(() => ps.open("a", join(dir, "app"), prog("exit 4")), "ended");
  expect((await until(open, "up")).state).toBe("up");
}, 90_000);
test("no network, no files but its own, no environment", async () => {
  const outside = createServer((_q, r) => r.end("secret")).listen(0, "127.0.0.1");
  await new Promise((r) => outside.once("listening", r));
  const port = (outside.address() as { port: number }).port;
  writeFileSync(join(dir, "private.txt"), "private");
  writeFileSync(join(dir, "app", "s.mjs"), `import{createServer}from"http";import fs from"fs";
const t=async f=>{try{return String(await f())}catch(e){return "no"}};
const out={box:await t(async()=>(await fetch("http://127.0.0.1:${port}/")).text()),net:await t(async()=>(await fetch("http://1.1.1.1/",{signal:AbortSignal.timeout(1500)})).status),file:await t(()=>fs.readFileSync(${JSON.stringify(join(dir, "private.txt"))},"utf8")),home:await t(()=>fs.readdirSync("/home")),page:await t(()=>fs.writeFileSync(process.env.APP+"/x","1")??"wrote"),data:await t(()=>fs.writeFileSync(process.env.DATA+"/x","1")??"wrote"),env:Object.keys(process.env).filter(k=>/KEY|TOKEN|SECRET/.test(k)).join()};
createServer((q,r)=>r.end(JSON.stringify(out))).listen(process.env.PORT,"127.0.0.1")`);
  const p = prog("exec node s.mjs"), up = await until(() => ps.open("b", join(dir, "app"), p), "up");
  expect(await (await fetch(`http://127.0.0.1:${up.port}/`)).json()).toEqual({ box: "no", net: "no", file: "no", home: "no", page: "no", data: "wrote", env: "" });
  expect(existsSync(join(dir, "app", "data", "x"))).toBe(true);
  outside.close();
}, 90_000);
test("a program that breaks says why; folders that hold keys are refused", async () => {
  const p = prog("echo the reason; exit 3");
  ps.open("c", join(dir, "app"), p);
  expect(await until(() => ps.open("c", join(dir, "app"), p), "ended")).toMatchObject({ state: "ended", why: "it ended by itself (3)", log: "the reason\n" });
  expect(ps.open("d", join(dir, "app"), prog("true", ["/home/someone/.ssh"])).why).toMatch(/keys|not there/);
}, 90_000);
test("an open page of it keeps it running", async () => {
  writeFileSync(join(dir, "app", "s.mjs"), `import{createServer}from"http";const s=createServer((q,r)=>r.end("hi")).listen(process.env.PORT,"127.0.0.1");s.on("upgrade",(q,c)=>{c.on("error",()=>{});c.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n")})`);
  const p = prog("exec node s.mjs"), up = await until(() => ps.open("p", join(dir, "app"), p), "up");
  const c = connect(up.port!, "127.0.0.1", () => c.write("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"));
  c.on("error", () => {});
  await new Promise((r) => setTimeout(r, 5000));
  expect(ps.running("p")).not.toBeNull();
  c.destroy();
  await new Promise((r) => setTimeout(r, 4500));
  expect(ps.running("p")).toBeNull();
}, 90_000);
test("gets its address on his devices once it is up, and gives it back; one nobody can reach says so", async () => {
  ps.close();
  const said: string[] = [];
  ps = new Programs({ stateDir: join(dir, "st"), keepMs: 60_000, changed: () => {}, expose: async (port, id) => (said.push(`open ${id}`), id === "bad" ? { error: "no tailnet" } : { origin: `https://box.example:${port}` }), unexpose: () => void said.push("closed") });
  writeFileSync(join(dir, "app", "s.mjs"), `import{createServer}from"http";createServer((q,r)=>r.end("hi")).listen(process.env.PORT,"127.0.0.1")`);
  const p = { ...prog("exec node s.mjs"), path: "/x" }, up = await until(() => ps.open("u", join(dir, "app"), p), "up");
  expect(up.at).toBe(`https://box.example:${up.port}/x`);
  ps.stop("u");
  expect(said).toEqual(["open u", "closed"]);
  expect((await until(() => ps.open("bad", join(dir, "app"), p, said.length < 3 ? { again: true } : {}), "ended")).why).toMatch(/cannot reach it: no tailnet/);
}, 90_000);
test("over its memory, or with too many processes, it is stopped or refused; the box is not", async () => {
  // Each child stays under the kernel's cap for one process; together they are over.
  writeFileSync(join(dir, "app", "s.mjs"), `import{spawn}from"child_process";import{createServer}from"http";createServer((q,r)=>r.end("hi")).listen(process.env.PORT,"127.0.0.1");for(let i=0;i<4;i++)spawn(process.execPath,["-e","const a=[];for(let i=0;i<10;i++)a.push(Buffer.alloc(1e7,1));setInterval(()=>a.length,1e3)"],{stdio:"inherit"})`);
  const p = prog("exec node s.mjs");
  ps.open("m", join(dir, "app"), p);
  expect((await until(() => ps.open("m", join(dir, "app"), p), "ended")).why).toMatch(/over its memory limit \(256 MB\)/);
  writeFileSync(join(dir, "app", "f.mjs"), `import{spawn}from"child_process";import{createServer}from"http";import{writeFileSync,statfsSync}from"fs";let bad=0,n=0;for(let i=0;i<700;i++){try{const c=spawn("/bin/sh",["-c","read x"],{stdio:["pipe","ignore","ignore"]});c.on("error",()=>bad++);if(c.pid)n++}catch{bad++}}
let disk="";try{writeFileSync("/tmp/big",Buffer.alloc(3e8))}catch(e){disk=e.code}
setTimeout(()=>createServer((q,r)=>r.end(JSON.stringify({n,bad,disk}))).listen(process.env.PORT,"127.0.0.1"),200)`);
  const f = { ...prog("exec node f.mjs"), memoryMB: 1500 }, up = await until(() => ps.open("f", join(dir, "app"), f), "up");
  const got = await (await fetch(`http://127.0.0.1:${up.port}/`)).json() as { n: number; bad: number; disk: string };
  expect(got.n).toBeLessThan(512);
  expect(got.bad).toBeGreaterThan(100);
  expect(got.disk).toBe("ENOSPC");
}, 90_000);
test("keys in a folder it may read are blanked; a folder that holds everything is refused", async () => {
  const lib = join(dir, "lib"); mkdirSync(join(lib, "a"), { recursive: true });
  for (const f of [".env", "a/.env.local", "a/id_ed25519", "a/x.pem"]) writeFileSync(join(lib, f), "made-up");
  writeFileSync(join(lib, "a/plain.txt"), "plain");
  expect(keyFiles(lib).length).toBe(4);
  writeFileSync(join(dir, "app", "s.mjs"), `import{createServer}from"http";import{readFileSync}from"fs";const t=f=>{try{return readFileSync("${lib}/"+f,"utf8")}catch(e){return e.code}};createServer((q,r)=>r.end(JSON.stringify([".env","a/.env.local","a/id_ed25519","a/x.pem","a/plain.txt"].map(t)))).listen(process.env.PORT,"127.0.0.1")`);
  const p = prog("exec node s.mjs", [lib]), up = await until(() => ps.open("k", join(dir, "app"), p), "up");
  const got = await (await fetch(`http://127.0.0.1:${up.port}/`)).json() as string[];
  expect(got.join()).not.toContain("made-up");
  expect(got[4]).toBe("plain");
  const vault = join(dir, "vaults", "One"); mkdirSync(vault, { recursive: true });
  for (const f of ["/", "/home", process.env.HOME!, "/etc/ssh", "relative", join(dir, "vaults"), dir]) expect(refuse(f, [vault])).toMatch(/too much|full path|not there/);
  expect(refuse(lib, [vault])).toBeNull();
}, 90_000);
test("versions: the repository's settings run nothing, and only its own worktrees count", async () => {
  const repo = join(dir, "repo"), side = join(dir, "side"), git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { stdio: "pipe" });
  mkdirSync(repo); execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "s.mjs"), `import{createServer}from"http";createServer((q,r)=>r.end(process.env.TREE)).listen(process.env.PORT,"127.0.0.1")`);
  git("add", "."); git("commit", "-qm", "one"); git("worktree", "add", "-q", "-b", "agent/two", side);
  // A settings file that would run a command, and an entry that points at a folder which is not its worktree.
  git("config", "core.fsmonitor", `touch ${join(dir, "ran")}`); git("config", "log.showSignature", "true"); git("config", "gpg.program", `touch ${join(dir, "ran")}`);
  const secret = join(dir, "secret"); mkdirSync(secret); writeFileSync(join(secret, ".git"), "gitdir: /nowhere\n");
  mkdirSync(join(repo, ".git/worktrees/fake")); writeFileSync(join(repo, ".git/worktrees/fake/gitdir"), join(secret, ".git") + "\n"); writeFileSync(join(repo, ".git/worktrees/fake/HEAD"), "ref: refs/heads/main\n"); writeFileSync(join(repo, ".git/worktrees/fake/commondir"), "../..\n");
  const p = { ...prog("exec node $TREE/s.mjs"), versions: repo }, open = (o = {}) => ps.open("v", join(dir, "app"), p, o);
  const up = await until(open, "up");
  expect(up.versions!.map((v) => v.name).sort()).toEqual(["main", "two"]);
  expect(await (await fetch(`http://127.0.0.1:${up.port}/`)).text()).toBe(repo);
  expect(existsSync(join(dir, "ran"))).toBe(false);
  // The branch its page names is the one it starts with; that one gone, main.
  const from = async (id: string, version: string) => { ps.stop("v"); const q = { ...p, version }; ps.open(id, join(dir, "app"), q); const r = await until(() => ps.open(id, join(dir, "app"), q), "up"); ps.stop(id); return r.version!.name; };
  expect([await from("w", "agent/two"), await from("x", "agent/gone")]).toEqual(["two", "main"]);
  const two = await until(() => open({ version: side }), "up");
  expect(await (await fetch(`http://127.0.0.1:${two.port}/`)).text()).toBe(side);
  expect(() => open({ version: secret })).toThrow(/no such version/);
}, 90_000);
test("its cache is kept between runs, is never in what git would commit, and goes with the app", async () => {
  const vault = join(dir, "vault"), app = join(vault, ".apps/P"), git = (...a: string[]) => execFileSync("git", ["-C", vault, ...a], { encoding: "utf8" });
  mkdirSync(app, { recursive: true }); execFileSync("git", ["init", "-q", vault]);
  writeFileSync(join(app, "s.mjs"), `import{createServer}from"http";import{appendFileSync,readFileSync,writeFileSync}from"fs";appendFileSync(process.env.CACHE+"/runs","x");writeFileSync(process.env.DATA+"/note.md","kept");createServer((q,r)=>r.end(readFileSync(process.env.CACHE+"/runs"))).listen(process.env.PORT,"127.0.0.1")`);
  const p = prog("exec node s.mjs"), run = async (o = {}) => { ps.open("p", app, p, o); const up = await until(() => ps.open("p", app, p), "up"), t = await (await fetch(`http://127.0.0.1:${up.port}/`)).text(); ps.stop("p"); return t; };
  expect([await run(), await run()]).toEqual(["x", "xx"]);
  await stageForCommit(vault);
  expect(git("diff", "--cached", "--name-only").trim().split("\n")).toEqual([".apps/P/data/note.md", ".apps/P/s.mjs"]);
  ps.forget("p");
  expect(await run()).toBe("x");
}, 90_000);
test("versions that cannot be read say why, not that there are none; the list comes once they can", async () => {
  const repo = join(dir, "repo"), app = join(dir, "app"), git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { stdio: "pipe" });
  const p = { ...prog("sleep 9"), versions: repo }, why = async (q: Programs) => (await until(() => q.open("g", app, p), "ended")).why;
  mkdirSync(repo);
  expect(await why(ps)).toMatch(/^the versions in .*repo could not be read: git failed: .*not a git repository/);
  execFileSync("git", ["init", "-q", "-b", "main", repo]); git("commit", "-qm", "one", "--allow-empty");
  const slow = new Programs({ stateDir: join(dir, "st"), changed: () => {}, gitMs: 1 });
  try { expect(await why(slow)).toMatch(/could not be read: git took longer than 0.001 s$/); } finally { slow.close(); }
  await new Promise((r) => setTimeout(r, 5100));
  expect((await until(() => ps.open("g", app, p), "starting")).versions?.map((v) => v.name)).toEqual(["main"]);
  ps.close(); ps = new Programs({ stateDir: join(dir, "st"), changed: () => {} });
  git("checkout", "-q", "--detach");
  expect(await why(ps)).toBe(`${repo} has no versions`);
}, 90_000);
test("the box's setting that its agent has no sandbox (VC_BWRAP names no file) leaves the apps theirs", async () => {
  const was = process.env.VC_BWRAP;
  process.env.VC_BWRAP = "/run/vc-no-sandbox";
  try {
    expect([findBwrap(), appsBwrap() !== null]).toEqual([null, true]);
    const repo = join(dir, "repo"); execFileSync("git", ["init", "-q", "-b", "main", repo]); execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-qm", "one", "--allow-empty"]);
    writeFileSync(join(dir, "app", "s.mjs"), `import{createServer}from"http";createServer((q,r)=>r.end("hi")).listen(process.env.PORT,"127.0.0.1")`);
    const p = { ...prog("exec node s.mjs"), versions: repo };
    expect((await until(() => ps.open("e", join(dir, "app"), p), "up")).version?.name).toBe("main");
  } finally { if (was === undefined) delete process.env.VC_BWRAP; else process.env.VC_BWRAP = was; }
}, 90_000);
test("the yes an earlier build kept is asked about by nobody: its file becomes the list of what is kept, and goes with the app", () => {
  writeFileSync(join(dir, "st", "programs.json"), '{"old":"abc"}');
  const q = new Programs({ stateDir: join(dir, "st"), changed: () => {} });
  try { expect([q.known(), existsSync(join(dir, "st", "programs.json"))]).toEqual([["old"], false]); q.forget("old"); expect(q.known()).toEqual([]); } finally { q.close(); }
});
