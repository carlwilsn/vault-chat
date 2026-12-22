// The box's `.vc` routes, for the app and for an agent on the box. `note`: the note's vault path (Name.vc).
//   POST /api/v1/vc/run     {note, which: [index…] | "all", codes?}   → {ids, v}     codes: the editor's text, ahead of the disk
//   GET  /api/v1/vc/state   ?note=&after=&resultsV=&wait=             → VcState      a long poll
//   GET  /api/v1/vc/report  ?note=                                    → each block's state and output in words, once done
//   POST /api/v1/vc/names   {codes}                                   → {names}      parsed, never run
//   POST /api/v1/vc/stop    {note, restart?}                          → {ok}
import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { VcRunner } from "./runner";

export async function vcRoute(runner: VcRunner, vault: string, method: string, url: URL, body: () => Promise<any>): Promise<{ status: number; body: unknown } | null> {
  const m = /^\/api\/v1\/vc\/(run|state|report|names|stop)$/.exec(url.pathname);
  if (!m) return null;
  const op = m[1]!;
  if ((op === "state" || op === "report") !== (method === "GET")) return { status: 405, body: { error: "wrong method" } };
  const b = method === "GET" ? Object.fromEntries(url.searchParams) : await body();
  if (op === "names") return { status: 200, body: { names: await runner.analyze(Array.isArray(b.codes) ? b.codes.map(String).slice(0, 500) : []) } };
  const root = resolve(vault, String(b.note ?? "").replace(/\/note\.md$/, ""));
  if (!root.startsWith(resolve(vault) + sep) || !/\.vc$/i.test(root) || !existsSync(join(root, "note.md")) || !statSync(root).isDirectory()) return { status: 404, body: { error: `no .vc note there: ${b.note}` } };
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
