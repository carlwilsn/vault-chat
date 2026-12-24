// The agent's dev servers on Carl's devices (server/devProxy.ts, Show's url/port): which ports are proxied (only a
// StartJob job's loopback port; never the server's own, never another service), the proxy's auth (the same as every
// route: Carl's tailnet login or the token), the token and identity taken off before the agent's server sees the
// request, websocket upgrades (hot reload) proxied both ways, and Show {url: "http://localhost:<port>"} reaching the
// laptop as the proxied address.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { tmp, cleanup, makeVault } from "./helpers";

const TOKEN = "test-token-not-a-secret-0123456789";
let dir: string;
let vault: string;

// Config is read once: the token file and the allowed login before anything imports server/auth.ts.
beforeAll(() => {
  dir = tmp("vc-dev-");
  vault = makeVault(join(dir, "vault"));
  writeFileSync(join(dir, "token"), TOKEN);
  process.env.VC_TOKEN_FILE = join(dir, "token");
  process.env.VC_ALLOWED_LOGINS = "carl@example.com";
  process.env.VC_VAULT = vault;
});
afterAll(() => cleanup(dir));

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

/** A dev server: echoes what it was sent; a websocket-ish upgrade that answers 101 and echoes bytes back upper-cased. */
function fakeDev(): { server: Server; seen: IncomingMessage[] } {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    if (req.url === "/page") {
      // A page that refuses framing, compressed when the browser allows it.
      const gz = String(req.headers["accept-encoding"] ?? "").includes("gzip");
      const html = `<!doctype html><html><head><title>Dev</title></head><body><iframe src="/before/"></iframe></body></html>`;
      res.writeHead(200, { "Content-Type": "text/html", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'", ETag: '"v1"', ...(gz ? { "Content-Encoding": "gzip" } : { "Content-Length": String(Buffer.byteLength(html)) }) });
      return res.end(gz ? gzipSync(html) : html);
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: `http://localhost:${(server.address() as AddressInfo).port}/landed` });
      return res.end();
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ url: req.url, host: req.headers.host, origin: req.headers.origin ?? null, cookie: req.headers.cookie ?? null, token: req.headers["x-vault-token"] ?? null, login: req.headers["tailscale-user-login"] ?? null }));
  });
  server.on("upgrade", (req, sock: Socket) => {
    seen.push(req);
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Seen-Host: ${req.headers.host}\r\nX-Seen-Origin: ${req.headers.origin}\r\nX-Seen-Url: ${req.url}\r\n\r\n`);
    sock.on("data", (b) => sock.write(b.toString().toUpperCase()));
  });
  return { server, seen };
}

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: IncomingMessage["headers"] }> {
  return new Promise((res, rej) => {
    const r = request({ host: "127.0.0.1", port, path, headers }, (m) => {
      let b = "";
      m.on("data", (c) => (b += c));
      m.on("end", () => res({ status: m.statusCode ?? 0, body: b, headers: m.headers }));
    });
    r.on("error", rej);
    r.end();
  });
}

/** An upgrade through the proxy: the 101 head, then what comes back for `send`. */
function upgrade(port: number, headers: Record<string, string>, send: string): Promise<{ head: string; echo: string }> {
  return new Promise((res, rej) => {
    const s = connect(port, "127.0.0.1", () => {
      const lines = ["GET /?token=vite-own-token HTTP/1.1", "Host: box.example.ts.net:5173", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Protocol: vite-hmr", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      s.write(lines.join("\r\n") + "\r\n\r\n");
    });
    let buf = "";
    let head = "";
    s.on("data", (c) => {
      buf += c.toString();
      if (!head && buf.includes("\r\n\r\n")) {
        head = buf.slice(0, buf.indexOf("\r\n\r\n"));
        buf = buf.slice(buf.indexOf("\r\n\r\n") + 4);
        if (!head.startsWith("HTTP/1.1 101")) {
          s.destroy();
          return res({ head, echo: "" });
        }
        s.write(send);
      }
      if (head && buf.length >= send.length) {
        s.destroy();
        res({ head, echo: buf });
      }
    });
    s.on("error", rej);
    setTimeout(() => rej(new Error("upgrade timed out")), 5000).unref();
  });
}

// Tailscale serve's request to the proxy: from loopback, with forwarding headers (so never "direct loopback").
const viaServe = { "X-Forwarded-For": "100.64.0.7", "X-Forwarded-Host": "box.example.ts.net:5173", "X-Forwarded-Proto": "https" };

describe("the proxy", () => {
  let dev: ReturnType<typeof fakeDev>;
  let devPort: number;
  let proxy: Server;
  let pPort: number;
  beforeAll(async () => {
    dev = fakeDev();
    devPort = await listen(dev.server);
    const { proxyServer } = await import("../devProxy");
    proxy = proxyServer({ host: "127.0.0.1", port: devPort });
    pPort = await listen(proxy);
  });
  afterAll(() => {
    proxy.close();
    dev.server.close();
  });

  it("refuses a request with neither Carl's tailnet login nor the token", async () => {
    const before = dev.seen.length;
    const r = await get(pPort, "/", viaServe);
    expect(r.status).toBe(401);
    expect(r.body).toMatch(/dev server on Carl's box/);
    // A login that is not his.
    expect((await get(pPort, "/", { ...viaServe, "Tailscale-User-Login": "someone@else.com" })).status).toBe(401);
    // A wrong token.
    expect((await get(pPort, "/", { ...viaServe, Cookie: "vc_token=nope" })).status).toBe(401);
    expect(dev.seen.length).toBe(before);
  });

  it("lets Carl in (tailnet login, token cookie, header or query) and never passes the token or his identity on", async () => {
    const byLogin = JSON.parse((await get(pPort, "/a?x=1", { ...viaServe, "Tailscale-User-Login": "carl@example.com" })).body);
    expect(byLogin).toMatchObject({ url: "/a?x=1", host: `localhost:${devPort}`, login: null, token: null });
    const byCookie = JSON.parse((await get(pPort, "/b", { ...viaServe, Cookie: `theme=dark; vc_token=${TOKEN}; other=1`, Origin: "https://box.example.ts.net:5173" })).body);
    expect(byCookie).toMatchObject({ url: "/b", cookie: "theme=dark; other=1", origin: `http://localhost:${devPort}` });
    const byHeader = JSON.parse((await get(pPort, "/c", { ...viaServe, "X-Vault-Token": TOKEN })).body);
    expect(byHeader.token).toBeNull();
    const byQuery = JSON.parse((await get(pPort, `/d?token=${TOKEN}&keep=2`, viaServe)).body);
    expect(byQuery.url).toBe("/d?keep=2");
  });

  it("lets the app frame a page (only the app), and tells the app where the framed page is", async () => {
    const carl = { ...viaServe, "Tailscale-User-Login": "carl@example.com" };
    const { APP_ORIGINS } = await import("../devProxy");
    // The app's pane frame: framable by the app's origins only, the script in its head, unencoded, length right.
    const framed = await get(pPort, "/page", { ...carl, "Sec-Fetch-Dest": "iframe", "Accept-Encoding": "gzip, br" });
    expect(framed.status).toBe(200);
    expect(framed.headers["x-frame-options"]).toBeUndefined();
    const csp = ([] as string[]).concat(framed.headers["content-security-policy"] ?? []).join(", ");
    expect(csp).toContain("default-src 'self'");
    expect(csp).not.toContain("frame-ancestors 'none'");
    expect(csp).toContain(`frame-ancestors 'self' ${APP_ORIGINS.join(" ")}`);
    expect(framed.headers["content-encoding"]).toBeUndefined();
    expect(framed.headers.etag).toBeUndefined();
    expect(Number(framed.headers["content-length"])).toBe(Buffer.byteLength(framed.body));
    expect(framed.body).toMatch(/^<!doctype html><html><head><script>\(function\(\)\{.*vcFrame.*<\/script><title>Dev<\/title>/s);
    expect(framed.body).toContain(`<iframe src="/before/"></iframe>`);
    // Opened on its own (a browser tab, a nested frame's fetch): untouched bytes, still framable only by the app.
    const plain = await get(pPort, "/page", { ...carl, "Accept-Encoding": "gzip" });
    expect(plain.headers["content-encoding"]).toBe("gzip");
    expect(plain.headers["x-frame-options"]).toBeUndefined();
    expect(([] as string[]).concat(plain.headers["content-security-policy"] ?? []).join(", ")).toContain("frame-ancestors 'self' http://tauri.localhost");
    // Not HTML: passed on as it was.
    const json = await get(pPort, "/x", { ...carl, "Sec-Fetch-Dest": "iframe" });
    expect(JSON.parse(json.body).url).toBe("/x");
  });

  it("puts the frame script after <head>, else after <html> or the doctype, else first; it runs only when the app frames the page", async () => {
    const { withFrameScript, frameScript } = await import("../devProxy");
    const tag = frameScript();
    expect(withFrameScript(`<!DOCTYPE html><html lang="en"><head data-x="1"><meta charset="utf-8">`)).toBe(`<!DOCTYPE html><html lang="en"><head data-x="1">${tag}<meta charset="utf-8">`);
    expect(withFrameScript(`<!doctype html><html><body>x`)).toBe(`<!doctype html><html>${tag}<body>x`);
    expect(withFrameScript(`<!doctype html><p>x`)).toBe(`<!doctype html>${tag}<p>x`);
    expect(withFrameScript(`<p>x`)).toBe(`${tag}<p>x`);
    // The script itself parses, and posts nothing from a top-level page or a frame the page nests.
    const body = tag.slice("<script>".length, tag.indexOf("</script>"));
    const posted: unknown[] = [];
    const win = (top: unknown, parent: unknown) => ({ top, parent, location: { href: "https://box.ts.net:1/", ancestorOrigins: ["http://tauri.localhost"] }, document: { title: "T", querySelector: () => null }, history: { pushState() {}, replaceState() {} }, addEventListener() {} });
    const app = { postMessage: (m: unknown, o: string) => posted.push([m, o]) };
    const run = (w: any) => new Function("window", "location", "document", "history", "addEventListener", body)(w, w.location, w.document, w.history, w.addEventListener);
    const alone: any = win(null, null);
    alone.top = alone;
    alone.parent = alone;
    run(alone);
    run(win(app, { postMessage: () => posted.push("nested") }));
    expect(posted).toEqual([]);
    const framedWin: any = win(app, app);
    run(framedWin);
    expect(posted).toEqual([[{ vcFrame: "at", url: "https://box.ts.net:1/", title: "T" }, "http://tauri.localhost"]]);
  });

  it("keeps a redirect to localhost on the proxied origin", async () => {
    const r = await get(pPort, "/redirect", { ...viaServe, "Tailscale-User-Login": "carl@example.com" });
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe("/landed");
  });

  it("proxies a websocket upgrade both ways (hot reload), Host and Origin as on the box", async () => {
    const r = await upgrade(pPort, { ...viaServe, "Tailscale-User-Login": "carl@example.com", Origin: "https://box.example.ts.net:5173" }, "update /src/App.tsx");
    expect(r.head).toMatch(/^HTTP\/1.1 101/);
    expect(r.head).toContain(`X-Seen-Host: localhost:${devPort}`);
    expect(r.head).toContain(`X-Seen-Origin: http://localhost:${devPort}`);
    // The dev server's own token (Vite's) is not ours: it goes through.
    expect(r.head).toContain("X-Seen-Url: /?token=vite-own-token");
    expect(r.echo).toBe("UPDATE /SRC/APP.TSX");
  });

  it("refuses an upgrade that is not Carl's", async () => {
    const r = await upgrade(pPort, viaServe, "x");
    expect(r.head).toMatch(/^HTTP\/1.1 401/);
  });
});

describe("which ports", () => {
  /** A fake /proc: a job's vite on 5173 (127.0.0.1), the server's own 8848 and a key-store-ish 9000 outside any job. */
  let links = true;
  let procs = 0;
  function fakeProc(): string {
    const p = join(dir, `proc-${++procs}`);
    mkdirSync(join(p, "net"), { recursive: true });
    const hdr = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    const row = (sl: number, local: string, st: string, inode: number) => `   ${sl}: ${local} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;
    // 127.0.0.1:5173 (0x1435) LISTEN, 127.0.0.1:8848 (0x2290) LISTEN, 127.0.0.1:9000 (0x2328) LISTEN, an established socket.
    writeFileSync(join(p, "net", "tcp"), hdr + row(0, "0100007F:1435", "0A", 111) + row(1, "0100007F:2290", "0A", 222) + row(2, "0100007F:2328", "0A", 333) + row(3, "0100007F:1436", "01", 444));
    // [::1]:3000 (0x0BB8) LISTEN by the job too.
    // [::1]:3000 (0x0BB8) LISTEN by the job too, and [::]:4173 (0x104D, every interface) by the job.
    writeFileSync(join(p, "net", "tcp6"), hdr + row(0, "00000000000000000000000001000000:0BB8", "0A", 555) + row(1, "00000000000000000000000000000000:104D", "0A", 666));
    const proc = (pid: number, cgroup: string, inodes: number[]) => {
      mkdirSync(join(p, String(pid), "fd"), { recursive: true });
      writeFileSync(join(p, String(pid), "cgroup"), cgroup);
      // An fd is a link to "socket:[inode]" (a dangling symlink makes the same readlink; Windows may not allow it).
      inodes.forEach((n, k) => {
        try {
          symlinkSync(`socket:[${n}]`, join(p, String(pid), "fd", String(k + 3)));
        } catch {
          links = false;
        }
      });
    };
    proc(10, "0::/user.slice/user-1000.slice/user@1000.service/app.slice/vc-job-vite-abc123.service\n", [111, 555, 666]);
    proc(20, "0::/user.slice/user-1000.slice/user@1000.service/app.slice/vault-chat-server.service\n", [222]);
    proc(30, "0::/system.slice/keystore.service\n", [333]);
    return p;
  }

  it("reads listening loopback sockets and the jobs processes belong to", async () => {
    const { listeners, jobPids } = await import("../devProxy");
    const p = fakeProc();
    const ls = listeners(p);
    expect(ls.map((l) => `${l.host}:${l.port}${l.all ? " (all)" : ""}`).sort()).toEqual(["127.0.0.1:4173 (all)", "127.0.0.1:5173", "127.0.0.1:8848", "127.0.0.1:9000", "::1:3000"]);
    expect([...jobPids(p).entries()]).toEqual([[10, "vite-abc123"]]);
  });

  it("maps a job's listening sockets to its ports (and nothing else's)", async (t) => {
    const { jobPorts } = await import("../devProxy");
    const p = fakeProc();
    if (!links) return t.skip();
    expect([...jobPorts(p).entries()].sort()).toEqual([
      [3000, { job: "vite-abc123", host: "::1" }],
      [4173, { job: "vite-abc123", host: "127.0.0.1", all: true }],
      [5173, { job: "vite-abc123", host: "127.0.0.1" }],
    ]);
  });

  it("knows a command that binds every interface, and says how to put it back on localhost", async () => {
    const { asksAllInterfaces, exposedNote, DEV_HOST_ENV } = await import("../devProxy");
    for (const c of ["npx vite --host 0.0.0.0 --port 5173", "vite --host", "npm run dev -- --host", "vite --host=0.0.0.0", "next dev -H 0.0.0.0", "python -m http.server --bind 0.0.0.0 8000", "vite --host :: && echo", "vite --host --port 5173"])
      expect([c, asksAllInterfaces(c)]).toEqual([c, true]);
    for (const c of ["npm run dev", "vite --host 127.0.0.1", "vite --host localhost --port 5173", "next dev -H 127.0.0.1", "echo --hostname-test"])
      expect([c, asksAllInterfaces(c)]).toEqual([c, false]);
    expect(exposedNote([])).toBe("");
    expect(exposedNote([5173])).toMatch(/Port 5173 listens on all interfaces .*without Carl's login.*--host 127\.0\.0\.1/);
    expect(DEV_HOST_ENV).toEqual({ HOST: "127.0.0.1" });
  });

  it("proxies only a port a job of this vault listens on; never the server's own, another service or another vault's job", async () => {
    const { DevProxies } = await import("../devProxy");
    const opened: number[] = [];
    const exposer = {
      open: async (port: number) => (opened.push(port), { origin: `https://box.example.ts.net:${port}` }),
      close: () => {},
    };
    const ports = () =>
      new Map([
        [5173, { job: "vite-abc123", host: "127.0.0.1" }],
        [8848, { job: "sneaky-1", host: "127.0.0.1" }],
      ]);
    const d = new DevProxies({ ports, exposer, refuse: [8848, 8857], auth: () => true });
    try {
      expect(await d.url(5173, new Set(["vite-abc123"]))).toEqual({ origin: "https://box.example.ts.net:5173", job: "vite-abc123" });
      // Asked again: the same proxy.
      expect(await d.url(5173, new Set(["vite-abc123"]))).toMatchObject({ origin: "https://box.example.ts.net:5173" });
      expect(opened).toEqual([5173]);
      // The server's own port, even were a job to listen there.
      expect(await d.url(8848, new Set(["sneaky-1"]))).toMatchObject({ error: expect.stringMatching(/server's own/) });
      // The key store, ssh, anything not started by StartJob.
      for (const p of [9000, 22, 7420]) expect(await d.url(p, new Set(["vite-abc123"]))).toMatchObject({ error: expect.stringMatching(/StartJob/) });
      // Another vault's job.
      expect(await d.url(5173, new Set(["other-job"]))).toMatchObject({ error: expect.stringMatching(/not this vault's/) });
      expect(await d.url(0, new Set())).toMatchObject({ error: expect.any(String) });
      expect(opened).toEqual([5173]);
    } finally {
      d.closeAll();
    }
  });

  it("a server restart with a live job: its port is reachable through the proxy again without a new Show", async () => {
    const { DevProxies } = await import("../devProxy");
    const dev = fakeDev();
    const devPort = await listen(dev.server);
    const ports = () => new Map([[devPort, { job: "vite-live", host: "127.0.0.1" }], [8848, { job: "vite-live", host: "127.0.0.1" }]]);
    // The tailnet side: port → the local proxy port tailscale serve forwards to.
    const served = new Map<number, number>();
    const exposer = { open: async (p: number, to: number) => (served.set(p, to), { origin: `https://box.example.ts.net:${p}` }), close: (p: number) => void served.delete(p) };
    const before = new DevProxies({ ports, exposer, refuse: [8848], auth: () => true });
    await before.url(devPort, new Set(["vite-live"]));
    // The server goes away (an update): its proxies and serve entries with it.
    before.closeAll();
    expect(served.size).toBe(0);
    // The new server starts; the job still runs. No Show: restore opens it again, and only the job's own port.
    const after = new DevProxies({ ports, exposer, refuse: [8848], auth: () => true });
    try {
      expect(await after.restore(new Set())).toEqual([]);
      expect(await after.restore(new Set(["vite-live"]))).toEqual([{ port: devPort, job: "vite-live", origin: `https://box.example.ts.net:${devPort}` }]);
      expect([...served.keys()]).toEqual([devPort]);
      const r = await get(served.get(devPort)!, "/after-restart", viaServe);
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toMatchObject({ url: "/after-restart", host: `localhost:${devPort}` });
      // Asked again (the next job tick): nothing new is opened.
      expect(await after.restore(new Set(["vite-live"]))).toEqual([]);
      // Still behind the same login as every route.
      const locked = new DevProxies({ ports, refuse: [8848], exposer: { open: async (p, to) => (served.set(p, to), { origin: `https://b:${p}` }), close: () => {} } });
      await locked.restore(new Set(["vite-live"]));
      expect((await get(served.get(devPort)!, "/", viaServe)).status).toBe(401);
      locked.closeAll();
    } finally {
      after.closeAll();
      dev.server.close();
    }
  });

  it("a port that failed to open waits a minute before restore tries it again", async () => {
    const { DevProxies } = await import("../devProxy");
    let tries = 0;
    const d = new DevProxies({
      ports: () => new Map([[5175, { job: "j2", host: "127.0.0.1" }]]),
      exposer: { open: async () => (tries++, { error: "port 5175 is already served" }), close: () => {} },
      auth: () => true,
    });
    expect(await d.restore(new Set(["j2"]))).toMatchObject([{ port: 5175, error: expect.stringMatching(/already served/) }]);
    expect(await d.restore(new Set(["j2"]))).toEqual([]);
    expect(tries).toBe(1);
    d.closeAll();
  });

  it("an app's program gets an address while it runs; its pages may reach it alone", async () => {
    const { DevProxies, PROGRAM_CSP } = await import("../devProxy");
    const dev = fakeDev(), port = await listen(dev.server), closed: number[] = [];
    let to = 0;
    const d = new DevProxies({ ports: () => new Map(), exposer: { open: async (p, at) => ((to = at), { origin: `https://b:${p}` }), close: (p) => void closed.push(p) }, refuse: [], auth: () => true });
    try {
      expect(await d.url(port, new Set())).toMatchObject({ error: expect.stringMatching(/nothing that StartJob started/) });
      expect(await d.lend(port, "a/app.html")).toMatchObject({ origin: `https://b:${port}` });
      expect(await d.url(port, new Set(["some-job"]))).toMatchObject({ error: expect.stringMatching(/not this vault/) });
      const r = await fetch(`http://127.0.0.1:${to}/page`);
      expect(r.headers.get("content-security-policy")).toContain(PROGRAM_CSP);
      expect(PROGRAM_CSP).toMatch(/default-src 'self'.*connect-src 'self'/);
      d.takeBack(port);
      expect(closed).toEqual([port]);
      expect(await d.url(port, new Set(["app:a/app.html"]))).toHaveProperty("error");
    } finally { d.takeBack(port); dev.server.close(); }
  });
  it("closes a proxy once its job no longer listens", async () => {
    const { DevProxies } = await import("../devProxy");
    const closed: number[] = [];
    let live = true;
    const d = new DevProxies({
      ports: () => (live ? new Map([[5174, { job: "j1", host: "127.0.0.1" }]]) : new Map()),
      exposer: { open: async (p) => ({ origin: `https://b:${p}` }), close: (p) => closed.push(p) },
      auth: () => true,
    });
    await d.url(5174, new Set(["j1"]));
    expect(d.list().map((x) => x.port)).toEqual([5174]);
    live = false;
    d.sweep();
    expect(d.list()).toEqual([]);
    expect(closed).toEqual([5174]);
  });

  it("knows a loopback address from any other", async () => {
    const { loopbackUrl } = await import("../devProxy");
    expect(loopbackUrl("http://localhost:5173/x?y=1#z")).toEqual({ port: 5173, path: "/x?y=1#z" });
    expect(loopbackUrl("http://127.0.0.1:3000")).toEqual({ port: 3000, path: "/" });
    expect(loopbackUrl("http://[::1]:8080/")).toEqual({ port: 8080, path: "/" });
    expect(loopbackUrl("http://localhost/")).toEqual({ port: 80, path: "/" });
    expect(loopbackUrl("https://example.com:5173/")).toBeNull();
    expect(loopbackUrl("file:///etc/passwd")).toBeNull();
  });
});

describe("Show of a localhost address", () => {
  it("opens the proxied address on the laptop and passes on why a port is refused", async () => {
    const { show, ackShow, feedOpened, resetPresence } = await import("../show");
    resetPresence();
    const leave = feedOpened(vault, "laptop");
    const emitted: Record<string, any>[] = [];
    const dev = async (port: number) => (port === 5173 ? { origin: "https://box.example.ts.net:5173" } : { error: `nothing that StartJob started listens on port ${port}` });
    const deps = { vault, emit: (ev: Record<string, unknown>) => emitted.push(ev), ackMs: { laptop: 3000 }, dev };
    try {
      const p = show(deps, { url: "http://localhost:5173/src/?q=1", where: "laptop" });
      // The laptop app opens it and acks (src/showOnLaptop.ts: the url in the browser).
      for (let i = 0; i < 50 && !emitted.length; i++) await new Promise((r) => setTimeout(r, 20));
      expect(emitted[0]).toMatchObject({ type: "show", to: "laptop", url: "https://box.example.ts.net:5173/src/?q=1", local: "http://localhost:5173/src/?q=1" });
      ackShow(emitted[0]!.id, { ok: true, landed: `opened ${emitted[0]!.url} in the browser` });
      const r = await p;
      expect(r.ok).toBe(true);
      expect(r.text).toContain("https://box.example.ts.net:5173/src/?q=1");

      const byPort = show(deps, { port: 5173, where: "laptop" });
      for (let i = 0; i < 50 && emitted.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
      expect(emitted[1]).toMatchObject({ url: "https://box.example.ts.net:5173/" });
      ackShow(emitted[1]!.id, { ok: true });
      expect((await byPort).ok).toBe(true);

      const no = await show(deps, { url: "http://localhost:8848/api/v1/health", where: "laptop" });
      expect(no.ok).toBe(false);
      expect(no.text).toMatch(/Not shown: nothing that StartJob started listens on port 8848/);
      expect(emitted.length).toBe(2);
    } finally {
      leave();
    }
  });
});

describe("tailscale serve's status", () => {
  it("counts its own ports and every foreground session's", async () => {
    const { servedPorts } = await import("../devProxy");
    const st = { TCP: { "443": { HTTPS: true } }, Web: {}, Foreground: { abc: { TCP: { "5173": { HTTPS: true } } } } };
    expect([...servedPorts(st)].sort()).toEqual([443, 5173]);
    expect([...servedPorts({})]).toEqual([]);
  });
});
