// Adding a line to a session reads only the end of its file, and writes byte for byte what reading it all wrote.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const io = vi.hoisted(() => ({ read: 0, id: 0 }));
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  const readSync = (...a: any[]) => { const n = (m.readSync as any)(...a); io.read += n; return n; };
  return { ...m, readSync, default: { ...m, readSync } };
});
vi.mock("node:crypto", async (orig) => {
  const m = await orig<typeof import("node:crypto")>();
  return { ...m, randomBytes: (n: number) => { const b = Buffer.alloc(n); b.writeUInt32BE(++io.id); return b; } };
});
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { appendEntries, readEntries, vcNote } from "../convlog/piSession";

/** appendEntries as it was before 2026-12-25: the parent is the last of every entry in the file. */
function before(file: string, entries: any[]): any[] {
  if (!existsSync(file)) mkdirSync(dirname(file), { recursive: true });
  const es = readEntries(file);
  let parent = es.length ? es[es.length - 1]!.id : null;
  const out: any[] = [];
  let lines = "";
  for (const e of entries) {
    const full = { ...e, id: randomBytes(4).toString("hex"), parentId: parent, timestamp: new Date().toISOString() };
    parent = full.id; out.push(full); lines += JSON.stringify(full) + "\n";
  }
  appendFileSync(file, lines);
  return out;
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vc-session-append-")); vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 }); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

const HEAD = '{"type":"session","version":3,"id":"head","cwd":""}\n';
const entry = (id: string, text = "x") => JSON.stringify({ type: "message", id, parentId: null, message: { role: "user", content: text } }) + "\n";
const note = (t = "n") => vcNote({ kind: "notice", text: t });
const K64 = 64 * 1024;

/** The same start and steps through both; the bytes, the answers and any failure must be the same. */
function same(start: Buffer | string | null, steps: (f: string, add: typeof appendEntries) => unknown = (f, add) => add(f, [note()])) {
  const run = (name: string, add: any) => {
    const f = join(dir, name, "s.jsonl"); io.id = 0;
    if (start !== null) { mkdirSync(dirname(f)); writeFileSync(f, start); }
    let got: unknown;
    try { got = steps(f, add); } catch (e) { got = `threw ${(e as any).code ?? (e as Error).name}`; }
    return { got, bytes: existsSync(f) && statSync(f).isFile() ? readFileSync(f).toString("base64") : null };
  };
  const old = run("old", before), now = run("now", appendEntries);
  expect(now.got).toEqual(old.got);
  expect(now.bytes === old.bytes).toBe(true);
  rmSync(join(dir, "old"), { recursive: true }); rmSync(join(dir, "now"), { recursive: true });
  return old.got as any;
}

describe("a line added to a session file", () => {
  const long = (n: number) => "é".repeat(n);
  const cases: [string, Buffer | string | null, string | null][] = [
    ["a missing file", null, null],
    ["an empty file", "", null],
    ["only the header", HEAD, null],
    ["a single line", entry("a"), "a"],
    ["a single line with no newline", entry("a").trimEnd(), null],
    ["no newline at the end", HEAD + entry("a") + entry("b").trimEnd(), "a"],
    ["a torn last line", HEAD + entry("a") + entry("b").slice(0, 30), "a"],
    ["a torn line that was then written on", HEAD + entry("a") + entry("b").slice(0, 30) + entry("c"), "a"],
    ["a line that is not JSON at the end", HEAD + entry("a") + "garbage\n", "a"],
    ["NUL bytes at the end (a lost write)", HEAD + entry("a") + "\0".repeat(5000) + "\n", "a"],
    ["bytes that are not UTF-8", Buffer.concat([Buffer.from(HEAD + entry("a")), Buffer.from('{"id":"b\xff\xfe"}\n', "latin1")]), "b\ufffd\ufffd"],
    ["blank lines and CRLF", HEAD + entry("a").replace("\n", "\r\n") + "\n  \n\r\n", "a"],
    ["lines that are no entries at the end", HEAD + entry("a") + '{"type":"x"}\n{"id":7}\nnull\n[]\n"s"\n' + HEAD, "a"],
    ["more of those than the window holds", HEAD + entry("a") + '{"type":"label"}\n'.repeat(20_000), "a"],
    ["no entry at all in a long file", HEAD + '{"type":"label"}\n'.repeat(20_000), null],
    ["a last line longer than the window", HEAD + entry("a") + entry("b", long(3 * K64)), "b"],
    ["a torn last line longer than the window", HEAD + entry("a") + entry("b", long(3 * K64)).slice(0, -5), "a"],
    ["a bad line longer than the window", HEAD + entry("a") + "[".repeat(3 * K64) + "\n", "a"],
  ];
  it.each(cases)("is the same after %s", (_n, start, parent) => {
    expect(same(start)[0].parentId).toBe(parent);
  });

  it("is the same wherever the window's edge falls: in a character, a newline, a line's first byte", () => {
    const last = entry("b", "日本é😀".repeat(4));
    for (let pad = 0; pad < Buffer.byteLength(last) + 4; pad++) {
      // The window starts `pad` bytes into the line before the last ones.
      const fill = JSON.stringify({ type: "label", t: "z".repeat(K64 - pad - 25) }) + "\n";
      expect(same(HEAD + entry("a") + last + fill)[0].parentId).toBe("b");
    }
  });

  it("is the same when the file is cut, replaced or written by another between two lines", () => {
    const start = HEAD + entry("a") + entry("b") + entry("c", "y".repeat(100_000));
    same(start, (f, add) => [add(f, [note("1"), note("2")]), add(f, [note("3")]), add(f, [])]);
    same(start, (f, add) => [add(f, [note()]), truncateSync(f, Buffer.byteLength(HEAD + entry("a")) + 9), add(f, [note()]), add(f, [note()])]);
    same(start, (f, add) => [add(f, [note()]), truncateSync(f, 0), add(f, [note()])]);
    same(start, (f, add) => [add(f, [note()]), writeFileSync(`${f}.t`, HEAD + entry("other")), renameSync(`${f}.t`, f), add(f, [note()])]);
    expect(same(start, (f, add) => [add(f, [note()]), appendFileSync(f, entry("theirs")), add(f, [note()])])[2][0].parentId).toBe("theirs");
    same(start, (f, add) => [add(f, [note()]), rmSync(f), add(f, [note()])]);
  });

  it("fails as before on a path that is no file", () => {
    expect(same(null, (f, add) => { mkdirSync(f, { recursive: true }); return add(f, [note()]); })).toBe("threw EISDIR");
  });

  it("is the same on a thousand random files", () => {
    let seed = 7; const r = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const part = [() => entry(`e${r(99)}`, "é".repeat(r(400))), () => HEAD, () => '{"type":"label"}\n', () => "\n", () => "{bad\n", () => entry("t").slice(0, r(40)), () => entry("big", "日".repeat(r(40_000))), () => "\r\n", () => "null\n"];
    for (let i = 0; i < 1000; i++) same(Array.from({ length: r(9) }, () => part[r(part.length)]!()).join(""));
  });

  it("reads the end of a long session, not all of it", () => {
    const f = join(dir, "long.jsonl"); writeFileSync(f, HEAD + entry("a", "x".repeat(1000)).repeat(5000));
    io.read = 0;
    for (let i = 0; i < 10; i++) appendEntries(f, [note()]);
    expect(io.read).toBeLessThanOrEqual(10 * K64);
  });

  // Copies of real sessions (VC_REAL_SESSIONS: a folder), when given: counts only, never their text.
  it.runIf(!!process.env.VC_REAL_SESSIONS)("is the same on real sessions, whole and cut anywhere near the end", () => {
    const d = process.env.VC_REAL_SESSIONS!, files = readdirSync(d).map((n) => join(d, n)).sort((a, b) => statSync(b).size - statSync(a).size);
    let n = 0;
    files.forEach((src, i) => {
      const whole = readFileSync(src);
      for (const cut of i < 12 ? [0, 1, 2, 17, 300, 5000, 70_000] : [0, 1, 300]) if (cut < whole.length) (same(whole.subarray(0, whole.length - cut)), n++);
    });
    console.log(`REAL: ${files.length} sessions, ${n} cuts, the largest ${(statSync(files[0]!).size / 1e6).toFixed(1)} MB: all the same`);
  }, 600_000);
});
