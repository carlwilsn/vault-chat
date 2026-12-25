import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkedBeside, projectOf, readWatchLine, say, stopChecksBeside, wroteFiles } from "../checksBeside";

describe("checks beside the model", () => {
  it("a file's project is the nearest tsconfig.json above it, with the tsc its tree has installed", () => {
    const root = mkdtempSync(join(tmpdir(), "vc-beside-"));
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "node_modules/typescript/bin"), { recursive: true });
    writeFileSync(join(root, "node_modules/typescript/bin/tsc"), "");
    writeFileSync(join(root, "tsconfig.json"), "{}");
    mkdirSync(join(root, "server/engine"), { recursive: true });
    writeFileSync(join(root, "server/tsconfig.json"), "{}");
    mkdirSync(join(root, "src"));
    const tsc = join(root, "node_modules/typescript/bin/tsc");
    expect(projectOf(join(root, "src/App.tsx"))).toEqual({ dir: root, tsc });
    expect(projectOf(join(root, "server/engine/x.ts"))).toEqual({ dir: join(root, "server"), tsc });
    expect(projectOf(join(root, "src/App.css"))).toBeNull();
    expect(projectOf(join(root, "node_modules/typescript/lib/x.ts"))).toBeNull();
    // No TypeScript installed up to the repo root: nothing to run.
    const bare = mkdtempSync(join(tmpdir(), "vc-beside-"));
    mkdirSync(join(bare, ".git"));
    writeFileSync(join(bare, "tsconfig.json"), "{}");
    expect(projectOf(join(bare, "a.ts"))).toBeNull();
  });

  it("reads tsc --watch cycles: the errors of the last finished one", () => {
    const w = { lines: [] as string[], started: 0 };
    const feed = (text: string, now: number) => text.split("\n").map((l) => readWatchLine(w, l, now)).filter(Boolean);
    expect(feed("12:00:00 AM - Starting compilation in watch mode...\n\n12:00:09 AM - Found 0 errors. Watching for file changes.", 10)).toEqual([{ n: 0, errors: [], at: 10 }]);
    expect(feed("12:01:00 AM - File change detected. Starting incremental compilation...\n\nsrc/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\n  a continuation line\nsrc/b.tsx(1,1): error TS6133: 'x' is declared but its value is never read.", 20)).toEqual([]);
    expect(w.started).toBe(20);
    expect(feed("\n12:01:01 AM - Found 2 errors. Watching for file changes.", 21)).toEqual([{ n: 2, errors: ["src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.", "src/b.tsx(1,1): error TS6133: 'x' is declared but its value is never read."], at: 21 }]);
    expect(feed("12:02:00 AM - File change detected. Starting incremental compilation...\n12:02:01 AM - Found 1 error. Watching for file changes.", 30)).toEqual([{ n: 1, errors: [], at: 30 }]);
  });

  it("tells a session only what changed: nothing while clean, the errors, then clean again", () => {
    const w = { dir: "/r/server", verdict: { n: 0, errors: [] as string[], at: 1 }, told: new Map<string, string>() };
    expect(say(w, "a", "/r")).toBe("");
    w.verdict = { n: 1, errors: ["x.ts(1,1): error TS1: no"], at: 2 };
    expect(say(w, "a", "/r")).toBe("Typecheck (server): 1 error\nx.ts(1,1): error TS1: no");
    expect(say(w, "a", "/r")).toBe("");
    // Another session editing the same tree hears it too.
    expect(say(w, "b", "/elsewhere")).toBe("Typecheck (/r/server): 1 error\nx.ts(1,1): error TS1: no");
    w.verdict = { n: 0, errors: [], at: 3 };
    expect(say(w, "a", "/r")).toBe("Typecheck (server): clean again.");
    expect(say(w, "a", "/r")).toBe("");
    w.verdict = { n: 12, errors: Array.from({ length: 12 }, (_, i) => `e${i}`), at: 4 };
    expect(say(w, "a", "/r").split("\n")).toHaveLength(10);
  });

  it("finds the files a shell command wrote: named from any folder it was in, changed while it ran", async () => {
    const root = mkdtempSync(join(tmpdir(), "vc-beside-"));
    mkdirSync(join(root, "wt/src"), { recursive: true });
    const [a, b, old] = ["src/a.ts", "src/b.tsx", "src/old.ts"].map((f) => join(root, "wt", f)) as [string, string, string];
    for (const f of [a, b, old]) writeFileSync(f, "");
    utimesSync(old, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const py = "python3 - <<'E'\np='src/a.ts'; s=open(p).read()\nopen(p,'w').write(s)\nE\ngrep -n x src/old.ts src/gone.ts";
    expect(await wroteFiles(`cd ${root}/wt; ${py}`, "/", 50)).toEqual([a]);
    expect(await wroteFiles(`cd ${root} && cd wt && sed -i s/x/y/ src/b.tsx`, "/", 50)).toEqual([b]);
    expect(await wroteFiles(`W=${root}/wt; sed -i s/x/y/ $W/src/a.ts "\${W}/src/b.tsx"`, "/", 50)).toEqual([a, b]);
    expect(await wroteFiles("sed -i s/x/y/ src/a.ts", join(root, "wt"), 50)).toEqual([a]);
    // It ran for two minutes: what changed a minute ago changed while it ran.
    expect(await wroteFiles("cat src/old.ts", join(root, "wt"), 120_000)).toEqual([old]);
    expect(await wroteFiles("ls", join(root, "wt"), 50)).toEqual([]);
  });

  it("a shell edit is typechecked like an Edit: the error, clean again, and a check cut short is said", async () => {
    const root = mkdtempSync(join(tmpdir(), "vc-beside-"));
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "node_modules/typescript/bin"), { recursive: true });
    // A tsc that checks a.ts for the word "bad" on every change.
    writeFileSync(join(root, "node_modules/typescript/bin/tsc"), `const fs=require("fs");let was;fs.writeFileSync(${JSON.stringify(join(root, "pid"))},String(process.pid));setInterval(()=>{const s=fs.readFileSync(${JSON.stringify(join(root, "a.ts"))},"utf8");if(s===was)return;was=s;console.log("1 - Starting incremental compilation...");if(s==="hang")return;if(s.includes("slow")){const e=Date.now()+4000;while(Date.now()<e);}const n=s.includes("bad")?1:0;if(n)console.log("a.ts(1,1): error TS1: bad");console.log("1 - Found "+n+" errors. Watching for file changes.")},50)`);
    writeFileSync(join(root, "tsconfig.json"), "{}");
    const shell = async (text: string, who = "t/a") => {
      writeFileSync(join(root, "a.ts"), text);
      return checkedBeside({ who, cwd: root, files: await wroteFiles("printf x > a.ts", root, 20) });
    };
    const until = async (want: RegExp) => {
      for (let i = 0; i < 100; i++) {
        const s = await checkedBeside({ who: "t/a", cwd: root });
        if (want.test(s)) return s;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`never said ${want}`);
    };
    try {
      expect(await shell("bad")).toContain("runs beside you");
      // In a vault-chat tree it also says which tests are the agent's to run; elsewhere nothing ships them.
      expect(await checkedBeside({ who: "t/b", cwd: root, files: ["a.ts"] })).toContain("do not run tsc for it yourself");
      mkdirSync(join(root, "preview"));
      writeFileSync(join(root, "preview/serve.mjs"), "");
      expect(await checkedBeside({ who: "t/c", cwd: root, files: ["a.ts"] })).toContain("Run your change's test files; the ship runs all it reaches.");
      expect(await until(/error/)).toBe("Typecheck (this project): 1 error\na.ts(1,1): error TS1: bad");
      expect(await shell("good")).toBe("Typecheck (this project): clean again.");
      // A check still running when it commits is waited for, and its errors come with the commit.
      writeFileSync(join(root, "a.ts"), "bad slow");
      const t0 = Date.now();
      expect(await checkedBeside({ who: "t/a", cwd: root, files: ["a.ts"], commit: true })).toContain("1 error");
      expect(Date.now() - t0).toBeGreaterThan(3_500);
      expect(await shell("good")).toContain("clean again");
      await shell("hang");
      stopChecksBeside();
      expect(await checkedBeside({ who: "t/a", cwd: root })).toBe(`Typecheck (${root}) stopped before it finished: run it yourself.`);
      // The tsc itself is gone too, not only what held it.
      const pid = Number(readFileSync(join(root, "pid"), "utf8"));
      const alive = () => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
      expect(alive()).toBe(false);
      expect(await checkedBeside({ who: "t/a", cwd: root })).toBe("");
    } finally {
      stopChecksBeside();
    }
  });
});
