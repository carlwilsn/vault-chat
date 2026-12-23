// Real HTTP, real conversation ownership; synthetic bytes only, no engine/model.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { freePort } from "./helpers";
import { convLog, setFeedVaults, _resetConvLogs } from "../convlog/log";
import { startHttpServer, type VaultScope } from "../http";
import { ENGINE_ROLE_PROMPT } from "../engine/prompt";

// Unused bundled shell assets only: no route, ownership, filesystem or auth mocks.
vi.mock("../../src-tauri/assets/phone.html", () => ({ default: "" }));
vi.mock("../../src-tauri/assets/voice.html", () => ({ default: "" }));
vi.mock("../../src-tauri/assets/icon-apple-touch.png", () => ({ default: "" }));
vi.mock("vc:phone-app", () => ({ default: {} }));

describe("chat media follows its existing log owner, not the viewer or project name", () => {
  const home = mkdtempSync(join(tmpdir(), "vc-origin-"));
  // Deliberately non-semantic registration names; project-physics belongs to A.
  const A: VaultScope = { name: "backend-a", path: join(home, "a"), bare: "", main: true };
  const B: VaultScope = { name: "backend-b", path: join(home, "b"), bare: "", main: false };
  const rel = ".vault-chat/visuals/same.mp4";
  let srv: Server | undefined;
  let voice: Server | undefined;
  let base: string;
  beforeAll(async () => {
    for (const v of [A, B]) {
      mkdirSync(join(v.path, ".vault-chat/visuals"), { recursive: true });
      writeFileSync(join(v.path, rel), v === A ? "OWNER-A" : "VIEWER-B");
    }
    writeFileSync(join(home, "outside"), "OUTSIDE");
    symlinkSync(join(home, "outside"), join(A.path, ".vault-chat/visuals/escape.mp4"));
    _resetConvLogs();
    setFeedVaults(A.path, () => [A.path, B.path]);
    convLog(A.path).emit("project-physics", { type: "meta", patch: { title: "Physics", createdAt: 1 } });
    convLog(B.path).emit("other-chat", { type: "meta", patch: { title: "Other", createdAt: 1 } });
    voice = createServer((_req, res) => { res.writeHead(503); res.end(); });
    await new Promise<void>(resolve => voice!.listen(0, "127.0.0.1", resolve));
    const voicePort = String((voice.address() as { port: number }).port);
    vi.stubEnv("VC_HOST", "127.0.0.1");
    vi.stubEnv("VC_PORT", String(await freePort()));
    vi.stubEnv("VC_VOICE_PORT", voicePort);
    vi.stubEnv("VC_VOICE_PIPELINE_PORT", voicePort);
    vi.stubEnv("VC_VOICE_PIPELINE", "off");
    vi.stubEnv("VC_VAULT", A.path);
    vi.stubEnv("VC_TOKEN_FILE", join(home, "absent-fixture-token"));
    srv = await startHttpServer({
      health: async () => ({}), syncStatus: () => ({}), alert: async () => 0, onGitPushed: () => {},
      vault: name => !name ? A : [A, B].find(v => v.name === name) ?? null,
      vaultList: () => [A, B],
    });
    base = `http://127.0.0.1:${(srv.address() as {port:number}).port}`;
  });
  afterAll(async () => {
    if (srv) await new Promise<void>(resolve => srv!.close(() => resolve()));
    if (voice) await new Promise<void>(resolve => voice!.close(() => resolve()));
    setFeedVaults(A.path, () => [A.path]);
    _resetConvLogs();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const get = (p = rel, conv: string | null = "project-physics", vault = B.name, headers = {}) => {
    const q = new URLSearchParams({ path: p, vault, ...(conv === null ? {} : { convId: conv }) });
    return fetch(`${base}/api/v1/vault/file?${q}`, { headers });
  };
  const bytes = async (r: Response) => Buffer.from((await r.json()).base64, "base64").toString();
  it("same basename in both vaults: owner A bytes while viewing B, including replay", async () => {
    for (const viewer of [B.name, A.name, B.name]) expect(await bytes(await get(rel, "project-physics", viewer))).toBe("OWNER-A");
  });
  it("a chat's link asks where its file is (stat=1): the owner's path, whether the owner is the open vault, no bytes", async () => {
    const stat = async (p: string, vault: string) => {
      const r = await fetch(`${base}/api/v1/vault/file?${new URLSearchParams({ path: p, vault, convId: "project-physics", stat: "1" })}`);
      return { status: r.status, body: await r.json() };
    };
    const away = await stat(rel, B.name);
    expect(away.status).toBe(200);
    expect(away.body).toMatchObject({ path: rel, here: false });
    expect(away.body.base64).toBeUndefined();
    expect((await stat(rel, A.name)).body.here).toBe(true);
    expect(await stat("gone.pdf", A.name)).toMatchObject({ status: 404, body: { here: true } });
    expect((await stat("../outside", B.name)).status).toBe(403);
  });
  it("unrelated chats and ordinary viewer file reads keep their own scope", async () => {
    expect(await bytes(await get(rel, "other-chat"))).toBe("VIEWER-B");
    expect(await bytes(await get(rel, null))).toBe("VIEWER-B");
  });
  it("phone raw images use the same owner and retain range/MIME behavior", async () => {
    const q = new URLSearchParams({ path: rel, vault: B.name, convId: "project-physics" });
    const r = await fetch(`${base}/file?${q}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("video/mp4");
    expect(r.headers.get("accept-ranges")).toBe("bytes");
    expect(await r.text()).toBe("OWNER-A");
    const part = await fetch(`${base}/file?${q}`, { headers: { range: "bytes=1-3" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 1-3/7");
    expect(await part.text()).toBe("WNE");
    expect((await fetch(`${base}/file?${q}`, { headers: { range: "bytes=20-" } })).status).toBe(416);
    expect((await fetch(`${base}/file?${q}`, { headers: { "x-forwarded-for": "100.64.0.1" } })).status).toBe(401);
    q.set("convId", "missing");
    expect((await fetch(`${base}/file?${q}`)).status).toBe(404);
  });
  it("video reload and resumed ranges read fresh owner bytes, never the viewer's replacement", async () => {
    const path = ".vault-chat/visuals/reloaded.webm";
    const original = Buffer.from("OWNER-ORIGINAL-VIDEO");
    const replacement = Buffer.from("OWNER-REPLACED-VIDEO-WITH-AUDIO");
    writeFileSync(join(A.path, path), original);
    writeFileSync(join(B.path, path), "VIEWER-WRONG-VIDEO");
    const q = new URLSearchParams({ path, vault: B.name, convId: "project-physics" });
    const url = `${base}/file?${q}`;
    const first = await fetch(url);
    expect(first.headers.get("content-type")).toBe("video/webm");
    expect(Buffer.from(await first.arrayBuffer())).toEqual(original);
    expect(await bytes(await get(path))).toBe(original.toString());

    // Same URLs after an owner-side edit/reload: neither transport may reuse
    // stale bytes or resolve the identically named file in the viewing vault.
    writeFileSync(join(A.path, path), replacement);
    const reloaded = await fetch(url);
    expect(reloaded.status).toBe(200);
    expect(reloaded.headers.get("content-type")).toBe("video/webm");
    expect(Number(reloaded.headers.get("content-length"))).toBe(replacement.length);
    expect(Buffer.from(await reloaded.arrayBuffer())).toEqual(replacement);
    expect(await bytes(await get(path))).toBe(replacement.toString());
    for (const [range, start, end] of [
      ["bytes=6-12", 6, 12],
      ["bytes=13-", 13, replacement.length - 1],
      ["bytes=-5", replacement.length - 5, replacement.length - 1],
    ] as const) {
      const resumed = await fetch(url, { headers: { range } });
      expect(resumed.status).toBe(206);
      expect(resumed.headers.get("content-type")).toBe("video/webm");
      expect(resumed.headers.get("content-range")).toBe(`bytes ${start}-${end}/${replacement.length}`);
      expect(Number(resumed.headers.get("content-length"))).toBe(end - start + 1);
      expect(Buffer.from(await resumed.arrayBuffer())).toEqual(replacement.subarray(start, end + 1));
    }
    // A successful initial load grants no later unauthenticated range access.
    expect((await fetch(url, { headers: { range: "bytes=6-", "x-forwarded-for": "100.64.0.1" } })).status).toBe(401);
    rmSync(join(A.path, path));
    // The raw route's existing realpath boundary rejects a missing target as
    // 403; JSON reports 404. Both must fail closed, not serve VIEWER's copy.
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(url, { headers: { range: "bytes=6-" } })).status).toBe(403);
    expect((await get(path)).status).toBe(404);
  });
  it("project-cwd image is missing until written under the absolute conversation owner", async () => {
    const path = ".vault-chat/visuals/owned-plot.png";
    const checkout = join(home, "code-checkout");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    mkdirSync(join(checkout, ".vault-chat/visuals"), { recursive: true });
    // Reproduce the old relative write when Pi's cwd is a code checkout.
    writeFileSync(join(checkout, path), png);
    writeFileSync(join(B.path, path), "WRONG-VIEWER-BYTES");
    expect((await get(path)).status).toBe(404);
    expect((await get(join(checkout, path))).status).toBe(403);
    // Same owner-relative Markdown, now with the absolute owner destination.
    writeFileSync(join(A.path, path), png);
    for (const viewer of [B.name, A.name, B.name]) {
      const json = await get(path, "project-physics", viewer);
      expect(json.status).toBe(200);
      expect(Buffer.from((await json.json()).base64, "base64")).toEqual(png);
      const q = new URLSearchParams({ path, vault: viewer, convId: "project-physics" });
      const raw = await fetch(`${base}/file?${q}`);
      expect(raw.status).toBe(200);
      expect(raw.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await raw.arrayBuffer())).toEqual(png);
    }
  });
  it("visual instructions distinguish the absolute owner destination from cwd and relative Markdown", () => {
    expect(ENGINE_ROLE_PROMPT).not.toContain("Your working directory is his vault");
    expect(ENGINE_ROLE_PROMPT).toContain("absolute path under the conversation owner's vault");
    expect(ENGINE_ROLE_PROMPT).toContain("not the viewer vault or the project/thread cwd");
    expect(ENGINE_ROLE_PROMPT).toContain("![what it shows](.vault-chat/visuals/<short-name>.svg)");
  });
  it("does not fallback to a viewer's copy when the owner's file is absent", async () => {
    writeFileSync(join(B.path, ".vault-chat/visuals/viewer-only.mp4"), "WRONG");
    expect((await get(".vault-chat/visuals/viewer-only.mp4")).status).toBe(404);
  });
  it("auth, registered vaults, unknown owner, traversal, symlink and git boundaries remain closed", async () => {
    expect((await get(rel, "project-physics", B.name, { "x-forwarded-for": "100.64.0.1" })).status).toBe(401);
    expect((await get(rel, "project-physics", "unregistered")).status).toBe(404);
    expect((await get(rel, "not-a-chat")).status).toBe(404);
    for (const p of ["../outside", join(B.path, rel), ".git/config", ".vault-chat/visuals/escape.mp4"])
      expect((await get(p)).status).toBe(403);
  });

});
