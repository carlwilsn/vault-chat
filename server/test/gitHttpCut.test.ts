// A laptop that goes away in the middle of a sync (asleep, off the tailnet): the box's git for it ends, and a fetch it
// reads slowly never piles up in the server's memory.
import { afterAll, beforeAll, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { tmp, cleanup, git, sh, waitFor } from "./helpers";

const linux = process.platform === "linux"; // counts processes with ps
const big = randomBytes(40 * 1024 * 1024);
let root: string;
let bare: string;
let server: http.Server;
let port: number;
const was = { VC_VAULT: process.env.VC_VAULT, VC_BARE_REPO: process.env.VC_BARE_REPO };

/** This process's `git http-backend` children. */
const backends = () =>
  execFileSync("ps", ["-A", "-o", "ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.trim().startsWith(`${process.pid} `) && l.includes("http-backend")).length;

beforeAll(async () => {
  root = tmp("vccut-");
  bare = join(root, "v.git");
  const work = join(root, "v");
  sh(root, "git", ["init", "--bare", "-q", "-b", "master", bare]);
  git(bare, "config", "http.receivepack", "true");
  sh(root, "git", ["init", "-q", "-b", "master", work]);
  writeFileSync(join(work, "big.bin"), big);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "big");
  git(work, "push", "-q", bare, "master");
  process.env.VC_VAULT = work;
  process.env.VC_BARE_REPO = bare;
  const { handleGitHttp } = await import("../gitHttp");
  server = http.createServer((q, r) => handleGitHttp(q, r, new URL(q.url!, "http://x"), "t", () => {}));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as net.AddressInfo).port;
});

afterAll(() => {
  for (const [k, v] of Object.entries(was)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  server?.closeAllConnections();
  server?.close();
  cleanup(root);
});

function post(service: string, length: number, body: string): net.Socket {
  const c = net.connect(port, "127.0.0.1");
  c.on("error", () => {});
  c.write(`POST /git/v.git/${service} HTTP/1.1\r\nHost: x\r\nContent-Type: application/x-${service}-request\r\nContent-Length: ${length}\r\n\r\n${body}`);
  return c;
}

it.runIf(linux)("a push cut off half-way ends the box's git", async () => {
  const c = post("git-receive-pack", 100_000, "0000partial");
  await waitFor(() => backends() === 1, 5_000);
  c.destroy();
  await waitFor(() => backends() === 0, 5_000);
});

it.runIf(linux)("a fetch nobody reads waits in git, not in memory, and ends with its connection", async () => {
  const pkt = (x: string) => (x.length + 4).toString(16).padStart(4, "0") + x;
  const body = `${pkt(`want ${git(bare, "rev-parse", "master").trim()} side-band-64k ofs-delta\n`)}0000${pkt("done\n")}`;
  let held = 0;
  server.once("request", (_q, r: http.ServerResponse) => {
    const t = setInterval(() => (held = Math.max(held, r.writableLength)), 20);
    r.on("close", () => clearInterval(t));
  });
  const c = post("git-upload-pack", body.length, body);
  c.pause();
  await waitFor(() => held > 0, 5_000);
  await new Promise((r) => setTimeout(r, 1_500));
  expect(held).toBeLessThan(4 * 1024 * 1024);
  expect(backends()).toBe(1);
  c.destroy();
  await waitFor(() => backends() === 0, 5_000);
});

it("a whole clone over the same path brings every byte", async () => {
  const dst = join(root, "clone");
  // Not `sh`: it would block the server, which runs in this process.
  await promisify(execFile)("git", ["clone", "-q", `http://127.0.0.1:${port}/git/v.git`, dst]);
  expect(readFileSync(join(dst, "big.bin")).equals(big)).toBe(true);
});
