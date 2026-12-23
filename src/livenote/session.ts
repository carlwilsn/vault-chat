// What the app knows of a note's Python: each block's result (from the results.jsonl kept with it, so they are there
// with no box and no process), what runs now (the box's runner, server/livenote/), and which results are out of date. One per
// note, whatever shows it (the editor, the view, two tiles). Nothing here runs code but run(), which Run and Run all call.
import { invoke } from "@tauri-apps/api/core";
import { boxGet, boxLinkFor, boxPost, fetchBoxFile } from "../boxChat";
import { onFileChanged } from "../changedFiles";
import { useStore } from "../store";
import { dataRoot, isVc, knows, matchResults, pageSignatures, parseResults, type Kernel, type Names, type Result, type RunState } from "./blocks";

type Live = RunState["live"][string];
/** One block as shown. `why`: its result is out of date, and which kind. */
export type Row = { result: Result | null; live: Live | null; why: "edited" | "above" | string | null; rev: string };

const norm = (p: string) => p.replace(/\\/g, "/");
export class NoteSession {
  readonly root: string;
  kernel: Kernel = "off";
  /** Why the last ask of the box failed (shown under the block that asked). */
  error: { index: number; text: string } | null = null;
  rows: Row[] = [];
  codes: string[] = [];
  private results: Result[] = [];
  private live: RunState["live"] = {};
  private asked = new Set<number>();
  private names = new Map<string, Names>();
  private wanted = new Set<string>();
  private v = -1;
  private resultsV = -1;
  private following = false;
  private loaded = false;
  private subs = new Set<() => void>();
  private offs: (() => void)[] = [];
  private namesTimer: ReturnType<typeof setTimeout> | undefined;
  private pictures = new Map<string, string>();
  constructor(readonly file: string) {
    this.root = dataRoot(norm(file));
    this.offs.push(onFileChanged(`${this.root}/results.jsonl`, () => void this.refresh()));
    void this.load();
  }
  subscribe(f: () => void): () => void {
    this.subs.add(f);
    return () => void this.subs.delete(f);
  }
  close(): void {
    for (const f of [...this.offs, ...this.near]) f();
    clearTimeout(this.namesTimer);
    clearTimeout(this.again);
  }
  private tell(): void {
    for (const f of [...this.subs]) f();
  }

  /** The note's blocks as they are now (typing, an agent's edit). What shows them hears of it just after (`rows` is right
   *  at once): the editor calls this in the middle of its own update, when nothing may be measured. */
  setCodes(codes: string[], live: boolean[] = []): void {
    this.keep = live;
    if (codes.length === this.codes.length && codes.every((c, i) => c === this.codes[i])) return;
    this.codes = codes;
    this.build(false);
    queueMicrotask(() => this.tell());
    if (this.loaded) this.lookFor();
  }
  /** Nothing saved here knows this code: the note may have been moved, renamed or copied by something other than the app
   *  (Explorer, OneDrive, a shell, git). The box looks for the results it left behind and brings them. Runs nothing. */
  private lookFor(): void {
    if (this.sought || !this.codes.some((c) => c.trim()) || knows(this.codes, this.results) > 0) return;
    this.sought = true;
    void this.post("find", { codes: this.codes }).then((r) => {
      if (r.ok && r.data?.found) void this.follow();
    });
  }
  private sought = false;
  /** The notes this one uses, those that use it, and which are out of date (the box knows: it reads their results). */
  under: { note: string; stale: boolean }[] = [];
  over: { note: string; stale: boolean }[] = [];
  updating = false;
  private near: (() => void)[] = [];
  private async askNetwork(): Promise<void> {
    if (!this.results.length) return;
    const link = await boxLinkFor(useStore.getState().vaultPath);
    if (!link) return;
    const r = (await boxGet(link, `/api/v1/python/network?note=${encodeURIComponent(this.note)}`).catch(() => null)) as { uses: NoteSession["under"]; usedBy: NoteSession["over"] } | null;
    if (!r) return;
    const same = JSON.stringify([r.uses, r.usedBy]) === JSON.stringify([this.under, this.over]);
    this.under = r.uses;
    this.over = r.usedBy;
    if (same) return;
    for (const f of this.near.splice(0)) f();
    const vault = norm(useStore.getState().vaultPath ?? "");
    for (const n of r.uses) this.near.push(onFileChanged(`${vault}/${n.note}`, () => void this.askNetwork()));
    for (const n of [...r.uses, ...r.usedBy].filter((x) => /\.md$/i.test(x.note))) for (const f of ["shared.json", "results.jsonl"]) this.near.push(onFileChanged(`${dataRoot(`${vault}/${n.note}`)}/${f}`, () => void this.askNetwork()));
    this.build();
  }
  /** Run again what stands on this note and is out of date. */
  async updateOver(): Promise<void> {
    this.updating = true;
    this.tell();
    await this.post("update", {});
    this.updating = false;
    await this.askNetwork();
    this.tell();
  }
  /** The nth block with this very code. */
  indexOf(code: string, nth: number): number {
    let i = -1;
    for (let k = 0; k <= nth; k++) if ((i = this.codes.indexOf(code, i + 1)) < 0) return -1;
    return i;
  }
  get busy(): boolean {
    return this.asked.size > 0 || Object.keys(this.live).length > 0;
  }

  private build(tell = true): void {
    const { codes } = this;
    // A block that runs for the first time has no saved result yet: matched by what runs, too.
    const all: { id: string; n: number; code: string }[] = [...this.results];
    for (const [id, l] of Object.entries(this.live)) if (!all.some((r) => r.id === id)) all.push({ id, n: l.n, code: l.code });
    const of = matchResults(codes, all);
    const need: string[] = [];
    const known = codes.map((code, i) => {
      const r = this.results.find((x) => x.id === all[of[i]!]?.id);
      if (r && r.code === code) return { code, defs: r.defs, uses: r.uses };
      const n = this.names.get(code);
      if (!n && code.trim()) need.push(code);
      return { code, defs: n?.defs ?? r?.defs ?? [], uses: n?.uses ?? r?.uses ?? [] };
    });
    const { sigs, deps } = pageSignatures(known), whys: (string | null)[] = [];
    this.rows = codes.map((code, i) => {
      const id = all[of[i]!]?.id;
      const result = this.results.find((x) => x.id === id) ?? null;
      const live = (id && this.live[id]) || (this.asked.has(i) ? ({ status: "waiting", out: [], code, n: i } as Live) : null);
      const why = !result ? null : result.code.trim() !== code.trim() ? "edited" : result.sig !== sigs[i] ? "above" : (Object.keys(result.from ?? {}).map((n) => this.under.find((u) => u.note === n && u.stale)).find(Boolean)?.note.replace(/^.*\/|\.md$/g, "") ?? deps[i]!.map((k) => whys[k]).find((w) => w && w !== "edited" && w !== "above") ?? null);
      whys[i] = why;
      return { result, live, why, rev: `${id ?? ""}|${result?.at ?? ""}|${why ?? ""}|${live ? this.v : ""}|${live?.status ?? ""}|${this.error?.index === i ? this.error.text : ""}` };
    });
    this.freshen();
    if (tell) this.tell();
    if (need.length && this.results.length) this.askNames(need);
  }
  private keep: boolean[] = [];
  private again: ReturnType<typeof setTimeout> | undefined;
  private lastFresh = 0;
  /** `run live` blocks whose file or note changed run again by themselves: only code he has run here as it stands. */
  private freshen(): void {
    clearTimeout(this.again);
    const due = this.rows.flatMap((r, i) => (this.keep[i] && r.result && r.why && r.why !== "edited" && r.why !== "above" ? [i] : []));
    if (due.length && !this.busy) this.again = setTimeout(() => { this.lastFresh = Date.now(); void this.run(due, true); }, Math.max(250, 2000 - (Date.now() - this.lastFresh)));
  }
  /** The names an edited block makes and reads (the box parses it, nothing runs), a moment after the typing. */
  private askNames(codes: string[]): void {
    for (const c of codes) this.wanted.add(c);
    clearTimeout(this.namesTimer);
    this.namesTimer = setTimeout(() => {
      const ask = this.codes.filter((c) => this.wanted.has(c));
      this.wanted.clear();
      if (!ask.length) return;
      void this.post("names", { codes: ask }).then((r) => {
        const got = r.data?.names as Names[] | undefined;
        if (!r.ok || !got) return; // no box: what the saved results say is used
        ask.forEach((c, i) => got[i] && this.names.set(c, got[i]!));
        this.build();
      });
    }, 350);
  }

  // ---- the box

  private rel(p = this.root): string {
    const v = norm(useStore.getState().vaultPath ?? "");
    return p.startsWith(v + "/") ? p.slice(v.length + 1) : p;
  }
  /** The note as the box names it: Name.md (or Name.vc). */
  private get note(): string {
    return this.rel(isVc(this.file) ? this.root : norm(this.file));
  }
  private async post(op: string, payload: Record<string, unknown>) {
    const link = await boxLinkFor(useStore.getState().vaultPath);
    if (!link) return { ok: false, error: "Code runs on the box, and this app is not connected to it." } as Awaited<ReturnType<typeof boxPost>>;
    const r = await boxPost(link, `/api/v1/python/${op}`, { note: this.note, ...payload });
    return r.network ? { ...r, error: "Code runs on the box, and it cannot be reached right now." } : r;
  }
  /** Run these blocks (indexes), or all of them, on the text as it is here, saved or not. */
  async run(which: number[] | "all", above = false): Promise<void> { // above: first what they stand on, where it is not current
    const list = which === "all" ? this.codes.map((_, i) => i) : which;
    if (!list.length) return;
    this.error = null;
    for (const i of list) this.asked.add(i);
    this.build();
    const r = await this.post("run", { codes: this.codes, which, above });
    if (!r.ok) {
      this.asked.clear();
      this.error = { index: list[0]!, text: r.error ?? "The box did not answer." };
      this.build();
      return;
    }
    void this.follow(true);
  }
  async stop(restart = false): Promise<void> {
    await this.post("stop", { restart });
  }
  /** Follow the box's session while something runs. */
  private async follow(fresh = false): Promise<void> {
    if (this.following) return;
    this.following = true;
    try {
      for (let first = true; ; first = false) {
        const link = await boxLinkFor(useStore.getState().vaultPath);
        if (!link) return;
        const s = (await boxGet(link, `/api/v1/python/state?note=${encodeURIComponent(this.note)}&after=${first ? -1 : this.v}&resultsV=${this.resultsV}&wait=${first ? 0 : 20000}`, 35_000)) as RunState;
        this.keepPictures(s);
        this.v = s.v;
        this.kernel = s.kernel;
        this.live = s.live ?? {};
        if (s.results) {
          this.results = s.results;
          this.resultsV = s.resultsV;
        }
        this.asked.clear();
        this.build();
        if (!Object.keys(this.live).length && s.kernel !== "busy" && s.kernel !== "starting") return void this.askNetwork();
      }
    } catch (e) {
      if (fresh || this.busy) this.error = { index: 0, text: `Lost the box while it ran: ${(e as Error).message ?? e}. What finished is saved.` };
      this.asked.clear();
      this.live = {};
      this.build();
    } finally {
      this.following = false;
    }
  }
  /** A chart that just came over the wire stays on screen as it is when its file name replaces its bytes. */
  private keepPictures(s: RunState): void {
    for (const r of s.results ?? []) {
      const was = this.live[r.id]?.out.filter((o) => o.type === "image") ?? [];
      r.out.filter((o) => o.type === "image").forEach((o, i) => {
        const b = was[i];
        if (o.type !== "image" || b?.type !== "image") return;
        if (o.file && b.data) this.pictures.set(`${o.file}@${r.at}`, `data:${b.mime};base64,${b.data}`);
        if (o.narrow?.file && b.narrow?.data) this.pictures.set(`${o.narrow.file}@${r.at}`, `data:${b.mime};base64,${b.narrow.data}`);
      });
    }
    if (this.pictures.size > 200) for (const k of [...this.pictures.keys()].slice(0, 100)) this.pictures.delete(k);
  }
  /** The picture's address, when it has been shown before. */
  pictureSeen(o: { mime: string; file?: string; data?: string }, at: string): string | undefined {
    return o.data ? `data:${o.mime};base64,${o.data}` : this.pictures.get(`${o.file}@${at}`);
  }
  /** Where an image output's picture is: the bytes that came with it, this disk's copy, else the box's. */
  async picture(o: { mime: string; file?: string; data?: string }, at: string): Promise<string> {
    const k = `${o.file}@${at}`, had = this.pictureSeen(o, at);
    if (had) return had;
    let bytes: Uint8Array | null;
    try {
      bytes = new Uint8Array(await invoke<number[]>("read_binary_file", { path: `${this.root}/${o.file}` }));
    } catch {
      const link = await boxLinkFor(useStore.getState().vaultPath);
      bytes = link ? await fetchBoxFile(link, `${this.rel()}/${o.file}`) : null;
    }
    if (!bytes) throw new Error("not found");
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: o.mime }));
    this.pictures.set(k, url);
    return url;
  }

  private async load(): Promise<void> {
    try {
      this.results = parseResults(await invoke<string>("read_text_file", { path: `${this.root}/results.jsonl` }));
    } catch { /* never run */ }
    this.loaded = true;
    if (!this.codes.length) return;
    this.build();
    this.lookFor();
    void this.askNetwork();
  }
  /** results.jsonl changed underneath (an agent ran it, a sync): the box's word if it answers, else the file. */
  private async refresh(): Promise<void> {
    if (this.following || !this.loaded) return;
    await this.load();
    void this.follow().catch(() => {});
  }
}

const open = new Map<string, { s: NoteSession; n: number; t?: ReturnType<typeof setTimeout> }>();
/** The note's session, held while something shows it (and a moment longer: the editor and the view swap places). */
export function holdSession(file: string): { session: NoteSession; release: () => void } {
  let e = open.get(file);
  if (!e) open.set(file, (e = { s: new NoteSession(file), n: 0 }));
  e.n++;
  clearTimeout(e.t);
  let held = true;
  return {
    session: e.s,
    release: () => {
      if (!held) return;
      held = false;
      if (--e!.n === 0) e!.t = setTimeout(() => (e!.s.close(), open.delete(file)), 5000);
    },
  };
}
export const sessionOf = (file: string): NoteSession | null => open.get(file)?.s ?? null;
