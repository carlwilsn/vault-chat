// The `vault-chat` terminal command on Windows (.github/workflows/windows-check.yml): the real app is started once, its
// files beside it as the installer lays them out, and must put the command on PATH (src-tauri/src/terminal_command.rs).
// Then it is run by name through cmd and
// PowerShell, as Carl types it, with the Node the app carries: against a stand-in server, then with no box at all, then
// with a stand-in Claude Code. ssh is Windows' own.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "vc terminal "));
mkdirSync(join(home, "vc", "vaults", "My notes", ".git"), { recursive: true });
let failed = 0;
const lines = [];
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  lines.push(`| ${name} | ${ok ? "pass" : "**FAIL**"} |`);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n${detail}`}`);
};

/** What the command prints, answering prompts: [text to wait for, what to type]. */
function run(shell, env, steps = [], limitMs = 90_000) {
  return new Promise((resolve) => {
    const p = spawn(shell[0], shell.slice(1), { env: { ...process.env, USERPROFILE: home, HOME: home, VC_TERMINAL_WAIT_MS: "1000", ...env }, cwd: home });
    let out = "";
    let seen = 0;
    const timer = setTimeout(() => execFileSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore" }), limitMs);
    const on = (d) => {
      out += d;
      if (steps.length && out.indexOf(steps[0][0], seen) >= 0) {
        const [until, type] = steps.shift();
        seen = out.indexOf(until, seen) + until.length;
        setTimeout(() => p.stdin.write(`${type}\r\n`), 200);
      }
    };
    p.stdout.on("data", on);
    p.stderr.on("data", on);
    p.on("exit", () => { clearTimeout(timer); resolve(out); });
  });
}
const CMD = ["cmd.exe", "/d", "/c", "vault-chat"];
const PS = ["powershell.exe", "-NoProfile", "-Command", "vault-chat"];

const EXE = join(process.cwd(), "src-tauri", "target", "debug", "vault-chat.exe");
const beside = join(EXE, "..", "binaries");
for (const f of ["node.exe", "vault-chat-terminal.mjs"]) cpSync(join(process.cwd(), "src-tauri", "binaries", f), join(beside, f));
const app = spawn(EXE, [], { stdio: ["ignore", "pipe", "pipe"] });
let said = "";
for (const s of [app.stdout, app.stderr]) s.on("data", (d) => (said += d));
const shim = join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "vault-chat.cmd");
for (let i = 0; i < 60 && !existsSync(shim); i++) await new Promise((r) => setTimeout(r, 1000));
try { execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* gone */ }
console.log(said.split(/\r?\n/).filter((l) => l.startsWith("[terminal]")).join("\n"));

const where = await run(["cmd.exe", "/d", "/c", "where vault-chat"], {});
check("the app put vault-chat on PATH", /WindowsApps\\vault-chat\.cmd/i.test(where), where);
check("with its own copy of Node", existsSync(join(process.env.LOCALAPPDATA, "com.vault-chat.app", "terminal", "node.exe")));

const sent = [];
const chat = { id: "c1", title: "Ünïcode chat", kind: "separate", lastActivityAt: Date.now() };
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const json = (o) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); };
    if (u.pathname === "/health") return json({ ok: true });
    if (u.pathname === "/api/v1/health") return json({ ok: true, user: "nobody" });
    if (u.pathname === "/api/v2/conversations") return json({ rows: [chat] });
    if (u.pathname.endsWith("/checkpoint")) return json({ picture: { meta: { title: chat.title }, items: sent.length ? [{ id: "a1", kind: "assistant", text: "Hello Wörld" }] : [] }, next: 1, epoch: "e" });
    if (u.pathname === "/api/v2/intent") { sent.push(JSON.parse(body)); return json({ ok: true, convId: "c1" }); }
    if (u.pathname === "/poll" && sent.length && u.searchParams.get("after") === "1") return json({ next: 2, epoch: "e", events: [{ seq: 2, conv: "c1", type: "meta", patch: { running: null } }] });
    if (u.pathname === "/poll") return u.searchParams.get("after") === "latest" ? json({ next: 1, epoch: "e", events: [] }) : void setTimeout(() => json({ next: Number(u.searchParams.get("after")), epoch: "e", events: [] }), 300);
    res.statusCode = 404;
    json({ error: "no" });
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}`;
for (const [name, shell] of [["cmd", CMD], ["PowerShell", PS]]) {
  sent.length = 0;
  const out = await run(shell, { VC_BOX_URL: url }, [["to search", "1"], ["leave.", "hi there"], ["Hello W", "/quit"]]);
  check(`${name}: server up, a message goes into the chat and its reply shows`, sent[0]?.text === "hi there" && sent[0]?.convId === "c1" && out.includes("Hello Wörld") && out.includes("Ünïcode chat"), `${JSON.stringify(sent)}\n${out}`);
}
server.closeAllConnections();
server.close();

// No box: an address nothing answers on (RFC 5737; the runner has an ssh server of its own on 127.0.0.1).
writeFileSync(join(home, "vc", ".vault-chat-master.json"), JSON.stringify({ box: "http://192.0.2.1" }));
const PATH = `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}\\System32\\OpenSSH;${process.env.LOCALAPPDATA}\\Microsoft\\WindowsApps`;
const who = () => [["Your user name", "nobody"]]; // that box never told it
const none = await run(CMD, { PATH, Path: PATH }, who());
check("no server, no box, no Claude Code: ssh was tried, then plain instructions", none.includes("Using: SSH to the box") && none.includes("The box cannot be reached") && none.includes("install.ps1"), none);
const bin = join(home, "npm bin");
mkdirSync(bin);
writeFileSync(join(bin, "claude.cmd"), '@echo off\r\nif "%~1"=="--version" (echo 2.1.0& exit /b 0)\r\necho STANDIN in "%CD%"\r\nif exist "%~4" echo PROMPT FILE THERE\r\n');
const local = await run(CMD, { PATH: `${PATH};${bin}`, Path: `${PATH};${bin}` }, who());
check("no box: Claude Code opens in this computer's copy of the vault", local.includes("STANDIN in") && local.includes("My notes") && local.includes("PROMPT FILE THERE"), local);

const md = `## Windows: vault-chat in a terminal\n\n| check | result |\n|---|---|\n${lines.join("\n")}\n`;
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
process.exit(failed ? 1 : 0);
