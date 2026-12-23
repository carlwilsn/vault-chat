// One worker cannot take the box down (2026-12-22: leaked browsers, 13 GB of swap, 40 minutes of crawl). What a gate can
// check without the user's systemd: the unit a chat gets, the prefix its commands run through, the words he reads, the
// test-browser launcher (server/deploy/test-browser.sh) with a stand-in for Chromium, and which browsers the sweep ends.
import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, tmp, waitFor } from "./helpers";
import { PREFIX_SOURCE, unitArgs } from "../engine/claude/relay";
import { endedText } from "../engine/claude/backend";
import { claudeCliEnv } from "../engine/claude/cliEnv";
import { dropProfile, isLeftBehind } from "../testBrowsers";

const LAUNCHER = join(__dirname, "..", "deploy", "test-browser.sh");

describe("a chat's memory limit", () => {
  it("bounds RAM and swap, and ends a command, never the unit", () => {
    const a = unitArgs("abc").join(" ");
    for (const p of ["MemoryMax=", "MemorySwapMax=", "OOMPolicy=continue", "DelegateSubgroup=cli"]) expect(a).toContain(p);
    for (const p of ["IOReadIOPSMax=", "IOWriteIOPSMax=", "IOReadBandwidthMax=", "IOWriteBandwidthMax="]) expect(a).toMatch(new RegExp(`${p}/\\S* \\d+M?( |$)`));
    // All chats together: a limit that ends something, not one that only slows everyone.
    const slice = readFileSync(join(__dirname, "..", "deploy", "vault-chat-sessions.slice"), "utf8");
    expect(slice).toMatch(/^MemoryHigh=infinity$/m);
    expect(slice).toMatch(/^MemorySwapMax=\d+G$/m);
  });

  it("says in one plain line what was ended and why", () => {
    expect(endedText({ cmd: "node  bench.ts\n --all", mb: 4200, limitMb: 6144, own: true })).toBe(
      "Ended a command: this chat's commands reached their 6 GB memory limit, and it was using the most (about 4.1 GB): node bench.ts --all. The chat and its other work kept running.",
    );
    expect(endedText({ cmd: "", mb: 900, limitMb: 6144, own: false })).toContain("all chats together");
  });

  it.skipIf(process.platform !== "linux")("runs a command as it is where no group can be made", () => {
    const dir = tmp();
    const file = join(dir, "command.sh");
    writeFileSync(file, PREFIX_SOURCE);
    const r = spawnSync("/bin/sh", [file, `printf '%s|' "it's" "a  b" $X; exit 3`], { encoding: "utf8", env: { PATH: process.env.PATH, X: "x", CLAUDE_CODE_SHELL: "/bin/sh", VC_TOOLS_GROUP: join(dir, "none"), VC_TOOLS_LABEL: join(dir, "label") } });
    cleanup(dir);
    expect([r.status, r.stdout, r.stderr]).toEqual([3, "it's|a  b|x|", ""]);
  });

  it("gives a chat's shells the launcher as `chromium`, and only the launcher", () => {
    const env = (b?: string) => claudeCliEnv({ processEnv: { PATH: "/bin", ...(b ? { VC_HEADLESS_BROWSER: b } : {}) }, configDir: "/c", token: null, keys: {} });
    expect(env("/s/bin/test-browser/chromium")).toMatchObject({ PATH: "/s/bin/test-browser:/bin", CHROMIUM: "/s/bin/test-browser/chromium" });
    expect(env().PATH).toBe("/bin");
    expect(env("/usr/bin/chromium").PATH).toBe("/bin");
  });
});

describe("the sweep for browsers that went around the launcher", () => {
  const p = (o: object) => ({ ppid: 917, parent: "systemd", unit: "0::/u/vault-chat-sessions.slice/vc-session-1.service/tools/c9", args: ["/nix/store/x/libexec/chromium/chromium", "--headless=new"], ...o });
  it("takes a chat's headless browser whose starter is gone, and nothing else", () => {
    expect(isLeftBehind(p({}))).toBe(true);
    expect(isLeftBehind(p({ unit: "0::/u/app.slice/app-org.chromium.Chromium-81341.scope" }))).toBe(true);
    expect(isLeftBehind(p({ ppid: 5000, parent: "node" }))).toBe(false);
    expect(isLeftBehind(p({ unit: "0::/u/app.slice/vc-gate-warm.service" }))).toBe(false);
    expect(isLeftBehind(p({ unit: "0::/u/app.slice/vc-job-x.service" }))).toBe(false);
    expect(isLeftBehind(p({ args: ["/x/chromium", "https://example.com"] }))).toBe(false);
    expect(isLeftBehind(p({ args: ["/x/chromium", "--type=renderer", "--headless=new"] }))).toBe(false);
  });
  // 2026-12-23: a profile still being written threw ENOTEMPTY in the sweep's timer and ended the server.
  it("a profile that cannot be removed is left, and ends nothing", async () => {
    const full = async () => { throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" }); };
    await expect(dropProfile("/tmp/x", full)).resolves.toBeUndefined();
    const dir = join(tmp("profile"), "p");
    mkdirSync(join(dir, "Default"), { recursive: true });
    writeFileSync(join(dir, "Default", "History"), "x");
    await dropProfile(dir);
    expect(existsSync(dir)).toBe(false);
  });
});

describe.skipIf(process.platform !== "linux")("the test-browser launcher", () => {
  const dir = tmp();
  afterAll(() => cleanup(dir));
  const mark = `vc-standin-${process.pid}`;
  const real = join(dir, "standin");
  writeFileSync(real, `#!/bin/sh\nfor a in "$@"; do case $a in --user-data-dir=*) mkdir -p "\${a#*=}"; echo x >"\${a#*=}/f";; esac; done\nexec "${process.execPath}" -e 'setTimeout(()=>{},60000)' ${mark}\n`, { mode: 0o755 });
  const locks = join(dir, "locks");
  mkdirSync(locks);
  const env = { ...process.env, VC_CHROMIUM: real, VC_BROWSER_DIR: locks, VC_BROWSER_MAX: "2", VC_BROWSER_WAIT: "0", TMPDIR: dir };
  const open = () => spawnSync("pgrep", ["-fc", `setTimeout.*${mark}`], { encoding: "utf8" }).stdout.trim();
  const profiles = () => readdirSync(locks).filter((f) => f.startsWith("p."));
  /** A script that opens a browser and waits. */
  const script = (extra = "") => spawn("/bin/sh", ["-c", `/bin/sh '${LAUNCHER}' ${extra} about:blank & wait`], { env, stdio: "ignore" });

  it("ends the browser and its profile with its script, killed outright; and allows only so many at once", async () => {
    const own = join(dir, "own-profile");
    const a = script();
    const b = script(`--user-data-dir='${own}'`);
    await waitFor(() => open() === "2" && existsSync(join(own, "f")), 15_000, 50);
    const third = spawnSync("/bin/sh", [LAUNCHER, "about:blank"], { env, encoding: "utf8" });
    expect(third.status).toBe(75);
    expect(third.stderr).toContain("2 test browsers are already open");
    a.kill("SIGKILL");
    await waitFor(() => open() === "1", 5000, 50);
    b.kill("SIGKILL");
    await waitFor(() => open() === "0" && !existsSync(own) && !profiles().length, 5000, 50);
  }, 40_000);
});
