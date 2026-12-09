// Where things are in the page, as plain data that outlives a load (a core swap, src/coreSwap.ts): an element's place is
// its nearest named ancestor (data-el) and the path of child positions from there. The new bundle draws the same screen as the old one wherever the update did
// not change it, so the same path finds the same box there; where it did change, a path finds nothing or a box that
// can't scroll that far, and that one is simply left as the new screen has it.
// What is kept: every scrolled box (its offsets) and the focused field (its caret). The chat's own scroller is not
// here: src/coreSwap.ts keeps it as "at the bottom, or where he was".

/** Where an element is: its nearest named ancestor (data-el; the n-th of that name in the page) and the child
 *  positions from there. A name keeps the place found when something elsewhere in the page moved (a card gone). */
export type Place = { el?: string; n?: number; path: number[] };
export type ScrollAt = { at: Place; top: number; left: number };
export type FocusAt = { at: Place; start?: number | null; end?: number | null };

const SKIP = '[data-el="chat-scroll"]';
const named = (doc: Document, name: string) => [...doc.querySelectorAll(`[data-el="${CSS_escape(name)}"]`)];
const CSS_escape = (s: string) => s.replace(/["\\]/g, "\\$&");

/** The element's place, or null when it is not in the body. */
export function placeOf(el: Element): Place | null {
  const doc = el.ownerDocument;
  const body = doc?.body;
  const path: number[] = [];
  let n: Element | null = el;
  while (n && n !== body) {
    const name = n.getAttribute("data-el");
    if (name) return { el: name, n: Math.max(0, named(doc, name).indexOf(n)), path: path.reverse() };
    const parent: Element | null = n.parentElement;
    if (!parent) return null;
    path.push(Array.prototype.indexOf.call(parent.children, n));
    n = parent;
  }
  return n === body ? { path: path.reverse() } : null;
}

/** The element at a place, or null. */
export function atPlace(p: Place, doc: Document = document): Element | null {
  let n: Element | null = p.el ? (named(doc, p.el)[p.n ?? 0] ?? null) : doc.body;
  for (const i of p.path ?? []) {
    n = n?.children[i] ?? null;
    if (!n) return null;
  }
  return n;
}

/** Every box scrolled off its start now (the chat's own scroller aside). */
export function scrollsNow(doc: Document | undefined = typeof document !== "undefined" ? document : undefined): ScrollAt[] {
  if (!doc?.body) return [];
  const out: ScrollAt[] = [];
  for (const el of doc.body.querySelectorAll("*")) {
    const top = (el as HTMLElement).scrollTop || 0;
    const left = (el as HTMLElement).scrollLeft || 0;
    if (top <= 0 && left <= 0) continue;
    if (el.matches(SKIP)) continue;
    const at = placeOf(el);
    if (at) out.push({ at, top: Math.round(top), left: Math.round(left) });
    if (out.length >= 200) break;
  }
  return out;
}

/** The bottom-right cards (Ready, Landed, Install): pressing one of their buttons moves the focus there, so what had
 *  it before is what is kept. */
const CARD = '[data-el="ready-card"], [data-el="landed-card"]';
let lastOutside: Element | null = null;
/** The last focus went to a card (its button may have let go of it since: a disabled button drops the focus). */
let inCard = false;
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener(
    "focusin",
    (e) => {
      const t = e.target as Element | null;
      if (!t || typeof t.closest !== "function") return;
      inCard = !!t.closest(CARD);
      if (!inCard) lastOutside = t;
    },
    true,
  );
}

/** The focused field now (none: the page itself), with its caret when it has one. A card's button (OK pressed) stands
 *  for the field focused before it. */
export function focusNow(doc: Document | undefined = typeof document !== "undefined" ? document : undefined): FocusAt | null {
  let a = doc?.activeElement;
  const none = !a || a === doc?.body || a === doc?.documentElement;
  if ((a && typeof a.closest === "function" && a.closest(CARD)) || (none && inCard)) {
    const prev = lastOutside;
    a = prev && prev.isConnected ? prev : null;
  }
  if (!a || !doc || a === doc.body || a === doc.documentElement) return null;
  const at = placeOf(a);
  if (!at) return null;
  const f = a as HTMLInputElement;
  let start: number | null = null;
  let end: number | null = null;
  try {
    if (typeof f.selectionStart === "number") {
      start = f.selectionStart;
      end = f.selectionEnd;
    }
  } catch {
    /* an input type with no caret */
  }
  return { at, start, end };
}

/** Put the scrolled boxes back. A box whose content is not laid out yet (a file still loading) is tried again each
 *  frame until `ms`; Carl scrolling, clicking or typing first ends it (his move wins). Resolves with how many went back. */
export function setScrolls(list: readonly ScrollAt[], o: { ms?: number; frame?: () => Promise<void>; doc?: Document } = {}): Promise<number> {
  const doc = o.doc ?? document;
  const frame = o.frame ?? (() => new Promise<void>((r) => requestAnimationFrame(() => r())));
  const end = Date.now() + (o.ms ?? 1500);
  const left = [...list];
  let done = 0;
  let stopped = false;
  const stop = () => void (stopped = true);
  const evs = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
  for (const e of evs) doc.addEventListener(e, stop, { capture: true, once: true });
  const tryAll = () => {
    for (let i = left.length - 1; i >= 0; i--) {
      const s = left[i]!;
      const el = atPlace(s.at, doc) as HTMLElement | null;
      if (!el) continue;
      const roomY = el.scrollHeight - el.clientHeight;
      const roomX = el.scrollWidth - el.clientWidth;
      if (roomY + 1 < s.top || roomX + 1 < s.left) continue;
      el.scrollTop = s.top;
      el.scrollLeft = s.left;
      left.splice(i, 1);
      done++;
    }
  };
  return (async () => {
    tryAll();
    while (left.length && !stopped && Date.now() < end) {
      await frame();
      tryAll();
    }
    for (const e of evs) doc.removeEventListener(e, stop, { capture: true });
    return done;
  })();
}

/** Focus the field that had it, with its caret. True when it did. */
export function setFocus(f: FocusAt | null | undefined, doc: Document = document): boolean {
  if (!f) return false;
  const el = atPlace(f.at, doc) as HTMLInputElement | null;
  if (!el || typeof el.focus !== "function") return false;
  try {
    el.focus({ preventScroll: true });
  } catch {
    return false;
  }
  if (doc.activeElement !== el) return false;
  try {
    if (typeof f.start === "number" && typeof el.setSelectionRange === "function") el.setSelectionRange(f.start, f.end ?? f.start);
  } catch {
    /* no caret here */
  }
  return true;
}
