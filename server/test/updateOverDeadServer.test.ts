// A fixed build lands by itself over a server that crashes at every start, and so does the build after it. systemd starts
// a crashed server again (Restart=always), by then on the new build: left alone it stood by for good in its slot, and the
// next update took that slot for a server that never stood by and marked a good build failed (found 2026-12-22). The real
// updater and front; stand-in servers that own the box as server/owner.ts does; a stand-in systemctl that supervises.
import { afterAll, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmp, cleanup, freePort, waitFor, ROOT } from "./helpers";

const undo: (() => void)[] = [];
afterAll(() => {
  for (const f of undo.reverse()) f();
});

const CRASHES = `setTimeout(() => process.exit(1), 200);\n`;
/** Takes <state>/owner.lock (standing by while another holds it), then serves; SIGUSR2 hands over. */
const serves = (rev: string) => `import { spawnSync } from "node:child_process";
import { openSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
if (process.argv[2] === "build-info") { console.log(JSON.stringify({ version: "0.7.25", rev: "${rev}" })); process.exit(0); }
const S = process.env.VC_SERVER_STATE, P = process.env.VC_BACKEND_PORT, fd = openSync(S + "/owner.lock", "a");
const lock = (...a) => spawnSync("flock", ["--exclusive", ...a, "3"], { stdio: ["ignore", "ignore", "ignore", fd] }).status === 0;
if (!lock("--nonblock")) { writeFileSync(S + "/standby", P); lock(); rmSync(S + "/standby", { force: true }); }
process.on("SIGUSR2", () => process.exit(0));
http.createServer((q, r) => r.end(JSON.stringify({ ok: true, app: "vault-chat-server", version: "0.7.25", rev: "${rev}", releaseReadiness: { status: "healthy" }, busy: { runs: 0, workers: 0, inputs: 0, keepsWork: true } })))
  .listen(Number(P), "127.0.0.1", () => writeFileSync(S + "/active-backend", P));
`;

/** systemctl --user <verb> [options] <unit>: Restart=always after 3 s, a clean exit or a stop ends it. 9 is the updater's
 *  own lock, which a unit never inherits. */
const SYSTEMCTL = `#!/bin/sh
D="$FAKE_SD"; verb=""; unit=""
for a in "$@"; do case "$a" in --*) ;; *) if [ -z "$verb" ]; then verb="$a"; else unit="$a"; fi ;; esac; done
[ "$unit" = vault-chat-front.service ] && exit 0
case "$unit" in vault-chat-server@*) ;; *) exit 0 ;; esac
port="\${unit#vault-chat-server@}"; port="\${port%.service}"
alive() { p="$(cat "$D/$port.$1" 2>/dev/null)"; [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }
case "$verb" in
  is-active) alive pid ;;
  start) alive sup && exit 0; rm -f "$D/$port.stop"; "$D/supervise" "$port" </dev/null >/dev/null 2>&1 9>&- & echo $! > "$D/$port.sup" ;;
  stop) : > "$D/$port.stop"; if alive pid; then kill -KILL "$p"; fi; while alive sup; do sleep 0.05; done ;;
  kill) if alive pid; then kill -USR2 "$p"; fi ;;
esac
`;
const SUPERVISE = `#!/bin/sh
while :; do
  VC_BACKEND_PORT="$1" node "$VC_SERVER_STATE/current/vault-chat-server.mjs" & p=$!; echo $p > "$FAKE_SD/$1.pid"
  wait $p; c=$?; rm -f "$FAKE_SD/$1.pid"
  if [ $c = 0 ] || [ -e "$FAKE_SD/$1.stop" ]; then exit 0; fi
  sleep 3; if [ -e "$FAKE_SD/$1.stop" ]; then exit 0; fi
done
`;

it.skipIf(process.platform !== "linux")("a fixed build lands over a server that crashes at every start, and the next one after it", async () => {
  const home = tmp("vc-dead-"), state = join(home, "state"), sd = join(home, "sd"), bin = join(home, "bin"), units = join(home, "units"), repo = join(home, "repo"), runs = join(home, "runs");
  for (const d of [sd, bin, units, repo, runs, join(state, "versions", "0.7.24")]) mkdirSync(d, { recursive: true });
  const [pub, a, b] = [await freePort(), await freePort(), await freePort()];
  for (const [f, t] of [[join(bin, "systemctl"), SYSTEMCTL], [join(sd, "supervise"), SUPERVISE]]) {
    writeFileSync(f, t);
    chmodSync(f, 0o755);
  }
  writeFileSync(join(units, "vault-chat-front.service"), "");
  writeFileSync(join(state, "versions", "0.7.24", "vault-chat-server.mjs"), CRASHES);
  writeFileSync(join(state, "versions", "0.7.24", "server-version.json"), JSON.stringify({ version: "0.7.24", rev: "e".repeat(40) }));
  symlinkSync("versions/0.7.24", join(state, "current"));
  writeFileSync(join(state, "active-backend"), String(a));
  const updater = join(home, "update.sh");
  writeFileSync(updater, readFileSync(join(ROOT, "server", "deploy", "vault-chat-update.sh"), "utf8").replace("SLOT_A=8851", `SLOT_A=${a}`).replace("SLOT_B=8852", `SLOT_B=${b}`));
  const env = {
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`, HOME: home, FAKE_SD: sd, VC_SERVER_STATE: state, VC_PORT: String(pub), VC_FRONT_HOLD_MS: "500",
    VC_SERVER_URL: `http://127.0.0.1:${pub}`, VC_UPDATE_API: `http://127.0.0.1:${pub}/none`, VC_UPDATE_SOURCE_REPO: repo, VC_UPDATE_SHIP_RUNS: runs, VC_UPDATE_BIN_DIR: join(state, "bin"),
    VC_UPDATE_UNITS_DIR: units, VC_UPDATE_BUSY_POLL_S: "0.5", VC_UPDATE_HEALTH_WAIT_S: "20", VC_UPDATE_HEALTH_POLL_S: "0.2", VC_UPDATE_STANDBY_WAIT_S: "15",
  };
  const ctl = (verb: string, port: number) => spawnSync("systemctl", ["--user", verb, `vault-chat-server@${port}.service`], { env }).status;
  const front: ChildProcess = spawn(process.execPath, [join(ROOT, "server", "deploy", "vault-chat-front.mjs")], { env, stdio: "ignore" });
  undo.push(() => {
    ctl("stop", a);
    ctl("stop", b);
    front.kill("SIGKILL");
    cleanup(home);
  });

  const git = (...x: string[]) => {
    const r = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...x], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  /** Accepted main moves on, with the build its gate made; then one whole pass of the updater. */
  const lands = async (name: string) => {
    git("commit", "-q", "--allow-empty", "-m", name);
    const rev = git("rev-parse", "HEAD"), run = join(runs, name, rev);
    mkdirSync(join(run, "dist-server"), { recursive: true });
    mkdirSync(join(run, "src-tauri", "assets"), { recursive: true });
    mkdirSync(join(run, "server", "deploy"), { recursive: true });
    writeFileSync(join(run, "dist-server", "vault-chat-server.mjs"), serves(rev));
    writeFileSync(join(run, "dist-server", "server-version.json"), JSON.stringify({ version: "0.7.25", rev }));
    writeFileSync(join(run, "src-tauri", "assets", "phone.html"), "<html></html>");
    writeFileSync(join(run, "server", "deploy", "vault-chat-update.sh"), "#!/bin/sh\n");
    writeFileSync(join(runs, name, `${rev}-build-server.log`), "built\n");
    const p = spawn("bash", [updater], { env });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const code = await new Promise((r) => p.on("exit", r));
    expect(code, out).toBe(0);
    expect(readlinkSync(join(state, "current")), out).toBe(`versions/${rev}`);
    expect((await (await fetch(`http://127.0.0.1:${pub}/api/v1/health`)).json()).rev).toBe(rev);
    // One server runs: the one that serves. (Past the 3 s after which a crashed one is started again.)
    await new Promise((r) => setTimeout(r, 4000));
    const serving = Number(readFileSync(join(state, "active-backend"), "utf8"));
    expect(ctl("is-active", serving)).toBe(0);
    expect(ctl("is-active", serving === a ? b : a), "the slot that does not serve").not.toBe(0);
  };
  ctl("start", a);
  await waitFor(() => existsSync(join(sd, `${a}.sup`)), 5000, 20);
  await lands("fix");
  await lands("next");
  expect(existsSync(join(state, "failed")) ? spawnSync("ls", [join(state, "failed")], { encoding: "utf8" }).stdout : "").toBe("");
}, 120_000);
