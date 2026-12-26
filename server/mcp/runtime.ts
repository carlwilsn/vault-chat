// Host-owned, revocable process capabilities. Only the pi extension receives
// the bootstrap over a private fd; no credential in argv/env/files or shell env.
// Loopback is a network address, NOT authority. External auth is a separate
// explicit binding policy using the same standard HTTP adapter/catalog.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createMcpHttpHandler, type HttpBinding } from "./http";

export type ProcessServices = {
  /** Native parent extension only; validates an existing conversation-owned wait target. */
  continuationWait?: (event: { kind: "job" | "delegate" | "wake"; id: string }) => Promise<boolean>;
  you?: (since: number | null) => Promise<{ text: string; until: number }>;
  /** Host-only filesystem policy callbacks, never HTTP services. */
  env?: () => Record<string, string>;
  fileWrite?: () => Promise<boolean>;
};
type Scope = { binding: HttpBinding; services: ProcessServices };
export type ProcessBootstrap = { url: string; authorization: string };

export class McpRuntime {
  private scopes = new Map<string, Scope>();
  private server: Server | null = null;
  private starting: Promise<void> | null = null;
  private handler: ReturnType<typeof createMcpHttpHandler> | null = null;
  private origin = "";

  private start(port = 0): Promise<void> {
    return this.starting ??= new Promise((resolve, reject) => {
      const server = createServer((req, res) => { void (async () => {
        if (req.url === "/mcp") return this.handler!(req, res);
        res.setHeader("Cache-Control", "no-store");
        if (req.headers.host !== this.origin.slice(7) || req.headers.origin !== undefined) { res.writeHead(403).end(); return; }
        const scope = this.scopes.get(String(req.headers.authorization ?? ""));
        if (!scope) { res.writeHead(401).end(); return; }
        // Not MCP resources/tools: these are enforced extension services only.
        if (req.method !== "POST") { res.writeHead(405).end(); return; }
        let bytes = 0;
        const chunks: Buffer[] = [];
        for await (const part of req) {
          const chunk = Buffer.from(part);
          bytes += chunk.length;
          if (bytes > 4096) { res.writeHead(413).end(); return; }
          chunks.push(chunk);
        }
        let body: any;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { res.writeHead(400).end(); return; }
        let result: unknown;
        if (req.url === "/context/you" && scope.services.you) {
          const n = body?.since;
          result = await scope.services.you(typeof n === "number" && Number.isFinite(n) ? n : null);
        }
        else if (req.url === "/context/continuation-wait" && scope.services.continuationWait) {
          result = { ok: ["job", "delegate", "wake"].includes(body?.kind) && typeof body?.id === "string" && body.id.length <= 200
            ? await scope.services.continuationWait({ kind: body.kind, id: body.id }) : false };
        }
        else { res.writeHead(404).end(); return; }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
      })().catch(() => { if (!res.headersSent) res.writeHead(503).end(); else res.end(); }); });
      this.server = server;
      server.requestTimeout = 15_000;
      server.headersTimeout = 10_000;
      // The last server's port, when a session of it is taken over; any other when something else has it by now.
      const failed = (e: Error) => { if (!port) return reject(e); port = 0; server.listen(0, "127.0.0.1"); };
      server.on("error", failed);
      server.once("listening", () => {
        server.off("error", failed);
        const host = `127.0.0.1:${(server.address() as { port: number }).port}`;
        server.unref();
        this.origin = `http://${host}`;
        this.handler = createMcpHttpHandler({ version: "1", allowedHosts: new Set([host]), bind: async (req) => this.scopes.get(String(req.headers.authorization ?? ""))?.binding ?? null });
        resolve();
      });
      server.listen(port, "127.0.0.1");
    });
  }

  /** `was`: the address a session taken over from the last server has. It is kept when its port is still free, so what
   *  already runs in that session (its workers hold on to the connection they started with) reaches this server by it. */
  async bind(binding: Omit<HttpBinding, "scopeId">, services: ProcessServices, was?: ProcessBootstrap | null): Promise<{ bootstrap: ProcessBootstrap; revoke: () => Promise<void>; refresh: () => Promise<boolean> }> {
    await this.start(Number(/^http:\/\/127\.0\.0\.1:(\d+)\/mcp$/.exec(was?.url ?? "")?.[1] ?? 0));
    const kept = was?.url === `${this.origin}/mcp` && /^Bearer [\w-]{43}$/.test(was.authorization) && !this.scopes.has(was.authorization);
    const authorization = kept ? was!.authorization : `Bearer ${randomBytes(32).toString("base64url")}`;
    const scopeId = randomUUID();
    this.scopes.set(authorization, { binding: { ...binding, scopeId }, services: { you: services.you, continuationWait: services.continuationWait } });
    return {
      bootstrap: { url: `${this.origin}/mcp`, authorization },
      revoke: async () => { this.scopes.delete(authorization); await this.handler?.revoke(scopeId); },
      /** The binding's catalog read again; its connected client told when it changed (mcp/tools.ts refreshTools). */
      refresh: async () => (await this.handler?.refresh(scopeId)) ?? false,
    };
  }

  async close(): Promise<void> {
    this.scopes.clear();
    await this.handler?.close();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  }
}
