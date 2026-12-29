// The box's conversation feed for one vault (src/convlog/protocol.ts). The box
// server is its only writer. A conversation's transcript is pi's own session
// files; the feed holds only pointers into them, pi's live events for the
// message in flight, the conversation's fields and vault-level signals.
//
// Layout: <vault>/.vault-chat/events/
//   <conv>.jsonl      one conversation's records, in seq order (one JSON line each);
//                     an entry record is a pointer {file, id, clientId?, shown?, via?};
//                     worker snapshots store changed rows plus identity references; reads expand full meta
//   <conv>.ckpt.json  its picture and byte position at seq K, exactly fold(records <= K); required for large logs
//   sessions/         pi-format session files for what no pi wrote (an imported older
//                     conversation, a voice-only chat, a line after a failed start)
//   _signals.jsonl    vault-level signals (conv: null)
//   _seq              the highest seq reserved (blocks of 1000): seqs never go back
//   _epoch            this feed's identity: a client holding a cursor from another starts over
//
// Why one file per conversation under ONE vault-wide sequence: a client opens a
// conversation by replaying its file (or its checkpoint plus the tail), while
// /poll?after=N still answers exactly the records after N across the vault (in
// memory for the recent tail, from the files for anything older).
//
// Every record is written (appendFileSync) before anyone is told about it, and
// an entry is pointed to only once pi has written it: a record a client has
// seen is on disk, and a restart loses nothing it showed. On the wire (and in
// memory) an entry record carries the entry itself, read from pi's file.
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, ftruncateSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { constants as bufferConstants } from "node:buffer";
import { lines, alignStart, boundary, position, validatePosition, checkpointRequired, MAX_RECOVERY_BYTES, MAX_RECORD_BYTES, type Position } from "./reader";
import { acquireEventDirectory } from "./maintenance";
import { conversationVaults, globalCutover } from "./globalCutover";
import { renameRetry } from "../atomic";
import type { EventBody, LogRecord, PiEntry, PollAnswer, StoredRecord } from "../../src/convlog/protocol";
import { readEntries } from "./piSession";
import { REDUCER_VERSION, compactSubagents, emptyPicture, emptyRow, expandSubagents, foldInto, reduce, reduceRow, rowFromPicture, type Picture, type RowState } from "../../src/convlog/reduce";

const BLOCK = 1000;
/** Records kept in memory for /poll's fast path. */
const RECENT_MAX = 20_000;
/** At most this many records per /poll answer (`more` says to come back at once). */
const POLL_LIMIT = 2_000;
/** A checkpoint after this many records since the last one (and at every turn's end). */
const CKPT_EVERY = 400;

const SIGNALS = "_signals";

/** Atomic checkpoint body, shared with offline recovery tooling. */
export type LogCheckpoint = { v: 3; rv: number; seq: number; picture: Picture; position: Position; pointed?: Record<string, string[]> };

/** Offline replacement builder: use the final candidate inode and complete byte
 * boundary while holding exclusive directory exclusion. Rename preserves identity.
 * Complete original session pointer IDs are mandatory; rendered item IDs are not a substitute. */
export function checkpointFor(file: string, picture: Picture, offset: number, pointed: Record<string, string[]>): LogCheckpoint {
  const p = position(file, offset, picture.seq);
  validatePosition(file, p, picture.seq);
  return { v: 3, rv: REDUCER_VERSION, seq: picture.seq, picture, position: p, pointed };
}

export type LegacySource = {
  /** The conversations an older file holds that are not in the log yet: their list rows. */
  rows(): RowState[];
  /** The records that bring one older conversation into the feed, its transcript written as a
   *  pi-format session file under `dir` (null: not a legacy one). The original is never touched. */
  records(id: string, dir: string): EventBody[] | null;
  /** The `at` its records carry (the original activity time, so opening it does not move it in the list). */
  at(id: string): number;
};

type Conv = {
  id: string;
  file: string;
  /** The highest seq in its file. */
  maxSeq: number;
  picture: Picture;
  row: RowState;
  sinceCkpt: number;
  /** Durable checkpoint boundary (zero until the first successful checkpoint). */
  checkpointOffset: number;
  offset: number;
  observedSize: number;
  records: LogRecord[];
  recordsFloor: number;
  recordBytes: number;
  identity: Position;
  pointedComplete: boolean;
};

const SEQ_AT_START = /^\{"seq":(\d+),/;

function seqOfLine(line: string): number {
  const m = SEQ_AT_START.exec(line);
  if (m) return Number(m[1]);
  try {
    return Number(JSON.parse(line)?.seq) || 0;
  } catch {
    return 0;
  }
}

/** A conversation id as a file name (no separators, no dots at the start). */
export function fileStem(id: string): string {
  const s = [...id].map((c) => (/[A-Za-z0-9_-]/.test(c) ? c : "_")).join("");
  return s || "conv";
}

/** Drop a torn last line (a crash mid-write), so the next append starts on a fresh line. */
function healTail(file: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r+");
    const size = fstatSync(fd).size;
    if (!size) return;
    const look = Math.min(size, 1 << 20);
    const buf = Buffer.alloc(look);
    readSync(fd, buf, 0, look, size - look);
    if (buf[look - 1] === 0x0a) return;
    const nl = buf.lastIndexOf(0x0a);
    const keep = nl < 0 ? (look === size ? 0 : size) : size - look + nl + 1;
    if (keep < size) ftruncateSync(fd, keep);
  } catch {
    /* missing: nothing to heal */
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function readRecords(file: string, after = 0, resolveEntry?: (rec: any) => LogRecord, base?: Picture, offset = 0, end?: number, consumed?: (end: number) => void): LogRecord[] {
  const out: LogRecord[] = [];
  let projection = base;
  let previous = base?.seq ?? 0;
  for (const { text: line, end: at } of lines(file, offset, end)) {
    consumed?.(at);
    if (!line) continue;
    let stored: StoredRecord;
    try { stored = JSON.parse(line); } catch { continue; }
    if (!Number.isSafeInteger(stored.seq) || stored.seq <= previous) throw checkpointRequired(file, "non-increasing record sequence");
    previous = stored.seq;
    if (base && stored.seq <= base.seq) throw checkpointRequired(file, "tail sequence precedes checkpoint");
    projection ??= emptyPicture(stored.conv ?? "");
    let rec: LogRecord;
    if (stored.type === "subagents") {
      try { rec = expandSubagents(projection, stored); }
      catch {
        const { subagents: _drop, ...patch } = stored.patch && typeof stored.patch === "object" && !Array.isArray(stored.patch) ? stored.patch : {};
        rec = { seq: stored.seq, conv: stored.conv, at: stored.at, type: "meta", patch } as LogRecord;
      }
    } else rec = stored;
    if (rec.type === "meta") projection = reduce(projection, rec);
    else projection = { ...projection, seq: rec.seq };
    if (rec.seq > after) out.push(resolveEntry && rec.type === "entry" ? resolveEntry(rec) : rec);
  }
  return out;
}

/** pi's session files, read as needed: an entry record on disk names its file and entry id. */
class Entries {
  private files = new Map<string, Map<string, PiEntry>>();
  get(file: string, id: string): PiEntry | null {
    let m = this.files.get(file);
    if (!m || !m.has(id)) {
      // Not read yet, or written since: read it again.
      const large = existsSync(file) && statSync(file).size > MAX_RECOVERY_BYTES;
      m = new Map(readEntries(file, large).map((e) => [e.id, e] as const));
      if (large && !m.has(id)) throw checkpointRequired(file, "entry pointer is outside the bounded session suffix; original history must be recovered offline");
      this.files.delete(file);
      this.files.set(file, m);
      while (this.files.size > 24) this.files.delete(this.files.keys().next().value!);
    }
    return m.get(id) ?? null;
  }
  /** pi wrote this entry (it is in hand already: no read). */
  put(file: string, e: PiEntry): void {
    this.files.get(file)?.set(e.id, e);
  }
}

export function lastSeq(file: string): number {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (!size) return 0;
    // Never grow a tail buffer to file size. A giant record is an explicit recovery error.
    const start = Math.max(0, size - MAX_RECOVERY_BYTES);
    let last = 0;
    for (const l of lines(file, alignStart(file, start, size))) {
      const seq = seqOfLine(l.text);
      if (seq) last = seq;
    }
    if (!last && start) throw checkpointRequired(file, "no complete sequence in the bounded 16 MiB suffix");
    return last;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return 0;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Where seqs come from. A log alone has its own; the box's logs share one (setSharedClock), so every seq any of them
 *  hands out is above every seq any of them handed out before, and the global feed (GlobalFeed) stays one sequence. */
export type SeqClock = { next: number; floorFile?: string; floor?: number };

export class ConvLog {
  readonly dir: string;
  readonly epoch: string;
  /** The highest seq written (the head a client sees); new seqs start above the reserved floor. */
  private last = 0;
  private reservedUpTo = 0;
  private convs = new Map<string, Conv>();
  private signalsFile: string;
  private signalsMax = 0;
  /** The recent records of the whole vault, in seq order (the /poll fast path). */
  private recent: LogRecord[] = [];
  private recentBytes = 0;
  private recentSizes: number[] = [];
  private waiters = new Set<() => void>();
  private listeners = new Set<(r: LogRecord) => void>();
  private legacyRows = new Map<string, RowState>();
  private entries = new Entries();
  /** Per conversation: the entries of each session file the feed points to (read on first use, kept up to date). */
  private pointed = new Map<string, Map<string, Set<string>>>();
  /** Where vault-chat's own pi-format session files live. */
  readonly sessionsDir: string;
  private releaseWriter: (() => void) | null = null;

  constructor(
    readonly vault: string,
    private legacy: LegacySource | null = null,
    dir?: string,
    private clock: SeqClock = { next: 1 },
    /** Read only, no lock and no write (prereadConvLog): the writer opened later adopts what this read. */
    readAhead = false,
  ) {
    this.dir = dir ?? join(vault, ".vault-chat", "events");
    if (readAhead) {
      this.signalsFile = join(this.dir, `${SIGNALS}.jsonl`);
      this.sessionsDir = join(this.dir, "sessions");
      this.epoch = "";
      for (const n of readdirSync(this.dir)) {
        if (!n.endsWith(".jsonl") || n.startsWith("_")) continue;
        try {
          const c = this.load(join(this.dir, n));
          if (c) this.convs.set(c.id, c);
        } catch {
          /* the writer loads it itself, and says why if it cannot */
        }
      }
      return;
    }
    mkdirSync(this.dir, { recursive: true });
    this.releaseWriter = acquireEventDirectory(this.dir, "shared");
    try {
      try {
        lstatSync(join(this.dir, "_global-maintenance.json"));
        throw new Error("Global conversation maintenance incomplete; recover the retained offline intent before startup");
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      this.signalsFile = join(this.dir, `${SIGNALS}.jsonl`);
      this.sessionsDir = join(this.dir, "sessions");
      this.epoch = this.loadEpoch();
      // What a server read ahead while it waited to take over: each conversation is caught up from where that read
      // stopped (only what the last owner appended since), or read again whole when its file is not the same file.
      const warm = ahead.get(this.dir);
      ahead.delete(this.dir);
      const adopted = new Map<string, Conv>();
      if (warm) {
        for (const c of warm.convs.values()) adopted.set(c.file, c);
        this.entries = warm.entries;
      }
      let max = 0;
      for (const n of readdirSync(this.dir)) {
        if (!n.endsWith(".jsonl") || n.startsWith("_")) continue;
        const file = join(this.dir, n);
        const c = (warm && this.adopt(warm, adopted.get(file))) || this.load(file);
        if (c) {
          this.convs.set(c.id, c);
          max = Math.max(max, c.maxSeq);
        }
      }
      healTail(this.signalsFile);
      this.signalsMax = lastSeq(this.signalsFile);
      max = Math.max(max, this.signalsMax);
      let floor = 0;
      try {
        floor = Number(readFileSync(join(this.dir, "_seq"), "utf8").trim()) || 0;
      } catch {
        floor = 0;
      }
      this.last = max;
      this.clock.next = Math.max(this.clock.next, max + 1, floor + 1, (this.clock.floor ?? 0) + 1);
      this.reserve(this.clock.next);
      this.refreshLegacy();
    } catch (e) { this.close(); throw e; }
  }

  /** Explicit lifecycle boundary for maintenance/tests; process death also releases the kernel lock. */
  close(): void { this.releaseWriter?.(); this.releaseWriter = null; }
  private assertWritable(): void {
    if (!this.releaseWriter) throw new Error("Conversation log writer is closed");
  }

  private loadEpoch(): string {
    const p = join(this.dir, "_epoch");
    try {
      const v = readFileSync(p, "utf8").trim();
      if (v) return v;
    } catch {
      /* new log */
    }
    const v = randomBytes(8).toString("hex");
    writeFileSync(p, v);
    return v;
  }

  private reserve(from: number): void {
    this.reservedUpTo = from + BLOCK - 1;
    const p = join(this.dir, "_seq");
    try {
      writeFileSync(p + ".tmp", String(this.reservedUpTo));
      renameRetry(p + ".tmp", p);
    } catch (e) {
      console.warn("[convlog] could not persist the seq floor:", (e as Error).message);
    }
    // A shared clock keeps its own floor too: a log opened late after a restart never hands out a seq below one
    // another log handed out before it.
    const c = this.clock;
    if (c.floorFile && (c.floor ?? 0) < this.reservedUpTo) {
      c.floor = this.reservedUpTo;
      try {
        writeFileSync(c.floorFile + ".tmp", String(c.floor));
        renameRetry(c.floorFile + ".tmp", c.floorFile);
      } catch (e) {
        console.warn("[convlog] could not persist the shared seq floor:", (e as Error).message);
      }
    }
  }

  /** A conversation's file → its picture (its checkpoint plus the records after it). */
  /** A conversation read ahead by `warm`, caught up to its file's end; null when it must be read again whole. */
  private adopt(warm: ConvLog, c: Conv | undefined): Conv | null {
    if (!c) return null;
    const index = warm.pointed.get(c.id);
    if (index) this.pointed.set(c.id, index);
    try {
      this.refresh(c);
      return c;
    } catch {
      this.pointed.delete(c.id);
      return null;
    }
  }

  private load(file: string): Conv | null {
    const size = statSync(file).size;
    let ck: any = null;
    const ckFile = file.replace(/\.jsonl$/, ".ckpt.json");
    if (existsSync(ckFile)) {
      // State size is independent of the bounded log tail. Node's UTF-8 file
      // decoder/JSON parser still needs a representable JavaScript string.
      if (statSync(ckFile).size > bufferConstants.MAX_STRING_LENGTH)
        throw checkpointRequired(file, "checkpoint exceeds the Node.js string decoding limit");
      try { ck = JSON.parse(readFileSync(ckFile, "utf8")); } catch { /* small recovery only */ }
    }
    let base: Picture | undefined, offset = 0;
    if (ck && (ck.v === 2 || ck.v === 3) && ck.rv === REDUCER_VERSION && ck.picture &&
        Number.isSafeInteger(ck.seq) && ck.seq === ck.picture.seq) {
      base = ck.picture;
      if (ck.position) {
        validatePosition(file, ck.position as Position, ck.seq);
        offset = ck.position.offset;
      } else offset = boundary(file, ck.seq, size, ck.picture.id);
    } else if (size > MAX_RECOVERY_BYTES) throw checkpointRequired(file, "missing or incompatible checkpoint");
    if (size - offset > MAX_RECOVERY_BYTES) throw checkpointRequired(file, "checkpoint tail exceeds 16 MiB");
    let end = offset;
    const tail = readRecords(file, base?.seq ?? 0, this.resolve, base, offset, size, (at) => { end = at; });
    const id = base?.id ?? tail.find((r) => typeof r.conv === "string")?.conv;
    if (!id) return null;
    const pic = foldInto(base ?? emptyPicture(id), tail);
    if (ck?.pointed && typeof ck.pointed === "object") {
      this.pointed.set(id, new Map(Object.entries(ck.pointed).map(([f, ids]) => [this.abs(f), new Set(ids as string[])])));
    }
    const index = this.pointed.get(id);
    if (index) for (const r of tail) this.indexPointer(index, r);
    const c: Conv = { id, file, maxSeq: pic.seq, picture: pic, row: rowFromPicture(pic), sinceCkpt: tail.length,
      checkpointOffset: offset, offset: end, observedSize: size, records: tail, recordsFloor: base?.seq ?? 0, recordBytes: size - offset, identity: position(file, end, pic.seq), pointedComplete: !!ck?.pointed || offset === 0 };
    return c;
  }

  /** The existing Conv owns its byte position and materialized picture. Native
   * workers normally emit here; a serial external append is consumed once too.
   * No cursor registry, second reducer, or background replay loop. */
  private refresh(c: Conv): void {
    const info = statSync(c.file);
    const size = info.size;
    validatePosition(c.file, c.identity, c.maxSeq, info);
    if (size === c.observedSize) return;
    if (size - c.offset > MAX_RECOVERY_BYTES) throw checkpointRequired(c.file, "new tail exceeds 16 MiB");
    let end = c.offset;
    const tail = readRecords(c.file, c.maxSeq, this.resolve, c.picture, c.offset, size, (at) => { end = at; });
    c.observedSize = size;
    // An incomplete suffix stays at the same byte position until it is complete.
    if (end === c.offset) return;
    const bytes = end - c.offset;
    if (c.recordBytes + bytes > MAX_RECOVERY_BYTES || c.records.length + tail.length > RECENT_MAX) {
      c.records = []; c.recordsFloor = c.maxSeq; c.recordBytes = 0;
    }
    c.records.push(...tail); c.recordBytes += bytes;
    c.picture = foldInto(c.picture, tail); c.maxSeq = c.picture.seq;
    c.row = rowFromPicture(c.picture); c.offset = end;
    c.identity = position(c.file, end, c.maxSeq);
    c.sinceCkpt += tail.length;
    const index = this.pointed.get(c.id);
    if (index) for (const r of tail) this.indexPointer(index, r);
    // Recent only covers this process's contiguous writes. Never let an appended
    // record bypass a disk-tail event just because its seq is numerically newer.
    this.recent = []; this.recentSizes = []; this.recentBytes = 0;
    this.last = Math.max(this.last, c.maxSeq);
    this.clock.next = Math.max(this.clock.next, this.last + 1);
  }

  private legacyAt = -1;
  private legacyStamp(): number {
    try {
      return statSync(join(this.vault, ".vault-chat", "conversations")).mtimeMs;
    } catch {
      return 0;
    }
  }
  private refreshLegacy(): void {
    this.legacyAt = this.legacyStamp();
    this.legacyRows.clear();
    if (!this.legacy) return;
    try {
      for (const r of this.legacy.rows()) if (!this.convs.has(r.id)) this.legacyRows.set(r.id, r);
    } catch (e) {
      console.warn("[convlog] legacy conversations unreadable:", (e as Error).message);
    }
  }

  // ---------------------------------------------------------------- writing

  /** Append one record for `conv` (null: a vault-level signal). Written before anyone hears of it. */
  emit(conv: string | null, body: EventBody, at = Date.now()): LogRecord {
    this.assertWritable();
    for (const c of this.convs.values()) this.refresh(c);
    const seq = this.clock.next++;
    if (seq >= this.reservedUpTo) this.reserve(seq);
    const rec = { seq, conv, at, ...body } as LogRecord;
    if (rec.type === "entry") rec.file = this.abs(rec.file);
    const line = JSON.stringify(this.pointer(rec)) + "\n";
    if (Buffer.byteLength(line) > MAX_RECORD_BYTES) throw checkpointRequired(conv ?? this.signalsFile, "new record exceeds 8 MiB");
    if (conv === null) {
      appendFileSync(this.signalsFile, line);
      this.last = seq;
      this.signalsMax = seq;
    } else {
      let c = this.convs.get(conv);
      if (!c) {
        const file = join(this.dir, `${fileStem(conv)}.jsonl`);
        c = { id: conv, file, maxSeq: 0, picture: emptyPicture(conv), row: emptyRow(conv), sinceCkpt: 0, checkpointOffset: 0, offset: 0, observedSize: 0, records: [], recordsFloor: 0, recordBytes: 0, identity: null as unknown as Position, pointedComplete: true };
        this.convs.set(conv, c);
        this.pointed.set(conv, new Map());
        this.legacyRows.delete(conv);
      }
      // Checkpoint BEFORE the risky append: a crash immediately after append
      // must still leave at most 16 MiB after the last durable checkpoint.
      // Cache eviction and the 400-record timer are not checkpoint boundaries.
      if (c.offset - c.checkpointOffset + Buffer.byteLength(line) > MAX_RECOVERY_BYTES)
        this.checkpoint(c, true);
      // A torn suffix from a crash is not a committed record; remove it only when
      // the owning writer actually appends, never as a side effect of startup/read.
      if (existsSync(c.file) && statSync(c.file).size !== c.offset) {
        const fd = openSync(c.file, "r+");
        try { ftruncateSync(fd, c.offset); } finally { closeSync(fd); }
      }
      appendFileSync(c.file, line);
      this.last = seq;
      c.offset += Buffer.byteLength(line);
      c.observedSize = c.offset;
      c.recordBytes += Buffer.byteLength(line);
      // Trim a whole retained batch, not partial rows/deltas: the materialized
      // picture remains the authoritative base, and old cursors must reset.
      if (c.recordBytes > MAX_RECOVERY_BYTES || c.records.length >= RECENT_MAX) {
        c.records = []; c.recordsFloor = c.maxSeq; c.recordBytes = Buffer.byteLength(line);
      }
      c.records.push(rec);
      c.identity = position(c.file, c.offset, seq);
      c.maxSeq = seq;
      c.picture = reduce(c.picture, rec);
      c.row = reduceRow(c.row, rec);
      c.sinceCkpt++;
      if (rec.type === "history-import" && this.pointed.get(conv)) this.indexPointer(this.pointed.get(conv)!, rec);
      if (rec.type === "entry") {
        this.entries.put(rec.file, rec.entry);
        let byFile = this.pointed.get(conv);
        if (byFile) {
          let ids = byFile.get(rec.file);
          if (!ids) byFile.set(rec.file, ids = new Set());
          ids.add(rec.entry.id);
        }
      }
      if (c.sinceCkpt >= CKPT_EVERY || (rec.type === "meta" && rec.patch.running === null)) this.checkpoint(c);
    }
    this.recent.push(rec);
    const bytes = Buffer.byteLength(line);
    this.recentSizes.push(bytes); this.recentBytes += bytes;
    while (this.recent.length > RECENT_MAX || this.recentBytes > MAX_RECOVERY_BYTES) {
      this.recent.shift(); this.recentBytes -= this.recentSizes.shift()!;
    }
    for (const l of [...this.listeners]) {
      try {
        l(rec);
      } catch (e) {
        console.warn("[convlog] listener failed:", e);
      }
    }
    for (const w of [...this.waiters]) w();
    return rec;
  }

  /** A session file as an entry record names it on disk: relative to the feed's folder when inside it. */
  private rel(file: string): string {
    const r = relative(this.dir, file);
    return !r.startsWith("..") && !isAbsolute(r) ? r.replace(/\\/g, "/") : file;
  }
  private abs(file: string): string {
    return isAbsolute(file) ? file : resolve(this.dir, file);
  }

  /** Disk-only presentation; listeners, checkpoints and poll keep full public records. */
  private pointer(rec: LogRecord): unknown {
    if (rec.type === "meta" && rec.conv !== null) return compactSubagents(this.convs.get(rec.conv)?.picture ?? emptyPicture(rec.conv), rec);
    if (rec.type !== "entry") return rec;
    const { entry, file, images, ...rest } = rec;
    // An image the entry itself carries (pi stores it base64) is not copied: only its path.
    const inEntry = Array.isArray(entry.message?.content) && entry.message!.content.some((b: any) => b?.type === "image");
    const imgs = images?.map((i) => (inEntry ? { path: i.path } : i));
    return { ...rest, file: this.rel(file), id: entry.id, ...(imgs?.length ? { images: imgs } : {}) };
  }

  /** A pointer read back → the entry record (the entry from pi's file; gone: a placeholder no fold shows). */
  private resolve = (p: any): LogRecord => {
    const file = this.abs(String(p.file ?? ""));
    const id = String(p.id ?? "");
    const { seq, conv, at, type, file: _f, id: _id, ...extra } = p;
    const entry = this.entries.get(file, id) ?? ({ type: "missing", id } as PiEntry);
    // The same record (key for key) a client was handed when it was written.
    return { seq, conv, at, type, file, entry, ...extra } as LogRecord;
  };

  /** Import audit pointers participate in the SAME canonical pointer index.
   * They are not replayed into model/session ownership or a second index. */
  private indexPointer(index: Map<string, Set<string>>, record: LogRecord): void {
    const r = record.type === "history-import" ? record.sourceRecord : record;
    if (r?.type !== "entry") return;
    const raw = r as unknown as { file: string; id?: string; entry?: PiEntry };
    const id = raw.id ?? raw.entry?.id;
    if (!id || typeof raw.file !== "string") throw new Error("invalid-native-pointer");
    const file = this.abs(raw.file);
    let ids = index.get(file); if (!ids) index.set(file, ids = new Set()); ids.add(id);
  }

  /** The entries of `file` this conversation's feed already points to (the engine's catch-up skips them). */
  pointedIn(conv: string, file: string): Set<string> {
    let byFile = this.pointed.get(conv);
    if (!byFile) {
      byFile = new Map();
      const c = this.convs.get(conv);
      if (c) {
        if (!c.pointedComplete && statSync(c.file).size > MAX_RECOVERY_BYTES)
          throw checkpointRequired(c.file, "legacy checkpoint has no session pointer index");
        for (const { text: line } of lines(c.file)) {
          if (!line.includes('"type":"entry"')) continue;
          try {
            this.indexPointer(byFile, JSON.parse(line));
          } catch {
            /* torn */
          }
        }
      }
    }
    this.pointed.set(conv, byFile);
    let set = byFile.get(file);
    if (!set) byFile.set(file, (set = new Set()));
    return set;
  }

  /** Every session file this conversation's feed points into (box:history's transcript search reads them). */
  sessionFilesOf(conv: string): string[] {
    this.pointedIn(conv, "");
    return [...(this.pointed.get(conv)?.keys() ?? [])].filter(Boolean);
  }

  /** This conversation's own pi-format session file (for what no pi writes). */
  ownSession(conv: string): string {
    return join(this.sessionsDir, `${fileStem(conv)}.jsonl`);
  }

  private checkpoint(c: Conv, requiredBeforeAppend = false): void {
    this.assertWritable();
    const ck = c.file.replace(/\.jsonl$/, ".ckpt.json");
    try {
      if (requiredBeforeAppend && !c.pointedComplete && statSync(c.file).size > MAX_RECOVERY_BYTES)
        throw checkpointRequired(c.file, "legacy checkpoint has no session pointer index");
      const pointed: Record<string, string[]> = {};
      if (c.pointedComplete || statSync(c.file).size <= MAX_RECOVERY_BYTES) {
        this.pointedIn(c.id, "");
        for (const [f, ids] of this.pointed.get(c.id) ?? []) if (f) pointed[this.rel(f)] = [...ids];
      }
      validatePosition(c.file, c.identity, c.picture.seq);
      const snapshot: LogCheckpoint = { v: 3, rv: REDUCER_VERSION, seq: c.picture.seq, picture: c.picture,
        position: c.identity, ...(c.pointedComplete || statSync(c.file).size <= MAX_RECOVERY_BYTES ? { pointed } : {}) };
      const encoded = JSON.stringify(snapshot);
      if (Buffer.byteLength(encoded) > bufferConstants.MAX_STRING_LENGTH)
        throw checkpointRequired(c.file, "checkpoint exceeds the Node.js string decoding limit");
      writeFileSync(ck + ".tmp", encoded);
      renameRetry(ck + ".tmp", ck);
      c.sinceCkpt = 0;
      c.checkpointOffset = c.offset;
      if (snapshot.pointed) c.pointedComplete = true;
    } catch (e) {
      if (requiredBeforeAppend)
        throw new Error(`Conversation checkpoint failed before append: ${c.file}: ${(e as Error).message}. No new record was appended; restore checkpoint storage and retry.`);
      console.warn("[convlog] checkpoint failed:", (e as Error).message);
    }
  }

  /** Called for every record, after it is written. */
  onRecord(fn: (r: LogRecord) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ---------------------------------------------------------------- reading

  latest(): number {
    for (const c of this.convs.values()) this.refresh(c);
    return this.last;
  }

  /** In the log (or an older file the importer can bring in). */
  has(id: string): boolean {
    return this.convs.has(id) || this.legacyRows.has(id) || !!this.picture(id);
  }

  /** A conversation's picture; an older file is imported first. Null: unknown. */
  picture(id: string): Picture | null {
    const c = this.convs.get(id);
    if (c) { this.refresh(c); return c.picture; }
    // An older file, listed or one that arrived since (the importer reads it fresh).
    if (!this.legacy) return null;
    this.importLegacy(id);
    return this.convs.get(id)?.picture ?? null;
  }

  private importLegacy(id: string): void {
    this.assertWritable();
    const recs = this.legacy?.records(id, this.sessionsDir);
    this.legacyRows.delete(id);
    if (!recs?.length) return;
    const at = this.legacy!.at(id);
    for (const b of recs) this.emit(id, b, at);
    const c = this.convs.get(id);
    if (c) { this.refresh(c); this.checkpoint(c); }
  }

  /** Every conversation's list row (older files included, not imported yet). */
  rows(): RowState[] {
    // An older conversation file that appeared since (the folder changed): listed too.
    if (this.legacyStamp() !== this.legacyAt) this.refreshLegacy();
    const out: RowState[] = [...this.legacyRows.values()];
    for (const c of this.convs.values()) { this.refresh(c); if (c.picture.exists) out.push(c.row); }
    return out.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  ids(): string[] {
    return [...this.convs.keys()];
  }

  /** One conversation's records after `after` (all of them from 0). */
  eventsOf(id: string, after = 0): LogRecord[] {
    if (!this.convs.has(id)) this.picture(id);
    const c = this.convs.get(id);
    if (!c) return [];
    this.refresh(c);
    // The recent tail in memory covers it when it reaches back far enough.
    const r0 = this.recent[0]?.seq ?? Infinity;
    if (after >= r0 - 1) return this.recent.filter((r) => r.conv === id && r.seq > after);
    if (after >= c.recordsFloor)
      return c.records.filter((r) => r.seq > after);
    if (statSync(c.file).size > MAX_RECOVERY_BYTES) throw checkpointRequired(c.file, "cursor predates retained checkpoint tail; reload the conversation checkpoint");
    // An explicit historical read of a small file is bounded and cached once.
    // Ordinary checkpoint cursors never enter this recovery path.
    c.records = readRecords(c.file, 0, this.resolve);
    c.recordsFloor = 0; c.recordBytes = statSync(c.file).size;
    return c.records.filter((r) => r.seq > after);
  }

  /** Exactly the records after `after`, in seq order (at most POLL_LIMIT; `more` when there are others). */
  after(after: number, limit = POLL_LIMIT): PollAnswer {
    const latest = this.latest();
    if (after > latest) return { next: latest, events: [], reset: true };
    if (after === latest) return { next: latest, events: [] };
    const r0 = this.recent[0]?.seq ?? Infinity;
    let events: LogRecord[];
    if (after >= r0 - 1) {
      // Fast path: the tail in memory holds everything after `after`.
      let lo = 0;
      let hi = this.recent.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.recent[mid]!.seq <= after) lo = mid + 1;
        else hi = mid;
      }
      events = this.recent.slice(lo, lo + limit + 1);
    } else {
      // Older than the tail: from the files (every file holding a record after `after`).
      const all: LogRecord[] = [];
      for (const c of this.convs.values()) if (c.maxSeq > after) {
        if (statSync(c.file).size > MAX_RECOVERY_BYTES && after < c.recordsFloor)
          return { next: latest, events: [], reset: true };
        all.push(...this.eventsOf(c.id, after));
      }
      if (this.signalsMax > after) {
        if (statSync(this.signalsFile).size > MAX_RECOVERY_BYTES) return { next: latest, events: [], reset: true };
        all.push(...readRecords(this.signalsFile, after));
      }
      all.sort((a, b) => a.seq - b.seq);
      events = all.slice(0, limit + 1);
    }
    const more = events.length > limit;
    if (more) events = events.slice(0, limit);
    const next = events.length ? events[events.length - 1]!.seq : latest;
    return { next: more ? next : Math.max(next, latest), events, ...(more ? { more: true } : {}) };
  }

  /** Every vault-level signal after `after`, from its file (oldest first). */
  signals(after = 0): LogRecord[] {
    return existsSync(this.signalsFile) ? readRecords(this.signalsFile, after) : [];
  }

  /** Resolve when a record is written or after `ms`. */
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.waiters.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      t.unref?.();
      this.waiters.add(done);
    });
  }

  /** The legacy list was changed by someone else (a conversation file the sync brought). */
  rescanLegacy(): void {
    this.refreshLegacy();
  }

  /** Tests: the checkpoint as written (seq + picture). */
  checkpointOf(id: string): { seq: number; picture: Picture } | null {
    const c = this.convs.get(id);
    if (!c) return null;
    try {
      const v = JSON.parse(readFileSync(c.file.replace(/\.jsonl$/, ".ckpt.json"), "utf8"));
      return { seq: v.seq, picture: v.picture };
    } catch {
      return null;
    }
  }

  /** Tests: force a checkpoint now. */
  checkpointNow(id: string): void {
    const c = this.convs.get(id);
    if (c) { this.refresh(c); this.checkpoint(c); }
  }

  existsOnDisk(id: string): boolean {
    return existsSync(join(this.dir, `${fileStem(id)}.jsonl`));
  }
}

// ---------------------------------------------------------------- one log per vault, one feed for the box

const logs = new Map<string, ConvLog>();
/** Logs read ahead, by events dir (prereadConvLog). */
const ahead = new Map<string, ConvLog>();

/**
 * Read a vault's log ahead, without its writer's lock and without writing anything: a server waiting to take over
 * (server/owner.ts) does the long part (every conversation's checkpoint and tail) while the old one still serves and
 * writes. The writer convLog() opens after the takeover adopts it and reads only what was appended in between.
 */
export function prereadConvLog(vault: string): void {
  const dir = join(vault, ".vault-chat", "events");
  if (logs.has(vault) || ahead.has(dir) || !existsSync(dir)) return;
  ahead.set(dir, new ConvLog(vault, null, dir, { next: 1 }, true));
}
let legacyFor: ((vault: string) => LegacySource | null) | null = null;
let shared: SeqClock | null = null;
let sharedFloorFile: string | null = null;

/** The importer for older conversation files (set once at boot; tests may leave it unset). */
export function setLegacySource(fn: (vault: string) => LegacySource | null): void {
  legacyFor = fn;
}

/**
 * Every log opened after this takes its seqs from one clock (its floor persisted in `floorFile`), so the global feed
 * over all of them is one sequence. Set at boot, before any log is opened. null: each log its own clock (tests).
 */
export function setSharedClock(floorFile: string | null): void {
  sharedFloorFile = floorFile;
  shared = null;
  if (!floorFile) return;
  let floor = 0;
  try {
    floor = Number(readFileSync(floorFile, "utf8").trim()) || 0;
  } catch {
    floor = 0;
  }
  shared = { next: floor + 1, floorFile, floor };
}

/** A vault's own log: its conversations and its signals. The engines write here; the clients read the global feed. */
export function convLog(vault: string): ConvLog {
  // After the verified cohort commit, no legacy owner is opened as a writer,
  // including eager startup/file-signal compatibility callers.
  if (feed && globalCutover(feed.main)?.legacyRoots.includes(vault)) vault = feed.main;
  let l = logs.get(vault);
  if (!l) {
    l = new ConvLog(vault, legacyFor?.(vault) ?? null, undefined, shared ?? undefined);
    logs.set(vault, l);
  }
  return l;
}

/** Tests: forget the open logs (a restart). */
export function _resetConvLogs(): void {
  for (const l of logs.values()) l.close();
  logs.clear();
  ahead.clear();
  feed = null;
  if (sharedFloorFile) setSharedClock(sharedFloorFile);
}

/** Main's id (src/threads.ts MAIN_ID): one conversation for the whole box, the main vault's. */
const MAIN = "main";

/** Signals about conversations, Carl's settings (src/settingsRecords.ts) and the app's core landing or switching back
 *  (plugin.change on app/core: one core for the box, recorded in the main vault's log, server/supervisor.ts): every
 *  surface hears them whatever vault it has open. Before, a laptop on another vault never heard a core land and found
 *  its Ready card only on its 5-minute look (report 31: 31-230 s after landing). Every other signal (a file or the vault changed, the inbox, a Show) is about one vault's files and reaches
 *  only the surfaces on that vault. */
const CONVERSATION_SIGNALS = new Set(["follow", "project", "notif", "setting", "plugin.change"]);
/** The agent's requests to a device app (Screen, Layout, PluginRead / PluginAct, LaptopBuild:
 *  server/deviceLink.ts): about the app's window, not a vault, so every vault's feed carries them whatever vault the
 *  app has open (each names its device in `to` and has its own id; the app acks it once). Before, a vault switch in
 *  the app left a chat in the other vault sending them nowhere. Show too: a file of a vault the app does not have open
 *  carries that vault's name (server/show.ts), so the app switches to it rather than opening a wrong-vault path. */
export const CONTROL_SIGNALS = new Set(["capture", "layout", "plugin", "build", "show", "laptopRun"]);

/**
 * The box's conversations, whatever vault is open (Carl, 2026-10-29: "conversations never change when the workspace
 * changes"): one feed over every vault's log. Main is the main vault's (another vault's old Main is never shown);
 * every other conversation is the one log that holds it. One sequence (the logs share a clock), so /poll?after=N is
 * exact across all of them. Writing stays each engine's, into its own log. `here`: the open vault, whose own
 * signals this view carries too.
 */
export class GlobalFeed {
  constructor(
    private main: () => ConvLog,
    private all: () => ConvLog[],
    private here: () => ConvLog = main,
  ) {}
  private logs(): ConvLog[] {
    const m = this.main();
    const h = this.here();
    return [...new Set([m, h, ...this.all()])];
  }
  /** A row of `log` this feed shows: everything but another vault's old Main. */
  private shows(log: ConvLog, conv: string | null): boolean {
    return conv !== MAIN || log === this.main();
  }
  /** A record of `log` this feed shows: its conversations' (as above); its signals when it is the open vault's, or
   *  when they are about conversations. */
  private carries(log: ConvLog, r: LogRecord): boolean {
    if (r.conv !== null) return this.shows(log, r.conv);
    if (log === this.here()) return true;
    const t = (r as { signal?: { type?: unknown } }).signal?.type;
    return typeof t === "string" && (CONVERSATION_SIGNALS.has(t) || CONTROL_SIGNALS.has(t));
  }
  /** The log holding conversation `id` (Main: the main vault's), or null. */
  owner(id: string): ConvLog | null {
    if (id === MAIN) return this.main();
    for (const l of this.logs()) if (l.has(id)) return l;
    return null;
  }
  get vault(): string {
    return this.main().vault;
  }
  /** Every log's identity: a cursor from one vault's log alone (before the feed was one) starts over. */
  get epoch(): string {
    const ls = this.logs();
    return ls.length === 1 ? ls[0]!.epoch : `g.${ls.map((l) => l.epoch).join(".")}`;
  }
  latest(): number {
    return Math.max(0, ...this.logs().map((l) => l.latest()));
  }
  has(id: string): boolean {
    return !!this.owner(id);
  }
  picture(id: string): Picture | null {
    return this.owner(id)?.picture(id) ?? null;
  }
  rows(): RowState[] {
    const out: RowState[] = [];
    const seen = new Set<string>();
    for (const l of this.logs())
      for (const r of l.rows()) {
        if (!this.shows(l, r.id) || seen.has(r.id)) continue;
        seen.add(r.id);
        out.push(r);
      }
    return out.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }
  eventsOf(id: string, after = 0): LogRecord[] {
    return this.owner(id)?.eventsOf(id, after) ?? [];
  }
  /** Exactly the records after `after` across every log, in seq order (see ConvLog.after). */
  after(after: number, limit = POLL_LIMIT): PollAnswer {
    const latest = this.latest();
    if (after > latest) return { next: latest, events: [], reset: true };
    if (after === latest) return { next: latest, events: [] };
    let cut = Infinity;
    let all: LogRecord[] = [];
    for (const l of this.logs()) {
      if (after >= l.latest()) continue;
      const a = l.after(after, limit);
      if (a.reset) return { next: latest, events: [], reset: true };
      // A log cut short (`more`) is complete only up to its last record: nothing past that goes out yet.
      if (a.more) cut = Math.min(cut, a.events[a.events.length - 1]?.seq ?? after);
      all = all.concat(a.events.filter((r) => this.carries(l, r)));
    }
    let events = all.filter((r) => r.seq <= cut).sort((a, b) => a.seq - b.seq);
    let more = cut !== Infinity;
    if (events.length > limit) {
      events = events.slice(0, limit);
      more = true;
    }
    if (!more) return { next: latest, events };
    const next = events.length ? events[events.length - 1]!.seq : Math.min(cut, latest);
    return { next, events, more: true };
  }
  wait(ms: number): Promise<void> {
    return Promise.race(this.logs().map((l) => l.wait(ms)));
  }
}

let feed: { main: string; vaults: () => string[]; views: Map<string, GlobalFeed> } | null = null;

/** The box's vaults (the main one first), set at boot: the global feed reads all of their logs. */
export function setFeedVaults(main: string, vaults: () => string[]): void {
  feed = { main, vaults, views: new Map() };
}

/** The feed the clients read on `vault`: every vault's conversations (setFeedVaults) and `vault`'s own signals;
 *  without setFeedVaults, `vault`'s own log. */
export function globalFeed(vault: string): GlobalFeed | ConvLog {
  if (!feed) return convLog(vault);
  const f = feed;
  let v = f.views.get(vault);
  if (!v) {
    v = new GlobalFeed(
      () => convLog(f.main),
      () => conversationVaults(f.main, f.vaults()).map((x) => convLog(x)),
      () => convLog(vault),
    );
    f.views.set(vault, v);
  }
  return v;
}

/** Every vault whose log holds conversations (the main one first); without setFeedVaults, just `fallback`. */
export function chatVaults(fallback: string): string[] {
  return feed ? conversationVaults(feed.main, feed.vaults()) : [fallback];
}

/** The vault whose log holds conversation `id` (Main: the main vault), or null when none does. Without
 *  setFeedVaults: `fallback` when its log has it. */
export function ownerVault(id: string, fallback: string): string | null {
  if (!feed) return convLog(fallback).has(id) ? fallback : null;
  if (id === MAIN) return feed.main;
  for (const v of conversationVaults(feed.main, feed.vaults())) if (convLog(v).has(id)) return v;
  return null;
}

/** The log that holds `vault`'s signals (after the global cutover, a legacy vault's go to the main vault's). */
export function signalLog(vault: string): ConvLog {
  return convLog(feed && globalCutover(feed.main)?.legacyRoots.includes(vault) ? feed.main : vault);
}

/** A vault-level signal on /poll (the vault changed, a file changed, the inbox, notifications, a project). */
export function signal(vault: string, ev: Record<string, unknown>): LogRecord | null {
  try {
    return signalLog(vault).emit(null, { type: "signal", signal: ev });
  } catch (e) {
    console.warn("[convlog] signal failed:", (e as Error).message);
    return null;
  }
}
