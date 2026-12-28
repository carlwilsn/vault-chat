// The preview over a REAL folder (dev only; the scenario is `disk`, scenarios/disk.ts): its file commands act on a real
// directory, the apps in it (.apps) run on the box's own host, and with --cli and a sign-in (CLAUDE_CONFIG_DIR) the chat and
// Ctrl+K get real answers, which read the folder's notes and the web and write nothing. This is what the Mockup app runs
// (~/agent-work/vault-chat/bin/mockup). Nothing here is imported by the app.
//
//   node --import tsx preview/disk-bridge.ts --vault <dir> [--port 18990] [--cli <claude>]
//   VC_REALBOX=http://127.0.0.1:18990 VC_PREVIEW_BASES='{"disk":{"vaultName":"notes","dirs":[]}}' node preview/serve.mjs --port 18991
//
// Served: the vault's file commands (server/commands/fs.ts, the box's own ports, plus the few desktop ones), files as
// bytes, a long poll of changes made by anyone but the page (as the box's file_changed), the apps' routes, Ctrl+K through
// the box's own side threads (server/engine/claude/side.ts), and the chat. /mockup: whether answers are on, and how long
// ago he last wrote or asked something.
// --state <dir>: where the apps' switches are kept; --vaults '{"Research":"/dir"}': where a copy of an app may go.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { createSdkMcpServer, query, tool, type Query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { fsCommands } from "../server/commands/fs";
import { AppHost } from "../server/apps/host";
import { appsRoute } from "../server/apps/routes";
import { within } from "../server/apps/within";
import { ClaudeSideRuns } from "../server/engine/claude/side";
import { broughtText, sideDoc, voiceSideToolSpecs } from "../server/engine/engine";
import type { SideFrom, ToolAnswer } from "../server/engine/backend";
import { pdfPagesAnswer, pdfRead, webFetch } from "../server/engine/extraTools";
import { lookupAll } from "../server/engine/lookup";
import { chatAsText } from "../server/engine/sidePast";
import type { ChatsCtl } from "../server/model/chats";
import { pluginOfferTool } from "../server/pluginOffersTool";
import { ackShow, feedOpened, show } from "../server/show";
import { proposeEditSpec } from "../server/engine/proposeEdit";
import { ENGINE_ROLE_PROMPT, inlineSystemPrompt } from "../server/engine/prompt";
import { McpRuntime } from "../server/mcp/runtime";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1]! : d;
};
const VAULT = resolve(arg("vault") ?? ".");
const PORT = Number(arg("port", "18990"));
const CLI = arg("cli");
const STATE = resolve(arg("state", join(VAULT, "..", "disk-bridge-state"))!);
/** When he last wrote or asked something: the Mockup takes a new version only when he has stopped. */
let busy = 0;
if ([8848, 8857, 1497, 1498, 1499].includes(PORT)) throw new Error("that port is in use by the live box");
mkdirSync(VAULT, { recursive: true });
/** The vault's path as the page knows it (preview/runtime/boot.ts vaultPathFor). */
const PAGE = arg("page", "/home/carl/vaults/notes")!;

const toDisk = (p: unknown) => {
  const s = String(p ?? "");
  if (s !== PAGE && !s.startsWith(PAGE + "/")) throw `outside the test vault: ${s}`;
  const d = resolve(VAULT + s.slice(PAGE.length));
  if ((d !== VAULT && !d.startsWith(VAULT + "/")) || !within(VAULT, d)) throw `outside the test vault: ${s}`;
  return d;
};
const toPage = <T,>(v: T): T => {
  if (typeof v === "string") return (v.startsWith(VAULT) ? PAGE + v.slice(VAULT.length) : v) as T;
  if (Array.isArray(v) && typeof v[0] !== "number") return v.map(toPage) as T;
  if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "text" ? x : toPage(x)])) as T;
  return v;
};

/** The page's own writes, so the watch does not echo them back. */
const own = new Map<string, number>();
const changed: { n: number; rel: string }[] = [];
let n = 0;
const waiters = new Set<() => void>();
const touched = (rel: string) => {
  if (!rel || rel.startsWith(".git") || rel.endsWith(".tmp")) return;
  apps.changed(rel); // (every write, the page's own too: an app's state is what the file says)
  if (Date.now() - (own.get(rel) ?? 0) < 400) return;
  if (changed.length && changed[changed.length - 1]!.rel === rel && !waiters.size) return;
  changed.push({ n: ++n, rel });
  for (const w of [...waiters]) w();
};
// Each folder on its own: Node's recursive watch hears nothing more of a file once it was replaced by a rename (as apps save).
const watched = new Map<string, FSWatcher>();
function follow(dir: string, told: boolean): void {
  if (watched.has(dir) || /(^|\/)(\.git|node_modules)$/.test(dir)) return;
  try {
    const w = watch(dir, (_e, f) => {
      const p = join(dir, String(f ?? ""));
      if (!f) return;
      touched(relative(VAULT, p).replace(/\\/g, "/"));
      const is = lstatSync(p, { throwIfNoEntry: false });
      if (!is) for (const [d, x] of [...watched]) if (d === p || d.startsWith(p + "/")) x.close(), watched.delete(d); // (gone; one of its name may come again)
      if (is?.isDirectory() && !watched.has(p)) follow(p, true);
    });
    w.on("error", () => (w.close(), watched.delete(dir)));
    watched.set(dir, w);
    w.on("close", () => watched.get(dir) === w && watched.delete(dir));
    for (const k of readdirSync(dir, { withFileTypes: true })) {
      if (k.isDirectory()) follow(join(dir, k.name), told);
      else if (told) touched(relative(VAULT, join(dir, k.name)).replace(/\\/g, "/")); // written before its folder was followed
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[disk-bridge] watch:", e); }
}
setTimeout(() => follow(VAULT, false), 0); // (once the apps below are there)

const desktop: Record<string, (a: any) => unknown> = {
  path_exists: ({ path }) => existsSync(path),
  create_dir: ({ path }) => void mkdirSync(path, { recursive: true }),
  rename_path: ({ from, to }) => {
    if (existsSync(to)) throw `already exists: ${to}`;
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
    return null;
  },
  copy_path: ({ from, to }) => void cpSync(from, to, { recursive: true }),
  write_binary_file_unique: ({ dir, name, bytes }) => {
    mkdirSync(dir, { recursive: true });
    let p = join(dir, name);
    for (let i = 1; existsSync(p); i++) p = join(dir, name.replace(/(\.[^.]*)?$/, (e: string) => `-${i}${e}`));
    writeFileSync(p, Buffer.from(bytes));
    return p;
  },
};
const PATHS = ["path", "from", "to", "dir", "vault", "cwd"];
function disk(cmd: string, args: Record<string, any>): unknown {
  const a = { ...args };
  for (const k of PATHS) if (typeof a[k] === "string") a[k] = toDisk(a[k]);
  if (/^(write|delete|edit|rename|copy)/.test(cmd)) busy = Date.now();
  for (const k of ["path", "from", "to"]) if (a[k] && /^(write|delete|edit|rename|copy)/.test(cmd)) own.set(relative(VAULT, a[k]), Date.now());
  const fn = desktop[cmd] ?? fsCommands[cmd];
  if (!fn) throw `not a file command: ${cmd}`;
  return toPage(fn(a as never)) ?? null;
}

// ---- answers
const signedIn = !!CLI && !!process.env.CLAUDE_CONFIG_DIR;
const OFF = "Answers aren't switched on in this mockup.";
const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => k === "CLAUDE_CONFIG_DIR" || !/^CLAUDE|^ANTHROPIC|KEY|TOKEN|SECRET/.test(k)));
/** Ctrl+K: the box's own side threads, as engine.sideStart opens one with no conversation behind it. */
const said1 = (text: string, ok = true): ToolAnswer => ({ ok, text });
/** What reaches the page as the box's own feed would (Show, the screen's layout, a new chat). */
const signals: { n: number; ev: Record<string, unknown> }[] = [];
const emit = (ev: Record<string, unknown>) => {
  signals.push({ n: ++n, ev });
  for (const w of [...waiters]) w();
};
feedOpened(VAULT, "laptop"); // (the page is his laptop here)
const place = (p?: string) => (p && p.toLowerCase() !== "main" ? p : undefined);
/** Ctrl+K's tools, the box's own code for each; a chat it starts is made in the page. */
const sideTool = async (_c: string | null, name: string, a: any, signal?: AbortSignal, from?: SideFrom): Promise<ToolAnswer> => {
  try {
    if (name === "Show") return await show({ vault: VAULT, device: "laptop", beside: !!from, emit }, a);
    if (name === "Lookup") return said1(await lookupAll(VAULT, a));
    if (name === "PdfRead") return said1(await pdfRead(VAULT, a));
    if (name === "PdfPages") return { ok: true, ...(await pdfPagesAnswer(VAULT, a)) };
    if (name === "WebFetch") return said1(await webFetch(a, signal));
    if (CHAT && a?.plugin === "box:history" && a.action === "transcript") return said1(searchChat(String(a.args?.query ?? "")));
    if (name === "PluginRead" || name === "PluginAct") {
      const start = async (text: string, p?: string) => (emit({ type: "preview_chat", text: from?.about ? `${text}\n\n${from.about}` : text, project: place(p) }), said1(`Started a new chat${place(p) ? ` in ${p}` : ""}.`));
      const chats = new Proxy({ self: "main", start } as Record<string, unknown>, { get: (t, k) => t[k as string] ?? (async () => said1("not in this mockup", false)) }) as unknown as ChatsCtl;
      return await pluginOfferTool({ vault: VAULT, stateDir: STATE, emit, chats, conv: "main" }, name, a);
    }
    return said1("not in this mockup", false);
  } catch (e) {
    return said1(String((e as Error)?.message ?? e), false);
  }
};
/** --chat <file>: the messages of a long chat behind every box, told as one too long to fork is (server/engine/sidePast.ts). */
const CHAT: { role: string; content: string }[] | null = arg("chat") ? JSON.parse(readFileSync(arg("chat")!, "utf8")) : null;
const PAST = CHAT ? chatAsText(CHAT as never, "main") : undefined;
const searchChat = (q: string) => CHAT!.filter((m) => q.toLowerCase().split(/\s+/).every((w) => m.content.toLowerCase().includes(w))).slice(-12).reverse().map((m) => `${m.role === "user" ? "Carl" : "You"}: ${m.content.slice(0, 360)}`).join("\n") || `No match for "${q}"`;
const sides = new ClaudeSideRuns({ cli: () => CLI!, env, mcp: new McpRuntime(), handlers: () => ({ sideTool }) as never, sessionOf: () => null, log: console.error });
async function sideStart(b: Record<string, any>) {
  const images = (Array.isArray(b.images) ? b.images : []).filter((u: unknown) => typeof u === "string" && u.startsWith("data:image/"));
  const doc = b.editable ? sideDoc(b.doc, VAULT) : undefined;
  const hostTools = b.kind === "inline" ? [...voiceSideToolSpecs(true), ...(b.editable ? [proposeEditSpec] : [])] : [];
  const open = (Array.isArray(b.open) ? b.open : []).flatMap((d: object) => sideDoc({ ...d, whole: true }, VAULT) ?? []);
  // He opened the box or began a follow-up: get ready, ask nothing (engine.sideStart does the same).
  const start = async (o: never) => (b.warm === true ? (sides.warm(o), { id: "", v: 0 }) : sides.start(o));
  const s = await start({ kind: b.kind ?? "ask", ...(b.side ? { side: String(b.side) } : {}), ...(b.kind === "once" ? { system: String(b.system ?? ""), ephemeral: true } : b.kind === "inline" ? { system: inlineSystemPrompt(VAULT) } : { instr: ENGINE_ROLE_PROMPT }), cwd: VAULT, model: "claude-opus-5-6", effort: "medium", tools: [], hostTools, sessionDir: "", text: String(b.text ?? ""), images, ...(doc ? { doc } : {}), ...(b.kind === "inline" ? { root: VAULT, open, about: String(b.about ?? ""), ...(PAST ? { past: PAST } : {}) } : {}) } as never);
  return { ok: true, id: s.id, v: s.v };
}

/** The chat: one session a conversation; its words, thoughts and tool calls as they come, one JSON line each. */
const sessions = new Map<string, string>();
const said = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const files = () => (readdirSync(VAULT, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !/(^|\/)\./.test(relative(VAULT, join(f.parentPath, f.name)))).map((f) => relative(VAULT, join(f.parentPath, f.name))));
const notes = () => createSdkMcpServer({ name: "notes", alwaysLoad: true, tools: [
  tool("List", "The files in his folder.", {}, async () => said(files().join("\n"))),
  tool("Read", "Read one of his notes.", { path: z.string() }, async ({ path }) => {
    const p = resolve(VAULT, path);
    return files().includes(relative(VAULT, p)) && within(VAULT, p) ? said(readFileSync(p, "utf8").slice(0, 60_000)) : { ...said(`No such file. There are:\n${files().join("\n")}`), isError: true };
  }),
] });
async function chat(b: { conv?: string; text?: string; brought?: object[] }, res: ServerResponse): Promise<void> {
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
  const out = (v: unknown) => void res.write(JSON.stringify(v) + "\n");
  if (!signedIn) return out({ type: "error", text: OFF }), void res.end();
  const conv = String(b.conv ?? "main"), had = sessions.get(conv);
  let q: Query | undefined;
  res.on("close", () => { if (!res.writableEnded) void q?.interrupt().catch(() => {}); });
  try {
    q = query({ prompt: [b.brought?.length ? broughtText(b.brought) : "", String(b.text ?? "")].filter(Boolean).join("\n\n"), options: {
      pathToClaudeCodeExecutable: CLI!, cwd: VAULT, env: env(), model: "claude-opus-5-6", settingSources: [], includePartialMessages: true, maxTurns: 24,
      systemPrompt: `${ENGINE_ROLE_PROMPT}\n\nHere you have two tools for his notes (List, Read) and the web. You cannot change his files from this chat: for that he selects text and presses Ctrl+K.`,
      tools: ["WebSearch", "WebFetch"], allowedTools: ["WebSearch", "WebFetch", "mcp__notes"], mcpServers: { notes: notes() }, ...(had ? { resume: had } : {}),
    } });
    for await (const m of q) {
      if ("session_id" in m && m.session_id) sessions.set(conv, m.session_id);
      if ("parent_tool_use_id" in m && m.parent_tool_use_id) continue;
      if (m.type === "stream_event") {
        const e = m.event as any;
        if (e.type === "content_block_delta" && e.delta.type === "text_delta") out({ type: "text", text: e.delta.text });
        if (e.type === "content_block_delta" && e.delta.type === "thinking_delta" && e.delta.thinking) out({ type: "thinking", text: e.delta.thinking });
        if (e.type === "content_block_stop") out({ type: "block" });
      } else if (m.type === "assistant") {
        for (const c of m.message.content) if (c.type === "tool_use") out({ type: "tool", id: c.id, name: c.name.replace(/^mcp__notes__/, ""), input: c.input });
      } else if (m.type === "user" && Array.isArray(m.message.content)) {
        for (const c of m.message.content) if (typeof c === "object" && c.type === "tool_result") out({ type: "result", id: c.tool_use_id, text: (Array.isArray(c.content) ? c.content.map((x: any) => x.text ?? "").join("\n") : String(c.content ?? "")).slice(0, 4000) });
      } else if (m.type === "result" && m.is_error) out({ type: "error", text: "result" in m ? String(m.result).slice(0, 300) : m.subtype });
    }
  } catch (e) { out({ type: "error", text: String((e as Error)?.message ?? e).slice(0, 300) }); }
  busy = Date.now();
  res.end();
}

const body = async (req: IncomingMessage) => {
  const c: Buffer[] = [];
  for await (const x of req) c.push(x as Buffer);
  return c.length ? JSON.parse(Buffer.concat(c).toString("utf8")) : {};
};
const json = (res: ServerResponse, status: number, v: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(v));
};
const MIME: Record<string, string> = { ".mp4": "video/mp4", ".webm": "video/webm", ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".mp3": "audio/mpeg" };

/** The vault's apps (server/apps/host.ts): real. */
const wrote = (paths: string[]) => {
  for (const rel of paths) (own.set(rel, Date.now()), changed.push({ n: ++n, rel }));
  for (const w of [...waiters]) w();
};
const apps = new AppHost({ vault: VAULT, stateDir: join(STATE, "apps"), wrote, log: console.error });
apps.start();
const VAULTS = JSON.parse(arg("vaults", "{}")!) as Record<string, string>;
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => (apps.close(), process.exit(0)));

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  try {
    if (url.pathname === "/disk") {
      const { cmd, args } = await body(req);
      try { return json(res, 200, { ok: disk(cmd, args) }); } catch (e) {
        // A file that is not there yet (a note never run has no results) is an answer, not a fault of the bridge.
        if (/^(read|list|edit|delete)_/.test(cmd) && typeof args?.path === "string" && !existsSync(toDisk(args.path))) return json(res, 200, { error: `not there: ${args.path}` });
        throw e;
      }
    }
    if (url.pathname === "/raw") {
      const p = toDisk(url.searchParams.get("path"));
      res.writeHead(200, { "content-type": MIME[extname(p).toLowerCase()] ?? "application/octet-stream" });
      return void res.end(readFileSync(p));
    }
    if (url.pathname === "/watch") {
      const after = Number(url.searchParams.get("after") ?? -1);
      if (after < 0) return json(res, 200, { n, paths: [] });
      if (n <= after) await new Promise<void>((r) => { const w = () => (waiters.delete(w), r()); waiters.add(w); setTimeout(w, 20_000); });
      return json(res, 200, { n, paths: [...new Set(changed.filter((c) => c.n > after).map((c) => c.rel))], signals: signals.filter((x) => x.n > after).map((x) => x.ev) });
    }
    if (url.pathname === "/api/v1/vault/file" && req.method === "GET") {
      const p = resolve(VAULT, url.searchParams.get("path") ?? "");
      if (!p.startsWith(VAULT + "/") || !within(VAULT, p) || !existsSync(p)) return json(res, 404, { error: "no such file" });
      const b = readFileSync(p);
      return json(res, 200, { path: relative(VAULT, p), size: b.length, mtimeMs: statSync(p).mtimeMs, base64: b.toString("base64") });
    }
    if (url.pathname === "/caps") return json(res, 200, ["/api/v1/vault/file", "/api/v2/live/", "/api/v2/apps/", "/api/v1/side", "/api/v1/show/"]);
    if (url.pathname === "/mockup") return json(res, 200, { answers: signedIn ? "on" : "off", quietFor: Math.round((Date.now() - busy) / 1000) });
    if (req.method === "POST" && /^\/(chat|api\/v1\/side)$/.test(url.pathname)) busy = Date.now();
    if (url.pathname === "/chat" && req.method === "POST") return void (await chat(await body(req), res));
    if (url.pathname === "/api/v1/side" && req.method === "POST") return signedIn ? json(res, 200, await sideStart(await body(req))) : json(res, 503, { error: OFF });
    const ack = /^\/api\/v1\/show\/([^/]+)\/ack$/.exec(url.pathname);
    if (ack) return json(res, 200, { ok: ackShow(decodeURIComponent(ack[1]!), await body(req)) });
    const m = /^\/api\/v1\/side\/([^/]+)(\/stop)?$/.exec(url.pathname);
    if (m?.[2]) return json(res, 200, { ok: await sides.stop(decodeURIComponent(m[1]!)) });
    if (m) { const s = await sides.poll(decodeURIComponent(m[1]!), Number(url.searchParams.get("after") ?? -1), 20_000); return s ? json(res, 200, s) : json(res, 404, { error: "that question is gone" }); }
    const ap = await appsRoute(apps, req.method ?? "GET", url.pathname, () => body(req), VAULTS);
    if (ap) return json(res, ap.status, ap.body);
    // A page in the vault, as the box admits it: only what every page has (no services asked, none given).
    if (url.pathname === "/api/v2/live/manifest") return json(res, 200, { caps: [], refused: [], hash: "preview" });
    if (url.pathname === "/api/v2/live/token") return json(res, 200, { token: "preview", exp: Date.now() + 3_600_000 });
    json(res, 404, { error: `the bridge has no ${url.pathname}` });
  } catch (e) {
    if (res.headersSent) return void res.end();
    json(res, 500, { error: typeof e === "string" ? e : String((e as Error)?.message ?? e) });
  }
}).listen(PORT, "127.0.0.1", () => console.log(`[disk-bridge] http://127.0.0.1:${PORT}  ${VAULT}`));
