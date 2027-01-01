// A worker's transcript is read once and then only where it grew, and says what reading it all again says.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";

const io = vi.hoisted(() => ({ read: 0 }));
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  const readSync = (...a: any[]) => { const n = (m.readSync as any)(...a); io.read += n; return n; };
  const readFileSync = (...a: any[]) => { const r = (m.readFileSync as any)(...a); io.read += Buffer.byteLength(r); return r; };
  return { ...m, readSync, readFileSync, default: { ...m, readSync, readFileSync } };
});
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { ClaudeCodeBackend } from "../engine/claude/backend";
import { fileFacts, readWorkers, transcriptFacts } from "../engine/claude/workers";

const T0 = Date.parse("2026-12-25T10:00:00Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
const line = (o: unknown) => JSON.stringify(o) + "\n";
const said = (s: number, text: string, stop = "end_turn") => line({ type: "assistant", timestamp: iso(s), message: { id: `m${s}`, stop_reason: stop, content: [{ type: "text", text }] } });
const call = (s: number, id: string, name = "Edit") => line({ type: "assistant", timestamp: iso(s), message: { id: `m${s}`, stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input: { file_path: `/x/${id}.ts` } }] } });
const told = (s: number, content: unknown) => line({ type: "user", timestamp: iso(s), message: { role: "user", content } });
const answer = (s: number, id: string, text = "ok") => told(s, [{ type: "tool_result", tool_use_id: id, content: text }]);
const asks = (s: number) => line({ type: "api-request", timestamp: iso(s) });
/** Each line depends on the ones before it: the task, a request, calls opened and answered, files, words with é and 🙂. */
const story = () => {
  let t = told(0, "Do the thing, für mich 🙂");
  for (let i = 1; i < 60; i++) t += (i % 3 ? asks(i * 10) : "") + call(i * 10 + 1, `t${i}`, i % 2 ? "Edit" : "Bash") + (i % 7 ? answer(i * 10 + 2, `t${i}`, "é🙂".repeat(i)) : "") + said(i * 10 + 3, `step ${i} é🙂`, i % 5 ? "tool_use" : "end_turn");
  return t;
};

let dir: string, file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vc-worker-reads-")); file = join(dir, "agent-a1.jsonl"); });
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });
const cost = <T>(fn: () => T) => { io.read = 0; const got = fn(); return { got, read: io.read }; };
let text: Buffer;
/** The file's facts, by the bytes it holds (kept here), are those of reading them all. */
const same = () => expect(fileFacts(file)).toEqual(transcriptFacts(text.toString("utf8"), statSync(file).mtimeMs));
const put = (b: Buffer | string) => { writeFileSync(file, (text = Buffer.from(b as any))); };
const add = (b: Buffer | string) => { appendFileSync(file, b as any); text = Buffer.concat([text, Buffer.from(b as any)]); };

describe("a transcript that is looked at again and again", () => {
  it("is read only where it grew, and not at all when it did not", () => {
    put(told(0, "Go") + call(1, "big") + answer(2, "big", "x".repeat(3_000_000)));
    same();
    expect(cost(() => fileFacts(file)).read).toBe(0);
    add(said(3, "Done."));
    const again = cost(() => fileFacts(file));
    expect(again.read).toBeLessThan(10_000);
    expect(again.got).toMatchObject({ lastSaid: "Done.", endedClean: true, toolCalls: 1, task: "Go" });
  });

  it("says the same as a full read at every step, cut anywhere: inside a line, inside a letter", () => {
    const all = Buffer.from(story());
    put("");
    same();
    for (let at = 0, n = 1; at < all.length; at += n, n = (n * 7 + 3) % 1501) { add(all.subarray(at, at + n)); same(); }
    expect(text.equals(all)).toBe(true);
  });

  it("counts a last line without its line end once, also when the line end comes", () => {
    put(told(0, "Go") + call(1, "a").trimEnd());
    same();
    expect(fileFacts(file).toolCalls).toBe(1);
    add("\n");
    same();
    add(answer(2, "a") + "not json\n\n" + said(3, "ok"));
    same();
    expect(fileFacts(file).toolCalls).toBe(1);
  });

  it("starts over when the file is replaced, rewritten in place, or shorter; and forgets one that is gone", () => {
    put(story()); same();
    writeFileSync(join(dir, "new"), (text = Buffer.from(told(5, "Another") + story()))); renameSync(join(dir, "new"), file); same();
    put(told(6, "In place") + story() + said(900, "longer")); same();
    text = text.subarray(0, 5_000); truncateSync(file, 5_000); same();
    put(""); same();
    rmSync(file);
    expect(() => fileFacts(file)).toThrow(/ENOENT/);
    put(told(7, "Back")); same();
  });

  it("gives each asker its own answer", () => {
    put(story());
    fileFacts(file).files.push("/not/mine");
    same();
  });
});

describe("the box's own looks at workers", () => {
  const big = told(0, "Go") + call(1, "big") + answer(2, "big", "x".repeat(2_000_000));
  const sub = () => { const d = join(dir, "projects", "-cwd", "s1", "subagents"); mkdirSync(d, { recursive: true }); return d; };

  it("box:jobs: a second look at a chat's workers reads none of them again; one that is gone is not listed", () => {
    const d = sub();
    for (const id of ["a1", "a2", "a3"]) { writeFileSync(join(d, `agent-${id}.jsonl`), big); writeFileSync(join(d, `agent-${id}.meta.json`), JSON.stringify({ description: id })); }
    const first = readWorkers(dir, "s1", () => null), again = cost(() => readWorkers(dir, "s1", () => null));
    expect(again.got).toEqual(first);
    expect(again.read).toBeLessThan(1_000);
    rmSync(join(d, "agent-a2.jsonl"));
    expect(readWorkers(dir, "s1", () => null).map((r) => r.id)).toEqual(["a1", "a3"]);
  });

  it("the 15 s watch: a running worker is read where it grew", () => {
    const f = join(sub(), "agent-a1.jsonl");
    writeFileSync(f, big);
    const views = [{ id: "a1", title: "A", view: { status: "running", at: T0 }, children: 0 }];
    const b: any = Object.assign(Object.create(ClaudeCodeBackend.prototype), { o: { paths: { configDir: dir } }, threads: { t: { sessionId: "s1" } }, live: new Map([["t", { translator: { workerViews: () => views } }]]), refused: new Map(), flagged: new Set(), log: () => {} });
    const raised: any[] = [];
    b.ev = (e: any) => raised.push(e);
    b.watchWorkers(Date.now());
    appendFileSync(f, asks(3));
    expect(cost(() => b.watchWorkers(Date.now())).read).toBeLessThan(5_000);
    expect(raised).toEqual([]);
    b.watchWorkers(Date.now() + 6 * 60_000);
    expect(raised).toMatchObject([{ kind: "workerStalled", worker: { id: "a1" }, why: expect.stringMatching(/one model call for 6 min/), shown: "has been on one step for 6 min" }]);
  });
});
