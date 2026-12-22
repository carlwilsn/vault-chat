// The box's routes for the Python in notes, for the app and for an agent on the box. `note`: the note's vault path.
//   POST /api/v1/python/run     {note, which: [index…] | "all", codes?}   → {ids, v}     codes: the editor's text, ahead of the disk
//   GET  /api/v1/python/state   ?note=&after=&resultsV=&wait=             → RunState      a long poll
//   GET  /api/v1/python/report  ?note=                                    → each block's state and output in words, once done
//   POST /api/v1/python/names   {codes}                                   → {names}      parsed, never run
//   POST /api/v1/python/stop    {note, restart?}                          → {ok}
//   POST /api/v1/python/find    {note, codes}                             → {found}      results left behind by a move, brought to it
import { existsSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { isNote, wordsOf } from "../../src/livenote/blocks";
import type { NoteRunner } from "./runner";

/** A note of this vault by its path (Name.md, or a Name.vc folder); null for anything else. */
export function noteAt(vault: string, note: unknown): string | null {
  const root = resolve(vault, String(note ?? "").replace(/\.vc\/note\.md$/i, ".vc"));
  if (!root.startsWith(resolve(vault) + sep) || !(isNote(root) || /\.vc$/i.test(root))) return null;
  return existsSync(wordsOf(root)) && statSync(wordsOf(root)).isFile() ? root : null;
}

export async function pythonRoute(runner: NoteRunner, vault: string, method: string, url: URL, body: () => Promise<any>): Promise<{ status: number; body: unknown } | null> {
  const m = /^\/api\/v1\/python\/(run|state|report|names|stop|find)$/.exec(url.pathname);
  if (!m) return null;
  const op = m[1]!;
  if ((op === "state" || op === "report") !== (method === "GET")) return { status: 405, body: { error: "wrong method" } };
  const b = method === "GET" ? Object.fromEntries(url.searchParams) : await body();
  if (op === "names") return { status: 200, body: { names: await runner.analyze(Array.isArray(b.codes) ? b.codes.map(String).slice(0, 500) : []) } };
  const root = noteAt(vault, b.note);
  if (!root) return { status: 404, body: { error: `no note there: ${b.note}` } };
  if (op === "find") return { status: 200, body: { found: await runner.find(resolve(vault), root, Array.isArray(b.codes) ? b.codes.map(String) : []) } };
  const s = runner.session(resolve(vault), root);
  if (op === "run") {
    const which = b.which === "all" ? ("all" as const) : Array.isArray(b.which) ? b.which.map(Number).filter(Number.isInteger) : null;
    if (!which) return { status: 400, body: { error: 'which: block indexes, or "all"' } };
    return { status: 200, body: await runner.run(resolve(vault), root, Array.isArray(b.codes) ? b.codes.map(String) : null, which) };
  }
  if (op === "stop") return b.restart ? s.stop() : s.interrupt(), { status: 200, body: { ok: true } };
  if (op === "report") return { status: 200, body: await runner.report(resolve(vault), root) };
  await s.wait(Number(b.after ?? -1), Math.min(25_000, Number(b.wait ?? 0)));
  return { status: 200, body: s.state(Number(b.resultsV ?? -1)) };
}
