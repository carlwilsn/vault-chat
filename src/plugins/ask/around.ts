// What a Ctrl+K question brings along besides the file it was asked from: what is on his screen, the text of the other
// files open in the viewer (an edit may go there), and the files his words may name, so the agent can act at once
// instead of looking around first.
import { invoke } from "@tauri-apps/api/core";
import { fileKind, isUnreadableAsText } from "../../fileKind";
import { useStore } from "../../store";
import { tilesForLayout } from "../../tiles";
import { isUnsaved } from "../../liveReload";
import { tileDraftList } from "../composer/draft";
import { editable } from "../../viewerRegistry";
import { isWebAddress } from "../../webPane";
import { isNoFile, windowOf } from "../../windows/address";
import { inVault } from "./images";
import { askBoxes } from "./view";

export type OpenFile = { file: string; rel: string; text: string };
/** Longer than this a file does not go along. */
const MAX_TEXT = 400_000;

/** The files open in the viewer that can be edited, but `except`. */
export function openFiles(vault: string | null, except?: string | null): OpenFile[] {
  if (!vault) return [];
  const s = useStore.getState();
  const shown = s.panes.length ? s.panes.map((p) => ({ file: p.file, text: p.content })) : s.currentFile ? [{ file: s.currentFile, text: s.currentContent }] : [];
  const seen = new Set<string>([except ?? ""]);
  return shown.flatMap(({ file, text }) => {
    if (seen.has(file) || isNoFile(file) || text.length > MAX_TEXT || !editable(fileKind(file).kind)) return [];
    seen.add(file);
    const rel = inVault(vault, file);
    return rel ? [{ file, rel, text: text.replace(/\r\n?/g, "\n") }] : [];
  });
}

/** What is on his screen, a line each. */
export function onScreenNow(vault: string | null): string {
  const s = useStore.getState();
  const chat = (id: string | null) => s.conversations.find((c) => c.id === id)?.title || "Main";
  type Tile = { tile: string; spot: string; empty?: boolean; file?: string; chat?: string; focused?: boolean };
  const tiles = (tilesForLayout((p) => (vault && inVault(vault, p)) || p) as Tile[]).map((t) => {
    const what = t.empty || (!t.file && !t.chat) ? "empty" : t.file || `the chat "${chat(t.chat!)}"`;
    return `- ${t.spot} (tile ${t.tile}): ${what}${t.focused ? ", the one he is in" : ""}`;
  });
  return [...tiles, `- file tree: ${s.leftCollapsed ? "closed" : "open"}; chat panel: ${s.rightCollapsed || s.popoutOpen ? "closed" : `open, on "${chat(s.activeConversationId)}"`}`].join("\n");
}

const wordsOf = (t: string): string[] => t.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
const COMMON = new Set("the and for with that this from into open file show put next add beside make can you please what when where how why are was not but all any new page note notes todo list".split(" ").filter((w) => w !== "todo"));

/** The files his words may name, best first: words of the name shared with the ask, rare ones counting most; then those of
 *  its folders under `root` ("my math notes" for Math/Calculus notes.md), else he waits for a search. */
export function filesNamed<F extends { path: string; name: string; is_dir?: boolean; hidden?: boolean }>(ask: string, files: F[], root = "", most = 8): F[] {
  const all = wordsOf(ask);
  const said = [...new Set(all)].filter((w) => !COMMON.has(w));
  if (!said.length) return [];
  const list = files.filter((f) => !f.is_dir && !f.hidden).map((f) => ({ f, words: wordsOf(f.name.replace(/\.[^.]+$/, "")), dirs: wordsOf((root && inVault(root, f.path)?.replace(/[^/]*$/, "")) || ""), ext: (/\.([^.]+)$/.exec(f.name)?.[1] ?? "").toLowerCase() }));
  // "calc" is "calculus" too.
  const same = (a: string, b: string) => a === b || (a.length >= 3 && b.startsWith(a)) || (b.length >= 4 && a.startsWith(b));
  const weight = new Map(said.map((w) => [w, Math.log(1 + list.length / (1 + list.filter((x) => [...x.words, ...x.dirs].some((n) => same(w, n))).length))]));
  return list
    .map(({ f, words, dirs, ext }) => {
      const hits = said.filter((w) => words.some((n) => same(w, n)));
      const under = said.filter((w) => !hits.includes(w) && dirs.some((n) => same(w, n)));
      const score = hits.reduce((n, w) => n + weight.get(w)!, 0) + under.reduce((n, w) => n + 0.6 * weight.get(w)!, 0) + (all.some((w) => COMMON.has(w) && words.includes(w)) ? 0.1 : 0);
      return { f, score: hits.length || under.length ? score + (said.includes(ext) ? 1 : 0) - 0.05 * Math.max(0, words.length - hits.length) : 0 };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.f.path.length - b.f.path.length)
    .slice(0, most)
    .map((x) => x.f);
}

/** FILES HE MAY MEAN, with the headings of the likeliest notes. */
export async function filesHeMayMean(ask: string, vault: string | null): Promise<string> {
  if (!vault) return "";
  const hits = filesNamed(ask, useStore.getState().files, vault);
  const lines = await Promise.all(
    hits.map(async (f, i) => {
      const rel = inVault(vault, f.path);
      if (!rel) return [];
      if (i > 1 || !/\.md$/i.test(f.name) || isUnreadableAsText(f.path)) return [`- ${rel}`];
      const text = await invoke<string>("read_text_file", { path: f.path }).catch(() => "");
      const heads = (text.match(/^#{1,6}[ \t].*$/gm) ?? []).slice(0, 40).map((h) => h.replace(/^#+\s*/, "").trim());
      return [`- ${rel}${heads.length ? ` (headings: ${heads.join(" | ").slice(0, 1200)})` : ""}`];
    }),
  );
  return lines.flat().join("\n");
}

export type Way = { tile: string; spot: string; name: string; file?: string; /** What would go with it. */ mark?: "draft" | "unsaved" | "unsent" };
/** The tiles open now, for him to say which makes way for another file. */
export function tilesToPick(): Way[] {
  const s = useStore.getState();
  const drafts = new Set(askBoxes().flatMap(([, b]) => b.drafts?.() ?? []));
  const typed = new Set(tileDraftList().filter(([, d]) => d.useDraft.getState().input.trim()).map(([id]) => id));
  type Tile = { tile: string; spot: string; file?: string; chat?: string };
  return (tilesForLayout((p) => p) as Tile[]).flatMap((t): Way[] => {
    if (t.chat) return [{ tile: t.tile, spot: t.spot, name: s.conversations.find((c) => c.id === t.chat)?.title || "Main", ...(typed.has(t.chat) ? { mark: "unsent" as const } : {}) }];
    if (!t.file) return [];
    const seenWindow = windowOf(t.file);
    if (seenWindow) return [{ tile: t.tile, spot: t.spot, name: seenWindow.title }];
    if (isWebAddress(t.file)) return [{ tile: t.tile, spot: t.spot, name: s.webTitles[t.file] || new URL(t.file).hostname }];
    return [{ tile: t.tile, spot: t.spot, name: noteName(t.file), file: t.file, ...(drafts.has(t.file) ? { mark: "draft" as const } : isUnsaved(t.file) ? { mark: "unsaved" as const } : {}) }];
  });
}
/** The one his typed answer names ("the calc one", "left"), or null. */
export function wayNamed(answer: string, ways: Way[]): Way | null {
  const all = answer.trim().toLowerCase().replace(/[.!]+$/, "");
  const a = all.replace(/^the /, "").replace(/ (one|tile|note)$/, "");
  const exact = ways.filter((w) => [all, a].includes(w.name.toLowerCase()) || w.spot === a.replace(/ /g, "-"));
  if (exact.length === 1) return exact[0]!;
  const hits = ways.filter((w) => filesNamed(a, [{ path: w.name, name: `${w.name}.x` }]).length);
  return hits.length === 1 ? hits[0]! : null;
}
/** A file as he calls it: "Thoughts" for Thoughts.md. */
export const noteName = (path: string): string => (path.split(/[\\/]/).pop() ?? path).replace(/\.md$/i, "");
