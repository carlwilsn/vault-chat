// The tools address of a session taken over from the last server: kept while its port is free, a new one otherwise.
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpRuntime, type ProcessBootstrap } from "../mcp/runtime";

const up: McpRuntime[] = [];
const runtime = () => { const r = new McpRuntime(); up.push(r); return r; };
const bind = (r: McpRuntime, was?: ProcessBootstrap | null) => r.bind({ specs: [], call: async () => ({ ok: true, text: "" }) } as any, {}, was);
const answers = async (b: ProcessBootstrap) => {
  const c = new Client({ name: "t", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(b.url), { requestInit: { headers: { Authorization: b.authorization } } }));
  await c.close();
};
let other: Server | null = null;
afterEach(async () => { other?.close(); other = null; for (const r of up.splice(0)) await r.close(); });

describe("the tools address across servers", () => {
  it("is the last server's, for each session taken over; a new session gets its own credential there", async () => {
    const a = runtime(), one = (await bind(a)).bootstrap, two = (await bind(a)).bootstrap;
    await a.close();
    const b = runtime();
    expect((await bind(b, one)).bootstrap).toEqual(one);
    expect((await bind(b, two)).bootstrap).toEqual(two);
    const fresh = (await bind(b)).bootstrap;
    expect(fresh.url).toBe(one.url);
    expect(new Set([one.authorization, two.authorization, fresh.authorization]).size).toBe(3);
    for (const x of [one, two, fresh]) await answers(x);
  });

  it("is a new one, with a new credential, when something else has the port or this server is at another already", async () => {
    const a = runtime(), one = (await bind(a)).bootstrap;
    await a.close();
    other = createServer();
    await new Promise<void>((ok) => other!.listen(Number(new URL(one.url).port), "127.0.0.1", ok));
    const b = runtime(), got = (await bind(b, one)).bootstrap;
    expect(got.url).not.toBe(one.url);
    expect(got.authorization).not.toBe(one.authorization);
    await answers(got);
    const again = (await bind(b, one)).bootstrap;
    expect(again.url).toBe(got.url);
    expect(again.authorization).not.toBe(one.authorization);
  });
});
