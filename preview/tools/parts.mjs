// The harness replay in parts, one runner each (windows-check.yml), and what the parts say together. A part carries the
// whole list it chose from, so a part that is missing, or a scenario no part ran, shows here instead of passing unseen.

/** One run: a scenario on one surface. */
export const runKey = (r) => `${r.surface ?? "-"} ${r.id}`;

/** "2/5" -> { part: 2, parts: 5 }. */
export function parsePart(s) {
  const m = /^(\d+)\/(\d+)$/.exec(s ?? "");
  const part = Number(m?.[1]), parts = Number(m?.[2]);
  if (!m || part < 1 || part > parts) throw new Error(`--part ${s}: expected n/of, 1 to of`);
  return { part, parts };
}

/** Whether the run at `index` of the list is this part's: dealt out like cards, so a group of slow ones is spread. */
export const inPart = (index, { part, parts }) => index % parts === part - 1;

/** One system's parts as one: its results, and what is missing from them (empty: every listed scenario ran once). */
export function joinParts(files) {
  const missing = [];
  const results = files.flatMap((f) => f.results ?? []);
  if (!files.length) return { results, missing: ["no results at all"] };
  const parts = Math.max(...files.map((f) => f.parts));
  for (let n = 1; n <= parts; n++) if (!files.some((f) => f.part === n)) missing.push(`part ${n} of ${parts} has no results`);
  const ran = new Set(results.map(runKey));
  const listed = new Set(files.flatMap((f) => f.listed ?? []));
  if (!listed.size) missing.push("no list of scenarios");
  for (const k of listed) if (!ran.has(k)) missing.push(`${k} ran in no part`);
  return { results, missing };
}

/** The verdict on Windows against Linux: red when anything is missing on either, or a scenario fails only on Windows. */
export function judge(winFiles, linFiles) {
  const win = joinParts(winFiles), lin = joinParts(linFiles);
  const missing = [...win.missing.map((m) => `Windows: ${m}`), ...lin.missing.map((m) => `Linux: ${m}`)];
  const winKeys = new Set(win.results.map(runKey));
  const linBy = new Map(lin.results.map((r) => [runKey(r), r]));
  // The two lists differ (one that its own system listed but did not run is named above already).
  const has = (files, k) => files.some((f) => f.listed?.includes(k));
  for (const k of linBy.keys()) if (!winKeys.has(k) && !has(winFiles, k)) missing.push(`Windows: ${k} ran only on Linux`);
  for (const k of winKeys) if (!linBy.has(k) && !has(linFiles, k)) missing.push(`Linux: ${k} ran only on Windows`);
  const failed = win.results.filter((r) => !r.ok);
  const windowsOnly = failed.filter((r) => linBy.get(runKey(r))?.ok);
  const both = failed.filter((r) => linBy.get(runKey(r)) && !linBy.get(runKey(r)).ok);
  return { red: missing.length > 0 || windowsOnly.length > 0, missing, windowsOnly, both, win: win.results, lin: lin.results };
}
