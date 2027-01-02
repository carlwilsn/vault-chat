// The line a ship's result leaves in the chat says how it ended, by the ship's own title (Carl 12-22: "choose a better
// look" for "Ship result for newchat-drag is in"), and says Shipped only once it runs where he uses it (Carl 01-01).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp, cleanup } from "./helpers";
import { shipRequestTitle } from "../engine/claude/backend";
import { shipShown } from "../engine/engine";
import { nextWakeFor, readWakes } from "../engine/wakes";
import { gitIn, markLanded } from "../landing";
import { WAKE_LINE } from "../../src/convlog/boxInputs";
import { makeRig, until, type Rig } from "./longRig";

const root = tmp("vcship-");
afterAll(cleanup);

describe("a ship's line in the chat", () => {
  const s = { name: "newchat-drag", request: "The New chat button drags out to a tile", result: "/x", since: 0, thread: "t" };
  it("says failed, with the title (the name when there is none); accepted has no line for Carl", () => {
    expect(shipShown(s, "exit=0\nbranch=agent/x\nAccepted 1b974968")).toBe("Accepted: The New chat button drags out to a tile");
    expect(shipShown(s, "exit=1\nbranch=agent/x")).toBe("Ship failed: The New chat button drags out to a tile");
    expect(shipShown(s, "exit=0\nSLOW CHECKS FAILED AFTER ACCEPTANCE")).toBe("Ship failed its later checks: The New chat button drags out to a tile");
    expect(shipShown(s, null)).toBe("No ship result after 6 h: The New chat button drags out to a tile");
    expect(shipShown({ ...s, request: undefined }, "exit=0")).toBe("Accepted: newchat-drag");
    expect(["Accepted: x", "Ship failed: x", "Ship failed its later checks: x"].map((l) => WAKE_LINE.test(l))).toEqual([false, true, true]);
  });
  it("the title comes from the queued request, or from where the watcher moved it", () => {
    const req = join(root, "ship-requests", "a.req");
    const result = join(root, "ship-results", "a.result");
    for (const d of ["ship-requests", "ship-results"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(req, "agent/a\nThe title\n");
    expect(shipRequestTitle(req, result)).toBe("The title");
    renameSync(req, join(root, "ship-results", "a.taken"));
    expect(shipRequestTitle(req, result)).toBe("The title");
    rmSync(join(root, "ship-results", "a.taken"));
    expect(shipRequestTitle(req, result)).toBe("");
  });
});

describe("an accepted change", () => {
  let rig: Rig;
  const work = join(root, "work"), state = join(root, "state"), repo = join(root, "repo");
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  const commit = (file: string, text: string, msg: string) => (mkdirSync(join(repo, file, ".."), { recursive: true }), writeFileSync(join(repo, file), text), git("add", "-A"), git("commit", "-qm", msg), git("rev-parse", "HEAD"));
  /** What the laptop says it runs (its interface follows main; its installed app is a release). */
  const laptop = (core: string, nativeVersion: string) => writeFileSync(join(state, "host-builds.json"), JSON.stringify({ laptop: { core: { commit: core }, nativeVersion } }));
  const release = (v: string) => (git("checkout", "-q", "--detach"), commit("version", v, v), git("tag", `v${v}`), git("checkout", "-q", "main"));
  beforeAll(async () => {
    rig = await makeRig();
    for (const d of [join(work, "ship-results"), state, repo]) mkdirSync(d, { recursive: true });
    git("init", "-q", "-b", "main");
    commit("src/a.ts", "1", "start");
    release("0.1.0");
  });
  afterAll(() => {
    rig?.engine?.stop();
    cleanup(rig?.root);
  });

  it("to the Windows app says nothing until the laptop runs the new version, then Shipped, once, with no turn", async () => {
    const s = await rig.start("Fix the pinch");
    rig.backend.end(s.tid);
    await until(async () => (await rig.readConv(s.convId))?.state !== "running");
    const sha = commit("src-tauri/src/pinch.rs", "on", "pinch");
    laptop(sha, "0.1.0"); // its interface is new already, its installed app is not
    const result = join(work, "ship-results", "pinch.result");
    const engine = rig.engine as any;
    engine.onEvent({ kind: "shipSubmitted", threadId: s.tid, name: "pinch", request: "Pinch zooms pictures", result, since: Date.now() - 1000 });
    writeFileSync(result, `exit=0\npushed=yes\nAccepted ${sha}. Laptop pending\n`);
    const turns = rig.backend.turns.length;
    await engine.tickWakes();
    await until(() => rig.backend.turns.length === turns + 1);
    expect(JSON.stringify(rig.backend.turns.at(-1))).toContain("not that Carl has it");
    rig.backend.end(s.tid);
    await until(async () => (await rig.readConv(s.convId))?.state !== "running");

    const follow = { workDir: work, stateDir: state, repo, serverRev: "" };
    const lines = async () => {
      markLanded(follow);
      await engine.tickWakes();
      await new Promise((r) => setTimeout(r, 300));
      return (JSON.stringify(await rig.readConv(s.convId)).match(/Shipped[^"]*/g) ?? []) as string[];
    };
    expect(gitIn(repo)(["diff", "--name-only", `${sha}^..${sha}`])).toBe("src-tauri/src/pinch.rs");
    expect(await lines()).toEqual([]);
    expect(nextWakeFor(rig.vault, s.convId), "nothing the chat is said to wait for").toBeUndefined();
    // The release is out, and still not installed.
    release("0.1.1");
    expect(await lines()).toEqual([]);
    laptop(sha, "0.1.1");
    expect(await lines()).toEqual(["Shipped: Pinch zooms pictures"]);
    expect(await lines()).toEqual(["Shipped: Pinch zooms pictures"]);
    expect(rig.backend.turns).toHaveLength(turns + 1);
    expect(readWakes(rig.vault).filter((w) => w.landing)).toEqual([]);
  });
});
