// A chat read aloud (./speakAloud.ts) shows a reply's text in time with the voice, word by word, never ahead of it: the box
// says how much of each reply the voice has reached (server/speakAloud.ts `at`), and the chat view shows that much. Only what
// is drawn: the messages, the log and the agent have the whole text as it is written. A reply the box does not name is shown
// whole (said, cut, or never to be said), and so is any text that has waited FAIL_MS with no sound: a voice that failed hides
// nothing.
import { useSyncExternalStore } from "react";
import { cutText } from "./convlog/cutText";

export { cutText };

/** A reply that is not said to its end: his line it answers (null: a turn he did not start), how its text begins and how
 *  much of it shows, in characters that are not white space. `cut`: he cut in; no more of it comes. */
export type Along = { n: number; line: string | null; head: string; shown: number; cut?: boolean };

/** Text may wait this long with no sound: more than the pause after every two sentences (voice-pipeline/bot.py PAUSE_TAG)
 *  and the speech service's own delay, about 2 s together. */
const FAIL_MS = 3_000;

let chat: string | null = null;
let told: Along[] = [];
let newest: Along[] = [];
let replies: Along[] | null = null;
let freed = new Set<number>();
/** The replies with text that does not show yet, since when. */
let held: number[] = [];
let heldAt = 0;
let movedAt = 0;
const subs = new Set<() => void>();

function draw(): void {
  const next = chat ? told.filter((r) => !freed.has(r.n)) : [];
  replies = next.length ? next : null;
  for (const f of subs) f();
}
/** Another chat, or another voice (its replies are counted anew); null: nothing is in time with a voice. */
export function readAlong(c: string | null): void {
  if (!c && !chat) return;
  chat = c;
  told = newest = [];
  freed = new Set();
  held = [];
  draw();
}
/** Which replies there are and how they begin, before that much of them is heard here (`reached`): a new one is never shown
 *  whole first. */
export function named(list: Along[]): void {
  newest = list;
  merge();
}
/** The box's word on the replies of the chat, as it is heard here. */
export function reached(list: Along[]): void {
  movedAt = performance.now();
  told = list;
  merge();
}
function merge(): void {
  const head = (r: Along) => newest.find((x) => x.n === r.n)?.head ?? r.head;
  told = [...told.map((r) => ({ ...r, head: head(r) })), ...newest.filter((r) => !told.some((x) => x.n === r.n)).map((r) => ({ ...r, shown: 0 }))];
  draw();
}
/** Everything written until now is shown, and those replies go on at normal speed. */
export function showAll(): void {
  if (!told.length) return;
  for (const r of told) freed.add(r.n);
  draw();
}
/** Looked at a few times a second: `soundedAt`, when the voice was last audible (performance.now()). While it sounds the text
 *  waits, also when what it says is not in it (a file, a line beside the steps). True: it had failed. */
export function checkVoice(soundedAt: number): boolean {
  if (!held.length || performance.now() - Math.max(movedAt, heldAt, soundedAt) < FAIL_MS) return false;
  for (const n of held) freed.add(n);
  held = [];
  draw();
  return true;
}
/** What the chat view does not show yet. */
export function holds(ns: number[]): void {
  if (!held.length && ns.length) heldAt = performance.now();
  held = ns;
}

/** What is drawn in time now. */
export const alongNow = (): Along[] | null => replies;
export const useAlong = (c: string | null): Along[] | null =>
  useSyncExternalStore(
    (f) => (subs.add(f), () => void subs.delete(f)),
    () => (c && c === chat ? replies : null),
    () => null,
  );

/** This chat's reply is not said to its end yet. */
export const saying = (c: string | null): boolean => !!c && c === chat && !!replies?.some((r) => !r.cut);
export const watchAlong = (f: () => void): (() => void) => (subs.add(f), () => void subs.delete(f));

type Msg = { role: string; content?: unknown; display?: string; system?: boolean; hidden?: boolean; waiting?: unknown; mid?: string; caption?: unknown; thinking?: unknown; said?: unknown; toolCalls?: unknown[]; growing?: boolean };
const NONE: number[] = [];
const ink = (t: string): string => t.replace(/\s+/g, "");

/** The chat as it is drawn while a voice reads it. `held`: the replies with text that is not shown yet. The newest reply's
 *  text stays the live one until it is said to its end. Unchanged (the same objects) with nothing to hold. */
export function inTime<M extends Msg>(messages: readonly M[], live: string, along: Along[] | null): { messages: readonly M[]; live: string; held: number[] } {
  if (!along) return { messages, live, held: NONE };
  // Each reply is what stands after a line up to the next.
  const starts: number[] = [];
  messages.forEach((m, i) => m.role === "user" && !m.waiting && starts.push(i));
  const field = (m: M): "content" | "thinking" | null => (m.role !== "assistant" || m.system || m.caption ? null : m.said ? "thinking" : ink(String(m.content ?? "")) ? "content" : null);
  let end = messages.length;
  while (end > 0 && (messages[end - 1]!.waiting || messages[end - 1]!.hidden)) end--;
  const textOf = (k: number): string => {
    let s = "";
    for (let i = starts[k]! + 1; i < (starts[k + 1] ?? end); i++) if (field(messages[i]!)) s += ink(String(messages[i]![field(messages[i]!)!]));
    return k === starts.length - 1 ? s + ink(live) : s;
  };
  let out: M[] | null = null;
  const held: number[] = [];
  for (const r of along) {
    let k = starts.length - 1;
    if (r.line !== null) while (k >= 0 && messages[starts[k]!]!.mid !== r.line) k--;
    else
      for (; k >= 0; k--) {
        const t = messages[starts[k]!]!.system ? textOf(k) : "";
        if (t && r.head && (t.startsWith(r.head) || r.head.startsWith(t))) break;
      }
    if (k < 0) continue;
    const newest = k === starts.length - 1;
    let left = r.shown;
    let hides = false;
    let moved = false;
    const cut = (t: string): string => {
      const n = ink(t).length;
      const s = left >= n ? t : left > 0 ? cutText(t, left) : "";
      hides ||= left < n;
      left = Math.max(0, left - n);
      return s;
    };
    for (let i = starts[k]! + 1; i < (starts[k + 1] ?? end); i++) {
      const m = messages[i]!;
      const f = field(m);
      if (!f) continue;
      const t = String(m[f]);
      const s = cut(t);
      if (s === t) continue;
      const only = !(f === "content" ? m.thinking : false) && !m.toolCalls?.length;
      // Drawn block by block (chat-rows AssistantBubble) until it is whole, then anew: not one with a page or a picture in
      // it, which would load again.
      const growing = !/!\[|```html/.test(t);
      out ??= messages.slice();
      // The newest text: the live row goes on with it.
      if (newest && i === end - 1 && !live && f === "content" && only) {
        out[i] = { ...m, hidden: true };
        live = s;
        moved = true;
        break;
      }
      out[i] = { ...m, [f]: s, ...(f === "content" ? { display: s, growing } : {}), ...(!s && only ? { hidden: true } : {}) };
    }
    if (newest && live && !moved) live = cut(live);
    if (hides && !r.cut) held.push(r.n);
  }
  return { messages: out ?? messages, live, held };
}
