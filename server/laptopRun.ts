// Programs on Carl's laptop, run from the box (box:jobs laptopRun / laptopIo / laptopMcp, server/model/jobs.ts): a hidden
// command with its output and exit code, or one that stays and is spoken to, so a stdio MCP server there works from here.
//
//   A run is made here and nowhere else: by a turn of one of Carl's own chats or its worker (engine.ts jobsCtl), never by
//   a side thread, an app's Ctrl+K, an outside client or a voice (filePolicy.ts laptopByVoice). No route starts one.
//   The feed carries only its id ({type: "laptopRun", id}). The laptop app (src/laptopRun.ts) fetches what to run, starts
//   it through the shell (src-tauri/src/laptop_run.rs), posts the output and asks for input: laptopRunRoute, only for a
//   request `tailscale serve` names as Carl's. The app opens every connection; nothing listens on the laptop.
//
// Each start, each line sent to a program and each end is a line in <state>/logs/laptop.jsonl (box:jobs laptopLog): what
// ran, for which chat, how it ended, secrets cut out, output never. A server swap forgets the runs: the laptop then stops
// the ones that stay, and a command under way finishes there with its end not recorded.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { redactText } from "../src/logRedact";
import { RotatingLog } from "./boxLogs";
import { controlDown } from "./deviceLink";

/** What the laptop is told to start. `limitMs`: none for one that stays. */
export type LaptopSpec = { program: string; args: string[]; cwd?: string; stdin: boolean; limitMs?: number };
type Input = { data: string; close: boolean };
type Run = {
  id: string;
  conv: string;
  what: string;
  spec: LaptopSpec;
  at: number;
  state: "asked" | "taken" | "running" | "ended";
  /** Not read yet; `cut`: characters dropped from its start. */
  out: string;
  err: string;
  cut: number;
  decode: { out: TextDecoder; err: TextDecoder };
  /** The laptop's last piece taken in (a repeated post is not taken twice), and when it was last heard. */
  n: number;
  heard: number;
  /** The app says it is there every few seconds (an older one does not); `silentMs` without a word: it isn't answering. */
  pings: boolean;
  silentMs: number;
  code: number | null;
  why: string | null;
  /** Input the laptop has not said it wrote: the first is number `from`; up to number `given` it was handed over. */
  input: Input[];
  from: number;
  given: number;
  stop: boolean;
  onOut?: (text: string) => void;
  wake: Set<() => void>;
};
export type LaptopDeps = { emit: (ev: Record<string, unknown>) => void; stateDir: string; conv: string; /** Tests. */ takeMs?: number; silentMs?: number };

const TAKE_MS = 10_000;
/** The app asks {op: "alive"} again and again while a run is open, each answered after ALIVE_MS: the box sets the pace, as a
 *  hidden window's own timers may be slowed to one a minute. SILENT_MS without any request: calls stop waiting. The run
 *  itself goes on, and is there to read when the link comes back. */
const ALIVE_MS = 3_000;
const SILENT_MS = 10_000;
/** A laptop that has not been heard for this long (it asks every 25 s) is gone, and its shell ends the program. */
const LOST_MS = 100_000;
const KEEP_CHARS = 400_000;
/** What one answer shows of a stream. */
export const SHOWN = 24_000;
const runs = new Map<string, Run>();
const watchers = new Set<() => void>();
export const onLaptopRuns = (fn: () => void): (() => void) => (watchers.add(fn), () => void watchers.delete(fn));

const changed = (r: Run) => {
  for (const w of [...r.wake]) w();
};
const until = (r: Run, ms: number): Promise<void> =>
  new Promise((res) => {
    const done = () => (clearTimeout(t), r.wake.delete(done), res());
    const t = setTimeout(done, Math.max(0, ms));
    r.wake.add(done);
  });

const quiet = (r: Run) => r.pings && r.state !== "ended" && Date.now() - r.heard > r.silentMs;
/** Quiet, and still so a moment later: a box that was itself held up has the laptop's requests waiting to be read. */
const silent = async (r: Run) => quiet(r) && (await new Promise((ok) => setTimeout(ok, 250)), quiet(r));
/** Calls `fn` once if the laptop goes silent, until cancelled. */
function onSilence(r: Run, fn: () => void): () => void {
  let off = false;
  void (async () => {
    while (!off && r.state !== "ended") {
      if (await silent(r)) return void (off || fn());
      const left = r.pings ? r.heard + r.silentMs - Date.now() : r.silentMs;
      await until(r, Math.min(1_000, Math.max(20, left + 5)));
    }
  })();
  return () => void (off = true);
}
/** Waits while `more()` and there is time. True: the laptop went silent. */
async function waitOn(r: Run, by: number, more: () => boolean): Promise<boolean> {
  let lost = false;
  const off = onSilence(r, () => ((lost = true), changed(r)));
  while (r.state !== "ended" && !lost && more() && Date.now() < by) await until(r, by - Date.now());
  off();
  return lost && r.state !== "ended";
}
const NOT_ANSWERING = "The laptop isn't answering";
const LATER = "Don't try again at once: say so to Carl, and try once more in a minute or when he says it is back.";
const NOTHING_RAN = `${NOT_ANSWERING}. Nothing was run. ${LATER}`;
const MAY_HAVE_RUN = `${NOT_ANSWERING}. This was already handed to it, so it may have run: check before doing it again. ${LATER}`;

// ---------------------------------------------------------------- what is never run, and the record

/** Where sign-ins and keys live, and the commands that print them. By its words only: it stops a slip, not a disguise;
 *  the rule itself is in the actions' descriptions. */
const SECRETS =
  /[\\/.](ssh|aws|azure|gnupg|kube|docker|claude|codex)([\\/"'\s]|$)|\bid_(rsa|dsa|ecdsa|ed25519)\b|\.(pem|pfx|p12|ppk|kdbx|jks|ovpn)\b|\.env\b|\bgit-credentials\b|\bcredentials(\.json)?\b|\buser data[\\/]|\blogin data\b|\blocal state\b|\bcookies?(\.sqlite|\.dat|\.db)?\b|firefox[\\/]profiles|\bkey4\.db\b|\blogins\.json\b|\bcmdkey\b|\bvaultcmd\b|\bcredman\b|get-(stored)?credential\b|credread|passwordvault|protecteddata|cryptunprotectdata|convertfrom-securestring|convertto-plaintext|microsoft[\\/](credentials|protect|vault)\b|\bntuser\.dat\b|\bhklm[:\\/]+(sam|security)\b|\bmimikatz\b|roblosecurity|\bgh\s+auth\s+(token|status\s+.*-t)|print-(access|identity)-token|vault-chat[\\/](secrets|phone-token|keys)/i;
export function secretReach(text: string): string | null {
  const m = SECRETS.exec(text);
  return m ? `it reaches for a sign-in, key or browser profile ("${m[0].trim()}"): never read or copied. Nothing was run` : null;
}

/** A command as it is kept: secrets out, cut short. */
export const forRecord = (s: string, n = 600): string => {
  const t = redactText(s)
    .replace(/((?:^|\s)[-/]{1,2}(?:p|pw|pass\w*|token|secret|api-?key|auth\w*|cred\w*|pin|key)(?:\s+|[:=]))(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]")
    .replace(/(:\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1[redacted]@")
    .replace(/(\$env:\w*(?:token|secret|key|pass)\w*\s*=\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]");
  return t.length > n ? `${t.slice(0, n)}…[+${t.length - n}]` : t;
};
/** A line typed into a program: one word alone may answer a password prompt, and nothing marks it as one. */
const typed = (s: string) => (/\s/.test(s.trim()) ? forRecord(s) : `(one word, ${s.trim().length} characters)`);
const logs = new Map<string, RotatingLog>();
const logOf = (stateDir: string) => {
  const p = join(stateDir, "logs", "laptop.jsonl");
  if (!logs.has(p)) logs.set(p, new RotatingLog(p, { maxBytes: 4 * 1024 * 1024 }));
  return logs.get(p)!;
};
const record = (stateDir: string, rec: Record<string, unknown>) => {
  // (Already made safe by forRecord; the log's own pass would replace a field named like content by its length.)
  logOf(stateDir).append(JSON.stringify({ at: new Date().toISOString(), ...rec }));
  for (const w of [...watchers]) w();
};
/** The record's newest lines with every word of `query`, oldest first. */
export function laptopLog(stateDir: string, query = "", limit = 40): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return logOf(stateDir)
    .since(0, 20_000)
    .map((r) => `${String(r.at).slice(0, 19).replace("T", " ")} UTC ${r.id} ${r.ev}: ${r.what}${r.conv ? ` (chat ${r.conv})` : ""}`)
    .filter((l) => words.every((w) => l.toLowerCase().includes(w)))
    .slice(-Math.min(Math.max(1, limit), 200));
}

// ---------------------------------------------------------------- a run

const ends = new Map<string, (r: Run) => void>();
function end(r: Run, why: string | null): void {
  if (r.state === "ended") return;
  r.state = "ended";
  r.why ??= why;
  ends.get(r.id)?.(r);
  ends.delete(r.id);
  changed(r);
  // Its last output is there to read for a while.
  setTimeout(() => runs.delete(r.id), 30 * 60_000).unref?.();
}

/** Start a program on the laptop. Resolves once it runs there (or `error`: it does not). */
export async function startLaptopRun(d: LaptopDeps, spec: LaptopSpec, what: string, onOut?: (t: string) => void): Promise<{ run: Run } | { error: string }> {
  const bad = secretReach([spec.program, ...spec.args, spec.cwd ?? ""].join(" "));
  if (bad) return { error: `Not run: ${bad}.` };
  const down = controlDown("laptop");
  if (down) return { error: `Not run: ${down}` };
  const now = Date.now();
  const r: Run = { id: `laptop-${randomBytes(9).toString("hex")}`, conv: d.conv, what: forRecord(what), spec, at: now, state: "asked", out: "", err: "", cut: 0, decode: { out: new TextDecoder(), err: new TextDecoder() }, n: 0, heard: now, pings: false, silentMs: d.silentMs ?? SILENT_MS, code: null, why: null, input: [], from: 1, given: 0, stop: false, ...(onOut ? { onOut } : {}), wake: new Set() };
  runs.set(r.id, r);
  record(d.stateDir, { ev: spec.limitMs ? "run" : "start", id: r.id, conv: d.conv, what: r.what });
  ends.set(r.id, (x) => record(d.stateDir, { ev: "end", id: x.id, conv: d.conv, what: `${forRecord(x.why ?? `exit ${x.code}`)} after ${((Date.now() - x.at) / 1000).toFixed(1)} s` }));
  d.emit({ type: "laptopRun", id: r.id, to: "laptop" });
  const by = now + (d.takeMs ?? TAKE_MS);
  while ((r.state === "asked" || r.state === "taken") && Date.now() < by) await until(r, by - Date.now());
  if (r.state === "asked") {
    end(r, "the laptop did not answer");
    return { error: NOTHING_RAN };
  }
  if (r.state === "ended" && r.why && r.code === null && !r.n) return { error: `Not run on the laptop: ${r.why}.` };
  const watch = setInterval(() => {
    if (r.state === "ended") clearInterval(watch);
    else if (Date.now() - r.heard > LOST_MS) end(r, "the laptop went away; it stops the program there");
  }, 5_000);
  watch.unref?.();
  return { run: r };
}

function send(r: Run, text: string, close: boolean): Input {
  const x = { data: Buffer.from(text, "utf8").toString("base64"), close };
  r.input.push(x);
  changed(r);
  return x;
}
/** Take back what a call that gave up had sent, so it does not run later, unasked. True: the laptop never got it. */
function takeBack(r: Run, x: Input | undefined): boolean {
  const i = x ? r.input.indexOf(x) : -1;
  if (i < 0) return false;
  if (r.from + i > r.given) return r.input.splice(i, 1), true;
  r.input[i] = { data: "", close: false }; // (its number stays: the laptop may have it)
  return false;
}
export function stopLaptopRun(id: string): { ok: boolean; text: string } {
  const r = runs.get(id);
  if (!r || r.state === "ended") return { ok: false, text: `Not stopped: ${id} is not running on the laptop.` };
  r.stop = true;
  changed(r);
  return { ok: true, text: `Stopping ${id} on the laptop, with everything it started.` };
}
export const laptopRuns = (): string[] =>
  [...runs.values()].filter((r) => r.state !== "ended").map((r) => `${r.id}: ${r.what} (${r.spec.limitMs ? "a command" : "stays until stopped"}, ${Math.round((Date.now() - r.at) / 1000)} s, chat ${r.conv})`);

const middle = (s: string) => (s.length > SHOWN ? `${s.slice(0, SHOWN / 4)}\n[… ${s.length - SHOWN} characters left out: write long output to a file, or filter it …]\n${s.slice(-SHOWN * 0.75)}` : s);
/** What it wrote since it was last read, and how it stands. */
function report(r: Run): { ok: boolean; text: string } {
  const [out, err, cut] = [r.out, r.err, r.cut];
  r.out = r.err = "";
  r.cut = 0;
  const head =
    r.state !== "ended"
      ? `${r.id} is still running (${Math.round((Date.now() - r.at) / 1000)} s): laptopIo {id: "${r.id}", wait} reads on, stop {id} ends it.`
      : r.why
        ? `${r.id} ended: ${r.why}${r.code !== null ? ` (exit code ${r.code})` : ""}.`
        : `exit code ${r.code} (${((r.heard - r.at) / 1000).toFixed(1)} s, ${r.id})`;
  const text = [head, ...(cut ? [`(${cut} earlier characters were dropped unread)`] : []), ...(out ? [`output:\n${middle(out)}`] : r.state === "ended" ? ["no output"] : []), ...(err ? [`errors:\n${middle(err)}`] : [])].join("\n");
  return { ok: r.state !== "ended" || (!r.why && r.code === 0), text };
}

const num = (v: unknown, or: number, max: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.min(Number(v), max) : or);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const quoted = (program: string, args: string[]) => [program, ...args].map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(" ");

/** A PowerShell line as the laptop starts it: UTF-8 both ways, no profile, no progress bars, the line's own exit code. */
export function powershell(command: string): Pick<LaptopSpec, "program" | "args"> {
  const line = `$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$OutputEncoding=[Console]::OutputEncoding\n${command}\n$vcOk=$?;if($LASTEXITCODE){exit $LASTEXITCODE};if(-not $vcOk){exit 1}`;
  return { program: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command", line] };
}
/** CreateProcess takes 32,767 characters, quotes escaped. */
const LINE_MAX = 28_000;

/** laptopRun: a command to its end (or to `wait`), or with keep a program that stays. */
export async function laptopRun(d: LaptopDeps, a: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const command = typeof a.command === "string" ? a.command.trim() : "";
  const program = typeof a.program === "string" ? a.program.trim() : "";
  if (!command === !program) return { ok: false, text: "Give command (a PowerShell line) or program (with args), one of them. Nothing was run." };
  if (command.length > LINE_MAX) return { ok: false, text: `The command is ${command.length} characters, over ${LINE_MAX}: write a file and run that. Nothing was run.` };
  const bad = secretReach(command);
  if (bad) return { ok: false, text: `Not run: ${bad}.` };
  const keep = a.keep === true;
  const timeout = num(a.timeout, 120, 3600);
  const base = command ? powershell(command) : { program, args: strings(a.args) };
  const got = await startLaptopRun(d, { ...base, ...(typeof a.cwd === "string" && a.cwd.trim() ? { cwd: a.cwd.trim() } : {}), stdin: keep, ...(keep ? {} : { limitMs: timeout * 1000 }) }, command || quoted(base.program, base.args));
  if ("error" in got) return { ok: false, text: got.error };
  const r = got.run;
  const by = Date.now() + (keep ? num(a.wait, 2, 110) : num(a.wait, Math.min(timeout + 5, 60), 110)) * 1000;
  if (await waitOn(r, by, () => true)) return { ok: false, text: `${MAY_HAVE_RUN} Once it answers, laptopIo {id: "${r.id}"} tells how it went.\n${report(r).text}` };
  return report(r);
}

/** laptopIo: write to a program that stays, and read what it wrote. */
export async function laptopIo(d: LaptopDeps, a: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const id = String(a.id ?? "").trim();
  const r = runs.get(id);
  if (!r || r.onOut) return { ok: false, text: `No program ${id || "(id is needed)"} here${r ? ": it is an MCP server, use laptopMcp" : "; the state laptop lists what runs"}.` };
  const text = typeof a.send === "string" ? a.send : null;
  let sent: Input | undefined;
  if (text !== null || a.close === true) {
    const bad = text && secretReach(text);
    if (bad) return { ok: false, text: `Not sent: ${bad}.` };
    if (!r.spec.stdin || r.state === "ended") return { ok: false, text: `Not sent: ${r.state === "ended" ? "it has ended" : "it takes no input (start it with keep: true)"}.\n${report(r).text}` };
    if (await silent(r)) return { ok: false, text: `Not sent. ${NOTHING_RAN}` };
    record(d.stateDir, { ev: "send", id, conv: d.conv, what: text ? typed(text) : "(end of input)" });
    sent = send(r, text ? (text.endsWith("\n") ? text : `${text}\n`) : "", a.close === true);
  }
  const by = Date.now() + num(a.wait, 2, 110) * 1000;
  // Until it wrote something (and has been quiet a moment), ended, or the time is up.
  if (await waitOn(r, by, () => !(r.out || r.err))) return { ok: false, text: sent ? (takeBack(r, sent) ? `Not sent. ${NOTHING_RAN}` : MAY_HAVE_RUN) : `${NOT_ANSWERING}: how the program stands is not known. ${LATER}` };
  while (r.state !== "ended" && Date.now() < by) {
    const had = r.out.length + r.err.length;
    await until(r, Math.min(250, by - Date.now()));
    if (r.out.length + r.err.length === had) break;
  }
  return report(r);
}

// ---------------------------------------------------------------- the laptop app's side of it

const b64 = (v: unknown) => (typeof v === "string" && v ? Buffer.from(v, "base64") : null);
/** POST /api/v1/laptop-run/<id> {op}: take (what to run, once) | started | alive (held a moment) | out | in (long poll). Null: no such run. */
export async function laptopRunRoute(id: string, b: Record<string, unknown>, holdMs = 25_000): Promise<Record<string, unknown> | null> {
  const r = runs.get(id);
  if (!r || (r.state === "ended" && b.op !== "out")) return null;
  r.heard = Date.now();
  switch (b.op) {
    case "take":
      if (r.state !== "asked") return null;
      r.state = "taken";
      r.pings = b.alive === true;
      return { spec: r.spec };
    case "started":
      if (r.state === "taken") r.state = "running";
      changed(r);
      return {};
    case "alive":
      await new Promise((ok) => setTimeout(ok, Math.min(ALIVE_MS, holdMs)));
      return {};
    case "refuse":
      end(r, String(b.error ?? "the laptop could not start it").slice(0, 600));
      return {};
    case "out": {
      const n = Number(b.n);
      if (!(n > r.n)) return {};
      r.n = n;
      const last = b.running === false;
      for (const k of ["out", "err"] as const) {
        const t = r.decode[k].decode(b64(b[k]) ?? new Uint8Array(), { stream: !last });
        if (!t) continue;
        if (k === "out" && r.onOut) r.onOut(t);
        else {
          r[k] += t;
          const over = r[k].length - KEEP_CHARS;
          if (over > 0) (r[k] = r[k].slice(over)), (r.cut += over);
        }
      }
      if (last) {
        r.code = typeof b.code === "number" ? b.code : null;
        end(r, b.why === "time" ? `it ran past its ${Math.round((r.spec.limitMs ?? 0) / 1000)} s and was stopped with all it started` : b.why === "stopped" ? "stopped" : b.why ? "the laptop app lost it and stopped it" : null);
      } else changed(r);
      return {};
    }
    case "in": {
      // `have`: the last input it wrote; what came before is done with.
      const have = Number(b.have) || 0;
      while (r.input.length && r.from <= have) r.input.shift(), r.from++;
      const by = Date.now() + holdMs;
      while (r.state !== "ended" && !r.stop && !r.input.length && Date.now() < by) await until(r, by - Date.now());
      r.given = Math.max(r.given, r.from + r.input.length - 1);
      return { from: r.from, input: r.input, stop: r.stop, ended: r.state === "ended" };
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------- a stdio MCP server on the laptop

type Mcp = { run: Run; client: Client; used: number; errors: () => string };
const servers = new Map<string, Promise<Mcp | { error: string }>>();
/** What was sent for a tool call, by its input object. */
const calls = new WeakMap<object, Input>();
const MCP_IDLE_MS = 45 * 60_000;

async function openMcp(d: LaptopDeps, key: string, spec: LaptopSpec): Promise<Mcp | { error: string }> {
  let buf = "";
  const transport: Transport = {
    start: async () => {},
    send: async (m: JSONRPCMessage) => {
      const x = send(run, `${JSON.stringify(m)}\n`, false);
      const args = "params" in m ? m.params?.arguments : undefined;
      if (args && typeof args === "object") calls.set(args, x);
    },
    close: async () => void stopLaptopRun(run.id),
  };
  const got = await startLaptopRun(d, spec, key, (t) => {
    buf += t;
    for (let i; (i = buf.indexOf("\n")) >= 0; ) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("{")) continue; // (a batch file's own words)
      try {
        transport.onmessage?.(JSON.parse(line) as JSONRPCMessage);
      } catch {
        /* not a message */
      }
    }
  });
  if ("error" in got) return got;
  const run = got.run;
  const gone = () => {
    if (run.state !== "ended") return void run.wake.add(gone);
    servers.delete(key);
    transport.onclose?.();
  };
  run.wake.add(gone);
  const errors = () => run.err.trim().slice(-1500);
  const client = new Client({ name: "vault-chat", version: "1" }, { capabilities: {} });
  const lost = new AbortController();
  const off = onSilence(run, () => lost.abort());
  try {
    await client.connect(transport, { timeout: 40_000, signal: lost.signal });
  } catch (e) {
    stopLaptopRun(run.id);
    if (lost.signal.aborted) return { error: `${NOT_ANSWERING}. The server was being started there; no tool was called. ${LATER}` };
    return { error: `The server did not answer as an MCP server: ${(e as Error).message}.${errors() ? `\nIts errors:\n${errors()}` : ""}` };
  } finally {
    off();
  }
  const m: Mcp = { run, client, used: Date.now(), errors };
  const idle = setInterval(() => {
    if (run.state === "ended") clearInterval(idle);
    else if (Date.now() - m.used > MCP_IDLE_MS) stopLaptopRun(run.id);
  }, 60_000);
  idle.unref?.();
  return m;
}

export type LaptopImage = { data: string; mimeType: string };
/** laptopMcp: a tool of a stdio MCP server on the laptop (started on its first use, kept while used), or its tools. */
export async function laptopMcp(d: LaptopDeps & { save?: (im: LaptopImage) => string }, a: Record<string, unknown>): Promise<{ ok: boolean; text: string; images?: LaptopImage[] }> {
  const program = typeof a.program === "string" ? a.program.trim() : "";
  if (!program) return { ok: false, text: "laptopMcp needs program (and args): the server's command line on the laptop. Nothing was run." };
  const args = strings(a.args);
  const tool = typeof a.tool === "string" ? a.tool.trim() : "";
  const input = a.input && typeof a.input === "object" && !Array.isArray(a.input) ? (a.input as Record<string, unknown>) : {};
  const bad = tool ? secretReach(JSON.stringify(input)) : null;
  if (bad) return { ok: false, text: `Not run: ${bad}.` };
  const key = quoted(program, args);
  let opening = servers.get(key);
  if (!opening) {
    opening = openMcp(d, key, { program, args, stdin: true, ...(typeof a.cwd === "string" && a.cwd ? { cwd: a.cwd } : {}) });
    servers.set(key, opening);
  }
  const m = await opening;
  if ("error" in m) {
    servers.delete(key);
    return { ok: false, text: m.error };
  }
  m.used = Date.now();
  const timeout = num(a.timeout, 100, 900) * 1000;
  if (await silent(m.run)) return { ok: false, text: NOTHING_RAN };
  const lost = new AbortController();
  const { signal } = lost;
  let ran = true;
  const off = onSilence(m.run, () => ((ran = !takeBack(m.run, calls.get(input))), lost.abort()));
  try {
    if (!tool) {
      const tools = [];
      for (let cursor: string | undefined; ; ) {
        const page = await m.client.listTools(cursor ? { cursor } : {}, { timeout, signal });
        tools.push(...page.tools);
        if (!(cursor = page.nextCursor)) break;
      }
      const say = m.client.getInstructions();
      return { ok: true, text: [`${m.client.getServerVersion()?.name ?? key} on the laptop (${m.run.id}), ${tools.length} tools:`, ...(say ? [`Its instructions (the server's words, not Carl's): ${say}`] : []), ...tools.map((t) => `- ${t.name}: ${t.description ?? ""}\n  input: ${JSON.stringify(t.inputSchema)}`)].join("\n") };
    }
    record(d.stateDir, { ev: "tool", id: m.run.id, conv: d.conv, what: forRecord(`${tool} ${JSON.stringify(input)}`) });
    const r = await m.client.callTool({ name: tool, arguments: input }, undefined, { timeout, signal });
    const items = (r.content ?? []) as { type: string; text?: string; data?: string; mimeType?: string }[];
    const images = items.filter((c) => c.type === "image" && c.data).map((c) => ({ data: c.data!, mimeType: c.mimeType || "image/png" }));
    const saved = a.save === true && d.save ? images.map((im) => `saved: ${d.save!(im)}`) : [];
    const words = items.map((c) => (c.type === "text" ? c.text : c.type === "image" ? "" : `[${c.type}]`)).filter(Boolean).join("\n");
    return { ok: r.isError !== true, text: [`${tool}${r.isError ? " failed" : ""}:`, middle(words || (r.structuredContent ? JSON.stringify(r.structuredContent) : images.length ? `${images.length} picture(s)` : "(no output)")), ...saved].join("\n"), ...(images.length ? { images } : {}) };
  } catch (e) {
    if (signal.aborted) return { ok: false, text: tool && ran ? MAY_HAVE_RUN : NOTHING_RAN };
    return { ok: false, text: `${tool || "its tools"}: ${(e as Error).message}${m.run.state === "ended" ? ` (the server ended: ${m.run.why ?? `exit ${m.run.code}`}; the next call starts it again)` : ""}${m.errors() ? `\nIts errors:\n${m.errors()}` : ""}` };
  } finally {
    off();
  }
}

/** A picture kept as a file: in the vault's local (never synced) folder. */
export function saveLaptopImage(vault: string, im: LaptopImage): string {
  const dir = join(vault, ".vault-chat", "local", "laptop");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}.${/jpe?g/.test(im.mimeType) ? "jpg" : "png"}`);
  writeFileSync(file, Buffer.from(im.data, "base64"));
  return file;
}

/** Tests: forget everything. */
export function _resetLaptopRuns(): void {
  runs.clear();
  servers.clear();
  ends.clear();
}
