// Auth, /poll continuity across a restart, and starting without a key.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { join } from "node:path";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmp, cleanup, git, makeVault, makeKeyStore, startServer, type Running } from "./helpers";

const TOKEN = "canary-phone-token-1111";

describe("auth", () => {
  let home: string;
  let srv: Running;
  beforeAll(async () => {
    home = tmp();
    const vault = makeVault(join(home, "vault"));
    mkdirSync(join(vault, "clips"));
    writeFileSync(join(vault, "clips", "proof.webm"), Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256)));
    writeFileSync(join(vault, "clips", "big.mp4"), Buffer.alloc(9 * 1024 * 1024));
    writeFileSync(join(vault, "clips", "media.html"), '<video src="proof.webm" controls></video><video><source src="big.mp4"></video><audio src="gone.mp3"></audio>');
    writeFileSync(join(vault, "clips", "page.html"), '<!doctype html><html><head><link rel="stylesheet" href="/app-styles.css"></head><body><div class="rounded-xl bg-card">hi</div></body></html>');
    const secrets = await makeKeyStore(join(home, "secrets"), { "service.claude-code": "sk-ant-oat01-canary" });
    srv = await startServer({ home, vault, secrets, token: TOKEN });
  });
  afterAll(async () => {
    await srv?.stop();
    cleanup(home);
  });

  const status = async (h: Record<string, string>, path = "/notifications") => (await fetch(srv.base + path, { headers: h })).status;
  // What `tailscale serve` adds when it proxies a tailnet request to 127.0.0.1.
  const viaServe = { "x-forwarded-for": "100.64.0.7", "x-forwarded-host": "thinkbox.tailbb647d.ts.net", "x-forwarded-proto": "https" };

  it("direct loopback is allowed", async () => {
    expect(await status({})).toBe(200);
  });
  it("through tailscale serve with the allowed login is allowed", async () => {
    expect(await status({ ...viaServe, "tailscale-user-login": "carwilson0929@gmail.com" })).toBe(200);
    expect(await status({ ...viaServe, "tailscale-user-login": "CarWilson0929@gmail.com" })).toBe(200);
  });
  it("a different tailnet login is refused", async () => {
    expect(await status({ ...viaServe, "tailscale-user-login": "mallory@example.com" })).toBe(401);
  });
  it("proxied with no identity (tagged device / funnel) is refused", async () => {
    expect(await status(viaServe)).toBe(401);
  });
  it("the phone token still works (header, cookie, query)", async () => {
    expect(await status({ ...viaServe, "x-vault-token": TOKEN })).toBe(200);
    expect(await status({ ...viaServe, cookie: `a=b; vc_token=${TOKEN}` })).toBe(200);
    expect(await status(viaServe, `/notifications?token=${TOKEN}`)).toBe(200);
    expect(await status({ ...viaServe, "x-vault-token": "wrong" })).toBe(401);
  });
  it("token-free shell routes stay open", async () => {
    expect(await status(viaServe, "/phone")).toBe(200);
    expect(await status(viaServe, "/manifest.webmanifest")).toBe(200);
    expect(await status(viaServe, "/health")).toBe(200);
  });
  it("/api/v1/health requires auth like everything else", async () => {
    expect(await status(viaServe, "/api/v1/health")).toBe(401);
    expect(await status({}, "/api/v1/health")).toBe(200);
  });
  it("/api/v1/alert accepts loopback without a token", async () => {
    const r = await fetch(srv.base + "/api/v1/alert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Update failed", body: "rolled back", tag: "vault-chat-update" }),
    });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.ok).toBe(true);
    expect(j.sent).toBe(0); // no push subscriptions in the temp home
  });
  it("/api/v1/vault/file: a file's current bytes, inside the vault only, behind auth", async () => {
    const get = (p: string, h: Record<string, string> = {}) => fetch(`${srv.base}/api/v1/vault/file?path=${encodeURIComponent(p)}`, { headers: h });
    const r = await get("notes/ideas.md");
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.path).toBe("notes/ideas.md");
    expect(Buffer.from(j.base64, "base64").toString("utf8")).toBe("- an idea\n");
    expect((await get("../outside.md")).status).toBe(403);
    expect((await get(join(home, "phone-token"))).status).toBe(403);
    expect((await get(".git/config")).status).toBe(403);
    expect((await get("notes/missing.md")).status).toBe(404);
    expect((await get("notes/ideas.md", viaServe)).status).toBe(401);
  });
  it("/file streams a film far over the old limits: any part at once, open-ended ranges bounded, the box's memory flat", async () => {
    const at = join(home, "vault", "clips", "film.mp4");
    const size = 300 * 1024 * 1024;
    writeFileSync(at, "HEAD");
    truncateSync(at, size);
    const fd = openSync(at, "r+");
    writeSync(fd, "TAIL", size - 4);
    closeSync(fd);
    const url = `${srv.base}/file?path=clips/film.mp4`;
    const part = async (range: string) => {
      const r = await fetch(url, { headers: { range } });
      return { status: r.status, range: r.headers.get("content-range"), bytes: Buffer.from(await r.arrayBuffer()) };
    };
    const rss = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${srv.proc.pid}/status`, "utf8"))![1]) / 1024;
    const before = rss();
    const first = await part("bytes=0-");
    expect([first.status, first.range, first.bytes.length, first.bytes.subarray(0, 4).toString()]).toEqual([206, `bytes 0-${8 * 1048576 - 1}/${size}`, 8 * 1048576, "HEAD"]);
    expect((await part("bytes=-4")).bytes.toString()).toBe("TAIL");
    expect((await part(`bytes=${size - 4}-`)).bytes.toString()).toBe("TAIL");
    // Whole (a download): every byte, none of it kept.
    let got = 0;
    for await (const c of (await fetch(url)).body as unknown as AsyncIterable<Uint8Array>) got += c.length;
    expect(got).toBe(size);
    expect(rss() - before).toBeLessThan(150);
    // Where it is, without its bytes; too large for the route that sends a file whole, which says so.
    const json = async (q: string) => { const r = await fetch(`${srv.base}/api/v1/vault/file?path=${q}`); return { status: r.status, ...(await r.json()) }; };
    expect(await json("clips/film.mp4&stat=1")).toMatchObject({ status: 200, size });
    expect(await json("clips/film.mp4")).toMatchObject({ status: 413, error: "Too large to show: 300 MB, and the most is 25 MB." });
    expect((await fetch(`${srv.base}/file?path=clips/none.mp4`)).status).toBe(404);
    expect((await fetch(`${srv.base}/file?path=../secrets`)).status).toBe(403);
    expect((await fetch(`${srv.base}/file?path=.git/config`)).status).toBe(403);
    expect((await fetch(url, { headers: viaServe })).status).toBe(401);
    rmSync(at);
  });
  it("/api/v1/vault/file?have=: whether the box's copy is news to a disk with that text (server/fileNews.ts)", async () => {
    const vault = join(home, "vault"), at = "news.md";
    const ask = async (have?: string) => (await (await fetch(`${srv.base}/api/v1/vault/file?path=${at}${have ? `&have=${have}` : ""}`)).json()).news;
    const put = (text: string) => (writeFileSync(join(vault, at), text), git(vault, "add", at), git(vault, "commit", "-q", "-m", text), git(vault, "rev-parse", `HEAD:${at}`).trim());
    const older = put("- one\n"), sent = put("- one\n- two\n"), typedSince = "1".repeat(40);
    expect(await ask(sent)).toBe(true); // the same text
    git(vault, "update-ref", "refs/remotes/hub/master", "HEAD");
    expect(await ask()).toBeUndefined();
    expect(await ask(typedSince)).toBe(false); // his own save, come round
    expect(await ask(older)).toBe(false);
    put("- one\n- two\n- the agent's\n");
    expect(await ask(sent)).toBe(true);
    expect(await ask(typedSince)).toBe(false);
  });
  it("/api/v1/vault/file keeps denial/not-found status without host paths or filesystem errors", async () => {
    const vault = join(home, "vault");
    const outside = join(home, "PRIVATE_SENTINEL");
    writeFileSync(outside, "VC_FAKE_SECRET");
    symlinkSync(outside, join(vault, "outside-link"));
    symlinkSync(join(home, "PRIVATE_SENTINEL-missing"), join(vault, "dangling-link"));
    const denied = join(vault, "denied.txt"); writeFileSync(denied, "VC_FAKE_SECRET"); chmodSync(denied, 0);
    try {
      for (const [path, status] of [["../PRIVATE_SENTINEL", 403], ["outside-link", 403], ["dangling-link", 404], ["missing.txt", 404], ["denied.txt", process.platform === "win32" ? 200 : 403]] as const) {
        if (process.platform === "win32" && path === "denied.txt") continue;
        const response = await fetch(`${srv.base}/api/v1/vault/file?path=${encodeURIComponent(path)}`);
        expect(response.status).toBe(status);
        const body = await response.text();
        expect(body).not.toMatch(/PRIVATE_SENTINEL|VC_FAKE_SECRET|ENOENT|EACCES|EPERM|stack/);
        expect(body).not.toContain(home);
        if (status !== 200) expect(JSON.parse(body).error).toBeTruthy();
      }
    } finally { chmodSync(denied, 0o600); }
  });
  it("/file: a video in the chat is served as video, with byte ranges (Safari plays only from a server that answers them)", async () => {
    const get = (h: Record<string, string> = {}) => fetch(`${srv.base}/file?path=${encodeURIComponent("clips/proof.webm")}`, { headers: h });
    const whole = await get();
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("video/webm");
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect((await whole.arrayBuffer()).byteLength).toBe(1000);
    const part = await get({ range: "bytes=100-199" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 100-199/1000");
    const b = Buffer.from(await part.arrayBuffer());
    expect([b.length, b[0], b[99]]).toEqual([100, 100, 199]);
    const tail = await get({ range: "bytes=-10" });
    expect(tail.headers.get("content-range")).toBe("bytes 990-999/1000");
    const open = await get({ range: "bytes=995-" });
    expect(open.headers.get("content-range")).toBe("bytes 995-999/1000");
    expect((await get({ range: "bytes=2000-" })).status).toBe(416);
    expect((await fetch(`${srv.base}/file?path=clips/proof.webm`, { headers: viaServe })).status).toBe(401);
  });
  it("/file inline=1: a page's video beside it is embedded as data:, a too-big one becomes a hand-off placeholder", async () => {
    const doc = await (await fetch(`${srv.base}/file?path=clips/media.html&inline=1`)).text();
    expect(doc).toContain(`<video src="data:video/webm;base64,${Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256)).toString("base64")}"`);
    expect(doc).toContain('<source src="about:blank#vc-media=big.mp4">');
    expect(doc).toContain("vc-page-media");
    expect(doc).toContain('<audio src="gone.mp3">');
  });
  it("/file: a vault .html never runs as the box; inline=1 gets the app's styles, a strict CSP and size reports", async () => {
    const plain = await fetch(`${srv.base}/file?path=clips/page.html`);
    expect(plain.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
    const inline = await fetch(`${srv.base}/file?path=clips/page.html&inline=1&theme=light`);
    expect(inline.status).toBe(200);
    const csp = inline.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/^sandbox allow-scripts; default-src 'none'/);
    expect(csp).not.toMatch(/allow-same-origin/);
    const doc = await inline.text();
    expect(doc).not.toContain('href="/app-styles.css"');
    expect(doc).toMatch(/<style data-vc-app-styles>[\s\S]*\.rounded-xl/);
    expect(doc).toContain('[data-theme="light"]');
    expect(doc).toContain("vc-inline-html-size");
    expect(doc).toContain('"light"');
    expect((await fetch(`${srv.base}/file?path=clips/page.html&inline=1`, { headers: viaServe })).status).toBe(401);
    // The stylesheet itself: public (it is the app's CSS), fonts inlined.
    const css = await fetch(`${srv.base}/app-styles.css`, { headers: viaServe });
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);
    const text = await css.text();
    expect(text).toMatch(/font-family:'Inter'[^}]*data:font\/woff2/);
    expect(text).toContain("--background");
  });
  it("laptop perf: authenticated read/write, no native claim from a phone token, invalid/oversized samples rejected", async () => {
    const path = "/api/v1/laptop-perf";
    const b = { schema: 1, version: "0.7.25", revision: "b".repeat(40), session: "browserfixture", surface: "browser", runtime: "browser", runtimeVersion: "130.0", eventTiming: false, clockQuantumMs: null, startupTemperature: "unknown", samples: [{ at: new Date().toISOString(), metric: "ctrl-k-key", method: "double-raf-estimate", durationMs: 18.125, startPoint: "event" }] };
    const post = (body: unknown, headers = {}) => fetch(srv.base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    expect(await status(viaServe, path)).toBe(401);
    expect((await post(b, viaServe)).status).toBe(401);
    expect((await post({ ...b, surface: "tauri-production" }, { ...viaServe, "x-vault-token": TOKEN })).status).toBe(403);
    expect((await post({ ...b, samples: Array(33).fill(b.samples[0]) })).status).toBe(400);
    expect((await post({ ...b, text: "never retained" })).status).toBe(400);
    expect((await post(b)).status).toBe(200);
    const got = await (await fetch(srv.base + path)).json();
    expect(got.batches).toEqual([expect.objectContaining({ ...b, nativeTransport: false })]);
  });
  it("/api/v1/board/log and /api/v1/diag: an app batch lands in the box's log and comes back in the diag window, redacted, behind auth", async () => {
    const post = (h: Record<string, string> = {}) =>
      fetch(srv.base + "/api/v1/board/log", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (iPad)", ...h },
        body: JSON.stringify({ session: "s9", events: [{ at: new Date().toISOString(), ev: "save.fail", status: 503, error: "Bearer sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }] }),
      });
    expect((await post(viaServe)).status).toBe(401);
    expect(await (await post()).json()).toEqual({ ok: true, n: 1 });
    expect((await fetch(srv.base + "/api/v1/diag", { headers: viaServe })).status).toBe(401);
    const d = await (await fetch(srv.base + "/api/v1/diag?minutes=5")).json();
    expect(d.minutes).toBe(5);
    expect(d.app).toEqual([expect.objectContaining({ ev: "save.fail", status: 503, ua: "iPad", session: "s9" })]);
    expect(JSON.stringify(d)).not.toContain("sk-or-v1-aaaa");
    expect(JSON.stringify(d)).not.toContain(TOKEN);
  });
  it("/api/v1/board/log with source voice: the laptop's voice lines land in voice.jsonl, redacted, and in the diag window", async () => {
    const post = (h: Record<string, string> = {}) =>
      fetch(srv.base + "/api/v1/board/log", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (Windows NT 10.0)", ...h },
        body: JSON.stringify({
          source: "voice",
          device: "laptop",
          session: "v7",
          events: [
            { at: new Date().toISOString(), ev: "voice dropout", cause: "network", lost: 18, concealed: 27000, rttMs: 80, contexts: ["running"], output: "Speakers (Realtek(R) Audio)" },
            { at: new Date().toISOString(), ev: "voice closed", reason: "error", message: "token sk-or-v1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb rejected" },
          ],
        }),
      });
    expect((await post(viaServe)).status).toBe(401);
    expect(await (await post()).json()).toEqual({ ok: true, n: 2 });
    const d = await (await fetch(srv.base + "/api/v1/diag?minutes=5")).json();
    expect(d.voice).toEqual(expect.arrayContaining([expect.objectContaining({ ev: "voice dropout", cause: "network", lost: 18, ua: "Windows", device: "laptop", session: "v7" })]));
    expect(d.app.some((x: { ev: string }) => x.ev.startsWith("voice dropout"))).toBe(false);
    expect(JSON.stringify(d.voice)).not.toContain("sk-or-v1-bbbb");
  });
});

describe("/poll cursors (the restart itself: convlogServer.test.ts)", () => {
  it("a cursor from the future comes back at once with the real one", async () => {
    const home = tmp();
    const vault = makeVault(join(home, "vault"));
    const secrets = await makeKeyStore(join(home, "secrets"), { "service.claude-code": "sk-ant-oat01-canary" });
    const srv = await startServer({ home, vault, secrets });
    try {
      const t0 = Date.now();
      const r = await (await fetch(`${srv.base}/poll?after=999999999`)).json();
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(r.next).toBeLessThan(999999999);
    } finally {
      await srv.stop();
      cleanup(home);
    }
  });
});

describe("missing key", () => {
  // The box starts without a key so the laptop's Settings → Box can send one
  // (POST /api/v1/keys); health says so.
  it("starts without a Claude sign-in, says so, and never logs other keys", async () => {
    const home = tmp();
    const vault = makeVault(join(home, "vault"));
    const secrets = await makeKeyStore(join(home, "secrets"), { "api.anthropic": "sk-ant-canary" });
    const srv = await startServer({ home, vault, secrets });
    try {
      expect(srv.proc.exitCode).toBeNull();
      // It says it cannot run turns, and there is one way to fix it now.
      expect(srv.logs()).toContain('has no "service.claude-code"');
      expect(srv.logs()).toContain("Sign in with Claude");
      expect(srv.logs()).not.toContain("sk-ant-canary");
      expect(srv.logs()).not.toContain("openrouter");
      const h = await (await fetch(`${srv.base}/api/v1/health`)).json();
      expect(h.hasKey).toBe(false);
      expect(h.keys).toEqual({ claudeCode: false });
      expect(h.keyNames).toEqual(["api.anthropic"]);
      // Nothing running: not busy (a live call counts: server/voiceBrain.ts activeVoiceSessions, tested there).
      // No background worker either (busy.workers: the updater waits for 0 before it restarts the box).
      expect(h.busy).toEqual({ runs: 0, agent: 0, voice: 0, workers: 0, resumesWork: true, keepsWork: false, inputs: 0, input: {} });
    } finally {
      await srv.stop();
      cleanup(home);
    }
  });

  it("starts when there is no key store at all", async () => {
    const home = tmp();
    const vault = makeVault(join(home, "vault"));
    const srv = await startServer({ home, vault, secrets: join(home, "nowhere") });
    try {
      expect(srv.proc.exitCode).toBeNull();
      expect(srv.logs()).toContain("key store not readable");
      expect(srv.logs()).toContain('has no "service.claude-code"');
    } finally {
      await srv.stop();
      cleanup(home);
    }
  });
});
