import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectOf, readWatchLine, say } from "../checksBeside";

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
});
