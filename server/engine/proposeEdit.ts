// ProposeEdit: the one tool that turns Ctrl+K into an edit. The agent says WHAT kind of edit (replace, insert
// or delete) and WHERE (line numbers or exact text); nothing is written. The box resolves it against the open file into
// a concrete range (resolveProposal) and refuses what cannot be right (an insertion that repeats lines the file already
// has, a text that is not there, a change outside what Carl selected) with an error the agent can act on. The proposal reaches the popover
// (SideState.proposals, handled in claude/side.ts), where Carl accepts or rejects it; git is the undo.
import { fitScope, SCOPE_RULE, type Doc } from "../../src/plugins/ask/review";
import type { EditProposal, ToolSpec } from "./backend";

export const PROPOSE_EDIT = "ProposeEdit";

export const proposeEditSpec: ToolSpec = {
  type: "function",
  name: PROPOSE_EDIT,
  description:
    "Change the draft: the file Carl asked from, or with file another one open in the viewer, with your edits so far in it. The file is not written; he sees the draft in the text itself and takes all of it or none. " +
    `${SCOPE_RULE} ` +
    "Pick the action that matches the change: " +
    "replace = existing text becomes newText (rewording, adding comments to existing code, fixing, reformatting: the result REPLACES the old lines, so newText is the new version of just that range, not an addition next to it); " +
    "insert = newText is NEW text that is not in the file yet, added at one spot (before/after a line, or at the cursor); it must carry only the new lines, never a copy of lines already in the file; " +
    "delete = existing text is removed. " +
    "Where: line numbers (startLine/endLine, 1-based, inclusive; afterLine/beforeLine for an insert, afterLine 0 = top of the file) as numbered in FILE, or oldText (exact text of the file, which must occur once). With neither: replace and delete act on his SELECTION, insert at his CURSOR. Organizing, cleaning up or rewriting is a replace of the lines it covers, never an insert of a new version. " +
    "Only what this message changes: what the draft already has stays. Several places: one call for each, all in the same step, touching only the lines that change (line numbers always mean FILE as you were given it); they show as one edit. Calling again for the same text replaces that proposal. If the tool returns an error, fix the call and call it again. Your turn ends once your edits are accepted by the tool, so do anything else he asked for first. newText has no code fences and no commentary, and is in the file's own style. " +
    "Use it when Carl asks for a change to the file; answer in words when he only asks a question.",
  inputSchema: {
    type: "object",
    properties: {
      file: { type: "string", description: "First, and only for another file than the one he asked from: its path as OPEN FILES gives it. Line numbers then mean that file, and wider is not needed. A move between two files is a delete in one and an insert in the other, in one step. A file that is not open in the viewer: file and action alone (insert), once, and nothing beside it: he is told it is not open, and you are asked again once he has opened it." },
      action: { type: "string", enum: ["replace", "insert", "delete"], description: "replace existing text, insert new text, or delete existing text." },
      newText: { type: "string", description: "replace: the new text for the range. insert: the new lines only. delete: omit." },
      startLine: { type: "integer", description: "replace/delete: first line of the range (1-based)." },
      endLine: { type: "integer", description: "replace/delete: last line of the range (inclusive); default startLine." },
      oldText: { type: "string", description: "replace/delete: the exact existing text to act on (must occur exactly once); alternative to line numbers." },
      afterLine: { type: "integer", description: "insert: put newText after this line (0 = at the very top)." },
      beforeLine: { type: "integer", description: "insert: put newText before this line." },
      more: { type: "boolean", description: "Only when another tool call he asked for must come after this step. Never to explain the edit: left out, it is your whole answer and your turn ends." },
      wider: { type: "string", description: "Needed for any edit past his selection (or, with nothing selected, any but new text at his cursor): the words of his message that name that text or ask for it, copied exactly." },
      assumed: { type: "string", description: "Usually left out. The value you had to guess or choose because he did not give it, or the fact in the file that contradicts what he asked, as one short sentence (\"Four of the five are due Dec 2, not Nov 30.\"). Shown to him as a warning. Not for what you corrected, wrote or changed, or why, nor for how you read his words when one reading is plain: he sees the edit." },
      image: {
        type: "object",
        description: "A picture to put in, last in the call: he sees it being drawn. newText has ![what it shows](image) where it goes; the box saves it as a new file and puts its path there. A new one (a likeness, a scene, a diagram, a chart): svg, drawn with care, back to front: real proportions, shapes that join, nothing cut off by the viewBox, readable on a dark page (a background of its own). A change to one that is there: replace its line, with of and edits, touching only the shapes that change; the rest stays as he knows it.",
        properties: {
          name: { type: "string", description: "Its file name, a word or two." },
          of: { type: "string", description: "The drawing to change: its path as the note links it." },
          edits: {
            type: "array",
            description: "With of: exact text of that drawing's source (occurring once) and what it becomes. Its source unknown to you: none, and you are told it.",
            items: { type: "object", properties: { old: { type: "string" }, new: { type: "string" } }, required: ["old", "new"], additionalProperties: false },
          },
          svg: { type: "string", description: "A new one: the whole <svg>, with a viewBox; nothing loaded from elsewhere." },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

/** The open file as the popover saw it: its text and the selection (from === to: the cursor), as character offsets; `path`: where it is, `root`: its vault. */
export type EditDoc = Doc & { path?: string; root?: string; /** Its path in the vault, as the agent names it. */ rel?: string };

const lineOf = (t: string, at: number): number => t.slice(0, at).split("\n").length;
/** Why an edit reaches too far, said to the agent. */
const outOfScope = (d: EditDoc): string =>
  (d.from === d.to
    ? `Nothing is selected (his cursor is on line ${lineOf(d.text, d.from)}), so this needs wider: his words that name this text. `
    : `That reaches outside his selection (lines ${lineOf(d.text, d.from)}-${lineOf(d.text, d.to - 1)}); leave text around it out of newText. `) + SCOPE_RULE;

export type Resolved = { ok: true; proposal: EditProposal } | { ok: false; error: string };

const fail = (error: string): Resolved => ({ ok: false, error });

/** Offset where line n (1-based) starts, and where it ends including its newline. */
function lineBounds(text: string, startLine: number, endLine: number): { from: number; to: number } {
  let from = 0;
  for (let i = 1; i < startLine; i++) from = text.indexOf("\n", from) + 1;
  let to = from;
  for (let i = startLine; i <= endLine; i++) {
    const nl = text.indexOf("\n", to);
    to = nl < 0 ? text.length : nl + 1;
  }
  return { from, to };
}

const lineCount = (t: string): number => (t === "" ? 0 : t.split("\n").length - (t.endsWith("\n") ? 1 : 0));
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);

/** Lines worth comparing: not blank, not a lone brace or `end`. */
const substantive = (l: string): boolean => l.trim().length >= 4;

/** The lines of `newText` that the file already has (trimmed, whole-line match). */
export function repeatedLines(doc: string, newText: string): string[] {
  const have = new Set(doc.split("\n").map((l) => l.trim()));
  return newText.split("\n").filter((l) => substantive(l) && have.has(l.trim()));
}

/** Distinct words (4+ letters or digits, lowercased). */
const words = (t: string): Set<string> => new Set(t.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);

/**
 * Whether `newText` is a reworded copy of the file (an "organized" version of it): nearly all its words are the
 * file's, it carries most of the file's words, and it is at least half the file's size. A summary is much shorter
 * and carries few of the file's words; a new item or function carries few too. Carl's "organize this file" became
 * an insert of the clean version beside the old one (11-25: 93% of its words were the file's, 80% of the file's words were in it).
 */
export function rewordedCopy(doc: string, newText: string): boolean {
  const have = words(doc);
  const add = words(newText);
  if (have.size < 12 || add.size < 8) return false;
  const size = (t: string) => t.split("\n").filter(substantive).length;
  if (size(newText) * 2 < size(doc)) return false;
  let shared = 0;
  for (const w of add) if (have.has(w)) shared++;
  return shared >= 0.85 * add.size && shared >= 0.6 * have.size;
}

/**
 * Whether a replace's `newText` is largely a copy of the file OUTSIDE the range it replaces (said as what it repeats),
 * or null. Lines the replaced range itself has do not count: rewording, commenting or reformatting those lines repeats
 * them by design. Two ways it shows: lines repeated as they are (at least 3, and half of newText's lines), or a reworded
 * copy of the outside text (most of the outside's own words, the replaced range's left out, and not much shorter).
 * 11-25: one selected line was replaced with a rewrite of the 23 lines above it, so the file held both.
 */
export function copiesOutside(t: string, from: number, to: number, newText: string): string | null {
  const outside = t.slice(0, from) + t.slice(to);
  if (!outside.trim()) return null;
  const inRange = new Set(t.slice(from, to).split("\n").map((l) => l.trim()));
  const outLines = new Set(outside.split("\n").map((l) => l.trim()));
  const subst = newText.split("\n").filter(substantive);
  const dup = subst.filter((l) => outLines.has(l.trim()) && !inRange.has(l.trim()));
  if (dup.length >= 3 && dup.length * 2 >= subst.length) return `${dup.length} lines as they are, for example ${JSON.stringify(dup[0]!.trim())}`;
  // Reworded: newText carries most of the outside's own words (those the range does not have) and is not much
  // shorter than it. New words in newText do not matter here (a rewrite that also adds the asked-for items is one).
  const own = words(t.slice(from, to));
  const have = [...words(outside)].filter((w) => !own.has(w));
  if (have.length < 12) return null;
  const size = (x: string) => x.split("\n").filter(substantive).length;
  if (size(newText) * 2 < size(outside)) return null;
  const add = words(newText);
  const shared = have.filter((w) => add.has(w)).length;
  return shared >= 0.6 * have.length ? `a reworded copy of it: ${shared} of its ${have.length} words` : null;
}

/** New text right under a quote is read as more of it (a poem came out in its italics, 12-26): a blank line parts them. */
function clearOfQuote(t: string, at: number, out: string): string {
  const [, gap, first] = /^(\n*)([^\n]*)/.exec(out)!;
  const above = /([^\n]*)(\n*)$/.exec(t.slice(0, at))!;
  const quote = /^\s*>(?!>)/;
  return above[2]!.length + gap!.length === 1 && quote.test(above[1]!) && first!.trim() && !quote.test(first!) ? "\n" + out : out;
}

const slashed = (p: string) => p.replace(/\\/g, "/").toLowerCase();
/** The open file an edit names (`file`), the one he asked from when it names none, or why it can't be changed. */
export function docFor(own: EditDoc | null, open: EditDoc[], args: unknown): { doc: EditDoc | null } | { closed: string } | { error: string } {
  const raw = (args as { file?: unknown } | null)?.file;
  const want = typeof raw === "string" ? slashed(raw.trim()).replace(/^\.?\//, "") : "";
  const files = open.map((d) => d.rel).join(", ");
  if (!want) return own || !open.length ? { doc: own } : { error: `say which file: ${files}.` };
  const is = (d: EditDoc) => !!d.rel && slashed(d.rel) === want;
  if (own && is(own)) return { doc: own };
  const named = open.filter((d) => d.rel && slashed(d.rel).split("/").pop() === want.split("/").pop());
  const doc = open.find(is) ?? (named.length === 1 ? named[0] : undefined);
  return doc ? { doc } : { closed: String(raw).trim() };
}

/** Turn the agent's call into one concrete range of the open file, or the reason it cannot. */
export function resolveProposal(doc: EditDoc | null, args: unknown): Resolved {
  const a = (args ?? {}) as Record<string, unknown>;
  const action = a.action === undefined ? "replace" : a.action;
  if (action !== "replace" && action !== "insert" && action !== "delete") return fail('action must be "replace", "insert" or "delete".');
  const newText = typeof a.newText === "string" ? a.newText : null;
  const assumed = typeof a.assumed === "string" ? a.assumed.trim().slice(0, 300) : "";
  const tell = assumed ? { tell: assumed } : {};
  if (action !== "delete" && newText === null) return fail(`${action} needs newText (a string).`);
  // A client that sends no file: the selection (or cursor) is the only place there is. Lines or text elsewhere cannot
  // be placed, and must not land on the selection instead (11-25: a rewrite of lines 1-24 replaced the one selected line).
  if (!doc) {
    if (["startLine", "endLine", "afterLine", "beforeLine", "oldText"].some((k) => a[k] !== undefined && a[k] !== null && a[k] !== "")) {
      return fail("This editor sent no file, so lines or text elsewhere cannot be placed: leave out startLine/endLine/afterLine/beforeLine/oldText; replace and delete then act on his selection, insert at his cursor.");
    }
    return { ok: true, proposal: { newText: newText ?? "", kind: action, ...tell } };
  }

  const wider = typeof a.wider === "string" && a.wider.trim() ? { wider: a.wider.trim().slice(0, 300) } : {};
  const t = doc.text;
  const n = lineCount(t);
  const startLine = int(a.startLine);
  const endLine = int(a.endLine) ?? startLine;
  const oldText = typeof a.oldText === "string" && a.oldText !== "" ? a.oldText : null;

  // The range the action applies to (replace, delete), or the point (insert).
  let from: number;
  let to: number;
  let wholeLines = false;
  if (action === "insert") {
    const after = int(a.afterLine);
    const before = int(a.beforeLine);
    if (after !== null && before !== null) return fail("insert takes afterLine or beforeLine, not both.");
    if (after !== null) {
      if (after < 0 || after > n) return fail(`afterLine ${after} is outside the file (0 to ${n}).`);
      from = to = after === 0 ? 0 : lineBounds(t, after, after).to;
      wholeLines = true;
    } else if (before !== null) {
      if (before < 1 || before > n + 1) return fail(`beforeLine ${before} is outside the file (1 to ${n + 1}).`);
      from = to = before > n ? t.length : lineBounds(t, before, before).from;
      wholeLines = true;
    } else {
      from = to = doc.to;
    }
    // Beside the cursor or inside the selection first: what is wrong with a new version elsewhere is where it goes.
    if (!fitScope(doc, { from, to, newText: newText!, ...wider })) return fail(outOfScope(doc));
    const dup = repeatedLines(t, newText!);
    const subst = newText!.split("\n").filter(substantive).length;
    if (dup.length >= 2 && dup.length * 2 >= subst) {
      return fail(
        `This insert repeats ${dup.length} line(s) the file already has (for example ${JSON.stringify(dup[0]!.trim())}). An insert must carry only NEW lines. ` +
          "To change existing lines (add comments, reword, fix), call replace over their startLine/endLine with the new version; to add only new lines, insert just those at the right spot.",
      );
    }
    if (rewordedCopy(t, newText!)) {
      return fail(
        "This insert is a new version of the file's own content, so the file would hold the old text and the new copy. " +
          (doc.from === doc.to ? outOfScope(doc) : "To organize, clean up or rewrite existing text, call replace over the lines it covers, inside his selection."),
      );
    }
  } else if (oldText !== null) {
    const i = t.indexOf(oldText);
    if (i < 0) return fail("oldText is not in the file; copy it exactly, or use startLine/endLine.");
    if (t.indexOf(oldText, i + 1) >= 0) return fail("oldText occurs more than once; use startLine/endLine, or more of the surrounding text.");
    from = i;
    to = i + oldText.length;
  } else if (startLine !== null) {
    if (endLine === null || startLine < 1 || endLine < startLine || endLine > n) return fail(`The line range ${startLine}-${endLine} is outside the file (1 to ${n}).`);
    ({ from, to } = lineBounds(t, startLine, endLine));
    wholeLines = true;
  } else {
    if (doc.from === doc.to) return fail(`${action} needs startLine/endLine or oldText when nothing is selected.`);
    from = doc.from;
    to = doc.to;
  }

  let out = action === "delete" ? "" : newText!;
  if (wholeLines && out !== "") {
    // Whole lines stay whole lines: a newline where the neighbours need one.
    if (!out.endsWith("\n") && (t.slice(from, to).endsWith("\n") || action === "insert")) out += "\n";
    if (action === "insert" && from === t.length && from > 0 && !t.endsWith("\n")) out = "\n" + (/(^|\n)!\[[^\n]*\)\n$/.test(out) ? out : out.replace(/\n$/, "")); // (a picture keeps its newline: the cursor goes after it, not on it)
  }
  if (action === "insert") out = clearOfQuote(t, from, out);
  // Whole lines around a part of a line he selected: only his part.
  const fit = fitScope(doc, { from, to, newText: out, ...wider });
  if (!fit) return fail(outOfScope(doc));
  if (action === "replace") {
    const copied = copiesOutside(t, from, to, newText!);
    if (copied) {
      const [a1, b1] = [t.slice(0, from).split("\n").length, t.slice(0, Math.max(from, to - 1)).split("\n").length];
      return fail(
        `This replace covers lines ${a1}-${b1}, but newText repeats text from outside that range (${copied}), so the file would hold the old lines and the new copy. ` +
          "Cover every line the new text rewrites (inside his selection), make separate edits, or leave the outside text out of newText.",
      );
    }
  }

  ({ from, to, newText: out } = fit);
  const removed = t.slice(from, to);
  if (action !== "insert" && removed === "") return fail("Nothing to " + action + " there.");
  if (removed === out) return fail("That proposal changes nothing.");
  return { ok: true, proposal: { newText: out, kind: action, from, to, removed, ...tell, ...wider } };
}
