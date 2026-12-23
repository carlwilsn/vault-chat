// POST /api/v2/dev-url (server/http.ts): a vault app on a dev server of the box (src/apps.ts, e.g. Mockup) asks where
// this device reaches it. Only who every other route lets in; only a localhost address; whether that port may be opened
// is the dev proxy's to say (server/test/devProxy.test.ts), for the asking vault. Real HTTP.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { freePort } from "./helpers";
import { _resetConvLogs, setFeedVaults } from "../convlog/log";
import { startHttpServer, type VaultScope } from "../http";

vi.mock("../../src-tauri/assets/phone.html", () => ({ default: "" }));
vi.mock("../../src-tauri/assets/voice.html", () => ({ default: "" }));
vi.mock("../../src-tauri/assets/icon-apple-touch.png", () => ({ default: "" }));
vi.mock("vc:phone-app", () => ({ default: {} }));

const TOKEN = "test-only-token";

describe("where a vault app on the box's dev server is", () => {
  const home = mkdtempSync(join(tmpdir(), "vc-devurl-"));
  const scope = (name: string, main: boolean): VaultScope => ({ name, path: join(home, name), bare: "", main });
  const A = scope("a", true), B = scope("b", false);
  const asked: [string, number][] = [];
  let srv: Server | undefined;
  let base = "";
  const post = async (url: unknown, o: { vault?: string; token?: string } = {}) => {
    const r = await fetch(`${base}/api/v2/dev-url${o.vault ? `?vault=${o.vault}` : ""}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "100.64.0.9", "X-Vault-Token": o.token ?? TOKEN }, body: JSON.stringify({ url }) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  beforeAll(async () => {
    for (const k of Object.keys(process.env)) if (k.startsWith("VC_")) delete process.env[k];
    for (const v of [A, B]) mkdirSync(v.path, { recursive: true });
    writeFileSync(join(home, "token"), TOKEN);
    _resetConvLogs();
    setFeedVaults(A.path, () => [A.path, B.path]);
    const voice = String(await freePort());
    for (const [k, v] of Object.entries({ VC_HOST: "127.0.0.1", VC_PORT: String(await freePort()), VC_VOICE_PORT: voice, VC_VOICE_PIPELINE_PORT: voice, VC_VOICE_PIPELINE: "off", VC_VAULT: A.path, VC_STATE_DIR: join(home, "state"), VC_TOKEN_FILE: join(home, "token"), VC_ALLOWED_LOGINS: "carl@example.test" })) vi.stubEnv(k, v);
    srv = await startHttpServer({
      health: async () => ({}), syncStatus: () => ({}), alert: async () => 0, onGitPushed: () => {},
      vault: (name) => (!name || name === "a" ? A : name === "b" ? B : null),
      vaultList: () => [A, B],
      engine: {
        devUrl: async (v: VaultScope, port: number) => (asked.push([v.name, port]), port === 18941 && v.name === "a" ? { origin: "https://box.example.ts.net:18941" } : { error: `nothing that StartJob started listens on port ${port}`, down: true }),
      } as any,
    });
    base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    if (srv) await new Promise<void>((resolve) => srv!.close(() => resolve()));
    _resetConvLogs();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("answers the address with its path kept, or that nothing runs there, for the asking vault", async () => {
    expect(await post("http://localhost:18941/after/?a=1&b=2")).toEqual({ status: 200, body: { url: "https://box.example.ts.net:18941/after/?a=1&b=2" } });
    expect(await post("http://localhost:18941/", { vault: "b" })).toMatchObject({ body: { down: true, error: expect.stringMatching(/18941/) } });
    expect(asked).toEqual([["a", 18941], ["b", 18941]]);
  });

  it("refuses anything but a localhost address, and anyone who is not let in", async () => {
    const n = asked.length;
    for (const u of ["https://example.com:18941/", "file:///etc/passwd", "http://192.168.1.4:80/", "", null]) expect((await post(u)).status).toBe(400);
    expect([401, 403]).toContain((await post("http://localhost:18941/", { token: "wrong" })).status);
    expect(asked.length).toBe(n);
  });
});
