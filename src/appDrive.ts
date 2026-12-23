// The agent acting in vault-chat's own window (box:workspace webPage {pane: "app"}): the file tree, tile bars, the
// editor, menus, popups, settings. The same script and the same runner as a page in a tile (src/webDrive.ts,
// src/webPane.ts); this file is what differs when the page is the app itself.
//
// Focus. Carl may be typing in the composer, in this very document. For the length of a run every focus() is virtual
// (the script's guard), and the few things that move the real focus anyway (a caret set in a rich editor) are undone
// before the step's task ends, so no key of his can land in between: the agent's caret is put in, the step runs, and
// his focus and selection are put back, with the focus events of that swap kept from the app.
//
// Take-over. His own click or key anywhere ends the run: in this window (the script hears it), or in a frame of it (the
// window loses focus to the frame, or the frame says so: HAND_JS). A public page is the shell's own view: its click is
// seen by the focus leaving this window's document, not here (src/plugins/viewer/WebPane.tsx says it, within a second).
//
// Not the agent's to touch (refuse): what is Carl's word (the Ready card, Install & restart, a permission, an answer to
// AskUser), what is said as him (the composer, Ask's and voice's boxes, steering a task), and his keys and sign-in.
import type { EditorView } from "@codemirror/view";
import { hit, type ShortcutId } from "./shortcuts";
import { APP_ELEMENTS_MAX, driverJs, routeJs, seenOf, type DriveOp } from "./webDrive";
import type { WebPageSeen } from "./layoutTypes";
import type { WebPaneHandle } from "./webPane";

/** The offers (data-offer) the agent never presses in the window. */
export const CARLS_OFFERS: readonly string[] = [
  "app/titlebar.acceptReady", "app/titlebar.laterReady", "app/titlebar.installUpdate", "app/titlebar.dismissUpdate",
  "app/composer.send", "app/composer.sendQueuedNow", "app/composer.editQueued", "app/composer.cancelQueued", "app/composer.attach", "app/composer.detach",
  "app/ask.type", "app/ask.submit", "app/ask.accept", "app/ask.sendToChat",
  "app/notes.discuss", "app/chat.steerTask", "app/chat.retry",
  "app/voice.start", "app/voice.move", "app/voice.say", "app/viewer.grant",
];
/** Shortcuts that lead there. */
const CARLS_KEYS: readonly ShortcutId[] = ["voice.toggle"];
/** A control with no offer that is his too (an AskUser answer, a key, the sign-in) carries this at its source. */
export const CARL_ONLY = "data-carl-only";
const COMPOSER = '[data-el="composer"],[data-el="composer-fallback"]';

/** Why the agent may not act on this element, or null. dragging: passing over, or a drop. */
export function refuse(el: Element | null, dragging = false): string | null {
  if (!dragging && el?.tagName === "IFRAME") return "that is a page in a frame that does not answer the agent here: a web page is driven by its own pane (left / right) or tile";
  for (let e: Element | null = el; e; e = e.parentElement ?? ((e.getRootNode() as ShadowRoot).host || null)) {
    if (e.matches(COMPOSER)) return "the composer is Carl's: the agent never types, sends or changes anything there";
    const offer = e.getAttribute("data-offer");
    if (e.hasAttribute(CARL_ONLY) || (offer && CARLS_OFFERS.includes(offer))) return `only Carl presses that one (${offer ?? "his answer, key or sign-in"}): ask him, or leave it`;
  }
  return null;
}

type Fields = HTMLInputElement | HTMLTextAreaElement;
type Range4 = { a: Node; ao: number; f: Node; fo: number };
/** The script's own state (window.__vcDrive), as far as this file touches it. */
type Driver = {
  hold?: string | null;
  vf?: HTMLElement | null;
  has?: unknown;
  real?: { focus: HTMLElement["focus"]; blur: HTMLElement["blur"] };
  unguard?: () => void;
  take?: () => void;
  app?: AppSide;
};
type AppSide = { on: boolean; refuse: typeof refuse; refuseKey(e: KeyboardEventInit & { key: string }): string | null; released(byCarl: boolean): void; inside(el: Element): boolean };

const realActive = (): Element | null => Object.getOwnPropertyDescriptor(Document.prototype, "activeElement")!.get!.call(document) as Element | null;
const isField = (e: Element | null): e is Fields => !!e && (e.tagName === "TEXTAREA" || (e.tagName === "INPUT" && typeof (e as HTMLInputElement).selectionStart === "number"));
const domRange = (): Range4 | null => {
  const s = getSelection();
  return s?.anchorNode && s.focusNode ? { a: s.anchorNode, ao: s.anchorOffset, f: s.focusNode, fo: s.focusOffset } : null;
};
const sameRange = (x: Range4 | null, y: Range4 | null) => x === y || (!!x && !!y && x.a === y.a && x.ao === y.ao && x.f === y.f && x.fo === y.fo);
const setRange = (r: Range4 | null) => {
  const s = getSelection();
  if (!s) return;
  if (!r) return s.removeAllRanges();
  if (!r.a.isConnected || !r.f.isConnected) return;
  try {
    s.setBaseAndExtent(r.a, r.ao, r.f, r.fo);
  } catch {
    /* the text it was in is shorter now */
  }
};

/** How long after a run its app code may still ask for the focus (a popup's timer): it stays virtual that long. */
const SHIELD_MS = 1500;

let step: ((op: unknown) => string) | null = null;
let editor: typeof EditorView | null = null;
/** The agent's own selection, between its steps. */
let mine: Range4 | null = null;
/** The swap of focus around a step is going on: its focus events are not Carl's. */
let swapping = false;
/** What has Carl's focus while a run goes on. */
let his: Element | null = null;
let shield: ReturnType<typeof setTimeout> | null = null;

const win = () => window as unknown as { __vcDrive?: Driver; __vcAgentStep?: number };

/** Put the real focus on what Carl had, and his caret as it was. */
function giveBack(el: Element | null, caret: [number, number, Fields["selectionDirection"]] | null, sel: Range4 | null): void {
  const d = win().__vcDrive;
  const focus = d?.real?.focus ?? HTMLElement.prototype.focus;
  const blur = d?.real?.blur ?? HTMLElement.prototype.blur;
  if (!isField(el) && !sameRange(domRange(), sel)) setRange(sel);
  const now = realActive();
  if (now !== el) {
    if (el && el !== document.body && el.isConnected) focus.call(el as HTMLElement, { preventScroll: true });
    else if (now && now !== document.body) blur.call(now as HTMLElement);
  }
  if (isField(el) && caret && (el.selectionStart !== caret[0] || el.selectionEnd !== caret[1])) el.setSelectionRange(...(caret as [number, number, "forward" | "backward" | "none"]));
}

/** The real focus is Carl's again, with nothing virtual left. A field the agent was in stays as it is (its blur would
 *  commit a half-typed name); a rich editor is told it lost the focus. */
function unguard(): void {
  if (shield) clearTimeout(shield);
  shield = null;
  const d = win().__vcDrive;
  if (!d) return;
  const vf = d.vf;
  d.unguard?.();
  mine = null;
  if (vf?.isConnected && vf.isContentEditable && realActive() !== vf) {
    vf.dispatchEvent(new FocusEvent("blur", { composed: true }));
    vf.dispatchEvent(new FocusEvent("focusout", { bubbles: true, composed: true }));
  }
}

function install(run: (op: unknown) => string): Driver {
  const w = win();
  // The script makes its own state with its first step.
  if (!w.__vcDrive) run({ op: "keep" });
  const d = w.__vcDrive!;
  if (d.app) return d;
  d.app = {
    on: false,
    refuse,
    inside: (el) => el.contains(realActive()),
    refuseKey: (e) => {
      const id = CARLS_KEYS.find((k) => hit({ key: e.key, code: e.code, ctrlKey: !!e.ctrlKey, metaKey: !!e.metaKey, altKey: !!e.altKey, shiftKey: !!e.shiftKey }, k));
      return id ? `that shortcut (${id}) is Carl's` : null;
    },
    released: (byCarl) => {
      if (byCarl) return unguard();
      if (shield) clearTimeout(shield);
      shield = setTimeout(unguard, SHIELD_MS);
    },
  };
  // His first click or key after a run: the focus is his at once.
  const real = (e: Event) => {
    if (e.isTrusted && shield) unguard();
  };
  window.addEventListener("pointerdown", real, true);
  window.addEventListener("keydown", real, true);
  // The swap's own focus events reach nobody; a focus something else took from him during a run goes back.
  for (const t of ["focus", "blur", "focusin", "focusout"])
    window.addEventListener(t, (e) => {
      if (!e.isTrusted) return;
      if (swapping) return e.stopImmediatePropagation();
      if (t !== "focus" || !d.hold || !(e.target instanceof HTMLElement) || e.target === his) return;
      e.stopImmediatePropagation();
      swapping = true;
      try {
        giveBack(his, null, null);
      } finally {
        swapping = false;
      }
    }, true);
  // A click into a frame takes the focus out of this document; typing on in one it already had is told by the frame.
  window.addEventListener("blur", (e) => {
    if (e.isTrusted && !swapping && d.hold && realActive()?.tagName === "IFRAME" && realActive() !== his) d.take?.();
  });
  window.addEventListener("message", (e) => {
    if ((e.data as { vcHand?: unknown } | null)?.vcHand === 1 && e.source !== window) d.take?.();
  });
  window.addEventListener("vc-carl-hand", () => d.take?.());
  // The last word on what is refused: a click or a submit that got there another way (a label, Enter in a form).
  for (const t of ["click", "submit"])
    window.addEventListener(t, (e) => {
      if (!d.app!.on) return;
      const why = refuse(((e as SubmitEvent).submitter as Element | null) ?? (e.target as Element | null), true);
      if (!why) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      refused = why;
    }, true);
  return d;
}
let refused: string | null = null;

/** One step in this window or in a frame of it (an app, a page in a note or a chat: ROUTE_JS). */
let route: ((op: unknown) => Promise<Record<string, unknown>>) | null = null;
function drive(op: DriveOp & { hold?: string }): Promise<Record<string, unknown>> {
  route ??= (new Function("own", `return (${routeJs()})(own)`) as (own: unknown) => NonNullable<typeof route>)(Object.assign(driveOwn, { src: driverJs() }));
  return route(op);
}

/** One step in this window, his focus and selection as they were when it is over. */
async function driveOwn(op: DriveOp & { hold?: string }): Promise<Record<string, unknown>> {
  const w = win();
  editor ??= (await import("@codemirror/view")).EditorView;
  // From source text: the page's script is one string wherever it runs.
  step ??= new Function("o", `return (${driverJs()})(o)`) as (op: unknown) => string;
  const d = install(step);
  if (op.op === "release") return JSON.parse(step(op));
  const el = realActive();
  const caret: [number, number, Fields["selectionDirection"]] | null = isField(el) ? [el.selectionStart!, el.selectionEnd!, el.selectionDirection] : null;
  const sel = domRange();
  his = el;
  if (op.hold && shield) {
    clearTimeout(shield);
    shield = null;
  }
  refused = null;
  d.app!.on = true;
  w.__vcAgentStep = 1;
  swapping = true;
  try {
    // The agent's caret, in the editor it is in: CodeMirror keeps its own, anything else had it when the last step ended.
    const vf = d.has && d.vf?.isConnected ? d.vf : null;
    const cm = vf && vf.isContentEditable ? editor.findFromDOM(vf) : null;
    if (cm && cm.contentDOM === vf) {
      const { anchor, head } = cm.state.selection.main;
      const [a, f] = [cm.domAtPos(anchor), cm.domAtPos(head)];
      setRange({ a: a.node, ao: a.offset, f: f.node, fo: f.offset });
    }
    else if (mine) setRange(mine);
    const a = JSON.parse(step(op.op === "read" ? { ...op, max: APP_ELEMENTS_MAX } : op)) as Record<string, unknown>;
    // What the app does right after (React's render, CodeMirror's look at the page) is still inside: a microtask, so
    // Carl's next key waits for it.
    for (let i = 0; i < 4; i++) await Promise.resolve();
    return refused ? { error: refused } : a;
  } finally {
    const now = domRange();
    mine = d.has && !sameRange(now, sel) ? now : null;
    // (Taken over in this very step, there is nothing of his to put back: his click moved it.)
    // In the very field or editor he has the caret in, the two share it: only the focus is kept.
    if (d.has && d.vf && d.vf === el) giveBack(el, null, now);
    else giveBack(el, caret, sel);
    swapping = false;
    w.__vcAgentStep = 0;
    d.app!.on = false;
  }
}

/** The last read of the window, handed once to the layout's answer (src/layoutOps.ts). */
let seen: WebPageSeen | null = null;
export function keepAppSeen(p: WebPageSeen): void {
  seen = p;
}
export function takeAppSeen(): WebPageSeen | null {
  const s = seen;
  seen = null;
  return s;
}

export const appHandle: WebPaneHandle = {
  live: true,
  what: "window",
  act: () => Promise.reject(new Error("the app's own window has no back, forward or reload here")),
  drive,
  read: async (settled) => {
    if (settled) await new Promise((r) => setTimeout(r, 350));
    const a = await drive({ op: "read" });
    if (a.error) throw new Error(String(a.error));
    keepAppSeen(seenOf(a, APP_ELEMENTS_MAX));
  },
};
