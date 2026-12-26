// The agent's steps in a public page AND in the frames inside it (a share dialog, a sign-in, a payment form: pages of
// other sites, nested ones too). The page's own script (src/webDrive.ts) runs in each document by itself; this passes a
// step on to the frame it belongs to, as ROUTE_JS does for our own pages, but from outside: the app goes into each frame
// through the shell (web_embed_devtools: the browser's debugging protocol, cut down to running a script), so no frame is
// given a way to the page around it, to another frame or to the app, and no message between them can drive one.
//
// A frame's refs read "e5.e12" (e5: the frame in its page), its points come and go in the outer page's pixels, and keys
// go where the browser's would: the frame the agent last clicked in, else the one that has the page's focus. A frame that
// can't be reached is named with the reason, and a step meant for it fails with that reason: never "done".
// The page's own rules hold in every frame: a public address only (never the laptop, the local network or the box, which
// a public page may frame too), no routine, passwords only as filled / empty, and Carl's own click or key in the page or
// in a frame the run has been in ends the run.
import { invoke } from "@tauri-apps/api/core";
import { publicWebUrl } from "./inlineWeb";
import { answerOf, driverJs, driveScript, type DriveOp } from "./webDrive";

type Answer = Record<string, unknown>;
type Op = DriveOp & { hold?: string };
/** A step as it travels: `pre` is the refs' prefix in the frame it is for. */
type Step = Record<string, unknown> & { op: string };
/** How the app reaches into a view: a script in its page, and the frames below it. */
export type ViewReach = {
  /** Runs a script in the view's own page; its value (JSON text, or null). */
  top(js: string): Promise<unknown>;
  /** The frames in a process of their own: frame id -> session. */
  frames(): Promise<Record<string, string>>;
  call(session: string | null, method: string, params: object): Promise<any>;
};

type Doc = {
  /** Its frame element in the document above (null: the view's own page). */
  up: Doc | null;
  ref: string;
  /** The document above it, as that one names itself: another one there, and this frame is gone. */
  page: unknown;
  session: string | null;
  /** The document's handle, once found; it dies with the document. */
  handle: string | null;
  kids: Map<string, Doc>;
  /** The frame in it the agent last clicked or typed in; the one a press began in; a press on the document itself. */
  kid: Doc | null;
  grip: Doc | null;
  pressed: boolean;
};
type Box = { left: number; top: number; kx: number; ky: number; cl: number; ct: number; w: number; h: number };

const SPOT = /^(click|over|down|up|drag|point|where)$/;
const KEYS = /^(key|keys|write|caretEnd)$/;
const ANSWER_MS = 4_000;
/** A frame that did not answer is not waited for again by every read. */
const MISSED_MS = 10_000;
const NOTHING_READS = /^nothing on the page reads/;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const said = (e: unknown) => {
  const s = e instanceof Error ? e.message : String(e);
  // (The protocol's own refusal is JSON: {"code":..,"message":".."}.)
  const m = /"message"\s*:\s*"([^"]*)"/.exec(s);
  return m ? m[1]! : s;
};
/** Said before anything ran: the handle's document is gone. */
const GONE = /could not find object|cannot find context|no session|session.*not found|invalid remote object|0x80070057/i;

/** May a frame at this address be driven: what a page writes itself, or a public site. */
export const frameAllowed = (url: string): boolean => /^(about|blob|data):/i.test(url) || publicWebUrl(url);

/** One view's steps, with what it remembers between them (where the agent's hand is). Make one per view and keep it. */
export function viewDrive(reach: ViewReach, allowed: (url: string) => boolean = frameAllowed): (op: Op) => Promise<Answer> {
  const doc = (up: Doc | null, ref: string, page?: unknown): Doc => ({ up, ref, page, session: null, handle: null, kids: new Map(), kid: null, grip: null, pressed: false });
  const root = doc(null, "");
  /** The frames this run has been in. */
  const used = new Set<Doc>();
  const missed = new WeakMap<Doc, { at: number; why: string }>();

  const call = async (session: string | null, method: string, params: object): Promise<any> => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, no) => (t = setTimeout(() => no(new Error("its page does not answer (it is loading, or busy)")), ANSWER_MS)));
    try {
      return await Promise.race([reach.call(session, method, params), late]);
    } finally {
      clearTimeout(t);
    }
  };
  const on = async (session: string | null, handle: string, fn: string, args: unknown[], byValue: boolean) => {
    const r = await call(session, "Runtime.callFunctionOn", { objectId: handle, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: byValue });
    if (r?.exceptionDetails) throw new Error(String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "its page refused the step"));
    return r?.result;
  };
  const documentOf = async (session: string | null): Promise<string> => {
    const r = await call(session, "Runtime.evaluate", { expression: "document" });
    if (typeof r?.result?.objectId !== "string") throw new Error("its page is not there yet (it is loading)");
    return r.result.objectId as string;
  };

  /** Finds the document in a frame. */
  async function find(d: Doc): Promise<void> {
    const up = d.up!;
    const above = up.up ? up.handle! : await documentOf(null);
    const el = await on(up.session, above, "function(r){var s=window.__vcDrive;return s&&s.byRef.get(r)||null}", [d.ref], false);
    if (typeof el?.objectId !== "string") throw new Error(`no frame ${d.ref} on the page now (read it again)`);
    const { node } = await call(up.session, "DOM.describeNode", { objectId: el.objectId });
    let session = up.session;
    let handle: string | undefined;
    if (node?.contentDocument) {
      // In the same process as the page around it.
      handle = (await call(session, "DOM.resolveNode", { backendNodeId: node.contentDocument.backendNodeId }))?.object?.objectId;
    } else {
      // In its own: the browser gives it a session, a moment after it is asked (a nested one, once its parent has one).
      let own: string | undefined;
      for (let i = 0; !own && i < 8; i++) {
        if (i) await sleep(100);
        own = (await reach.frames())[String(node?.frameId)];
      }
      if (!own) throw new Error("its page does not answer (it may still be loading)");
      session = own;
      handle = await documentOf(own);
    }
    if (!handle) throw new Error("its page is not there yet (it is loading)");
    const url = String((await on(session, handle, "function(){return location.href}", [], true))?.value ?? "");
    if (!allowed(url)) throw new Error(/^chrome-error:/i.test(url) ? "its page did not load" : "its address is not a public site's");
    Object.assign(d, { session, handle });
  }
  const forget = (d: Doc) => Object.assign(d, { handle: null, kids: new Map(), kid: null, grip: null, pressed: false });

  /** A step of the page script in one document. */
  async function own(d: Doc, o: Step): Promise<Answer> {
    if (!d.up) {
      const a = answerOf(await reach.top(driveScript(o as unknown as Op)));
      if (!a) throw new Error("the page did not answer (it may be between pages: read it again)");
      return a;
    }
    for (let again = false; ; again = true) {
      if (!d.handle) await find(d);
      try {
        const a = answerOf((await on(d.session, d.handle!, driverJs(), [o], true))?.value);
        if (!a) throw new Error("its page did not answer the step");
        return a;
      } catch (e) {
        if (!GONE.test(said(e))) throw e;
        forget(d);
        // (The end of a press that began in a page that has gone is not that of the next one.)
        if (again || /^(up|drag)$/.test(o.op)) throw new Error("its page went away or loads another: read the page again");
      }
    }
  }

  /** The frame `ref` of a document (left out: the one with its focus), and where it is; null: no frame has the focus. */
  async function frameIn(d: Doc, ref?: string): Promise<{ k: Doc; box: Box; shown: boolean; name: string } | null> {
    const a = await own(d, { op: "frameBox", ...(ref ? { ref } : {}) });
    if (a.error) throw new Error(String(a.error));
    if (typeof a.frame !== "string") return null;
    let k = d.kids.get(a.frame);
    if (!k || k.page !== a.page) d.kids.set(a.frame, (k = doc(d, a.frame, a.page)));
    return { k, box: a.box as Box, shown: a.shown === true, name: `the frame ${a.title ? `"${String(a.title).slice(0, 80)}"` : pathOf(k)}` };
  }
  const pathOf = (d: Doc): string => (d.up?.up ? `${pathOf(d.up)}.${d.ref}` : d.ref);
  const unreached = (name: string, e: unknown) => ({ error: `${name} can't be reached: ${said(e)}. Nothing was done in it` });

  /** A step on into a frame, its answer in the outer document's terms. */
  async function go(d: Doc, ref: string | undefined, o: Step, over: Record<string, unknown>): Promise<Answer> {
    const at = await frameIn(d, ref);
    if (!at) throw new Error("no frame has the focus");
    const { k } = at;
    try {
      if (!k.handle) await find(k);
    } catch (e) {
      return unreached(at.name, e);
    }
    if (o.hold) used.add(k);
    let a: Answer;
    try {
      a = await route(k, { ...o, ...over, pre: `${String(o.pre ?? "")}${k.ref}.` });
    } catch (e) {
      return { error: `${at.name}: ${said(e)}` };
    }
    if (a.error) return a;
    if ((a.pressed || o.op === "point" || o.op === "where") && typeof a.x === "number" && typeof a.y === "number") {
      // (Measured after: the frame may have been scrolled into view. Kept on it, whatever its page says.)
      const b = (await frameIn(d, k.ref))!.box;
      const inside = (v: number, most: number) => Math.max(0, Math.min(most - 1, v));
      a.x = (inside(a.x, b.w) + b.cl) / b.kx + b.left;
      a.y = (inside(a.y, b.h) + b.ct) / b.ky + b.top;
    }
    if (/^(click|down|type)$/.test(o.op)) d.kid = k;
    if (o.op === "down" || a.pressed) d.grip = k;
    return a;
  }

  /** The document's own step; where it leaves the agent's hand. */
  async function here(d: Doc, o: Step): Promise<Answer> {
    const a = await own(d, o);
    if (!a.error && !a.took) {
      if (/^(click|down|type)$/.test(o.op)) d.kid = null;
      if (o.op === "down" || a.pressed) d.pressed = true;
    }
    return a;
  }

  async function shownFrames(d: Doc): Promise<{ ref: string; title: string }[]> {
    const a = await own(d, { op: "frames" });
    return (Array.isArray(a.frames) ? a.frames : []).map((f: { ref?: unknown; title?: unknown }) => ({ ref: String(f.ref), title: String(f.title ?? "") }));
  }

  async function read(d: Doc, o: Step): Promise<Answer> {
    const pre = String(o.pre ?? "");
    const a = await own(d, o);
    if (a.error) return a;
    const fs = await shownFrames(d);
    const got = await Promise.all(
      fs.map(async (f): Promise<Answer> => {
        // A page read as it loads: its frames are named, and left alone until the agent asks.
        if (o.shallow) return { error: "webPage read shows what is in it" };
        let k: Doc | undefined;
        try {
          k = (await frameIn(d, f.ref))!.k;
          const m = missed.get(k);
          if (m && Date.now() - m.at < MISSED_MS && !used.has(k)) return { error: m.why };
          if (!k.handle) await find(k);
          const r = await read(k, { ...o, pre: `${pre}${f.ref}.` });
          missed.delete(k);
          return r;
        } catch (e) {
          if (k) missed.set(k, { at: Date.now(), why: said(e) });
          return { error: said(e) };
        }
      }),
    );
    const elements = Array.isArray(a.elements) ? [...(a.elements as unknown[])] : [];
    let count = Number(a.elementCount) || elements.length;
    fs.forEach((f, i) => {
      const r = got[i]!;
      const name = `${pre}${f.ref} frame${f.title ? ` "${f.title.replace(/"/g, "'")}"` : ""}`;
      count++;
      if (r.error) return void elements.push(o.shallow ? `${name} (${String(r.error)})` : `${name} (its page is not reached: ${String(r.error)})`);
      const v = r.view as { width?: number; height?: number } | undefined;
      elements.push(v ? `${name} (view ${v.width} x ${v.height})` : name);
      // (Its own elements only: a frame names nothing outside itself.)
      elements.push(...(Array.isArray(r.elements) ? r.elements : []).filter((x: unknown) => String(x).startsWith(`${pre}${f.ref}.`)));
      count += Number(r.elementCount) || 0;
      if (r.text) {
        a.text = `${String(a.text ?? "")}\n[in ${name}]\n${String(r.text)}`;
        a.textLength = (Number(a.textLength) || 0) + (Number(r.textLength) || String(r.text).length);
      }
    });
    return { ...a, elements, elementCount: count };
  }

  async function route(d: Doc, o: Step): Promise<Answer> {
    const ref = typeof o.ref === "string" ? o.ref : undefined;
    const point = typeof o.x === "number" && typeof o.y === "number";
    if (o.op === "read") return read(d, o);
    // Never in a public page, in no frame of it either: the page's own script says so.
    if (/^(routine|tell|stop)$/.test(o.op)) return own(root, { ...o, ref: undefined });
    const dot = ref?.indexOf(".") ?? -1;
    if (ref && dot > 0) return go(d, ref.slice(0, dot), o, { ref: ref.slice(dot + 1) });
    // A press stays with the document it began in until the button is up, wherever the pointer goes.
    if (d.pressed && point && /^(over|drag|up|where)$/.test(o.op)) {
      if (o.op === "up") d.pressed = false;
      return here(d, o);
    }
    if (d.grip && point && /^(over|drag|up)$/.test(o.op)) {
      const g = d.grip;
      if (o.op === "up") d.grip = null;
      const b = (await frameIn(d, g.ref))!.box;
      const to = (v: number, from: number, k: number, edge: number, most: number) => Math.max(0, Math.min(most - 1, (v - from) * k - edge));
      return go(d, g.ref, o, { x: to(Number(o.x), b.left, b.kx, b.cl, b.w), y: to(Number(o.y), b.top, b.ky, b.ct, b.h) });
    }
    if ((SPOT.test(o.op) && (point || ref)) || (o.op === "scroll" && ref)) {
      const a = await own(d, { op: "frame", ref, x: o.x, y: o.y });
      if (a.error) return a;
      if (typeof a.frame === "string") return go(d, a.frame, o, { ref: undefined, ...(o.op === "scroll" ? { self: true } : { x: a.x, y: a.y }) });
    }
    // (self: a frame named to be scrolled is that one, not the one in it the agent clicked in.)
    if (KEYS.test(o.op) || (o.op === "scroll" && !ref && !o.self)) {
      // (One the page has hidden or taken away since, a dialog that closed, has them no more.)
      if (d.kid && !(await frameIn(d, d.kid.ref).then((f) => f?.k === d.kid && f!.shown, () => false))) d.kid = null;
      if (d.kid) return go(d, d.kid.ref, o, {});
      if (o.op !== "scroll" && (await frameIn(d))) return go(d, undefined, o, {});
    }
    const a = await here(d, o);
    if (o.op === "has" && !a.has) {
      for (const f of await shownFrames(d)) {
        const b = await go(d, f.ref, o, {}).catch((): Answer => ({}));
        if (b.has) return b;
      }
      return a;
    }
    if (o.text !== undefined && a.error && NOTHING_READS.test(String(a.error)) && /^(click|type|over|down|up|point|where|describe|selected)$/.test(o.op)) {
      const blind: string[] = [];
      for (const f of await shownFrames(d)) {
        const b = await go(d, f.ref, o, {}).catch((e): Answer => ({ error: said(e) }));
        if (!b.error) return b;
        if (/can't be reached/.test(String(b.error))) blind.push(String(b.error));
        else if (!NOTHING_READS.test(String(b.error))) return b;
      }
      return blind.length ? { error: `${String(a.error)}; and ${blind.join("; ")}` } : a;
    }
    return a;
  }

  return async (op) => {
    const o = op as unknown as Step;
    try {
      if (o.op === "release") {
        const frames = [...used];
        used.clear();
        for (const d of [root, ...frames]) Object.assign(d, { grip: null, pressed: false });
        const [a] = await Promise.all([own(root, o), ...frames.map((d) => (d.handle ? own(d, o).catch(() => null) : null))]);
        return a!;
      }
      // Carl's own click or key, in the page or in a frame the run has been in, ends it everywhere.
      if (o.hold && used.size) {
        const heard = await Promise.all([own(root, { op: "keep", hold: o.hold }), ...[...used].map((d) => (d.handle ? own(d, { op: "keep", hold: o.hold }).catch(() => null) : null))]);
        const took = heard.find((a) => a?.took);
        if (took) return took;
        if (o.op === "keep") return heard[0]!;
      }
      return await route(root, o);
    } catch (e) {
      // (The view's own refusals stay thrown, as before: a page between two loads is asked again.)
      if (e instanceof Error && /^the page did not answer/.test(e.message)) throw e;
      return { error: said(e) };
    }
  };
}

/** A native view's reach through the shell. An installed app from before these commands has no way into a frame, and a
 *  Mac's view none at all: the reason goes with the frame's name. */
export function shellReach(id: string, top: ViewReach["top"]): ViewReach {
  const shell = async <T>(cmd: Promise<T>): Promise<T> => {
    try {
      return await cmd;
    } catch (e) {
      const why = said(e);
      throw new Error(/not found|not allowed/i.test(why) && /command/i.test(why) ? "this version of the app can't look into frames: it needs its update (Install & restart)" : why);
    }
  };
  return {
    top,
    frames: () => shell(invoke<Record<string, string>>("web_embed_frames", { id })),
    call: async (session, method, params) => JSON.parse(await shell(invoke<string>("web_embed_devtools", { id, session, method, params: JSON.stringify(params) }))),
  };
}
