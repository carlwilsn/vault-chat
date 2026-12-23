// The box's routes for the Python in notes, for the app and for an agent on the box. `note`: the note's vault path.
//   POST /api/v1/python/run     {note, which: [index…] | "all", codes?}   → {ids, v}     codes: the editor's text, ahead of the disk
//   GET  /api/v1/python/state   ?note=&after=&resultsV=&wait=             → RunState      a long poll
//   GET  /api/v1/python/report  ?note=                                    → each block's state and output in words, once done
//   POST /api/v1/python/names   {codes}                                   → {names}      parsed, never run
//   POST /api/v1/python/stop    {note, restart?}                          → {ok}
//   GET  /api/v1/python/network ?note=                                    → {uses, usedBy}: the notes it stands on, and those on it
//   POST /api/v1/python/update  {note}                                    → {ran, failed}: every out-of-date note that stands on it
//   POST /api/v1/python/pdf     {note, html}                              → {pdf, pages}: Name.pdf beside the note
//   POST /api/v1/python/ask     {note, prompt, doc, open?, done?} | {note, stop}   an ask sent from the note (ask.ts)
//   GET  /api/v1/python/asked   ?note=&id=&after=                         → how it goes; its one edit when done
//   POST /api/v1/python/find    {note, codes}                             → {found}      results left behind by a move, brought to it
import { existsSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { isNote, wordsOf } from "../../src/livenote/blocks";
import type { NoteRunner } from "./runner";
import { printNote } from "./print";
import { within } from "./within";
import type { AskBody, NoteAsks } from "./ask";

/** A note of this vault by its path (Name.md, or a Name.vc folder); null for anything else. */
export function noteAt(vault: string, note: unknown): string | null {
  const root = resolve(vault, String(note ?? "").replace(/\.vc\/note\.md$/i, ".vc"));
  if (!root.startsWith(resolve(vault) + sep) || !(isNote(root) || /\.vc$/i.test(root))) return null;
  return within(vault, wordsOf(root)) && existsSync(wordsOf(root)) && statSync(wordsOf(root)).isFile() ? root : null;
}

export async function pythonRoute(runner: NoteRunner, vault: string, method: string, url: URL, body: () => Promise<any>, asks?: NoteAsks): Promise<{ status: number; body: unknown } | null> {
  const m = /^\/api\/v1\/python\/(run|state|report|names|stop|find|network|update|pdf|ask|asked)$/.exec(url.pathname);
  if (!m) return null;
  const op = m[1]!;
  if ((op === "state" || op === "report" || op === "network" || op === "asked") !== (method === "GET")) return { status: 405, body: { error: "wrong method" } };
  const b = method === "GET" ? Object.fromEntries(url.searchParams) : await body();
  if (op === "names") return { status: 200, body: { names: await runner.analyze(Array.isArray(b.codes) ? b.codes.map(String).slice(0, 500) : []) } };
  const root = noteAt(vault, b.note);
  if (!root) return { status: 404, body: { error: `no note there: ${b.note}` } };
  if (op === "find") return { status: 200, body: { found: await runner.find(resolve(vault), root, Array.isArray(b.codes) ? b.codes.map(String) : []) } };
  if (op === "ask" || op === "asked") {
    if (!asks) return { status: 503, body: { error: "no agent here answers asks from a note" } };
    if (op === "asked") return ((s) => (s ? { status: 200, body: s } : { status: 404, body: { error: "no such ask" } }))(await asks.poll(String(b.id), Number(b.after ?? 0), 20_000));
    if (b.stop) return asks.stop(String(b.stop)), { status: 200, body: { ok: true } };
    if (typeof b.prompt !== "string" || !b.prompt.trim() || typeof b.doc?.text !== "string") return { status: 400, body: { error: "prompt, doc" } };
    return { status: 200, body: asks.start(root, b as AskBody) };
  }
  if (op === "network") return { status: 200, body: await runner.network(resolve(vault), root) };
  if (op === "update") return { status: 200, body: await runner.update(resolve(vault), root) };
  if (op === "pdf") {
    if (typeof b.html !== "string") return { status: 400, body: { error: "html: the page to print" } };
    return { status: 200, body: await printNote(root, b.html, { footer: b.footer !== false }) };
  }
  const s = runner.session(resolve(vault), root);
  if (op === "run") {
    const which = b.which === "all" ? ("all" as const) : Array.isArray(b.which) ? b.which.map(Number).filter(Number.isInteger) : null;
    if (!which) return { status: 400, body: { error: 'which: block indexes, or "all"' } };
    return { status: 200, body: await runner.run(resolve(vault), root, Array.isArray(b.codes) ? b.codes.map(String) : null, which, b.above === true) };
  }
  if (op === "stop") return b.restart ? s.stop() : s.interrupt(), { status: 200, body: { ok: true } };
  if (op === "report") return { status: 200, body: await runner.report(resolve(vault), root) };
  await s.wait(Number(b.after ?? -1), Math.min(25_000, Number(b.wait ?? 0)));
  return { status: 200, body: s.state(Number(b.resultsV ?? -1)) };
}
