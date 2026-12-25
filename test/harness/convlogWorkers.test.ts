// Writer activation fixtures; installed reader/fallback rollout is a separate required gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConvLog, lastSeq } from "../../server/convlog/log.ts";
import { emptyPicture, fold, foldInto, reduce, rowFromPicture } from "../../src/convlog/reduce.ts";
import { frozenConvLog, PREPARED_READER as ENGINE_PREPARED_READER } from "./frozenConvLog.ts";
import type { LogRecord, StoredRecord, StoredSubagentsRecord, SubagentRec } from "../../src/convlog/protocol.ts";

// Accepted step-1 reader, NOT the built reference or a moving main/tip.
const PREPARED_READER = "528732986301508b7101b820fcf1f0fa10eaae5a";
const C = "workers";
function fixture(run: (dir: string, log: ConvLog, file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "vc-worker-disk-"));
  try { run(dir, new ConvLog(dir), join(dir, ".vault-chat/events", `${C}.jsonl`)); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
const disk = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
function page(log: ConvLog, cursor = 0): LogRecord[] {
  const out: LogRecord[] = [];
  for (;;) {
    const answer = log.after(cursor, 7);
    assert.ok(answer.events.every((r) => r.seq > cursor));
    out.push(...answer.events);
    if (!answer.more) { assert.equal(answer.next, log.latest()); return out; }
    assert.ok(answer.next > cursor);
    cursor = answer.next;
  }
}

test("compact writes survive frozen prepared SERVER; mixed legacy and delta replay exactly", async () => {
  assert.equal(ENGINE_PREPARED_READER, PREPARED_READER, "engine and writer fixtures pin the same accepted reader");
  const OldConvLog = await frozenConvLog(PREPARED_READER);
  fixture((dir, log, file) => {
    const wire: LogRecord[] = [];
    log.onRecord((r) => wire.push(r));
    log.emit(C, { type: "meta", patch: { title: "Worker history", createdAt: 10, source: "manual" } }, 10);
    let workers: SubagentRec[] = Array.from({ length: 80 }, (_, i) => ({
      threadId: `worker-${i}`, toolCallId: `call-${i}`, state: "completed", task: "task ".repeat(120),
      summary: `Retained report ${i}: ` + "report ".repeat(120), path: `/synthetic/pi/${i}`, sessionFile: `/synthetic/pi/${i}`,
    }));
    log.emit(C, { type: "meta", patch: { subagents: workers } }, 11);
    const oldPicture = log.picture(C)!;
    const oldRecord = wire.at(-1)!;
    const frozen = JSON.stringify([oldPicture, oldRecord]);
    for (let i = 0; i < 100; i++) {
      workers = workers.map((r, j) => j === 79 ? { ...r, state: i === 99 ? "completed" : "running", said: `Update ${i}` } : r);
      // Also exercise patch key order and unrelated fields.
      log.emit(C, { type: "meta", patch: { subagents: workers, costUsd: i / 100 } }, 12 + i);
      if (i === 49) log.checkpointNow(C);
    }
    assert.equal(JSON.stringify([oldPicture, oldRecord]), frozen, "no mutation of shared rows/records");
    const raw = readFileSync(file, "utf8");
    const legacy = wire.map((r) => JSON.stringify(r) + "\n").join("");
    const stored = disk(file);
    assert.ok(stored.some((r) => r.type === "subagents"), "writer stores explicit changed rows");
    assert.ok(Buffer.byteLength(raw) < Buffer.byteLength(legacy) / 10, "changed-row savings, not a total log size cap");
    const old = new OldConvLog(dir);
    assert.deepEqual(old.picture(C), log.picture(C), `frozen old SERVER ${PREPARED_READER} picture`);
    // The old row also said whether a question waited (AskUser, removed 12-25).
    assert.deepEqual(old.rows().map(({ asking: _a, ...r }: any) => r), log.rows());
    assert.equal(JSON.stringify(old.eventsOf(C)), JSON.stringify(wire));
    assert.equal(JSON.stringify(page(old)), JSON.stringify(wire));
    for (const cut of [0, 1, 2, 19, 51, 100, 102]) {
      assert.equal(JSON.stringify(page(old, cut)), JSON.stringify(wire.filter((r) => r.seq > cut)));
    }
    assert.deepEqual(old.checkpointOf(C), log.checkpointOf(C));
    assert.deepEqual(foldInto(old.checkpointOf(C)!.picture, old.eventsOf(C, old.checkpointOf(C)!.seq)), log.picture(C));
    const checkpointFile = file.replace(/\.jsonl$/, ".ckpt.json");
    const checkpoint = readFileSync(checkpointFile, "utf8");
    rmSync(checkpointFile);
    assert.deepEqual(new OldConvLog(dir).picture(C), log.picture(C), "old SERVER full replay without checkpoint");
    writeFileSync(checkpointFile, checkpoint);

    // Also exercise all-delta offline fixtures, including the initial full-row delta.
    const compact: StoredRecord[] = wire.map((r, i) => {
      if (r.type !== "meta" || !Array.isArray(r.patch.subagents)) return r;
      return { seq: r.seq, conv: C, at: r.at, type: "subagents", base: wire[i - 1]!.seq,
        patch: { ...r.patch, subagents: null },
        updates: i === 1 ? r.patch.subagents : [r.patch.subagents[79]!],
        order: r.patch.subagents.map((row: SubagentRec) => row.threadId) };
    });
    // This isolated fixture replaces bytes: its old checkpoint offset is no longer valid.
    rmSync(checkpointFile);
    writeFileSync(file, compact.map((r) => JSON.stringify(r) + "\n").join(""));
    assert.deepEqual(fold(compact, C), fold(wire, C));
    log = new ConvLog(dir);
    const expected = fold(wire, C);
    assert.deepEqual(log.picture(C), expected);
    assert.deepEqual(new OldConvLog(dir).picture(C), expected, "accepted reader also restores legacy full-order deltas");
    log.checkpointNow(C);
    assert.equal(JSON.stringify(log.eventsOf(C)), JSON.stringify(wire));
    assert.equal(JSON.stringify(page(log)), JSON.stringify(wire));
    const restarted = new ConvLog(dir);
    assert.deepEqual(restarted.picture(C), expected, "checkpoint plus changed-row tail");
    assert.deepEqual(restarted.rows(), [rowFromPicture(expected)]);
    assert.equal(JSON.stringify(page(restarted)), JSON.stringify(wire), "cold legacy consumer gets key-for-key full snapshots");
    for (const cut of [0, 1, 2, 19, 51, 100, 102]) {
      assert.equal(JSON.stringify(page(restarted, cut)), JSON.stringify(wire.filter((r) => r.seq > cut)));
      assert.deepEqual(foldInto(fold(wire.filter((r) => r.seq <= cut), C), restarted.eventsOf(C, cut)), expected);
    }
    const ck = restarted.checkpointOf(C)!;
    assert.deepEqual(foldInto(ck.picture, restarted.eventsOf(C, ck.seq)), expected);
    restarted.emit(C, { type: "meta", patch: { subagents: workers } }, 200);
    const next = restarted.latest();
    assert.ok(next > 102, "reserved cursor gap is allowed");
    assert.equal(page(restarted, 102)[0]!.seq, next);
    assert.deepEqual(new ConvLog(dir).picture(C), restarted.picture(C));
    rmSync(file.replace(/\.jsonl$/, ".ckpt.json"));
    assert.deepEqual(new ConvLog(dir).picture(C), restarted.picture(C), "no checkpoint replay");
    assert.equal(restarted.picture(C)!.meta.subagents!.length, 80);
    assert.equal(restarted.picture(C)!.meta.subagents![0]!.summary, workers[0]!.summary);
    assert.equal(restarted.picture(C)!.meta.subagents![0]!.task, workers[0]!.task);
  });
});

test("mixed legacy full snapshots and deltas preserve exact replacement, ordering, removal and completed reports", () => fixture((dir, log, file) => {
  const initial: LogRecord = { seq: 1, conv: C, at: 1, type: "meta", patch: {
    title: "Legacy", subagents: [{ threadId: "ended", state: "completed", summary: "Full old report", sessionFile: "pi/original" }],
  } };
  writeFileSync(file, JSON.stringify(initial) + "\n");
  const active: SubagentRec = { threadId: "active", state: "running" };
  const ended = initial.type === "meta" ? initial.patch.subagents![0]! : active;
  const a: LogRecord = { seq: 2, conv: C, at: 2, type: "meta", patch: { subagents: [ended, active] } };
  const b: LogRecord = { seq: 3, conv: C, at: 3, type: "meta", patch: { subagents: [active, ended] } };
  appendFileSync(file, JSON.stringify({ seq: 2, conv: C, at: 2, type: "subagents", base: 1,
    patch: { subagents: null }, updates: [active], order: ["ended", "active"] }) + "\n");
  appendFileSync(file, JSON.stringify({ seq: 3, conv: C, at: 3, type: "subagents", base: 2,
    patch: { subagents: null }, updates: [], order: ["active", "ended"] }) + "\n");
  log = new ConvLog(dir);
  const replacement: LogRecord = { seq: log.latest() + 1, conv: C, at: 4, type: "meta", patch: { subagents: [{ threadId: "ended", state: "completed", summary: "Replacement full report" }] } };
  appendFileSync(file, JSON.stringify(replacement) + "\n");
  log = new ConvLog(dir);
  const d: LogRecord = { seq: replacement.seq + 1, conv: C, at: 5, type: "meta", patch: { subagents: [] } };
  appendFileSync(file, JSON.stringify({ seq: d.seq, conv: C, at: 5, type: "subagents", base: replacement.seq,
    patch: { subagents: null }, updates: [], order: [] }) + "\n");
  log = new ConvLog(dir);
  const e = log.emit(C, { type: "meta", patch: { subagents: null } }, 6);
  const all = [initial, a, b, replacement, d, e];
  assert.equal(JSON.stringify(log.eventsOf(C)), JSON.stringify(all));
  assert.deepEqual(new ConvLog(dir).picture(C), fold(all, C));
  // The shared reducer itself folds both forms identically, not just the disk adapter.
  assert.deepEqual(fold(disk(file), C), fold(all, C));
  assert.equal((fold([initial, a, b], C).meta.subagents![1]!).summary, "Full old report");
}));

test("a malformed/missing-base/reordered delta loses only that worker update (the conversation still loads); torn final append heals by existing rules", () => fixture((dir, log, file) => {
  const first = log.emit(C, { type: "meta", patch: { subagents: [{ threadId: "one", state: "completed", summary: "keep" }] } }, 1);
  const second = log.emit(C, { type: "meta", patch: { subagents: [{ threadId: "one", state: "completed", summary: "keep", said: "new" }] } }, 2);
  const original = readFileSync(file, "utf8");
  const delta: StoredSubagentsRecord = { seq: second.seq, conv: C, at: 2, type: "subagents", base: first.seq,
    patch: { subagents: null }, updates: [{ threadId: "one", state: "completed", summary: "keep", said: "new" }], order: ["one"] };
  const rows = [first, delta];
  for (const bad of [
    { ...delta, base: 99 }, { ...delta, updates: null }, { ...delta, updates: [{ summary: "missing id" }] },
    { ...delta, updates: [{ threadId: "one" }, { threadId: "one" }] },
    { ...delta, order: ["missing"] }, { ...delta, order: ["one", "one"] },
    { ...delta, order: [] }, { ...delta, patch: { subagents: [] } },
  ]) {
    writeFileSync(file, JSON.stringify(rows[0]) + "\n" + JSON.stringify(bad) + "\n");
    assert.deepEqual(new ConvLog(dir).picture(C)!.meta.subagents, [{ threadId: "one", state: "completed", summary: "keep" }]);
    assert.throws(() => reduce(fold([first], C), bad as StoredSubagentsRecord), /Invalid subagents disk delta/);
  }
  writeFileSync(file, JSON.stringify(delta) + "\n" + JSON.stringify(rows[0]) + "\n");
  assert.throws(() => new ConvLog(dir), /non-increasing record sequence/, "out-of-order canonical records fail closed, not replay backwards");
  assert.throws(() => reduce(emptyPicture(C), delta), /Invalid subagents disk delta/);
  writeFileSync(file, original + '{"seq":3,"type":"subagents","updates":');
  const healed = new ConvLog(dir);
  assert.equal(readFileSync(file, "utf8"), original + '{"seq":3,"type":"subagents","updates":', "startup never rewrites history; the owning append heals the torn suffix");
  assert.deepEqual(healed.picture(C), fold([first, second], C));
  healed.emit(C, { type: "meta", patch: { subagents: [{ threadId: "one", summary: "after healing", state: "completed" }] } }, 3);
  assert.deepEqual(new ConvLog(dir).picture(C), healed.picture(C));
}));

// Regression for the 44dc0048 long-tail fix interacting with checkpoint-seeded
// reader projection. All writes are disposable fixtures, never a live log.
test("over-64KB legacy and future-delta tails retain last seq and exact checkpoint replay", () => {
  for (const future of [false, true]) fixture((dir, log, file) => {
    const ended: SubagentRec = { threadId: "ended", state: "completed", task: "original task", summary: "retained report" };
    const first = log.emit(C, { type: "meta", patch: { title: "Long tail", subagents: [ended] } }, 1);
    log.checkpointNow(C);
    const ck = log.checkpointOf(C)!;
    assert.equal(ck.seq, first.seq);
    const worker = { ...ended, summary: "large completed report ".repeat(10_000) };
    const tail: LogRecord = { seq: first.seq + 1, conv: C, at: 2, type: "meta", patch: { subagents: [worker] } };
    const stored: StoredRecord = future ? { seq: tail.seq, conv: C, at: tail.at, type: "subagents", base: first.seq,
      patch: { subagents: null }, updates: [worker], order: [worker.threadId] } : tail;
    const line = JSON.stringify(stored) + "\n";
    assert.ok(Buffer.byteLength(line) > 1 << 16);
    appendFileSync(file, line);
    assert.equal(lastSeq(file), tail.seq, "must not return zero and refuse a valid checkpoint");
    const expected = fold([first, tail], C);
    const cold = new ConvLog(dir);
    assert.equal(cold.latest(), tail.seq);
    assert.deepEqual(cold.checkpointOf(C), ck, "original checkpoint is retained, not replaced");
    assert.deepEqual(cold.picture(C), expected, "checkpoint-seeded reader expands the long tail");
    assert.deepEqual(cold.eventsOf(C, ck.seq), [tail]);
    assert.deepEqual(foldInto(ck.picture, cold.eventsOf(C, ck.seq)), expected);
    assert.deepEqual(page(cold, ck.seq), [tail]);
    assert.deepEqual(page(cold), [first, tail]);
    rmSync(file.replace(/\.jsonl$/, ".ckpt.json"));
    const replay = new ConvLog(dir);
    assert.deepEqual(replay.picture(C), expected, "full replay and checkpoint plus tail agree");
    assert.deepEqual(replay.rows(), [rowFromPicture(expected)]);
    assert.equal(replay.picture(C)!.meta.subagents![0]!.task, ended.task);
    assert.equal(replay.picture(C)!.meta.subagents![0]!.summary, worker.summary);
    const next = replay.emit(C, { type: "meta", patch: { costUsd: 1 } }, 3);
    assert.ok(next.seq > tail.seq, "restart never reuses the last seq");
    assert.ok(disk(file).at(-1)!.type === "meta", "unrelated patch remains ordinary meta");
  });
});

test("175 large-prompt workers: unrelated patches <256 bytes, unchanged refs <8KiB, one update <16KiB", (t) => fixture((dir, log, file) => {
  let workers: SubagentRec[] = Array.from({ length: 175 }, (_, i) => ({
    threadId: `worker-${String(i).padStart(3, "0")}-${"i".repeat(24)}`, state: "completed",
    task: `original prompt ${i}: ` + "p".repeat(4096), summary: `report ${i}: ` + "r".repeat(2048),
    sessionFile: `/synthetic/pi/${i}`, toolCallId: `caller-${i}`,
  }));
  const wire: LogRecord[] = [];
  log.onRecord(r => wire.push(r));
  log.emit(C, { type: "meta", patch: { title: "Big worker history", subagents: workers } }, 1);
  const original = log.picture(C)!;
  const frozen = JSON.stringify(original);
  log.checkpointNow(C);
  log.emit(C, { type: "meta", patch: { costUsd: 2 } }, 2);
  log.emit(C, { type: "meta", patch: { costUsd: 3, subagents: workers } }, 3);
  workers = workers.map((r, i) => i === 174 ? { ...r, state: "killed", said: "terminal drift cleared" } : r);
  log.emit(C, { type: "meta", patch: { subagents: workers } }, 4);
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.ok(Buffer.byteLength(lines[0]!) > 1_000_000);
  assert.ok(Buffer.byteLength(lines[1]!) < 256);
  assert.ok(Buffer.byteLength(lines[2]!) < 8 * 1024);
  assert.ok(Buffer.byteLength(lines[3]!) < 16 * 1024);
  t.diagnostic(JSON.stringify({ workers: 175, initialBytes: Buffer.byteLength(lines[0]!) + 1, unrelatedBytes: Buffer.byteLength(lines[1]!) + 1, unchangedRefsBytes: Buffer.byteLength(lines[2]!) + 1, oneWorkerUpdateBytes: Buffer.byteLength(lines[3]!) + 1 }));
  assert.equal(JSON.parse(lines[2]!).updates.length, 0);
  assert.equal(JSON.parse(lines[3]!).updates.length, 1);
  assert.equal(JSON.stringify(original), frozen, "no new metadata mirror or mutation");
  assert.deepEqual(new ConvLog(dir).eventsOf(C), wire);
  assert.deepEqual(new ConvLog(dir).picture(C), log.picture(C));
  for (const r of wire) assert.deepEqual(new ConvLog(dir).eventsOf(C, r.seq), wire.filter(x => x.seq > r.seq));
  rmSync(file.replace(/\.jsonl$/, ".ckpt.json"));
  assert.deepEqual(new ConvLog(dir).picture(C), log.picture(C));
  assert.equal(log.picture(C)!.meta.subagents![0]!.task, workers[0]!.task);
}));

test("legacy malformed worker identities remain full; whole-row field removal and clear never resurrect history", () => fixture((dir, log, file) => {
  const row = { threadId: "one", task: "retain ".repeat(100), state: "running", said: "stale drift" };
  log.emit(C, { type: "meta", patch: { subagents: [row] } }, 1);
  const { said, ...terminal } = row;
  log.emit(C, { type: "meta", patch: { subagents: [{ ...terminal, state: "completed" }] } }, 2);
  assert.equal(log.picture(C)!.meta.subagents![0]!.said, undefined);
  log.emit(C, { type: "meta", patch: { subagents: null, cleared: { at: 3 } } }, 3);
  log.emit(C, { type: "meta", patch: { subagents: [row, row] } }, 4);
  assert.equal(disk(file).at(-1)!.type, "meta", "ambiguous duplicate ids are not encoded");
  log.emit(C, { type: "meta", patch: { subagents: [] } }, 5);
  assert.deepEqual(new ConvLog(dir).picture(C), log.picture(C));
  assert.deepEqual(log.picture(C)!.meta.subagents, []);
}));

test("writer requires prepared reader: legacy server without checkpoint cannot replay deltas", async () => {
  const Old = await frozenConvLog();
  fixture((dir, log, file) => {
    const row = { threadId: "one", state: "running", task: "original full prompt ".repeat(100) };
    log.emit(C, { type: "meta", patch: { subagents: [row, { ...row, threadId: "retained" }] } }, 1);
    log.emit(C, { type: "meta", patch: { subagents: [{ ...row, state: "completed", summary: "terminal report" }, { ...row, threadId: "retained" }] } }, 2);
    assert.equal(disk(file)[1]!.type, "subagents");
    assert.notDeepEqual(new Old(dir).picture(C), log.picture(C), "must not install writer while old reader/fallback remains");
  });
});

test("step-2 writer: 300 progress records omit only redundant order; accepted reader restores exact native rows after restart", async (t) => {
  const Prepared = await frozenConvLog(PREPARED_READER);
  fixture((dir, log, file) => fixture((baselineRoot) => {
    const baselineDir = join(baselineRoot, "prepared");
    const baselineFile = join(baselineDir, ".vault-chat/events", `${C}.jsonl`);
    const baseline = new Prepared(baselineDir);
    const wire: LogRecord[] = [];
    log.onRecord(r => wire.push(r));
    let workers: SubagentRec[] = Array.from({ length: 600 }, (_, i) => ({
      threadId: `native-worker-${String(i).padStart(3, "0")}-${"i".repeat(24)}`,
      state: "completed", task: `original task ${i}: ` + "t".repeat(600),
      summary: `original report ${i}`, sessionFile: `/synthetic/pi/${i}.jsonl`,
      toolCallId: `delegate-${i}`, source: { owner: `owner-${i}`, untouched: true },
    }));
    const emit = (patch: Record<string, unknown>, at: number) => {
      const event = log.emit(C, { type: "meta", patch }, at);
      const control = baseline.emit(C, { type: "meta", patch }, at);
      assert.deepEqual(event, control, "only disk framing changes; public chronology stays native");
    };
    emit({ title: "Native workers", threadId: "native-session", source: "manual", subagents: workers }, 1);
    const original = JSON.stringify(log.picture(C));
    const initialBytes = Buffer.byteLength(readFileSync(file));
    for (let i = 0; i < 300; i++) {
      workers = workers.map((row, j) => j === 599 ? { ...row, state: i === 299 ? "completed" : "running", said: `progress-${i}` } : row);
      emit({ subagents: workers, costUsd: i / 1000 }, 2 + i);
      if (i === 149) log.checkpointNow(C);
    }
    const stored = disk(file);
    const fullOrder = disk(baselineFile);
    let saved = 0;
    for (let i = 1; i <= 300; i++) {
      assert.equal(stored[i].type, "subagents");
      assert.equal(Object.hasOwn(stored[i], "order"), false);
      assert.deepEqual(stored[i].updates, [{ ...workers[599], state: i === 300 ? "completed" : "running", said: `progress-${i - 1}` }]);
      const { order, ...rest } = fullOrder[i];
      assert.deepEqual(rest, stored[i], "exact prepared-writer record minus redundant order");
      assert.deepEqual(order, workers.map(row => row.threadId));
      const bytes = Buffer.byteLength(JSON.stringify(stored[i]) + "\n");
      assert.ok(bytes < 1500, "one changed row, independent of the 600 unchanged IDs");
      saved += Buffer.byteLength(JSON.stringify(fullOrder[i]) + "\n") - bytes;
    }
    const progressBytes = Buffer.byteLength(readFileSync(file)) - initialBytes;
    assert.equal(Buffer.byteLength(readFileSync(baselineFile)) - Buffer.byteLength(readFileSync(file)), saved);
    assert.ok(progressBytes > 300 * 600, "real changes still grow the log: no total cap claimed");
    assert.ok(saved > 300 * 20_000);
    t.diagnostic(JSON.stringify({ records: 300, workers: 600, initialBytes, progressBytes, fullOrderProgressBytes: progressBytes + saved, redundantOrderBytesSaved: saved }));
    assert.notEqual(JSON.stringify(log.picture(C)), original);
    assert.deepEqual(new Prepared(dir).eventsOf(C), wire);
    assert.deepEqual(new Prepared(dir).picture(C), log.picture(C));

    // Native authoritative replacement includes same-ID reorder, addition, deletion,
    // whole-row field removal, empty, empty again, and repopulation after restart.
    const check = (next: SubagentRec[], at: number) => {
      const before = workers;
      emit({ subagents: next }, at);
      workers = next;
      const last = disk(file).at(-1)!;
      const ids = next.map(row => row.threadId);
      if (last.type === "subagents") {
        const changed = JSON.stringify(ids) !== JSON.stringify(before.map(row => row.threadId));
        assert.equal(Object.hasOwn(last, "order"), changed);
        if (changed) assert.deepEqual(last.order, ids);
      } else assert.deepEqual(last.patch.subagents, next, "small/empty snapshots retain existing full form");
      assert.deepEqual(new Prepared(dir).picture(C), log.picture(C));
      assert.deepEqual(new Prepared(dir).eventsOf(C), wire);
    };
    check([...workers.slice(1), workers[0]!], 400);
    check([...workers, { threadId: "added-native", state: "running", task: "new native task" }], 401);
    check(workers.filter(row => row.threadId !== "added-native"), 402);
    const { said: _said, ...withoutProgress } = workers.at(-1)!;
    check([...workers.slice(0, -1), withoutProgress], 403);
    check([], 404);
    check([], 405);
    check([{ threadId: "after-empty", state: "completed", task: "retained native task" }], 406);
    const prefix = readFileSync(file, "utf8");
    appendFileSync(file, '{"seq":9999,"type":"subagents","updates":');
    const crashed = new Prepared(dir);
    assert.equal(readFileSync(file, "utf8"), prefix + '{"seq":9999,"type":"subagents","updates":', "reader never repairs/writes history on startup");
    assert.deepEqual(crashed.picture(C), log.picture(C));
    rmSync(file.replace(/\.jsonl$/, ".ckpt.json"));
    assert.deepEqual(new Prepared(dir).picture(C), log.picture(C), "accepted reader full replay after crash without checkpoint");
    assert.deepEqual(page(new Prepared(dir)), wire, "exact live chronology, not just final picture");
    assert.deepEqual(new ConvLog(dir).picture(C), log.picture(C));
  }));
});
