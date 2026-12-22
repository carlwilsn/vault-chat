#!/usr/bin/env node
// `vault-chat` in a terminal: Carl's way to his agents when the app, or its server, is broken. It finds what works and
// says in one line which it uses:
//   1. the server answers: his chats, through the API the app uses (the same conversation, in the app too);
//   2. it does not, the box does: Claude Code itself on the box (over SSH from the laptop), on a COPY of the chat;
//   3. no box: Claude Code on this computer's copy of a vault.
// A chat's Claude Code session belongs to the server (and a relay can keep it running after the server died:
// server/engine/claude/relay.ts), so a terminal never resumes it: case 2 forks it (--fork-session, a new session id)
// and says so, and offers to send what was done there into the chat once the server is back.
//
// And the repairs: signed out (it says which login, and runs Claude Code's own), a server that is down (why, a restart
// on his yes, or Claude Code in the vault-chat project with the evidence), and `vault-chat reinstall` when the app itself
// does not start.
//
// Plain Node, built-ins only, one file: it must run when nothing else does. Installed by the server at each start
// (<state>/bin/, server/terminalCommand.ts) and by the app at each start (src-tauri/src/terminal_command.rs).
import { spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";

const WIN = process.platform === "win32";
const HOME = process.env.HOME || process.env.USERPROFILE || homedir();
/** The server's state folder: only the box has it. */
const STATE = process.env.VC_SERVER_STATE || join(HOME, ".local", "state", "vault-chat-server");
const ON_BOX = process.platform === "linux" && existsSync(join(STATE, "active-backend"));
const LOOPBACK = `http://127.0.0.1:${process.env.VC_PORT || 8848}`;
/** The app's data folder on this computer. */
const APP = WIN
  ? join(process.env.LOCALAPPDATA || join(HOME, "AppData", "Local"), "com.vault-chat.app")
  : process.platform === "darwin"
    ? join(HOME, "Library", "Application Support", "com.vault-chat.app")
    : join(process.env.XDG_DATA_HOME || join(HOME, ".local", "share"), "com.vault-chat.app");
/** How long a silent server gets: an update's hand-over holds requests for up to about 10 s. */
const WAIT_MS = Number(process.env.VC_TERMINAL_WAIT_MS || 15_000);

const tty = !!process.stdout.isTTY;
const dim = (s) => (tty ? `\x1b[2m${s}\x1b[22m` : s);
const bold = (s) => (tty ? `\x1b[1m${s}\x1b[22m` : s);
const say = (s = "") => console.log(s);
/** Text from a chat, without control characters (it must not drive the terminal). */
const plain = (s) => String(s ?? "").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
const oneLine = (s, n) => {
  const t = plain(s).replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
};
const list = (d) => {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One line from him; null when the input ended or he pressed Ctrl+C. */
function ask(q) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let got = null;
    rl.on("close", () => resolve(got));
    rl.on("SIGINT", () => { say(); rl.close(); });
    rl.question(q, (a) => { got = a.trim(); rl.close(); });
  });
}
const yes = async (q, dflt) => {
  const a = await ask(`${q} ${dflt ? "[Y/n]" : "[y/N]"} `);
  return a === null ? false : a === "" ? dflt : /^y(es)?$/i.test(a);
};
/** A program in this terminal, until it ends: its exit code (null: it did not start). */
const run = (cmd, args, o = {}) =>
  new Promise((resolve) => {
    // Ctrl+C is the program's, not ours.
    const ignore = () => {};
    process.on("SIGINT", ignore);
    const done = (c) => { process.off("SIGINT", ignore); resolve(c); };
    const p = spawn(cmd, args, { stdio: "inherit", ...o });
    p.once("error", () => done(null));
    p.once("exit", (c) => done(c ?? 1));
  });

// ------------------------------------------------------------------ the server's API

async function api(base, path, body, ms = 20_000) {
  const r = await fetch(base + path, {
    signal: AbortSignal.timeout(ms),
    ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(j?.error || `the server answered ${r.status}`), { status: r.status });
  return j;
}

function why(e) {
  if (e?.status) return e.message;
  const code = e?.cause?.code || e?.code;
  if (e?.name === "TimeoutError") return "it does not answer";
  if (code === "ECONNREFUSED") return "it is not running";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "this computer cannot find the box (is Tailscale on?)";
  if (/TIMEOUT|UNREACH/.test(code || "")) return "the box does not answer (is it on, and Tailscale too?)";
  return code || e?.message || "no answer";
}

/** Does the server answer? Null: yes; else why not. A silent one gets `wait` ms (an update hands over in seconds). */
async function serverDown(base, wait) {
  const until = Date.now() + wait;
  let told = false;
  for (;;) {
    try {
      if ((await api(base, "/health", null, 5000))?.ok) return null;
      throw new Error("something else answers at its address");
    } catch (e) {
      if (Date.now() >= until || /cannot find|does not answer \(/.test(why(e))) return why(e);
      if (!told) say(dim("The vault-chat server is not answering yet. Giving it a few seconds…"));
      told = true;
      await sleep(500);
    }
  }
}

// ------------------------------------------------------------------ picking a chat

const ago = (t) => {
  const m = Math.max(0, Math.round((Date.now() - (t || 0)) / 60_000));
  return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

/** The list, and his pick: {row}, {new: true}, {key} (one of `extra`), or null (he left). Any other text searches. */
async function pick(rows, extra = {}) {
  let find = "";
  for (;;) {
    const hits = find ? rows.filter((r) => `${r.title} ${r.project ?? ""}`.toLowerCase().includes(find)) : rows;
    const recent = hits.filter((r) => r.kind !== "project").slice(0, 12);
    const projects = hits.filter((r) => r.kind === "project");
    const shown = [...recent, ...projects];
    const line = (r, i) => `${String(i + 1).padStart(3)}  ${oneLine(r.title, 60)}${r.project && r.kind !== "project" ? dim(`  [${r.project}]`) : ""}${dim(`  ${ago(r.lastActivityAt)}`)}${r.running ? "  working" : ""}${r.asking ? "  has a question for you" : ""}`;
    say();
    say(bold(find ? `Chats with "${find}"` : "Recent chats"));
    recent.forEach((r, i) => say(line(r, i)));
    if (projects.length) {
      say(bold("Projects"));
      projects.forEach((r, i) => say(line(r, recent.length + i)));
    }
    say();
    const a = await ask(`A number, n for a new chat, ${Object.entries(extra).map(([k, v]) => `${k} to ${v}, `).join("")}q to quit, or a word to search: `);
    if (a === null || /^(q|quit|exit)$/i.test(a)) return null;
    if (/^n(ew)?$/i.test(a)) return { new: true };
    if (extra[a.toLowerCase()]) return { key: a.toLowerCase() };
    if (/^\d+$/.test(a)) {
      if (shown[Number(a) - 1]) return { row: shown[Number(a) - 1] };
      say("No such number.");
    } else find = a.toLowerCase();
  }
}

/** One of `names` by number; Enter takes `dflt`. */
async function choose(q, names, dflt) {
  names.forEach((n, i) => say(`${String(i + 1).padStart(3)}  ${n}`));
  for (;;) {
    const a = await ask(q);
    if (a === null) return null;
    if (a === "") return dflt;
    if (names[Number(a) - 1]) return names[Number(a) - 1];
    say("No such number.");
  }
}

// ------------------------------------------------------------------ 1. the server answers: its chat, as lines

/** One chat over the API, until he leaves it ("back"), quits ("quit") or the server goes away ("lost"). */
async function chat(base, conv, title, project) {
  let cur = await api(base, "/poll?after=latest");
  let pic = null;
  try {
    const cp = await api(base, `/api/v2/conversations/${encodeURIComponent(conv)}/checkpoint`, null, 60_000);
    pic = cp.picture;
    cur = { next: cp.next, epoch: cp.epoch };
  } catch (e) {
    if (e.status !== 404) throw e; // a new chat is made by its first message
  }
  const known = new Set((pic?.items ?? []).map((i) => i.id));
  let working = !!pic?.meta?.running;
  let question = pic?.meta?.asking ?? null;
  let midLine = false;
  let streamed = "";
  let end = null;
  let stopped = false;
  let losing = false;
  /** Messages of his that wait for the turn to end: a stop drops them, and he is told. */
  const waiting = new Map();

  say();
  say(bold(oneLine(pic?.meta?.title || title, 80)));
  say(dim("Type and press Enter. Ctrl+C stops the agent, or leaves when it is idle. /back: the list. /quit: leave."));
  for (const it of (pic?.items ?? []).filter((i) => (i.kind === "user" || i.kind === "assistant") && i.text).slice(-4)) {
    const t = plain(it.text).trim();
    say(`\n${it.kind === "user" ? bold("You: ") : ""}${t.length > 1500 ? `…${t.slice(-1500)}` : t}`);
  }
  say();

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
  const out = (s) => { process.stdout.write(s); midLine = !s.endsWith("\n"); };
  const line = (s) => { if (midLine) out("\n"); out(`${s}\n`); };
  const showQuestion = () => {
    line(`\n${bold("It asks: ")}${plain(question.question)}`);
    (question.options ?? []).forEach((o, i) => line(`  ${i + 1}. ${plain(o)}`));
  };
  const idle = () => {
    if (midLine) out("\n");
    if (!end) rl.prompt(true);
  };
  const leave = (how) => { end ??= how; rl.close(); };

  // A paste comes as many lines at once: one message.
  let buf = [];
  let timer = null;
  /** The message on its way to the server: leaving waits for its answer, or it could be lost unseen. */
  let sending = null;
  rl.on("line", (l) => {
    buf.push(l);
    clearTimeout(timer);
    timer = setTimeout(() => { const t = buf.join("\n").trim(); buf = []; sending = Promise.all([sending, typed(t)]); }, 60);
  });
  rl.on("SIGINT", () => {
    if (!working) return leave("quit");
    stopped = true;
    line(dim("Stopping it…"));
    api(base, "/api/v2/intent", { type: "stop", convId: conv }).catch((e) => line(`Could not stop it: ${why(e)}`));
  });
  const closed = new Promise((r) => rl.on("close", () => { end ??= "quit"; r(); }));

  async function typed(t) {
    if (!t) return working ? undefined : rl.prompt();
    if (t === "/back") return leave("back");
    if (t === "/quit") return leave("quit");
    const id = randomUUID();
    known.add(id);
    const answer = question && { type: "answer", text: question.options?.[Number(t) - 1] ?? t };
    const body = { ...(answer || { type: "send", text: t, ...(pic || !project ? {} : { project }) }), convId: conv, clientId: id, rid: id, client: "terminal" };
    // The same id again after a dropped connection is the same message (server/intentDedupe.ts), never a second one.
    for (let i = 0; ; i++) {
      try {
        const r = await api(base, "/api/v2/intent", body);
        pic ??= {};
        if (r.queued) waiting.set(id, t);
        if (r.queued) line(dim("(your message waits until it finishes this turn)"));
        return;
      } catch (e) {
        if (!e.status && i < 1) { line(dim("No answer yet; trying again…")); continue; }
        line(`${e.status ? "NOT sent" : "The server never confirmed your message, so it may not have arrived"} (${why(e)}):\n${t}`);
        return e.status ? idle() : lost();
      }
    }
  }

  /** The server is silent: leave the chat, unless it answers after all. */
  async function lost() {
    if (losing) return;
    losing = true;
    const down = await serverDown(base, WAIT_MS);
    losing = false;
    if (!down || end) return;
    line(`\nThe server stopped answering (${down}).`);
    leave("lost");
  }

  /** What the live events did not show: a reply that came whole, an error, a line written while this was not looking. */
  async function catchUp() {
    const p = (await api(base, `/api/v2/conversations/${encodeURIComponent(conv)}/checkpoint`, null, 60_000)).picture;
    for (const it of p.items ?? []) {
      if (known.has(it.id)) continue;
      known.add(it.id);
      if (!it.text || !["user", "assistant", "notice"].includes(it.kind)) continue;
      const t = plain(it.text).trim();
      if (it.kind === "assistant" && streamed.includes(t)) continue;
      line(it.kind === "user" ? `${bold("You, elsewhere: ")}${t}` : t);
    }
    streamed = "";
  }

  function event(r) {
    if (r.type === "live") {
      const a = r.ev?.assistantMessageEvent;
      if (a?.type === "text_delta") { const t = plain(a.delta); streamed += t; out(t); }
      else if (a?.type === "text_end") { if (midLine) out("\n"); }
      else if (r.ev?.type === "tool_execution_start") line(dim(`· ${plain(r.ev.toolName)} ${oneLine(r.ev.args?.description ?? r.ev.args?.command ?? r.ev.args?.file_path ?? r.ev.args?.path ?? "", 90)}`));
    } else if (r.type === "entry") {
      waiting.delete(r.clientId);
    } else if (r.type === "meta") {
      const p = r.patch ?? {};
      if (p.running) working = true;
      if (p.asking) { question = p.asking; showQuestion(); idle(); }
      else if (p.asking === null) question = null;
      if (p.running === null) return true;
    }
    return false;
  }

  if (question) showQuestion();
  if (working) line(dim("It is working now; a message you send waits for it."));
  rl.prompt();
  while (!end) {
    try {
      const got = await Promise.race([api(base, `/poll?after=${cur.next}&epoch=${encodeURIComponent(cur.epoch ?? "")}`, null, 30_000), closed]);
      if (!got) break;
      cur = { next: got.next, epoch: got.epoch };
      let ended = !!got.reset;
      for (const r of got.events ?? []) if (r.conv === conv) ended = event(r) || ended;
      if (ended) {
        await catchUp();
        working = false;
        if (stopped) for (const t of waiting.values()) line(`Dropped by the stop, not sent: ${t}`);
        if (stopped) waiting.clear();
        stopped = false;
        idle();
      }
    } catch (e) {
      if (end) break;
      await lost();
      await sleep(1000);
    }
  }
  await closed;
  await sending;
  return end;
}

const DIRECT = { c: "use Claude Code on the box directly" };

/** The server's chats: list, one chat, back to the list. "lost" when the server went away, "direct" when he wants
 *  Claude Code itself; else he is done. */
async function viaServer(base) {
  const engine = (await api(base, "/api/v1/health").catch(() => null))?.engine?.claude;
  const signedOut = !!engine && (engine.signedIn === false || engine.tokenOk === false);
  if (signedOut) {
    say(`\n${bold("Your agents are signed out of Claude")}: they cannot answer until you sign in again. In the app: Settings, Sign in with Claude.`);
    say("If the app does not open: c below works with Claude Code directly, on the box's own terminal login.");
  }
  for (;;) {
    let rows;
    try {
      rows = (await api(base, "/api/v2/conversations", null, 30_000)).rows.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    } catch (e) {
      say(`The server is up, but its chats do not load: ${why(e)}`);
      return "lost";
    }
    if (ON_BOX && !signedOut) await sendCopies(base);
    const p = await pick(rows, signedOut ? DIRECT : {});
    if (!p) return "done";
    if (p.key) return "direct";
    let end;
    try {
      if (p.row) end = await chat(base, p.row.id, p.row.title);
      else {
        const projects = rows.filter((r) => r.kind === "project" && r.project);
        const name = projects.length ? await choose("In which project? (Enter: none) ", projects.map((r) => r.title), "") : "";
        if (name === null) return "done";
        end = await chat(base, randomUUID(), "New chat", projects.find((r) => r.title === name)?.project);
      }
    } catch (e) {
      say(`That chat does not open: ${why(e)}`);
      end = e.status ? "back" : "lost";
    }
    if (end !== "back") return end === "lost" ? "lost" : "done";
  }
}

// ------------------------------------------------------------------ Claude Code itself

/** The Claude Code this computer has: the one vault-chat runs first. */
function claudeCli() {
  const exe = WIN ? "claude.exe" : "claude";
  const found = [
    ...[ON_BOX ? STATE : APP].flatMap((d) => [join(d, "claude", "bin", exe), join(d, "claude", "cli", exe)]),
    join(HOME, ".local", "bin", exe),
    ...(process.env.PATH || "").split(delimiter).filter(Boolean).flatMap((d) => (WIN ? [join(d, exe), join(d, "claude.cmd")] : [join(d, exe)])),
  ];
  for (const f of found) {
    if (!existsSync(f)) continue;
    const r = spawnSync(WIN && f.endsWith(".cmd") ? `"${f}"` : f, ["--version"], { stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, shell: WIN && f.endsWith(".cmd") });
    if (r.status === 0) return f;
  }
  return null;
}

/** Claude Code in `cwd` with the vault's instructions and memory. `fork`: a transcript to start a copy of, as session
 *  `id`. `prompt`: its first message. Logged out here, its own login comes first (this terminal's, ~/.claude: the agents
 *  run on the sign-in the app gave the box, which this never touches). */
async function claude(cli, { cwd, vault, instructions = "", name, fork, id, prompt }) {
  const cmd = WIN && cli.endsWith(".cmd");
  const exe = cmd ? `"${cli}"` : cli;
  const status = spawnSync(exe, ["auth", "status"], { stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, shell: cmd, encoding: "utf8" });
  if (/"loggedIn":\s*false/.test(status.stdout ?? "")) {
    say("Claude Code is logged out in this terminal. Logging in: open the link it shows in any browser, then paste the code here.");
    if ((await run(exe, ["auth", "login"], { cwd, shell: cmd })) !== 0) {
      say("Not logged in.");
      return 1;
    }
  }
  const memory = [join(vault, ".vault-chat", "MEMORY.md"), join(vault, ".vault-chat", "rules.md"), ...(cwd === vault ? [] : [join(cwd, ".vault-chat", "project-memory.md"), join(cwd, ".vault-chat", "rules.md"), join(cwd, "AGENTS.md")])]
    .filter(existsSync)
    .map((f) => `# ${f}\n\n${readFileSync(f, "utf8").slice(0, 25_000)}`);
  const text = [
    "# Where you are\n\nThe user started you from the `vault-chat` terminal command because the vault-chat server, or its box, cannot be reached. You talk to them in this terminal only. vault-chat's own tools (Show, Notify, PluginRead, box:*, StartJob, ScheduleWake) are not here, whatever the text below says; use your ordinary tools. This session is not shown in the vault-chat app.",
    instructions,
    ...memory,
  ].filter(Boolean).join("\n\n---\n\n");
  const file = join(tmpdir(), `vault-chat-terminal-${id}.md`);
  writeFileSync(file, text, { mode: 0o600 });
  // A resumed session otherwise keeps the system prompt it was first recorded with (snapshot off: ours is used).
  const args = [...(fork ? ["--resume", fork, "--fork-session", "--system-prompt-snapshot", "off"] : []), "--session-id", id, ...(name ? ["--name", oneLine(name, 60).replace(/["%]/g, "")] : []), "--append-system-prompt-file", file, ...(prompt ? [prompt] : [])];
  if (WIN && cli.endsWith(".cmd")) return run(`"${cli}"`, args.map((a) => `"${a}"`), { cwd, shell: true });
  return run(cli, args, { cwd });
}

const NO_CLAUDE = WIN
  ? "Claude Code is not installed here. To install it, paste this in PowerShell, then run vault-chat again:\n  irm https://claude.ai/install.ps1 | iex"
  : "Claude Code is not installed here. To install it, run this, then vault-chat again:\n  curl -fsSL https://claude.ai/install.sh | bash";

// ------------------------------------------------------------------ 2. on the box, without the server

/** The part of a chat's fields its log holds: the checkpoint's, then each later change (server/convlog/log.ts). */
function chatMeta(file) {
  const ck = readJson(file.replace(/\.jsonl$/, ".ckpt.json"));
  const meta = { ...(ck?.picture?.meta ?? {}) };
  const from = ck?.position?.offset ?? 0;
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.max(0, size - from));
    readSync(fd, buf, 0, buf.length, from);
    for (const l of buf.toString("utf8").split("\n")) {
      if (!l.includes('"type":"meta"')) continue;
      try {
        const r = JSON.parse(l);
        if (r.type === "meta" && r.seq > (ck?.seq ?? 0)) Object.assign(meta, r.patch);
      } catch { /* a torn last line */ }
    }
  } finally {
    closeSync(fd);
  }
  return meta;
}

/** Every vault's chats as the files say, newest first, each with its Claude Code session. */
function chatsOnDisk() {
  const roots = [join(STATE, "claude"), ...list(join(STATE, "vaults")).map((v) => join(STATE, "vaults", v, "claude"))];
  const threads = new Map();
  const vaults = new Set();
  for (const root of roots) {
    for (const [id, t] of Object.entries(readJson(join(root, "threads.json")) ?? {})) {
      const vault = /^(.*)[\\/]\.vault-chat[\\/]/.exec(t?.file ?? "")?.[1];
      if (!vault || !existsSync(vault)) continue;
      vaults.add(vault);
      threads.set(id, { ...t, vault, root });
    }
  }
  const files = [...vaults].flatMap((v) => {
    const d = join(v, ".vault-chat", "events");
    return list(d).filter((f) => f.endsWith(".jsonl") && !f.startsWith("_")).map((f) => ({ vault: v, file: join(d, f), at: statSync(join(d, f)).mtimeMs }));
  }).sort((a, b) => b.at - a.at);
  const rows = [];
  for (const f of files.slice(0, 80)) {
    let m;
    try { m = chatMeta(f.file); } catch { continue; }
    const t = threads.get(m.threadId);
    if (!t || m.deleted) continue;
    rows.push({ id: basename(f.file, ".jsonl"), title: m.title || "Chat", project: m.project, kind: m.kind, lastActivityAt: m.lastActivityAt || f.at, vault: f.vault, thread: t, running: !!m.running });
  }
  rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return { rows, vaults: [...vaults], threads: [...threads.values()] };
}

const inProjects = (config, session) => list(join(config, "projects")).map((d) => join(config, "projects", d, `${session}.jsonl`)).find(existsSync);

const COPIES = join(STATE, "terminal-copies.json");
const saveCopies = (c) => writeFileSync(COPIES, JSON.stringify(c, null, 2));

/** Work done in a terminal copy goes into its chat only as a message, and only when he says so. */
async function sendCopies(base) {
  const left = [];
  for (const c of readJson(COPIES) ?? []) {
    if (!existsSync(c.path)) continue;
    if (!(await yes(`\nYou worked on "${oneLine(c.title, 50)}" in a terminal copy ${ago(c.at)}. The app does not have it. Send it into that chat?`, true))) {
      say(`Kept out of the chat. The copy stays at ${c.path}`);
      continue;
    }
    const text = `While vault-chat's server was down I worked on this in a terminal, in a copy of the chat. The copy's Claude Code transcript is ${c.path} (the chat's earlier history first; what is new starts ${new Date(c.from).toISOString()}). Read the new part and carry on from there.`;
    try {
      await api(base, "/api/v2/intent", { type: "send", convId: c.conv, clientId: c.session, rid: c.session, client: "terminal", text }, 60_000);
      say("Sent: the agent in that chat reads it now.");
    } catch (e) {
      say(`Not sent: ${why(e)}. It will be offered again.`);
      left.push(c);
    }
  }
  if (existsSync(COPIES)) saveCopies(left);
}

const systemdEnv = () => ({ ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` });
function serverUnit() {
  let port = "";
  try { port = readFileSync(join(STATE, "active-backend"), "utf8").trim(); } catch { /* none yet */ }
  return `vault-chat-server@${/^\d+$/.test(port) ? port : "8851"}.service`;
}

/** Why the server is down, as systemd and its log have it: a few lines for him, all of it for an agent. */
function evidence(reason) {
  const out = (cmd, args) => spawnSync(cmd, args, { env: systemdEnv(), encoding: "utf8", timeout: 15_000, maxBuffer: 1 << 26 }).stdout ?? "";
  const units = [serverUnit(), "vault-chat-front.service"];
  const shown = units.map((u) => out("systemctl", ["--user", "show", u, "-p", "Id,ActiveState,SubState,Result,ExecMainStatus,NRestarts,ActiveEnterTimestamp"]));
  const is = Object.fromEntries(shown[0].split("\n").map((l) => l.split(/=(.*)/s)));
  const log = out("journalctl", ["--user", ...units.flatMap((u) => ["-u", u]), "-n", "300", "--no-pager", "-o", "short-iso"]);
  // Only the end of the log: an older error is not why.
  const last = log.split("\n").slice(-120).filter((l) => /boot failed|fatal|uncaught|unhandled|out of memory|ENOSPC|EADDRINUSE|\b[A-Z][A-Za-z]*Error\b|\bError:/.test(l)).at(-1);
  let free = null;
  try { const d = statfsSync(STATE); free = (d.bavail * d.bsize) / 1e9; } catch { /* not told */ }
  const state = is.ActiveState === "active"
    ? "running, but it does not answer (hung)"
    : is.ActiveState
      ? [is.ActiveState, is.Result && is.Result !== "success" ? is.Result : "", Number(is.ExecMainStatus) ? `exit ${is.ExecMainStatus}` : "", Number(is.NRestarts) ? `restarted ${is.NRestarts} times` : ""].filter(Boolean).join(", ")
      : "not known (systemd did not say)";
  return {
    short: [`  Its service: ${state}.`, free !== null && free < 1 ? `  The box's disk is full (${free.toFixed(1)} GB left).` : "", last ? `  Last error in its log: ${oneLine(last.replace(/^\S+ \S+ \S+?: /, ""), 200)}` : "  No error at the end of its log."].filter(Boolean).join("\n"),
    full: `The terminal found: ${reason}\n\n${shown.join("\n")}\nDisk free: ${free?.toFixed(1)} GB\n\n${log}`,
  };
}

/** Claude Code in the vault-chat project, told what broke. It works by the project's own rules (AGENTS.md). */
async function repair(cli, vault, reason) {
  const project = join(dirname(dirname(vault)), "projects", "vault-chat");
  const id = randomUUID();
  const file = join(tmpdir(), `vault-chat-server-down-${id}.txt`);
  writeFileSync(file, evidence(reason).full, { mode: 0o600 });
  const prompt = `The vault-chat server on this box is down and I am in a terminal. Read ${file} (its service state and log), find the cause and tell me in plain words before you change anything. Then fix it with the next small change, never a source revert, in a worktree of your own, and ship it the way AGENTS.md says. While the server is down: nothing wakes you when the ship ends, so look at ship-results yourself; a ship that touches the server first copies real data through the live server, so one must answer on 8848 before it can pass (${join(STATE, "versions")} keeps the builds before this one); and the updater (vault-chat-update.service, every 10 minutes) waits for a hung server until it is stopped. Ask me before you restart, stop or switch the server.`;
  if ((await claude(cli, { cwd: existsSync(project) ? project : vault, vault, id, name: "Fix the vault-chat server", prompt })) === null) say("Claude Code did not start.");
}

async function restart() {
  if (!(await yes("Restart the vault-chat server? Agents still working are cut off; the server has them pick up again.", false))) return false;
  const env = systemdEnv();
  for (const a of [["restart", serverUnit()], ["start", "vault-chat-front.service"]]) {
    if ((await run("systemctl", ["--user", ...a], { env })) !== 0) return say("systemctl could not restart it (its message is above)."), false;
  }
  say("Restarted. Waiting for it to answer…");
  return true;
}

/** Claude Code on the box. "up" when the server is back. `reason`: why it is down (null: it is up, he chose this). */
async function onBox(reason) {
  if (reason) {
    say(`Using: Claude Code on the box. The vault-chat server is down (${reason}).`);
    say(evidence(reason).short);
  } else say("Using: Claude Code on the box, beside the vault-chat server.");
  say("You work in a copy of the chat you pick. The app does not see it until you send it in.");
  const { rows, vaults, threads } = chatsOnDisk();
  for (;;) {
    const p = await pick(rows, reason ? { r: "restart the server", f: "have Claude Code find and fix what broke it" } : {});
    if (!p) return "done";
    if (p.key === "r") {
      if (!(await restart())) continue;
      const down = await serverDown(LOOPBACK, Number(process.env.VC_TERMINAL_RESTART_MS || 90_000));
      if (!down) return "up";
      reason = down;
      say(`It still does not answer (${down}).\n${evidence(down).short}\nA restart does not fix it: f has Claude Code look for the cause.`);
      continue;
    }
    const cli = claudeCli();
    if (!cli) return say(NO_CLAUDE), "done";
    if (p.key === "f") {
      await repair(cli, vaults.find((v) => existsSync(join(dirname(dirname(v)), "projects", "vault-chat"))) ?? vaults[0] ?? HOME, reason);
      if (!(await serverDown(LOOPBACK, 0))) return "up";
      continue;
    }
    let { vault, thread, title, id: conv } = p.row ?? {};
    if (!p.row) {
      vault = vaults.length > 1 ? await choose("In which vault? (Enter: the first) ", vaults, vaults[0]) : vaults[0] ?? HOME;
      if (!vault) return "done";
      thread = threads.filter((t) => t.vault === vault && t.cwd === vault).at(-1);
      title = "New chat";
      conv = randomUUID();
    }
    const fork = p.row && thread.sessionId ? inProjects(join(thread.root, "config"), thread.sessionId) : null;
    if (p.row && !fork) say("This chat's history is not on disk any more: this starts without it.");
    if (fork && Date.now() - statSync(fork).mtimeMs < 60_000) say("Its agent wrote less than a minute ago and may still be working. Your copy is separate from it.");
    const session = randomUUID();
    const from = Date.now();
    const cwd = thread?.cwd && existsSync(thread.cwd) ? thread.cwd : vault;
    const code = await claude(cli, { cwd, vault, instructions: thread?.instructions, name: `${title} (terminal copy)`, fork, id: session });
    const path = inProjects(process.env.CLAUDE_CONFIG_DIR || join(HOME, ".claude"), session);
    if (code === null) say("Claude Code did not start.");
    if (!path) continue;
    saveCopies([...(readJson(COPIES) ?? []), { conv, title, path, session, from, at: Date.now() }]);
    if (reason && !(await serverDown(LOOPBACK, 0))) return "up";
    say(`\nSaved on the box, not in the app. To go on with it: cd '${cwd}' && claude --resume ${session}`);
    say(`When ${reason ? "the server is back" : "your agents are signed in again"}, run vault-chat on the box and it offers to send this into the chat.`);
    return "done";
  }
}

// ------------------------------------------------------------------ the laptop

const REMEMBERED = join(APP, "terminal", "box.json");
const MASTER = ".vault-chat-master.json";

/** The vault-chat folder here: ~/vc, or one this was started in. */
function masterFolder() {
  const up = [];
  for (let d = process.cwd(); ; d = dirname(d)) {
    up.push(d);
    if (dirname(d) === d) break;
  }
  return [join(HOME, "vc"), ...up].find((d) => existsSync(join(d, MASTER))) ?? null;
}

/** The box this computer uses: its address, and his user name there. No secret: Tailscale and SSH say who he is. */
function boxOf() {
  const have = readJson(REMEMBERED) ?? {};
  const url = String(process.env.VC_BOX_URL || readJson(join(masterFolder() ?? "", MASTER))?.box || have.url || "").trim().replace(/\/+$/, "");
  return { url, user: have.url === url ? have.user : undefined };
}

function remember(box) {
  try {
    mkdirSync(dirname(REMEMBERED), { recursive: true });
    writeFileSync(REMEMBERED, JSON.stringify(box));
  } catch { /* it is asked again */ }
}

/** Keep his user name on the box while the server can still say it: SSH needs it when the server cannot. */
async function learn(box) {
  if (!box.url) return;
  const user = (await api(box.url, "/api/v1/health", null, 20_000).catch(() => null))?.user;
  if (user && user !== box.user) remember({ url: box.url, user });
}

async function overSsh(box, reason) {
  const host = new URL(box.url).hostname;
  say(`Using: SSH to the box (${host}). ${reason ? `The vault-chat server does not answer here (${reason}).` : "The rest happens there."}`);
  if (!box.user) {
    box.user = await ask(`Your user name on ${host}: `);
    if (!box.user) return "done";
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(box.user) || !/^[A-Za-z0-9[][A-Za-z0-9.:\]_-]*$/.test(host)) return say("That is not a user name or an address SSH takes."), "done";
  // Its own copy of this command there; with none, plain Claude Code. No double quotes: they do not survive every Windows ssh.
  const there = `exec $SHELL -lc 'f=~/.local/state/vault-chat-server/bin/vault-chat-terminal.mjs; [ -f $f ] && exec node $f ${reason ? "--waited" : "--direct"}; exec claude'`;
  const t0 = Date.now();
  const code = await run("ssh", ["-t", "-o", "ConnectTimeout=10", `${box.user}@${host}`, there]);
  if (code !== 255 && code !== null) return remember(box), "done";
  if (code === 255 && Date.now() - t0 > 60_000) return say("\nThe connection to the box dropped. Run vault-chat again."), "done";
  return code === null ? "there is no ssh on this computer" : "SSH could not connect; its message is above";
}

async function onThisComputer(reason) {
  const master = masterFolder();
  const vaults = master ? list(join(master, "vaults")).filter((v) => existsSync(join(master, "vaults", v, ".git"))) : [];
  const cli = claudeCli();
  if (!cli || !vaults.length) {
    say(`The box cannot be reached (${reason}).`);
    say(cli ? "No copy of a vault was found on this computer (looked for the vc folder)." : NO_CLAUDE);
    if (vaults.length) say(`Your notes are here: ${join(master, "vaults")}`);
    say("To get the box back: check that Tailscale is connected here, and that the box is on and online.");
    return;
  }
  say(`Using: Claude Code on this computer's copy of a vault. The box cannot be reached (${reason}).`);
  say("Your chats' history is on the box, so this starts a new one. Files you change sync when the box is back.");
  const v = vaults.length > 1 ? await choose("Which vault? (Enter: the first) ", vaults, vaults[0]) : vaults[0];
  if (!v) return;
  const vault = join(master, "vaults", v);
  const id = randomUUID();
  if ((await claude(cli, { cwd: vault, vault, id })) === null) say("Claude Code did not start.");
  else say(`\nTo go on with it: cd "${vault}", then claude --resume ${id}`);
}

// ------------------------------------------------------------------ the app itself does not start

const RELEASES = process.env.VC_TERMINAL_RELEASES || "https://github.com/carlwilsn/vault-chat/releases";
/** The app's updater key (src-tauri/tauri.conf.json plugins.updater.pubkey): public. */
const PUBKEY = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEU0NUUzNDIwOUY3MjA3REUKUldUZUIzS2ZJRFJlNVBhN2ZjdWZBNjRvdmpLR2hob1lzejhtMzlObE90ZUMzdGZpQWlTVHBHdnoK";

/** The updater's own check of a download (minisign: Ed25519 over its BLAKE2b hash). */
function signedByUs(bytes, signature) {
  const second = (b64) => Buffer.from(Buffer.from(b64, "base64").toString("utf8").split("\n")[1] ?? "", "base64");
  const pub = second(PUBKEY);
  const sig = second(signature);
  if (pub.length !== 42 || sig.length !== 74 || sig.toString("latin1", 0, 2) !== "ED" || !pub.subarray(2, 10).equals(sig.subarray(2, 10))) return false;
  const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: pub.subarray(10).toString("base64url") } });
  return verify(null, createHash("blake2b512").update(bytes).digest(), key, sig.subarray(10));
}

async function reinstall(version) {
  if (version && !/^v?\d+\.\d+\.\d+$/.test(version)) return say("Give a version like 0.10.14, or none for the newest.");
  const from = `${RELEASES}/${version ? `download/v${version.replace(/^v/, "")}` : "latest/download"}/latest.json`;
  const r = await fetch(from, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) return say(`No such release (${r.status}): ${from}`);
  const release = await r.json();
  const w = release.platforms?.["windows-x86_64"];
  if (!w?.url?.startsWith(`${RELEASES}/`)) return say("That release has no Windows installer.");
  say(`Downloading vault-chat ${release.version}…`);
  const bytes = Buffer.from(await (await fetch(w.url, { signal: AbortSignal.timeout(600_000) })).arrayBuffer());
  if (!signedByUs(bytes, w.signature)) return say("The download is not signed by vault-chat's release key: not installed.");
  const file = join(tmpdir(), basename(new URL(w.url).pathname));
  writeFileSync(file, bytes);
  if (!WIN) return say(`Downloaded and checked: ${file}. It installs on Windows only.`);
  say("Downloaded and checked. Its installer opens now; your vaults, chats and settings stay.");
  if ((await run(file, [])) !== 0) say(`The installer did not finish. It is here: ${file}`);
}

// ------------------------------------------------------------------

async function main() {
  const arg = process.argv[2];
  if (arg === "--help" || arg === "-h" || arg === "help") {
    say("vault-chat: talk to your agents from a terminal, also when the app or its server is broken.\nJust run it: it finds what works and says which way it is using.\n\nvault-chat reinstall            install the newest released app (when the app itself does not start)\nvault-chat reinstall 0.10.14    install that release");
    return;
  }
  const box = ON_BOX ? { url: LOOPBACK } : boxOf();
  if (arg === "--learn") return learn(box);
  if (arg === "reinstall") return reinstall(process.argv[3]);
  if (arg === "--direct" && ON_BOX) return void (await onBox(null));
  if (!box.url) {
    const a = await ask("Your box's address (https://…, as in the app's Settings, Box; Enter if you have none): ");
    if (a === null) return;
    box.url = a && !/^https?:\/\//.test(a) ? `https://${a}` : a;
    if (!URL.canParse(box.url)) return onThisComputer("no address for it");
  }
  let wait = arg === "--waited" ? 0 : WAIT_MS;
  for (;;) {
    let reason = await serverDown(box.url, wait);
    wait = WAIT_MS;
    if (!reason) {
      say(`Using: the vault-chat server${ON_BOX ? "" : ` on ${new URL(box.url).hostname}`}. These are the same chats as in the app.`);
      const learning = ON_BOX ? null : learn(box);
      let end = await viaServer(box.url);
      await learning;
      if (end === "direct") {
        if (ON_BOX) await onBox(null);
        else if ((end = await overSsh(box, null)) !== "done") say(`${end}.`);
        return;
      }
      if (end !== "lost") return;
      // It answered but did not work: past here whatever is wrong, the way that needs no server.
      reason = (await serverDown(box.url, 0)) ?? "it answers, but its chats do not";
    }
    if (ON_BOX) {
      if ((await onBox(reason)) !== "up") return;
      continue;
    }
    const end = await overSsh(box, reason);
    if (end !== "done") await onThisComputer(end);
    return;
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(`vault-chat: ${e?.message ?? e}`);
    process.exit(1);
  },
);
