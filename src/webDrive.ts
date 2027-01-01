// Driving a web page in a viewer pane: what the agent and Carl's Select use to see and act on it. A public page is the
// shell's native view (src-tauri/src/web_embed.rs): the app reaches into it (web_embed_eval runs a script there and
// hands back its result) and the page never gets a way to call the app. The box's dev server is an iframe of another
// origin: the box's proxy puts the same script in it (server/devProxy.ts frameScript), which answers only the app's
// own window, one step at a time.
//
// Its input is the page's own events, made by the script, not the machine's: Carl's mouse and keyboard focus are never
// used (real focus in a frame would take the keys he is typing in the chat, so in a frame that does not have it the
// script keeps a focus of its own: vfocus). What a browser does by itself after a key or a click (insert the text, move
// the caret, submit, follow a link, show :hover) the script does, since a made event has no such effect.
// vault-chat's own window is driven by the same script (st.app, set by src/appDrive.ts): there his focus is in the same
// document, so for the length of a run every focus() is virtual, and some controls refuse the agent (st.app.refuse).
//
// Frames inside the page: one that carries PAGE_DRIVE_BRIDGE (an app, a page in a note or a chat, a vault or dev page, a
// frame such a page writes itself) runs the same script, and ROUTE_JS passes a step on to it, at any depth: its refs read
// "e5.e12", its points are translated, and keys go to the frame the agent last clicked in. A frame answers its own parent
// window only, and nothing is passed up but answers.
// A public page's frames, other sites' too, are reached from outside, by the app (src/webFrames.ts): they have no bridge.
// Not reached: the clipboard, a native select's open list, browser shortcuts, :focus styling, and another site's frame
// inside a page of ours (it has no bridge).
//
// Between the agent's decisions (a game, anything that does not wait) a routine acts: a short program of the agent's that
// runs in the frame, once a drawn frame, and presses keys, looks and reads (routine below). Only in a frame, which is
// sandboxed or the agent's own: never in a public page, where Carl is signed in, nor in the app's window.
//
// Carl takes over with a click or a key of his own in the page: every step carries the run's id (hold), and after his
// input the script refuses that run's steps.
//
// One script (PAGE_JS) does it all inside the page: read (the visible text, and the interactive elements, each with a
// short ref that stays the same for that element while the page lives), click, type, scroll, and the element picker
// (Select). Its answers are the page's word, so they are bounded again here (driven()), and the value of a password,
// key or token field (src/pageInput.ts SECRET_FIELD_JS) is never read: the script only says whether one is filled.
import type { WebPageSeen } from "./layoutTypes";
import type { ViewTarget } from "./viewTarget";
import { voiceMarkJs } from "./voiceMark";
import { inputRecorderJs, SECRET_FIELD_JS } from "./pageInput";

/** What the pane's view can be asked: one step of the drive script. */
export type DriveOp =
  | { op: "read"; /** its frames named, not looked into (src/webFrames.ts) */ shallow?: boolean }
  /** button 2: the right button (a menu of the page's own). press: only the pointer's way there and that press of count
   *  (1, 2); its up comes as the next step, so what the page does at a press (a render) is done before the release, as
   *  with a hand: two events made in one script run leave it no moment for that. (A script from before it knew press
   *  does the whole click, and answers without `pressed`.) */
  | ({ op: "click"; count?: number; button?: 2; press?: number } & Spot)
  | { op: "type"; ref?: string; text?: string; value: string; enter?: boolean }
  | { op: "scroll"; ref?: string; by?: number | "top" | "bottom" }
  /** The pointer over a spot (an element's middle, or x, y in the page's view); down / up: a press there, its click on
   *  the way up; drag: a move with the button down. */
  | ({ op: "over" | "down" | "up" | "drag"; count?: number } & Spot)
  /** One key or combination ("Control+Enter"); write: one character of typed text, at the caret. */
  | { op: "key"; key: string }
  | { op: "write"; char: string }
  /** The caret to the end of the field that has it (before writing into it). */
  | { op: "caretEnd" }
  /** Does the page show this text. */
  | { op: "has"; text: string }
  /** Keys down together, up again after ms by the page's own clock (each key's own; pressed again: from now). */
  | { op: "keys"; keys: string[]; ms: number }
  /** A program that acts every drawn frame, until ms after the agent's last word to it (routine, tell). */
  | { op: "routine"; code: string; ms: number; goal?: unknown; ref?: string }
  | { op: "tell"; goal: unknown }
  | { op: "stop" }
  /** ROUTE_JS's own questions: the frames shown, and the frame at a spot with the point in it. */
  | { op: "frames" }
  | ({ op: "frame" } & Spot)
  /** Where a frame is (ref), or the frame the page's keys go to (none: no answer in it). */
  | { op: "frameBox"; ref?: string }
  /** Is this spot's field the one with the caret, some of its text selected. */
  | ({ op: "selected" } & Spot)
  /** Nothing, but the run goes on (a wait): Carl's input is heard, the sign stays. release: the run is over. */
  | { op: "keep" }
  | { op: "release" }
  /** What there is to read on it, in paragraphs (its article, not what stands around it), to be said aloud. */
  | { op: "source" }
  /** Where a voice is in it (src/voiceMark.ts): marked; then asked again until it says how that went. */
  | { op: "voice"; t?: ViewTarget | null; asked?: true }
  | { op: "describe"; ref: string }
  /** Where a picture of the page would show a key or token in plain text (a password's own field shows dots). */
  | { op: "secrets" }
  /** The agent's cursor glides to the element (and rings it) before a click / type / scroll acts on it. */
  | ({ op: "point" } & Spot)
  /** Where it is (x, y), nothing shown. */
  | ({ op: "where" } & Spot)
  | { op: "pickStart" }
  | { op: "pickPoll" }
  | { op: "pickStop" };

/** Where in the page: an element (ref, or what it reads) or a point of its view in CSS pixels. */
export type Spot = { ref?: string; text?: string; x?: number; y?: number };

/** An element Carl picked with Select (or the agent named by ref): it goes to the composer as a chip. */
export type WebPick = { url: string; ref: string; tag: string; label: string; text: string; html: string };

/** Caps: what one read may carry (token-cheap). */
export const TEXT_MAX = 6000;
export const ELEMENTS_MAX = 120;
/** The app's own window has more on it than a page. */
export const APP_ELEMENTS_MAX = 250;

// The script in the page. Plain ES2017 in a string (not a bundled function: a minifier's helpers would not exist there).
// It keeps its refs on window.__vcDrive (a page reload starts them over) and returns JSON text. `o` is the step.
const PAGE_JS = String.raw`
var TEXT_MAX = __TEXT_MAX__, ELEMENTS_MAX = __ELEMENTS_MAX__;
var w = window, d = document;
var st = w.__vcDrive || (w.__vcDrive = { n: 0, page: Math.random(), byRef: new Map(), refOf: new WeakMap(), pick: null, stop: null });
// vault-chat's own window: what the agent may not touch there (the reason, thrown), checked on the element itself.
function may(el) { var why = st.app && st.app.refuse(el, !!st.btn); if (why) throw new Error(why); }
function sq(s, n) { s = String(s == null ? "" : s).replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; }
function ref(el) { var r = st.refOf.get(el); if (!r) { r = "e" + (++st.n); st.refOf.set(el, r); } st.byRef.set(r, el); return r; }
var SEL = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=treeitem],[role=switch],[role=textbox],[role=combobox],[role=searchbox],[contenteditable=""],[contenteditable=true],[onclick]';
// What can be clicked or typed in, in the page's order: those (SEL), and what only its hand cursor tells (a row with a
// click handler), the outermost of it.
function controls() {
  var all = d.body ? d.body.getElementsByTagName("*") : [], out = [], hand = new WeakMap(), i, e;
  for (i = 0; i < all.length; i++) {
    e = all[i];
    if (e.matches(SEL)) { hand.set(e, 1); if (shown(e)) out.push(e); continue; }
    if (hand.has(e.parentElement)) { hand.set(e, 1); continue; }
    if (all.length < 8000 && getComputedStyle(e).cursor === "pointer") { hand.set(e, 1); if (shown(e)) out.push(e); }
  }
  return out;
}
function shown(el) {
  var r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  var cs = getComputedStyle(el);
  return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
}
var secret = __SECRET__;
function role(el) {
  var r = el.getAttribute("role"); if (r) return r;
  var tag = el.tagName.toLowerCase();
  if (tag === "a") return "link";
  if (tag === "input") {
    var t = (el.getAttribute("type") || "text").toLowerCase();
    if (t === "password") return "password";
    if (t === "checkbox" || t === "radio") return t;
    if (t === "submit" || t === "button" || t === "reset" || t === "image") return "button";
    return t === "text" ? "textbox" : t;
  }
  if (tag === "textarea") return "textbox";
  if (tag === "select") return "select";
  if (el.isContentEditable) return "textbox";
  return tag === "summary" ? "button" : tag;
}
function label(el) {
  var a = el.getAttribute("aria-label"); if (a && a.trim()) return sq(a, 80);
  var lb = el.getAttribute("aria-labelledby");
  if (lb) { var t = lb.split(/\s+/).map(function (i) { var x = d.getElementById(i); return x ? x.innerText || x.textContent : ""; }).join(" "); if (t.trim()) return sq(t, 80); }
  if (el.labels && el.labels.length) { var l = el.labels[0].innerText || el.labels[0].textContent; if (l && l.trim()) return sq(l, 80); }
  var tag = el.tagName.toLowerCase();
  if (tag !== "input" && tag !== "textarea" && tag !== "select") { var it = el.innerText || el.textContent; if (it && it.trim()) return sq(it, 80); }
  var img = el.querySelector && el.querySelector("img[alt]"); if (img && img.alt.trim()) return sq(img.alt, 80);
  var p = el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || el.getAttribute("alt");
  if (p) return sq(p, 80);
  if (tag === "input" && /^(submit|button|reset)$/i.test(el.type || "")) return sq(el.value, 80);
  return "";
}
function line(el) {
  var r = role(el), s = (o.pre || "") + ref(el) + " " + r, n = label(el);
  if (n) s += ' "' + n.replace(/"/g, "'") + '"';
  var tag = el.tagName.toLowerCase();
  if (r === "link") { var h = el.getAttribute("href") || ""; try { var u = new URL(h, location.href); h = u.origin === location.origin ? u.pathname + u.search + u.hash : u.href; } catch (e) {} if (h && h !== "#") s += " -> " + sq(h, 80); }
  if (tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable) {
    if (r === "checkbox" || r === "radio" || el.type === "checkbox") s += el.checked ? " [x]" : " [ ]";
    else if (secret(el)) s += (el.isContentEditable ? el.textContent : el.value) ? " (filled)" : " (empty)";
    else { var v = tag === "select" ? (el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].text : "") : el.isContentEditable ? el.innerText : el.value; if (v) s += ' = "' + sq(v, 60).replace(/"/g, "'") + '"'; }
  }
  if (el.disabled || el.getAttribute("aria-disabled") === "true") s += " (disabled)";
  if (st.app && st.app.refuse(el, true)) s += " (Carl's own, not yours)";
  return s;
}
function read() {
  var all = controls();
  var vh = innerHeight, inView = [], below = [];
  all.forEach(function (el) { var r = el.getBoundingClientRect(); ((st.app ? onTop(el, r) : r.bottom > 0 && r.top < vh) ? inView : below).push(el); });
  var els = inView.concat(below);
  if (st.app) return { url: location.href, title: d.title, text: seenText(), elements: els.slice(0, o.max).map(line), elementCount: els.length, view: { width: innerWidth, height: innerHeight } };
  var text = d.body ? String(d.body.innerText || "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim() : "";
  return { url: location.href, title: d.title, text: text.slice(0, TEXT_MAX), textLength: text.length,
    elements: els.slice(0, ELEMENTS_MAX).map(line), elementCount: els.length,
    routine: routineNow(), view: { width: innerWidth, height: innerHeight }, scroll: { y: Math.round(scrollY), max: Math.max(0, Math.round(((d.scrollingElement || d.documentElement || {}).scrollHeight || 0) - innerHeight)) } };
}
// The app's window is many panels, each scrolled on its own, and popups over them: what is on top now comes first.
function onTop(el, r) {
  var x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2, y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
  if (r.width < 1 || r.height < 1 || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
  var h = topAt(x, y);
  return !!h && (el.contains(h) || h.contains(el));
}
function seenText() {
  var walk = d.createTreeWalker(d.body, NodeFilter.SHOW_TEXT), out = "", last = null, g = d.createRange(), n, p, r;
  while (out.length < TEXT_MAX && (n = walk.nextNode())) {
    p = n.parentElement;
    if (!n.data.trim() || !p || /^(SCRIPT|STYLE)$/.test(p.tagName) || secret(p)) continue;
    g.selectNodeContents(n); r = g.getBoundingClientRect();
    if (!onTop(p, r)) continue;
    var box = p.closest("div,p,li,button,tr,h1,h2,h3,h4,pre,label") || p;
    out += (last ? (box === last ? " " : "\n") : "") + sq(n.data, 2000); last = box;
  }
  return out;
}
function find(o) {
  if (o.ref) { var el = st.byRef.get(String(o.ref)); if (el && el.isConnected) return el; throw new Error("no element " + o.ref + " on the page now (read it again)"); }
  var want = sq(o.text, 200).toLowerCase(); if (!want) throw new Error("say which element: ref, or its visible text");
  var all = controls(), part = null;
  for (var i = 0; i < all.length; i++) { var n = label(all[i]).toLowerCase(); if (n === want) return all[i]; if (!part && n.indexOf(want) >= 0) part = all[i]; }
  if (part) return part;
  var walk = d.createTreeWalker(d.body, NodeFilter.SHOW_ELEMENT), best = null;
  while (walk.nextNode()) { var e = walk.currentNode; if (shown(e) && sq(e.innerText, 200).toLowerCase() === want) best = e; }
  if (best) return best;
  throw new Error('nothing on the page reads "' + o.text + '"');
}
function said(el) { return line(el); }
function click(o) {
  var at = spot(o), did = at.el ? said(at.el) : "";
  over(at);
  if (o.button === 2) return { did: "right-clicked " + (did || "at " + Math.round(at.x) + ", " + Math.round(at.y) + ": " + said(at.hit)) + (rightClick(at) ? "" : " (nothing there has a menu of its own; the browser's is not opened)") };
  if (o.press) {
    // (The second press comes by its point: on the element the first one named, while something lies over that.)
    if (o.press === 1) st.pin = at.over ? at.el : null; else if (st.pin && st.pin.isConnected) at.hit = st.pin;
    down(at, o.press);
    return { pressed: true, x: at.x, y: at.y, did: did || "at " + Math.round(at.x) + ", " + Math.round(at.y) + ": " + said(at.hit) };
  }
  // (The second press of a double-click lands on what is there after the first.)
  for (var n = 1; n <= (o.count || 1); n++) { if (n > 1 && !at.el) at.hit = topAt(at.x, at.y) || at.hit; down(at, n); up(at, n); }
  return { did: (o.count === 2 ? "double-clicked " : "clicked ") + (did || "at " + Math.round(at.x) + ", " + Math.round(at.y) + ": " + said(at.hit)) };
}
function type(o) {
  var el = find(o), v = String(o.value == null ? "" : o.value);
  may(el);
  if (el.tagName === "IFRAME") throw new Error("that is a frame with a page of its own: say which field in it");
  st.clicked = 1;
  el.scrollIntoView({ block: "center", inline: "nearest" });
  el.focus();
  var tag = el.tagName.toLowerCase(), away = virtual();
  if (tag === "select") {
    var opt = Array.prototype.slice.call(el.options).find(function (x) { return x.value === v || x.text.trim() === v; });
    if (!opt) throw new Error("no option " + v);
    el.value = opt.value; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (el.editContext) {
    key("Control+a"); insert(el, v);
  } else if (el.isContentEditable) {
    if (st.app || away) getSelection().selectAllChildren(el); else exec("selectAll"); exec("insertText", false, v);
  } else {
    if (el.select) el.select();
    if (away || !exec("insertText", false, v) || el.value !== v) {
      var proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  var did = "typed into " + said(el);
  if (o.enter) did += ", " + (key("Enter") || "pressed Enter");
  return { did: did };
}
function scroll(o) {
  // With a ref, by moves the panel that is in; in the app, whose window itself never scrolls, the one under the pointer.
  var by = typeof o.by === "number" ? o.by : o.by === "top" ? -1e7 : o.by ? 1e7 : 0, c = st.cursor;
  var el = o.ref ? find(o) : st.app && c ? topAt(c.x, c.y) : null;
  if (o.ref && !by) { el.scrollIntoView({ block: "center" }); return { did: "scrolled to " + said(el) }; }
  if (el) { var sc = scroller(el); if (!sc) throw new Error("nothing scrolls there"); sc.scrollBy(0, by || Math.round(sc.clientHeight * 0.8)); return { did: "scrolled to " + Math.round(sc.scrollTop) + " of " + (sc.scrollHeight - sc.clientHeight) }; }
  if (st.app) throw new Error("say where: scroll needs a ref in the panel to scroll");
  if (o.by === "top") scrollTo(0, 0); else if (o.by === "bottom") scrollTo(0, d.documentElement.scrollHeight);
  else scrollBy(0, typeof o.by === "number" ? o.by : Math.round(innerHeight * 0.8));
  return { did: "scrolled to " + Math.round(scrollY) };
}
function secrets() {
  var out = [];
  d.querySelectorAll("input,textarea,[contenteditable]").forEach(function (e) {
    if (e.type === "password" || !secret(e) || !(e.isContentEditable ? e.textContent : e.value) || !shown(e)) return;
    var r = e.getBoundingClientRect(); out.push([r.left, r.top, r.width, r.height]);
  });
  return { secrets: out, view: { width: innerWidth, height: innerHeight } };
}
function describe(el) {
  // (Judged on the page's own fields: a copy has lost its label.)
  var c = el.cloneNode(true), F = "input,textarea,select,[contenteditable]", list = function (x) { return [x].concat(Array.prototype.slice.call(x.querySelectorAll(F))); }, copies = list(c);
  list(el).forEach(function (x, i) { if ((i || x.matches(F)) && secret(x)) { copies[i].removeAttribute("value"); copies[i].textContent = ""; } });
  var text = secret(el) ? "" : sq(el.innerText || el.textContent || (el.value != null ? el.value : ""), 300);
  return { url: location.href, ref: (o.pre || "") + ref(el), tag: el.tagName.toLowerCase(), label: label(el) || el.tagName.toLowerCase(), text: text, html: sq(c.outerHTML, 400) };
}
// Real focus belongs to Carl: in a frame that does not have it (he is in the chat, or another tile), el.focus() would
// take his keys. There the page is told an element has focus (activeElement, hasFocus, the focus events) and nothing
// moves outside it. It ends when he really goes into the page.
// In the app's own window (st.app) his focus is in this very document: virtual for as long as the guard is on.
function virtual() { return st.app ? !!st.has : w !== w.top && !(st.has ? st.has.call(d) : d.hasFocus()); }
function vfocus(el) {
  var was = st.vf && st.vf.isConnected ? st.vf : null;
  if (was === el) return;
  function say(x, t, b, rel) { x.dispatchEvent(new FocusEvent(t, { bubbles: b, composed: true, relatedTarget: rel })); }
  var step = w.__vcAgentStep;
  w.__vcAgentStep = 1;
  st.vf = el;
  if (was) { say(was, "blur", false, el); say(was, "focusout", true, el); }
  if (el) { say(el, "focus", false, was); say(el, "focusin", true, was); }
  w.__vcAgentStep = step;
}
function guard() {
  if (st.has || (w === w.top && !st.app)) return;
  var P = HTMLElement.prototype, f = P.focus, b = P.blur, fields = [HTMLInputElement.prototype, HTMLTextAreaElement.prototype], sel = fields.map(function (F) { return F.select; });
  st.has = d.hasFocus;
  st.real = { focus: f, blur: b };
  st.unguard = function () { if (!st.has) return; P.focus = f; P.blur = b; fields.forEach(function (F, i) { F.select = sel[i]; }); delete d.hasFocus; delete d.activeElement; st.has = null; st.vf = null; };
  P.focus = function (x) { if (virtual()) { if (focusable(this)) vfocus(this); return; } return f.call(this, x); };
  P.blur = function () { if (virtual()) { if (st.vf === this) vfocus(null); return; } return b.call(this); };
  // (select() takes the real focus too.)
  fields.forEach(function (F, i) { F.select = function () { if (virtual() && text(this)) { this.focus(); this.setSelectionRange(0, this.value.length); return; } return sel[i].call(this); }; });
  // (In the app only the agent's own step is told so: between steps the app sees where Carl's focus is.)
  function told() { return st.vf && st.vf.isConnected && (!st.app || st.app.on) ? st.vf : null; }
  d.hasFocus = function () { return !!told() || st.has.call(d); };
  Object.defineProperty(d, "activeElement", { configurable: true, get: function () { return told() || Object.getOwnPropertyDescriptor(Document.prototype, "activeElement").get.call(d); } });
  if (!st.gone && !st.app) ["focus", "pointerdown"].forEach(function (t) { w.addEventListener(t, st.gone = function (e) { if (e.isTrusted) st.unguard(); }, true); });
}
function focusable(el) { return !el.disabled && (el.tabIndex >= 0 || el.hasAttribute("tabindex") || el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)); }
function active() { var a = st.app ? (st.vf && st.vf.isConnected ? st.vf : d.body) : d.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement; return a || d.body; }

// The run (hold): Carl's own click or key, which ends it.
function held(id) {
  if (st.took === id) return;
  guard();
  if (st.hold !== id) {
    st.hold = id;
    if (!st.watch) {
      st.watch = function (e) {
        if (!e.isTrusted || !st.hold) return;
        if (e.type === "pointermove") { hoverMark(null); return; }
        st.take();
      };
      ["pointerdown", "keydown", "pointermove"].forEach(function (t) { w.addEventListener(t, st.watch, true); });
    }
  }
  // (Also called by the app when he clicks or types in a frame of its window.)
  st.take = function () { if (st.hold) { st.took = st.hold; if (st.run) endRoutine("Carl took over (his own click or key in the page)"); release(true); } };
  clearTimeout(st.idle);
  st.idle = setTimeout(function () { if (!st.run) release(); }, 6000);
}
function release(say) {
  clearTimeout(st.idle);
  liftAll();
  // Cut off in a drag: the page hears it end, dropping nothing.
  var b = st.btn, c = st.cursor;
  st.hold = null; st.btn = null;
  if (b && c) { var at = { x: c.x, y: c.y }, to = st.cap || b.hit; if (b.dnd) b.dnd.src.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: b.dnd.data })); else { fire(to, "pointercancel", at); fire(to, "mouseup", at); } }
  st.cap = null;
  if (st.cursor) { st.cursor.dot.style.opacity = "0"; }
  if (st.app) st.app.released(!!say);
}

// Where: an element's middle, or a point of the view. hit: what is there, as a click finds it.
function topAt(x, y) { var e = d.elementFromPoint(x, y); while (e && e.shadowRoot) { var i = e.shadowRoot.elementFromPoint(x, y); if (!i || i === e) break; e = i; } return e; }
function spot(o) {
  if (o.ref || o.text) {
    var el = find(o), r = el.getBoundingClientRect();
    if (o.op !== "up" && (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth)) { el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); r = el.getBoundingClientRect(); }
    // The part of it in view (an editor taller than the page has its middle off screen).
    var x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2, y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2, h = topAt(x, y);
    // Something lies over it (or it wraps, so its middle is not its own): the element itself takes the click.
    var under = !h || !(el.contains(h) || (el.getRootNode() !== d && el.getRootNode().contains(h)));
    if (under) h = el;
    if (o.op !== "over" && o.op !== "drag") may(h);
    return { x: x, y: y, el: el, hit: h, over: under };
  }
  if (typeof o.x !== "number" || typeof o.y !== "number") throw new Error("say where: ref, text, or x and y");
  if (o.x < 0 || o.y < 0 || o.x >= innerWidth || o.y >= innerHeight) throw new Error("the point " + Math.round(o.x) + ", " + Math.round(o.y) + " is outside the page's view (" + innerWidth + " x " + innerHeight + ")");
  var hit = topAt(o.x, o.y) || d.documentElement;
  if (o.op !== "over" && o.op !== "drag") may(hit);
  return { x: o.x, y: o.y, hit: hit };
}

// The pointer. Its id is one no real pointer has, so a page's setPointerCapture(e.pointerId) works on it (kept here) and
// never captures Carl's mouse.
var PID = 73013;
function capture() {
  if (st.caps) return; st.caps = 1;
  var P = Element.prototype, s = P.setPointerCapture, r = P.releasePointerCapture, h = P.hasPointerCapture;
  P.setPointerCapture = function (i) { if (i === PID) { if (st.btn) st.cap = this; return; } return s.call(this, i); };
  P.releasePointerCapture = function (i) { if (i === PID) { if (st.cap === this) st.cap = null; return; } return r.call(this, i); };
  P.hasPointerCapture = function (i) { return i === PID ? st.cap === this : h.call(this, i); };
}
function fire(el, t, at, x) {
  var p = t.indexOf("pointer") === 0, still = /enter$|leave$/.test(t);
  var i = { bubbles: !still, cancelable: !still, composed: true, view: w, clientX: at.x, clientY: at.y, screenX: at.x, screenY: at.y, button: 0, buttons: st.btn ? 1 : 0, detail: 0 };
  if (p) { i.pointerId = PID; i.pointerType = "mouse"; i.isPrimary = true; i.pressure = st.btn ? 0.5 : 0; if (/move|over|out|enter|leave/.test(t)) i.button = -1; }
  for (var k in x) i[k] = x[k];
  return el.dispatchEvent(p ? new PointerEvent(t, i) : new MouseEvent(t, i));
}
function chain(el) { var a = []; for (; el && el.nodeType === 1; el = el.parentElement || (el.getRootNode && el.getRootNode().host)) a.push(el); return a; }
function over(at, dragging) {
  capture();
  var was = st.on && st.on.isConnected ? st.on : null, now = at.hit;
  if (was !== now) {
    var a = chain(was), b = chain(now);
    if (was) { fire(was, "pointerout", at, { relatedTarget: now }); fire(was, "mouseout", at, { relatedTarget: now }); }
    a.forEach(function (e) { if (b.indexOf(e) < 0) { fire(e, "pointerleave", at, { relatedTarget: now }); fire(e, "mouseleave", at, { relatedTarget: now }); } });
    fire(now, "pointerover", at, { relatedTarget: was }); fire(now, "mouseover", at, { relatedTarget: was });
    b.slice().reverse().forEach(function (e) { if (a.indexOf(e) < 0) { fire(e, "pointerenter", at, { relatedTarget: was }); fire(e, "mouseenter", at, { relatedTarget: was }); } });
    st.on = now;
    if (!dragging) hoverMark(b);
  }
  var dd = st.btn && st.btn.dnd;
  if (dd) {
    if (dd.over !== now) { if (dd.over) dnd(dd.over, "dragleave", at); dnd(now, "dragenter", at); dd.over = now; }
    // (Over a frame it is the frame's page that would take the drop, not this one.)
    dnd(dd.src, "drag", at); dd.ok = !dnd(now, "dragover", at) && now.tagName !== "IFRAME";
    if (dragging) cursorTo(at);
    return;
  }
  fire(st.cap || now, "pointermove", at); fire(st.cap || now, "mousemove", at);
  if (dragging && st.btn) {
    cursorTo(at);
    // The page's own drag and drop starts with the first move.
    var src = st.btn.hit.closest && st.btn.hit.closest('[draggable="true"]');
    if (src && !st.btn.stopped) { st.btn.dnd = { src: src, data: new DataTransfer(), over: null }; if (!dnd(src, "dragstart", at)) st.btn.dnd = null; else return; }
    // Else a drag over text selects it.
    if (!st.btn.stopped && st.btn.caret) { var c = caretAt(at); if (c) select(st.btn.caret, c); }
  }
}
function dnd(el, t, at) { return el.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, composed: true, view: w, clientX: at.x, clientY: at.y, dataTransfer: st.btn.dnd.data })); }
function caretAt(at) {
  var n = null, i = 0;
  if (d.caretPositionFromPoint) { var p = d.caretPositionFromPoint(at.x, at.y); if (p) { n = p.offsetNode; i = p.offset; } }
  else if (d.caretRangeFromPoint) { var r = d.caretRangeFromPoint(at.x, at.y); if (r) { n = r.startContainer; i = r.startOffset; } }
  return n ? { n: n, i: i } : null;
}
function text(el) { return !!el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" && typeof el.selectionStart === "number"); }
function select(a, b) {
  if (text(b.n)) { if (a.n === b.n) b.n.setSelectionRange(Math.min(a.i, b.i), Math.max(a.i, b.i), a.i > b.i ? "backward" : "forward"); return; }
  if (!text(a.n)) getSelection().setBaseAndExtent(a.n, a.i, b.n, b.i);
}
// Down and up with the right button, then the menu's own event. True: the page answered it with a menu.
function rightClick(at) {
  var el = at.hit, x = { button: 2, buttons: 2 }, u = { button: 2, buttons: 0 };
  may(el); pulse();
  if (fire(el, "pointerdown", at, x)) fire(el, "mousedown", at, x);
  fire(el, "pointerup", at, u); fire(el, "mouseup", at, u); fire(el, "auxclick", at, u);
  return !fire(el, "contextmenu", at, u);
}
function down(at, count) {
  capture();
  var el = at.hit;
  may(el);
  if (el.tagName === "IFRAME") throw new Error("that is a frame with a page of its own, which can't be reached from here");
  if (el.closest && el.closest(":disabled")) throw new Error(said(el.closest(":disabled")) + " can't be clicked: it is disabled");
  st.btn = { hit: el, path: chain(el) }; st.clicked = 1;
  pulse();
  var go = fire(el, "pointerdown", at);
  // A prevented pointerdown takes the mouse events with it, as in a browser.
  st.btn.quiet = !go;
  if (go) go = fire(el, "mousedown", at, { detail: count });
  st.btn.stopped = !go;
  if (!go) return;
  for (var f = el; f && !focusable(f); f = f.parentElement || (f.getRootNode && f.getRootNode().host)) {}
  var lab = el.closest && el.closest("label");
  if (f && f.nodeType === 1) f.focus(); else if (!lab && active() !== d.body && active().blur) active().blur();
  var c = el.closest && el.closest("button,select,summary,[role=button]") ? null : caretAt(at);
  if (c && (text(c.n) || el.isContentEditable || getComputedStyle(el).userSelect !== "none")) {
    st.btn.caret = c;
    select(c, c);
    if (count === 2 && !text(c.n)) { var s = getSelection(); s.modify("move", "backward", "word"); s.modify("extend", "forward", "word"); }
    else if (count === 2) { var v = c.n.value, a = c.i, z = c.i; while (a && /\w/.test(v[a - 1])) a--; while (z < v.length && /\w/.test(v[z])) z++; c.n.setSelectionRange(a, z); }
  }
}
function up(at, count) {
  may(at.hit);
  var b = st.btn || { hit: at.hit }, el = st.cap || at.hit, dd = b.dnd;
  if (dd) { if (dd.ok) dnd(at.hit, "drop", at); dnd(dd.src, "dragend", at); st.btn = null; st.cap = null; return; }
  st.btn = null;
  fire(el, "pointerup", at); if (!b.quiet) fire(el, "mouseup", at, { detail: count });
  st.cap = null;
  // The click goes to what the press and the release share (of what was pressed, what the page has kept since).
  var down = b.path || chain(b.hit), on = chain(at.hit).filter(function (e) { return down.indexOf(e) >= 0; })[0];
  if (on && on.isConnected) { fire(on, "click", at, { detail: count }); if (count === 2 && on.isConnected) fire(on, "dblclick", at, { detail: 2 }); }
}

// :hover can't be made by a script: the page's own :hover rules are written again for an attribute the elements under the
// agent's pointer carry (the sheets it can read), in their own layers and media, so what shows on hover shows.
function hoverMark(els) {
  (st.hov || []).forEach(function (e) { e.removeAttribute("data-vc-hover"); });
  st.hov = els;
  if (!els) return;
  els.forEach(function (e) { e.setAttribute("data-vc-hover", ""); });
  if (!d.adoptedStyleSheets || !w.CSSStyleSheet) return;
  var n = 0, i;
  for (i = 0; i < d.styleSheets.length; i++) try { n += d.styleSheets[i].cssRules.length; } catch (e) {}
  if (st.hoverN === n) return;
  st.hoverN = n;
  function walk(rs) {
    var s = "";
    for (var i = 0; i < rs.length; i++) {
      var r = rs[i], sel = r.selectorText;
      if (sel !== undefined) { if (r.cssText.indexOf(":hover") >= 0) s += r.cssText.replace(/(?<!\\):hover\b/g, "[data-vc-hover]") + "\n"; }
      else if (r.cssRules && r.cssText && !/^@(-webkit-)?keyframes/.test(r.cssText)) { var q = walk(r.cssRules); if (q) s += r.cssText.slice(0, r.cssText.indexOf("{")) + "{" + q + "}\n"; }
    }
    return s;
  }
  var css = "";
  for (i = 0; i < d.styleSheets.length; i++) try { css += walk(d.styleSheets[i].cssRules); } catch (e) {}
  try {
    if (!st.hoverCss) { st.hoverCss = new CSSStyleSheet(); d.adoptedStyleSheets = Array.prototype.slice.call(d.adoptedStyleSheets).concat([st.hoverCss]); }
    st.hoverCss.replaceSync(css);
  } catch (e) {}
}

// The keyboard: the key's events on what has the focus, then what a browser would do with a key the page let through.
var KEYS = { Enter: 13, Escape: 27, Backspace: 8, Tab: 9, " ": 32, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45 };
var PUNCT = { ";": ["Semicolon", 186], ":": ["Semicolon", 186], "=": ["Equal", 187], "+": ["Equal", 187], ",": ["Comma", 188], "<": ["Comma", 188], "-": ["Minus", 189], "_": ["Minus", 189], ".": ["Period", 190], ">": ["Period", 190], "/": ["Slash", 191], "?": ["Slash", 191], "\u0060": ["Backquote", 192], "~": ["Backquote", 192], "[": ["BracketLeft", 219], "{": ["BracketLeft", 219], "\\": ["Backslash", 220], "|": ["Backslash", 220], "]": ["BracketRight", 221], "}": ["BracketRight", 221], "'": ["Quote", 222], '"': ["Quote", 222] };
function keyInit(k, m) {
  var code = k, n = KEYS[k] || 0, u = k.toUpperCase(), f = /^F(\d{1,2})$/.exec(k), sh = ")!@#$%^&*(".indexOf(k);
  if (KEYS[k] === 32) code = "Space";
  else if (f) n = 111 + Number(f[1]);
  else if (/^[A-Z]$/.test(u)) { code = "Key" + u; n = u.charCodeAt(0); }
  else if (/^\d$/.test(k)) { code = "Digit" + k; n = k.charCodeAt(0); }
  else if (k.length === 1 && sh >= 0) { code = "Digit" + sh; n = 48 + sh; }
  else if (PUNCT[k]) { code = PUNCT[k][0]; n = PUNCT[k][1]; }
  return { key: k, code: code, keyCode: n, which: n, bubbles: true, cancelable: true, composed: true, view: w, ctrlKey: !!m.Control, shiftKey: !!m.Shift, altKey: !!m.Alt, metaKey: !!m.Meta };
}
// The browser's own editing goes where the real caret is. In the app that may be Carl's (his draft): only once the caret
// and the focus are really in the agent's editor, for this step, else nothing is typed.
function exec(cmd, ui, v) {
  if (st.app) {
    var el = active(), n = getSelection().anchorNode;
    if (!el.isContentEditable || !n || !el.contains(n)) throw new Error("the caret could not be put there: nothing was typed");
    st.real.focus.call(el, { preventScroll: true });
    if (!getSelection().anchorNode || !el.contains(getSelection().anchorNode) || !st.app.inside(el)) throw new Error("the caret could not be put there: nothing was typed");
  }
  return d.execCommand(cmd, ui || false, v);
}
// An editor on the browser's EditContext (Monaco): the text goes to that, told as the browser tells it.
function update(el, a, b, t) {
  var c = el.editContext, at = a + t.length;
  c.updateText(a, b, t); c.updateSelection(at, at);
  c.dispatchEvent(new TextUpdateEvent("textupdate", { updateRangeStart: a, updateRangeEnd: b, text: t, selectionStart: at, selectionEnd: at }));
}
function writable(el) { return text(el) || el.isContentEditable || !!el.editContext || el.tagName === "INPUT"; }
function insert(el, t) {
  may(el);
  if (el.editContext) { var c = el.editContext; update(el, Math.min(c.selectionStart, c.selectionEnd), Math.max(c.selectionStart, c.selectionEnd), t); return; }
  if (text(el)) {
    if (el.readOnly || el.disabled) return;
    if (!virtual() && exec("insertText", false, t)) return;
    if (!el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "insertText", data: t }))) return;
    el.setRangeText(t, el.selectionStart, el.selectionEnd, "end");
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: t }));
  } else if (el.isContentEditable) exec("insertText", false, t);
  else if (el.tagName === "INPUT" && "value" in el && /^(email|number)$/.test(el.type)) {
    // These give no caret: at the end.
    if (!virtual() && exec("insertText", false, t)) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, el.value + t);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: t }));
  }
}
function erase(el, fwd, word) {
  may(el);
  if (el.editContext) {
    var c = el.editContext, s = Math.min(c.selectionStart, c.selectionEnd), e = Math.max(c.selectionStart, c.selectionEnd);
    if (s === e) { if (fwd) e = Math.min(c.text.length, e + 1); else s = Math.max(0, s - 1); }
    if (s < e) update(el, s, e, "");
    return;
  }
  if (text(el)) {
    if (el.readOnly || el.disabled) return;
    var a = el.selectionStart, b = el.selectionEnd, v = el.value;
    if (a === b) { do { if (fwd) b++; else a--; } while (word && a > 0 && b < v.length && /\w/.test(fwd ? v[b] : v[a - 1])); }
    a = Math.max(0, a); b = Math.min(v.length, b);
    if (a === b) return;
    el.setRangeText("", a, b, "end");
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: fwd ? "deleteContentForward" : "deleteContentBackward" }));
  } else if (el.isContentEditable) {
    if (word && getSelection().isCollapsed) getSelection().modify("extend", fwd ? "forward" : "backward", "word");
    exec(fwd ? "forwardDelete" : "delete");
  } else if (el.tagName === "INPUT" && /^(email|number)$/.test(el.type)) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, fwd ? el.value : el.value.slice(0, -1));
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" }));
  }
}
// Where a key takes the caret: back or on, by a character, a line, or to the line's edge.
var MOVES = { ArrowLeft: { back: 1 }, ArrowRight: {}, ArrowUp: { back: 1, line: 1 }, ArrowDown: { line: 1 }, Home: { back: 1, edge: 1 }, End: { edge: 1 } };
function moveCaret(el, k, m) {
  var back = MOVES[k].back, line = MOVES[k].line, edge = MOVES[k].edge, word = m.Control || m.Alt;
  if (el.isContentEditable) { getSelection().modify(m.Shift ? "extend" : "move", back ? "backward" : "forward", edge ? (word ? "documentboundary" : "lineboundary") : line ? "line" : word ? "word" : "character"); return; }
  var v = el.value, rev = el.selectionDirection === "backward", a = rev ? el.selectionEnd : el.selectionStart, p = rev ? el.selectionStart : el.selectionEnd, s = v.lastIndexOf("\n", p - 1) + 1, e = v.indexOf("\n", p); if (e < 0) e = v.length;
  if (edge) p = word ? (back ? 0 : v.length) : back ? s : e;
  else if (line) { if (back) { if (!s) p = 0; else { var ps = v.lastIndexOf("\n", s - 2) + 1; p = Math.min(ps + p - s, s - 1); } } else if (e === v.length) p = e; else { var ne = v.indexOf("\n", e + 1); p = Math.min(e + 1 + p - s, ne < 0 ? v.length : ne); } }
  else if (a !== p && !m.Shift) p = back ? Math.min(a, p) : Math.max(a, p);
  else do p += back ? -1 : 1; while (word && p > 0 && p < v.length && /\w/.test(back ? v[p - 1] : v[p]));
  p = Math.max(0, Math.min(v.length, p));
  if (m.Shift) el.setSelectionRange(Math.min(a, p), Math.max(a, p), p < a ? "backward" : "forward"); else el.setSelectionRange(p, p);
}
function caretEnd() {
  var el = active();
  if (el.editContext) { key("Control+End"); return; }
  if (text(el)) el.setSelectionRange(el.value.length, el.value.length);
  else if (el.isContentEditable) { var s = getSelection(); s.selectAllChildren(el); s.collapseToEnd(); }
}
function submit(el) {
  var f = el.form; if (!f) return "";
  var b = Array.prototype.slice.call(f.elements).find(function (x) { return x.type === "submit" || x.type === "image"; });
  if (b) { if (b.disabled) return ""; b.click(); }
  else if (Array.prototype.slice.call(f.elements).filter(text).length > 1) return "";
  else if (f.requestSubmit) f.requestSubmit(); else f.submit();
  return "pressed Enter, submitted its form";
}
// What it did, when more than the key itself.
function key(combo) {
  var parts = combo === "+" ? ["+"] : combo.split(/\+(?!$)/), k = parts.pop(), m = {};
  parts.forEach(function (p) { m[p] = 1; });
  if (m.Shift && /^[a-z]$/.test(k)) k = k.toUpperCase();
  if (st.tap) st.tap();
  var el = active(), i = keyInit(k, m), mod = m.Control || m.Meta || m.Alt, did = "";
  may(el);
  var no = st.app && st.app.refuseKey(i);
  if (no) throw new Error(no);
  var mods = ["Control", "Shift", "Alt", "Meta"].filter(function (x) { return m[x]; });
  mods.forEach(function (x) { el.dispatchEvent(new KeyboardEvent("keydown", { key: x, code: x + "Left", keyCode: { Control: 17, Shift: 16, Alt: 18, Meta: 91 }[x], bubbles: true, cancelable: true, composed: true, view: w })); });
  var go = el.dispatchEvent(new KeyboardEvent("keydown", i));
  if (go && !mod && (k.length === 1 || KEYS[k] === 13)) { i.charCode = i.keyCode = i.which = KEYS[k] || k.charCodeAt(0); go = el.dispatchEvent(new KeyboardEvent("keypress", i)); i = keyInit(k, m); }
  if (go) did = byDefault(active(), k, m, mod) || "";
  // Up again after as long as a finger stays on a key (a game looks at its keys once a frame), or when the next one comes.
  st.tap = function () {
    clearTimeout(t); st.tap = null;
    step1(function () {
      el = active(); el.dispatchEvent(new KeyboardEvent("keyup", i));
      mods.reverse().forEach(function (x) { el.dispatchEvent(new KeyboardEvent("keyup", { key: x, code: x + "Left", bubbles: true, cancelable: true, composed: true, view: w })); });
    });
  };
  var t = setTimeout(st.tap, 60);
  return did;
}
// Keys held down: each lifts at its own time, on what it was pressed on; the last one repeats, as a keyboard's does.
var MODS = { Control: 1, Shift: 1, Alt: 1, Meta: 1 };
function step1(f) { var s = w.__vcAgentStep; w.__vcAgentStep = 1; try { return f(); } finally { w.__vcAgentStep = s || 0; } }
function modsNow() { var m = {}; (st.keys || []).forEach(function (h) { if (MODS[h.k]) m[h.k] = 1; }); return m; }
function heldInit(k, m) { var i = keyInit(k.length === 1 && m.Shift ? k.toUpperCase() : k, m); if (MODS[k]) { i.code = k + "Left"; i.keyCode = i.which = { Control: 17, Shift: 16, Alt: 18, Meta: 91 }[k]; } return i; }
function keyDown(k, ms) {
  if (st.tap && !st.run) st.tap();
  st.keys = st.keys || [];
  var h = st.keys.find(function (x) { return x.k === k; });
  if (!h) {
    var el = active(); may(el);
    h = { k: k, el: el }; st.keys.push(h);
    var send = function (again) {
      var m = modsNow(), i = heldInit(k, m), to = h.el.isConnected ? h.el : active();
      i.repeat = !!again;
      may(to);
      var no = st.app && st.app.refuseKey(i); if (no) throw new Error(no);
      if (to.dispatchEvent(new KeyboardEvent("keydown", i)) && !MODS[k]) byDefault(active(), i.key, m, m.Control || m.Meta || m.Alt);
    };
    try { step1(function () { send(false); }); } catch (e) { lift(k); throw e; }
    if (!MODS[k]) { clearInterval(st.rep); clearTimeout(st.repT); st.repT = setTimeout(function () { st.rep = setInterval(function () { if ((st.keys || []).indexOf(h) < 0) return clearInterval(st.rep); try { step1(function () { send(true); }); } catch (e) { lift(k); } }, 33); }, 400); }
  }
  clearTimeout(h.t);
  if (ms) h.t = setTimeout(function () { lift(k); }, ms);
}
function lift(k) {
  var i = (st.keys || []).findIndex(function (x) { return x.k === k; }); if (i < 0) return;
  var h = st.keys.splice(i, 1)[0]; clearTimeout(h.t);
  if (!st.keys.some(function (x) { return !MODS[x.k]; })) { clearInterval(st.rep); clearTimeout(st.repT); }
  step1(function () { (h.el.isConnected ? h.el : active()).dispatchEvent(new KeyboardEvent("keyup", heldInit(k, modsNow()))); });
}
function liftAll() { (st.keys || []).slice().forEach(function (h) { lift(h.k); }); }

// A routine: the agent's program, called once a drawn frame with io, until it says it is done, it fails, ms after the
// agent's last word, or Carl's own click or key. The model decides (the program and its goal), the program carries it out.
//   io.goal  what the agent told it last      io.t  ms since it began      io.say(x)  what the agent reads (page.routine)
//   io.hold("ArrowUp", "Shift")  exactly these keys are down from now on (none: all up)      io.tap(key)
//   io.move(x, y)  io.down()  io.up()  the pointer, in the page's view      io.pixels(canvas or its selector)  ImageData
//   io.readings  what the page offers to be read live (window.vcReadings: its own functions)      io.done(why)
function routineNow() { var r = st.run || st.ran; return r ? { on: r === st.run, ms: Math.round((r.end || performance.now()) - r.from), frames: r.n, said: r.said, ended: r.why } : undefined; }
function endRoutine(why, next) {
  var r = st.run; if (!r) return;
  st.run = null; st.ran = r; r.why = why; r.end = performance.now(); clearTimeout(r.t); cancelAnimationFrame(r.id);
  liftAll(); if (st.btn && st.cursor) step1(function () { var c = st.cursor; up({ x: c.x, y: c.y, hit: topAt(c.x, c.y) || d.body }, 1); });
  if (st.over && !next) st.over();
}
function lease(r, ms) { clearTimeout(r.t); r.ms = ms; r.t = setTimeout(function () { endRoutine("no word from the agent for " + Math.round(ms / 1000) + " s"); release(); }, ms); }
function routine(o) {
  if (w === w.top || st.app) throw new Error("a routine runs in an app, a vault page or a dev server's page, not here");
  var made = null, why = "", on = function (e) { why = (e.lineno ? "line " + e.lineno + ": " : "") + e.message; e.preventDefault(); e.stopImmediatePropagation(); };
  // (As a script element: these pages' policy allows no eval.)
  w.addEventListener("error", on, true);
  w.__vcRoutine = function (f) { made = f; };
  var s = d.createElement("script"); s.textContent = "__vcRoutine(function(io){" + o.code + "\n})"; d.documentElement.appendChild(s); s.remove();
  w.removeEventListener("error", on, true); delete w.__vcRoutine;
  if (!made) throw new Error("the routine is not a program: " + (why || "it did not load"));
  var r = { from: performance.now(), n: 0, said: undefined }, ctx = {}, at = function (x, y) { return { x: x, y: y, hit: topAt(x, y) || d.body }; };
  var io = { goal: o.goal, t: 0,
    say: function (x) { r.said = x; },
    done: function (y) { r.stop = "done" + (y ? ": " + y : ""); },
    hold: function () { var ks = [].concat.apply([], arguments).filter(Boolean); (st.keys || []).slice().forEach(function (h) { if (ks.indexOf(h.k) < 0) lift(h.k); }); ks.forEach(function (k) { keyDown(k); }); },
    tap: function (k) { step1(function () { key(k); }); },
    move: function (x, y) { step1(function () { over(at(x, y), !!st.btn); }); cursorTo({ x: x, y: y }); },
    down: function () { var c = cursor(); step1(function () { down(at(c.x, c.y), 1); }); },
    up: function () { var c = cursor(); step1(function () { up(at(c.x, c.y), 1); }); },
    pixels: function (c, x, y, W, H) { c = typeof c === "string" ? d.querySelector(c) : c || d.querySelector("canvas"); return c.getContext("2d").getImageData(x || 0, y || 0, W || c.width, H || c.height); },
    get readings() { return w.vcReadings || {}; } };
  r.io = io;
  var tick = made.call(ctx, io);
  if (typeof tick !== "function") throw new Error("the routine's code returns the function to call each frame: return () => { ... }");
  // (One after another: the agent's hand stays on the page.)
  endRoutine("another routine took its place", true);
  st.run = r;
  lease(r, o.ms);
  (function go() {
    r.id = requestAnimationFrame(function (now) {
      if (st.run !== r) return;
      io.t = now - r.from; r.n++;
      try { tick(io); } catch (e) { r.stop = "it failed: " + String(e && e.message || e); }
      if (r.stop) { endRoutine(r.stop); release(); } else go();
    });
  })();
  return { did: "the routine runs, until " + Math.round(o.ms / 1000) + " s after your last word to it" };
}
function told(o) {
  var r = st.run; if (!r) throw new Error("no routine runs here" + (st.ran ? " (it ended: " + st.ran.why + ")" : ""));
  r.io.goal = o.goal; lease(r, r.ms);
  return { did: "told the routine" };
}

// What a browser does by itself with a key the page let through: this script is the keyboard here, it binds nothing.
function byDefault(el, k, m, mod) {
  // (The keydown may have moved the focus, a held key's repeat finds it moved: onto a control of Carl's, it does nothing.)
  may(el);
  var ed = el.isContentEditable, field = ed || text(el) || !!el.editContext || el.tagName === "INPUT" && /^(email|number)$/.test(el.type);
  if ((m.Control || m.Meta) && !m.Alt && k.length === 1) return command(el, k.toUpperCase(), m, ed, field);
  if (DEFAULTS[k]) return DEFAULTS[k](el, m, mod);
  if (field) {
    if (MOVES[k]) { if (ed || text(el)) moveCaret(el, k, m); }
    else if (k.length === 1 && !mod) insert(el, k);
  } else if (!mod) scrollKey(el, k, m);
}
function command(el, K, m, ed, field) {
  if (K === "A") { if (text(el)) el.select(); else getSelection().selectAllChildren(ed ? el : d.body); }
  else if (field && /^[ZY]$/.test(K)) { if (st.app && !ed) return "pressed Control+" + K + " (undo in a plain field is not reached here)"; exec(K === "Y" || m.Shift ? "redo" : "undo"); }
  else if (/^[CXV]$/.test(K)) return "pressed " + (m.Control ? "Control+" : "Meta+") + K + " (the page saw it; the clipboard is not reached)";
}
function scroller(s) { for (; s && s !== d.body; s = s.parentElement) if (s.scrollHeight > s.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(s).overflowY)) return s; return null; }
function scrollKey(el, k, m) {
  var page = innerHeight * 0.9, by = { ArrowDown: 40, ArrowUp: -40, PageDown: page, PageUp: -page, " ": m.Shift ? -page : page, Home: -1e7, End: 1e7 }[k];
  if (!by) return;
  (scroller(el) || w).scrollBy(0, by);
}
function eraseKey(fwd) {
  return function (el, m, mod) { if (writable(el)) erase(el, fwd, mod); };
}
var DEFAULTS = {
  Enter: function (el, m, mod) {
    var tag = el.tagName;
    if (el.editContext) { if (!mod) el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: m.Shift ? "insertLineBreak" : "insertParagraph" })); }
    else if (tag === "TEXTAREA") { if (!mod) insert(el, "\n"); }
    else if (el.isContentEditable) { if (!mod) exec(m.Shift ? "insertLineBreak" : "insertParagraph"); }
    else if (/^(BUTTON|A|SUMMARY)$/.test(tag)) el.click();
    else if (tag === "INPUT") { if (/^(button|submit|reset)$/.test(el.type)) el.click(); else return submit(el); }
  },
  Tab: function (el, m, mod) {
    if (mod) return;
    var all = Array.prototype.slice.call(d.querySelectorAll("a[href],button,input,select,textarea,summary,[tabindex],[contenteditable]")).filter(function (e) { return e.tabIndex >= 0 && !e.disabled && shown(e); }), n = all.indexOf(el);
    if (all.length) all[(n + (m.Shift ? (n < 0 ? 0 : -1) : 1) + all.length) % all.length].focus();
  },
  Escape: function () { var g = d.querySelectorAll("dialog[open]"); g = g[g.length - 1]; if (g && g.matches(":modal") && g.dispatchEvent(new Event("cancel", { cancelable: true }))) g.close(); },
  Backspace: eraseKey(false),
  Delete: eraseKey(true),
  " ": function (el, m, mod) {
    if (mod) return;
    if (text(el) || el.isContentEditable || el.editContext) insert(el, " ");
    else if (/^(BUTTON|SUMMARY|INPUT)$/.test(el.tagName)) el.click();
    else scrollKey(el, " ", m);
  }
};
function write(c) {
  var el = active();
  if (!writable(el)) throw new Error("nothing to write in has the caret: click a field first, or say which (ref or text)");
  if (c === "\n") { key("Enter"); return; }
  // A letter past the keyboard's (an accent, an emoji) comes in as text, as from an input method.
  if (c.length === 1 && c.charCodeAt(0) < 127) key(/[A-Z]/.test(c) ? "Shift+" + c : c);
  else insert(el, c);
}

// For ROUTE_JS. The point in the frame's own pixels (a frame drawn smaller has more of them than it takes up here).
function frames() { return { frames: Array.prototype.slice.call(d.querySelectorAll("iframe")).filter(function (f) { var r = f.getBoundingClientRect(); return shown(f) && r.width >= 8 && r.height >= 8 && (!st.app || onTop(f, r)) && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; }).slice(0, 12).map(function (f) { return { ref: ref(f), title: sq(f.title, 80) }; }) }; }
function frameAt(o) {
  var f = o.ref ? find(o) : null, r;
  if (f && f.tagName !== "IFRAME") return {};
  if (f) { r = f.getBoundingClientRect(); if (r.top < 0 || r.bottom > innerHeight) f.scrollIntoView({ block: "center", behavior: "instant" }); r = f.getBoundingClientRect(); o = { x: (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2, y: (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2 }; }
  else { f = topAt(o.x, o.y); if (!f || f.tagName !== "IFRAME") return {}; r = f.getBoundingClientRect(); }
  if (f.parentElement) may(f.parentElement);
  return { frame: ref(f), x: (o.x - r.left) * (f.offsetWidth / r.width) - f.clientLeft, y: (o.y - r.top) * (f.offsetHeight / r.height) - f.clientTop };
}
// With no ref: the frame the page's keys go to now. (A page that does not have the focus says only what had it last: that
// counts until the agent has clicked in the page itself.)
function frameBox(o) {
  var f = o.ref ? st.byRef.get(String(o.ref)) : virtual() ? st.vf || (st.app || st.clicked ? null : d.activeElement) : active();
  if (!f || !f.isConnected || f.tagName !== "IFRAME") { if (o.ref) throw new Error("no frame " + o.ref + " on the page now (read it again)"); return { page: st.page }; }
  var r = f.getBoundingClientRect();
  return { page: st.page, frame: ref(f), title: sq(f.title, 80), shown: shown(f), box: { left: r.left, top: r.top, kx: f.offsetWidth / r.width || 1, ky: f.offsetHeight / r.height || 1, cl: f.clientLeft, ct: f.clientTop, w: f.clientWidth, h: f.clientHeight } };
}
function selected(o) {
  var el = find(o), a = active(), s;
  if (a !== el) return { selected: false };
  if (text(el)) return { selected: el.selectionStart !== el.selectionEnd };
  s = getSelection();
  return { selected: el.isContentEditable && !s.isCollapsed && el.contains(s.anchorNode) && el.contains(s.focusNode) };
}

// The agent's cursor, so Carl watches it act: a purple arrow that glides to where it acts, with a small
// ripple at each click (Carl 12-24: no dot, no label, no outline), then fades when idle. Outside <body> (not in the page's text), pointer-events none (never in the way of his mouse).
function cursor() {
  var c = st.cursor;
  if (c && c.dot.isConnected) return c;
  var dot = d.createElement("div");
  dot.setAttribute("aria-hidden", "true");
  dot.setAttribute("data-vc-cursor", "");
  // (Its tip is the point. Built by hand: a page may refuse innerHTML.)
  var S = "http://www.w3.org/2000/svg", svg = d.createElementNS(S, "svg"), arrow = svg.appendChild(d.createElementNS(S, "path"));
  svg.setAttribute("width", "24"); svg.setAttribute("height", "28"); svg.setAttribute("viewBox", "-2 -2 24 28");
  svg.style.cssText = "display:block;overflow:visible;transform-origin:2px 2px;filter:drop-shadow(0 0 5px rgba(124,77,255,.6))";
  arrow.setAttribute("d", "M0 0V19.5L4.9 15L8.1 22.4L11.6 20.9L8.4 13.6H15Z");
  arrow.style.cssText = "fill:#8f63ff;stroke:#fff;stroke-width:1.5;stroke-linejoin:round";
  dot.appendChild(svg);
  dot.style.cssText = "position:fixed;left:0;top:0;margin:-2px 0 0 -2px;pointer-events:none;z-index:2147483647;opacity:0;transform:translate(" + Math.round(innerWidth / 2) + "px," + Math.round(innerHeight / 2) + "px)";
  d.documentElement.appendChild(dot);
  void dot.offsetWidth;
  return st.cursor = { dot: dot, t: 0, x: innerWidth / 2, y: innerHeight / 2 };
}
function cursorTo(at, ms) {
  var c = cursor();
  c.dot.style.transition = "transform " + (ms || 0) + "ms ease-out,opacity .3s";
  c.dot.style.opacity = "1";
  c.dot.style.transform = "translate(" + Math.round(at.x) + "px," + Math.round(at.y) + "px)";
  c.x = at.x; c.y = at.y;
  clearTimeout(c.t);
  c.t = setTimeout(function fade() { if (st.hold) { c.t = setTimeout(fade, 1500); return; } c.dot.style.opacity = "0"; }, 1500);
  return c;
}
function pulse() {
  var c = st.cursor;
  if (!c || !c.dot.animate) return;
  c.dot.firstChild.animate([{ transform: "scale(1)" }, { transform: "scale(.8)" }, { transform: "scale(1)" }], 220);
  var e = d.createElement("div");
  e.setAttribute("aria-hidden", "true"); e.setAttribute("data-vc-ripple", "");
  e.style.cssText = "position:fixed;left:" + (c.x - 20) + "px;top:" + (c.y - 20) + "px;box-sizing:border-box;width:40px;height:40px;border-radius:50%;border:2px solid #8f63ff;background:rgba(143,99,255,.22);pointer-events:none;z-index:2147483646";
  d.documentElement.appendChild(e);
  e.animate([{ transform: "scale(.15)", opacity: 1 }, { transform: "scale(1)", opacity: 0 }], { duration: 480, easing: "ease-out", fill: "forwards" }).onfinish = function () { e.remove(); };
}
function point(o) {
  var at = spot(o), c = cursor(), far = Math.sqrt(Math.pow(at.x - c.x, 2) + Math.pow(at.y - c.y, 2));
  var ms = Math.round(Math.max(150, Math.min(450, far * 0.6)));
  cursorTo(at, ms);
  return { pointed: at.el ? (o.pre || "") + ref(at.el) : "", ms: ms, x: at.x, y: at.y };
}
function pickStop() { if (st.stop) st.stop(); st.stop = null; }
function pickStart() {
  pickStop(); st.pick = null;
  var box = d.createElement("div");
  box.setAttribute("data-vc-pick", "");
  box.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #d97757;background:rgba(217,119,87,.12);border-radius:3px;display:none";
  var tip = d.createElement("div");
  tip.style.cssText = "position:fixed;left:50%;top:8px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;font:12px system-ui,sans-serif;background:#d97757;color:#fff;padding:2px 8px;border-radius:4px";
  tip.textContent = "Click an element to select it · Esc to stop";
  d.documentElement.appendChild(box); d.documentElement.appendChild(tip);
  var at = null;
  function move(ev) {
    var e = ev.target; if (!e || !e.tagName || e === box || e.tagName === "HTML" || e.tagName === "BODY") return;
    at = e; var r = e.getBoundingClientRect();
    box.style.display = "block"; box.style.left = (r.left - 2) + "px"; box.style.top = (r.top - 2) + "px"; box.style.width = (r.width + 4) + "px"; box.style.height = (r.height + 4) + "px";
  }
  function block(ev) { ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation(); }
  function clk(ev) { block(ev); if (at) st.pick = describe(at); pickStop(); }
  function key(ev) { if (ev.key === "Escape") { block(ev); st.pick = { cancelled: true }; pickStop(); } }
  var evs = [["mousemove", move], ["click", clk], ["mousedown", block], ["mouseup", block], ["pointerdown", block], ["pointerup", block], ["keydown", key]];
  evs.forEach(function (x) { w.addEventListener(x[0], x[1], true); });
  st.stop = function () { evs.forEach(function (x) { w.removeEventListener(x[0], x[1], true); }); box.remove(); tip.remove(); };
  return { picking: true };
}
function pickPoll() { var p = st.pick; if (!p) return st.stop ? { picking: true } : { picking: false }; st.pick = null; return p.cancelled ? { cancelled: true } : { picked: p }; }
// Its article: the part with the most text, or the article in it with the page's title or most of that text; menus, asides, comments and forms
// left out, a table, code and a figure named.
var ASIDE = "nav,aside,footer,form,dialog,button,select,textarea,script,style,noscript,[role=navigation],[role=complementary],[role=dialog],[aria-hidden=true],[class*=comment i],[id*=comment i],[class*=cookie i],[class*=related i],[class*=share i],[class*=advert i]";
function plain(t) { return t.replace(/\u0004[^\u0006]*\u0006([^\u0005]*)\u0005/g, "$1"); }
function here(a) { return String(a.href).indexOf("#") >= 0 && [location.href, d.baseURI].some(function (u) { return String(a.href).split("#")[0] === u.split("#")[0]; }); }
function source() {
  function most(all) { return all.filter(shown).sort(function (a, b) { return b.innerText.length - a.innerText.length; })[0]; }
  var root = most([].slice.call(d.querySelectorAll("main,[role=main],article"))) || d.body, art = most([].slice.call(root.querySelectorAll("article")));
  var h1 = d.querySelector("h1"), own = h1 && h1.closest("article");
  if (own && root.contains(own) && own.innerText.length > 1000) root = own;
  else if (art && art.innerText.length > root.innerText.length * 0.6) root = art;
  var parts = [], run = "", size = 0, away = 0, link = false, head = false, seen = [];
  // seen: of each, whether it is a link to elsewhere (most of it), and a heading.
  function flush() { var t = run.replace(/\s+/g, " ").trim(), a = away, n = plain(t).length; run = ""; away = 0; if (n && size < 100000) { parts.push(t); seen.push({ link: a > n * 0.6, head: head }); size += n; } }
  function named(what, n) {
    flush();
    var t = what === "a table" ? [].map.call(n.querySelectorAll("tr"), function (r) { return [].map.call(r.children, function (c) { return sq(c.innerText, 400); }).join(" | "); }).join("\n") : what === "a figure" ? n.getAttribute("alt") || n.getAttribute("aria-label") || "" : n.innerText;
    parts.push({ what: what, text: t.slice(0, 6000) }); seen.push({ link: link }); size += t.length;
  }
  function visit(n) {
    // A link's words, with where it leads (server/sourceText.ts LINK): what only points is not read aloud.
    if (n.nodeType === 3) { var a0 = n.data.trim() && n.parentElement.closest("a[href]"); run += a0 ? "\u0004" + (a0.closest("sup") || n.parentElement.closest("sup") ? "^" : "") + (here(a0) ? "#" + a0.href.split("#")[1] : a0.href) + "\u0006" + n.data + "\u0005" : n.data; if (link) away += n.data.trim().length; return; }
    if (n.nodeType !== 1 || (n !== root && n.matches(ASIDE))) return;
    var tag = n.tagName.toLowerCase(), cs = getComputedStyle(n);
    if (cs.display === "none" || cs.visibility === "hidden") return;
    if (tag === "table") return named("a table", n);
    if (tag === "pre") return named("a piece of code", n);
    if (/^(img|svg|canvas|video|iframe)$/.test(tag)) { if (n.getBoundingClientRect().width > 120) named("a figure", n); return; }
    if (n.classList.contains("katex")) { var a = n.querySelector("annotation"); if (a) run += "$" + a.textContent + "$"; return; }
    var block = !/^(inline|contents)/.test(cs.display);
    if (block) flush();
    var was = link, h = head;
    link = link || (tag === "a" && !!n.href && [location.href, d.baseURI].every(function (u) { return n.href.split("#")[0] !== u.split("#")[0]; }));
    head = head || /^h[1-6]$/.test(tag);
    [].forEach.call(n.childNodes, visit);
    if (block) flush();
    link = was; head = h;
  }
  visit(root); flush();
  // What comes after it: links to other pages, and other articles (each under a heading that is a link).
  var end = 0, other = false;
  seen.forEach(function (x, i) { if (x.head) other = x.link; if (!x.link && !other && !x.head && (parts[i].what || /[.!?:]["'\u2019\u201d)\]]*$/.test(plain(parts[i])) || plain(parts[i]).length > 80)) end = i + 1; });
  if (end) parts.length = end;
  return { url: location.href, title: d.title, parts: parts };
}
var out;
try {
  var acts = /^(click|type|scroll|over|down|up|drag|key|keys|routine|tell|write|caretEnd|keep|has|point|where)$/.test(o.op);
  if (acts && o.hold) held(o.hold);
  if (acts && o.hold && st.took === o.hold) out = { took: true, error: "Carl took over (his own click or key in the page)" };
  else if (o.op === "read") { out = read(); if (o.shallow) try { out.main = source().parts.map(function (p) { return p.what ? "[" + p.what + "]\n" + p.text : plain(p); }).join("\n").slice(0, 4000); } catch (e) {} }
  // The agent's own step: the input recorder (src/pageInput.ts) marks what it does by: "agent", not Carl's.
  else if (/^(click|type|down|up|key|write)$/.test(o.op)) {
    var step = w.__vcAgentStep;
    w.__vcAgentStep = 1;
    try {
      if (o.op === "click") out = click(o);
      else if (o.op === "type") out = type(o);
      else if (o.op === "down") { down(spot(o), 1); out = { did: "pressed" }; }
      else if (o.op === "up") { var u = spot(o); if (o.count && st.pin && st.pin.isConnected) u.hit = st.pin; up(u, o.count || 1); out = { did: said(u.hit) }; }
      else if (o.op === "key") out = { did: key(o.key) || "pressed " + o.key };
      else { write(o.char); out = { did: "wrote" }; }
    } finally { w.__vcAgentStep = step || 0; }
  }
  else if (o.op === "keys") { o.keys.forEach(function (k) { keyDown(k, o.ms); }); out = { did: "held" }; }
  else if (o.op === "routine") out = routine(o);
  else if (o.op === "tell") out = told(o);
  else if (o.op === "stop") { if (!st.run) throw new Error("no routine runs here"); endRoutine("the agent stopped it"); out = { did: "stopped the routine" }; }
  else if (o.op === "frames") out = frames();
  else if (o.op === "frame") out = frameAt(o);
  else if (o.op === "frameBox") out = frameBox(o);
  else if (o.op === "selected") out = selected(o);
  else if (o.op === "over" || o.op === "drag") { var m = spot(o); over(m, o.op === "drag"); out = { did: said(m.el || m.hit) }; }
  else if (o.op === "caretEnd") { caretEnd(); out = { did: "caret at the end" }; }
  else if (o.op === "has") out = { has: sq(d.body ? d.body.innerText : "", 1e6).toLowerCase().indexOf(sq(o.text, 500).toLowerCase()) >= 0 };
  else if (o.op === "source") out = source();
  else if (o.op === "voice") {
    if (!o.asked) { var mine = st.voice = { done: false }; __VOICE__(o.t || null).then(function (why) { mine.done = true; mine.why = why; }, function (e) { mine.done = true; mine.why = String(e && e.message || e); }); }
    out = { done: st.voice && st.voice.done, why: st.voice && st.voice.why };
  }
  else if (o.op === "keep") out = { ok: true };
  else if (o.op === "release") { if (!st.run) release(); out = { ok: true, still: !!st.run }; }
  else if (o.op === "scroll") out = scroll(o);
  else if (o.op === "secrets") out = secrets();
  else if (o.op === "describe") out = { picked: describe(find(o)) };
  else if (o.op === "point") out = point(o);
  else if (o.op === "where") { var q = spot(o); out = { x: q.x, y: q.y, on: said(q.el || q.hit) }; }
  else if (o.op === "pickStart") out = pickStart();
  else if (o.op === "pickPoll") out = pickPoll();
  else if (o.op === "pickStop") { pickStop(); out = { picking: false }; }
  else out = { error: "unknown op " + o.op };
} catch (e) { out = { error: String(e && e.message || e) }; }
return JSON.stringify(out);
`;

/** The page script as a function expression: a step in, its answer as JSON text out. No "</script" in it: the box puts
 *  it in a dev server's page as inline script (server/devProxy.ts frameScript). */
export function driverJs(): string {
  return `function(o){${PAGE_JS.replace("__TEXT_MAX__", () => String(TEXT_MAX)).replace("__ELEMENTS_MAX__", () => String(ELEMENTS_MAX)).replace("__SECRET__", () => SECRET_FIELD_JS).replace("__VOICE__", () => voiceMarkJs())}}`;
}

// The steps of a page with frames in it: the page's own go to D (the script above), one that lands in a frame goes to that
// frame, which does the same for its own. up: how the page tells the window above it that Carl's hand was in a frame.
const ROUTE_JS = String.raw`function R(D, up) {
  var w = window, SRC = "(" + R.toString() + ")(" + (D.src || D.toString()) + ",up)", n = 0, kid = null, grip = null, used = [], reached = new WeakSet(), missed = new WeakMap();
  async function own(o) { var a = await D(o); return typeof a === "string" ? JSON.parse(a) : a || {}; }
  function st() { return w.__vcDrive || {}; }
  function ask(f, op, js, ms) {
    return new Promise(function (ok) {
      var to = f && f.contentWindow, id = "f" + Math.random().toString(36).slice(2) + (++n);
      if (!to) return ok(null);
      function on(e) { var m = e.data; if (e.source !== to || !m || !(m.vcDriven === id || (m.vcFrame === "drive" && m.id === id))) return; e.stopImmediatePropagation(); end(m); }
      function end(m) { clearTimeout(t); w.removeEventListener("message", on, true); ok(m); }
      var t = setTimeout(function () { end(null); }, ms);
      w.addEventListener("message", on, true);
      to.postMessage({ vcDrive: js ? { id: id, op: op, js: js } : { id: id, op: op } }, "*");
    });
  }
  // Null: nothing in the frame answers (another site's page, or one still loading).
  async function send(f, op) {
    var m;
    if (!reached.has(f)) {
      // (One that did not answer is not waited for again at every read.)
      if (/^(read|has)$/.test(op.op) && performance.now() - (missed.get(f) || -1e9) < 10000) return null;
      m = await ask(f, { op: "keep" }, null, 500);
      if (!m) { missed.set(f, performance.now()); return null; }
      reached.add(f);
    }
    m = await ask(f, op, null, 4000);
    if (m && m.need) m = await ask(f, op, SRC, 4000);
    if (!m) { reached.delete(f); return null; }
    var a = m.answer; try { if (typeof a === "string") a = JSON.parse(a); } catch (e) { a = null; }
    return a && typeof a === "object" ? a : null;
  }
  function box(f) { var r = f.getBoundingClientRect(); return { r: r, kx: f.offsetWidth / r.width, ky: f.offsetHeight / r.height }; }
  function mark(f, on) { clearTimeout(f.__vcT); if (on) f.setAttribute("data-vc-driven", ""); else f.removeAttribute("data-vc-driven"); }
  function refOf(f) { var s = st(); return s.refOf ? s.refOf.get(f) || "" : ""; }
  function at(r) { var s = st(), f = s.byRef && s.byRef.get(r); if (!f || !f.isConnected || f.tagName !== "IFRAME") throw new Error("no frame " + r + " on the page now (read it again)"); return f; }
  async function go(f, o, op) {
    // The page above hears Carl too, and shows the sign's end.
    if (o.hold) { var k = await own({ op: "keep", hold: o.hold }); if (k.took) return k; mark(f, true); if (used.indexOf(f) < 0) used.push(f); }
    // (Before its code is in the page: src/liveBridge.ts agentIn.)
    if (o.op === "routine") f.setAttribute("data-vc-ran", "");
    var a = await send(f, Object.assign({}, o, op, { pre: (o.pre || "") + refOf(f) + "." }));
    if (!a) return { error: "the page in that frame does not answer (it is not one of vault-chat's, or it is still loading)" };
    if (a.took) { if (st().take) st().take(); mark(f, false); }
    if (!a.error && (a.pressed || o.op === "point" || o.op === "where") && typeof a.x === "number") { var b = box(f); a.x = (a.x + f.clientLeft) / b.kx + b.r.left; a.y = (a.y + f.clientTop) / b.ky + b.r.top; }
    if (!a.error) {
      if (/^(click|down|type|routine)$/.test(o.op)) kid = f;
      if (o.op === "down" || a.pressed) grip = f;
    }
    return a;
  }
  async function shownFrames() { var a = await own({ op: "frames" }); return (a.frames || []).map(function (x) { return { ref: x.ref, title: x.title, f: at(x.ref) }; }); }
  // Carl's hand in a frame, and a routine that ended there: heard from that frame itself.
  w.addEventListener("message", function (e) {
    var m = e.data; if (!m || (m.vcHand !== 1 && m.vcOver !== 1)) return;
    var f = used.find(function (x) { return x.contentWindow === e.source; });
    if (!f && !Array.prototype.some.call(document.querySelectorAll("iframe"), function (x) { return x.contentWindow === e.source; })) return;
    if (f) mark(f, false);
    if (m.vcHand === 1) { if (st().take) st().take(); kid = grip = null; }
    if (up) up(m.vcHand === 1 ? { vcHand: 1 } : { vcOver: 1 });
  });
  async function run(o) {
    var dot = typeof o.ref === "string" ? o.ref.indexOf(".") : -1, a, b, i, fs;
    if (kid && !kid.isConnected) kid = null;
    if (grip && !grip.isConnected) grip = null;
    if (dot > 0) return go(at(o.ref.slice(0, dot)), o, { ref: o.ref.slice(dot + 1) });
    if (o.ref && /^(routine|scroll|keys|key)$/.test(o.op)) { var s = st(), fe = s.byRef && s.byRef.get(o.ref); if (fe && fe.tagName === "IFRAME") return go(fe, o, { ref: undefined, self: o.op === "scroll" }); }
    // A press that began on this page (st.btn) stays its own until the button is up, over a frame too, as a real mouse's.
    if (st().btn && /^(over|drag|up|where)$/.test(o.op) && typeof o.x === "number") return own(o);
    // One that began in a frame stays that frame's, wherever the pointer goes.
    if (grip && /^(over|drag|up)$/.test(o.op) && typeof o.x === "number") {
      var g = grip; b = box(g);
      if (o.op === "up") grip = null;
      return go(g, o, { x: Math.max(0, Math.min(g.clientWidth - 1, (o.x - b.r.left) * b.kx - g.clientLeft)), y: Math.max(0, Math.min(g.clientHeight - 1, (o.y - b.r.top) * b.ky - g.clientTop)) });
    }
    if (/^(click|over|down|up|drag|point|where)$/.test(o.op) && (typeof o.x === "number" || o.ref)) {
      a = await own({ op: "frame", ref: o.ref, x: o.x, y: o.y });
      if (a.error) return a;
      if (a.frame) return go(at(a.frame), o, { ref: undefined, x: a.x, y: a.y });
    }
    if (kid && /^(key|keys|write|caretEnd|routine|tell|stop)$/.test(o.op)) return go(kid, o, {});
    if (kid && o.op === "scroll" && !o.ref && !o.self) return go(kid, o, {});
    // No click of the agent's says where the keys go: where the page's focus is, a frame too, or they are lost there.
    if (/^(key|keys|write|caretEnd)$/.test(o.op)) { a = await own({ op: "frameBox" }); if (a.frame) return go(at(a.frame), o, {}); }
    if (o.op === "release") {
      a = await own(o);
      for (i = 0; i < used.length; i++) { b = used[i].isConnected ? await send(used[i], o) : null; if (b && b.still) a.still = true; else (function (f) { clearTimeout(f.__vcT); f.__vcT = setTimeout(function () { mark(f, false); }, 1000); })(used[i]); }
      if (!a.still) used = [];
      return a;
    }
    a = await own(o);
    if (o.op === "keep" && kid && !a.took && o.hold) { b = await go(kid, o, {}); return b.took ? b : a; }
    if (o.op === "read" && !a.error) {
      fs = await shownFrames();
      var got = await Promise.all(fs.map(function (x) { return send(x.f, { op: "read", pre: (o.pre || "") + x.ref + "." }); }));
      fs.forEach(function (x, i) {
        var r = got[i], name = (o.pre || "") + x.ref + " frame" + (x.title ? ' "' + x.title.replace(/"/g, "'") + '"' : "");
        a.elements = a.elements || [];
        if (!r || r.error) { a.elements.push(name + " (its page is not reached)"); return; }
        a.elements.push(name + (r.view ? " (view " + r.view.width + " x " + r.view.height + ")" : ""));
        a.elements = a.elements.concat(r.elements || []); a.elementCount = (a.elementCount || 0) + (r.elementCount || 0) + 1;
        if (r.text) { a.text = (a.text || "") + "\n[in " + name + "]\n" + r.text; a.textLength = (a.textLength || 0) + (r.textLength || r.text.length); }
        if (r.routine && (!a.routine || r.routine.on)) a.routine = Object.assign({ in: x.ref }, r.routine);
      });
      return a;
    }
    if (o.op === "has" && !a.has) { fs = await shownFrames(); for (i = 0; i < fs.length; i++) { b = await send(fs[i].f, o); if (b && b.has) return b; } return a; }
    if (o.text !== undefined && a.error && /^nothing on the page reads/.test(a.error) && /^(click|type|over|down|up|point|where|describe|selected)$/.test(o.op)) {
      fs = await shownFrames();
      for (i = 0; i < fs.length; i++) { b = await go(fs[i].f, Object.assign({}, o, { op: o.op }), {}); if (!b.error || !/^(nothing on the page reads|the page in that frame does not answer)/.test(b.error)) return b; }
      return a;
    }
    if (!a.error && /^(click|down|type)$/.test(o.op)) kid = null;
    return a;
  }
  return async function (o) { try { return await run(o); } catch (e) { return { error: String(e && e.message || e) }; } };
}`;

/** The steps of a page and of the frames in it, as an expression: (own, up) => (step) => a promise of its answer. Where
 *  D is the page's own script or, in the app's window, what runs that (src/appDrive.ts). */
export const routeJs = (): string => ROUTE_JS;
/** What a frame is sent with its first step: the page's script and the way on into its own frames. "up" is the bridge's. */
export const framedJs = (): string => `(${ROUTE_JS})(${driverJs()},up)`;

/** Carl's own click or key in a frame of the app, told to the app (at most every 300 ms, nothing of what it was): it ends
 *  a run in the app's own window (src/appDrive.ts), which can't see into the frame. `post` sends the message up. */
export const HAND_JS = (post: string) => `(function(){var n=0;["pointerdown","keydown"].forEach(function(t){addEventListener(t,function(e){var a=Date.now();if(e.isTrusted&&a-n>300){n=a;${post}({vcHand:1})}},true)})})();`;

/** In the head of every page of ours that a window shows in a frame (src/pageHead.ts, src/inlineHtml.ts, src/apps): the
 *  steps, run only for the window it is in. The script comes with the first step the page has none for (need), so a page
 *  nobody drives carries only this. A frame the page writes itself (srcdoc) gets the bridges too, this and the one before
 *  it (PAGE_SNAP_BRIDGE), as it is added. The script is put in as a script element: these pages' policy has no eval. */
export const PAGE_DRIVE_BRIDGE = `<script>(function(){var P=window.parent,D=null,me=document.currentScript,pre=me.previousElementSibling,X="</"+"script>",ME="<script data-vc-bridge>"+(pre&&pre.tagName==="SCRIPT"&&pre.textContent.indexOf("__vc_snap_result")>0?pre.textContent+X+"<script>":"")+me.textContent+X;function up(m){P.postMessage(m,"*")}function load(js){var s=document.createElement("script");window.__vcLoad=function(f){D=f(up)};s.textContent="__vcLoad(function(up){return "+js+"})";document.documentElement.appendChild(s);s.remove();delete window.__vcLoad;if(!D)try{D=(0,eval)("(function(up){return "+js+"})")(up)}catch(e){}}if(P!==window&&!window.__vcPane){addEventListener("message",function(e){var q=e.data&&e.data.vcDrive;if(!q||e.source!==P||!q.op||typeof q.op!=="object")return;e.stopImmediatePropagation();if(q.js){load(q.js)}var id=String(q.id);if(!D)return up({vcDriven:id,answer:null,need:true});Promise.resolve(D(q.op)).then(function(a){if(window.__vcDrive)window.__vcDrive.over=function(){up({vcOver:1})};up({vcDriven:id,answer:typeof a==="string"?a:JSON.stringify(a)})})},true);${HAND_JS("up")}}function give(f){var h=f.getAttribute&&f.getAttribute("srcdoc");if(h===null||h===undefined||h.indexOf("data-vc-bridge")>=0)return;var m=/^\\s*<!doctype[^>]*>/i.exec(h),i=m?m[0].length:0;f.setAttribute("srcdoc",h.slice(0,i)+ME+h.slice(i))}new MutationObserver(function(l){l.forEach(function(r){if(r.type==="attributes")return r.target.tagName==="IFRAME"&&give(r.target);r.addedNodes.forEach(function(x){if(x.nodeType!==1)return;if(x.tagName==="IFRAME")give(x);else if(x.firstElementChild)x.querySelectorAll("iframe[srcdoc]").forEach(give)})})}).observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:["srcdoc"]})})();</script>`;

/** The script for one step, ready for web_embed_eval: an expression whose value is the step's answer as JSON text. */
export function driveScript(op: DriveOp & { hold?: string }): string {
  return `(${driverJs()})(${JSON.stringify(op)})`;
}

/** The browser's answer as a value: WebView2 hands back the JSON of the script's value (a JSON string here, so JSON
 *  twice), WKWebView the string itself. null: no answer (the page was between documents, or threw outside the try). */
export function answerOf(raw: unknown): Record<string, unknown> | null {
  let v: unknown = raw;
  for (let i = 0; i < 3 && typeof v === "string"; i++) {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** A script's text answer (inputPollScript's): WebView2 hands back its JSON, WKWebView the text itself. */
export function answerText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (!raw.startsWith('"')) return raw === "null" ? null : raw;
  try {
    const v = JSON.parse(raw);
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

const str = (x: unknown, n: number) => String(x ?? "").slice(0, n);

/** At most `max` lines: a long page leaves its frames up to half of them (a dialog in a frame comes after all the rest). */
function kept(lines: string[], max: number): string[] {
  if (lines.length <= max) return lines;
  const inFrame = (l: string) => /^e\d+(\.e\d+)+ |^e\d+ frame\b/.test(l);
  const framed = lines.filter(inFrame);
  const own = lines.filter((l) => !inFrame(l)).slice(0, max - Math.min(framed.length, Math.floor(max / 2)));
  return [...own, ...framed.slice(0, max - own.length)];
}
/** The text at most TEXT_MAX long, its frames' part ("[in e5 frame ...]") up to half of it. */
function textOf(t: string): string {
  if (t.length <= TEXT_MAX) return t;
  const i = t.search(/\n\[in e\d+ frame/);
  if (i < 0) return t.slice(0, TEXT_MAX);
  const own = t.slice(0, Math.min(i, TEXT_MAX - Math.min(t.length - i, TEXT_MAX / 2)));
  return own + t.slice(i, i + TEXT_MAX - own.length);
}

/** A read as the workspace noun shows it (panes[].page), bounded again: the page is not trusted to keep the caps. */
export function seenOf(a: Record<string, unknown>, max = ELEMENTS_MAX): WebPageSeen {
  const text = textOf(String(a.text ?? ""));
  const elements = Array.isArray(a.elements) ? kept(a.elements.map((e) => str(e, 240)), max) : [];
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? Math.max(0, Math.round(x)) : 0);
  const sc = (a.scroll ?? {}) as { y?: unknown; max?: unknown };
  const vw = (a.view ?? {}) as { width?: unknown; height?: unknown };
  return {
    text,
    textLength: Math.max(n(a.textLength), text.length),
    ...(typeof a.main === "string" && a.main ? { main: a.main.slice(0, 4000) } : {}),
    elements,
    ...(n(a.elementCount) > elements.length ? { elementCount: n(a.elementCount) } : {}),
    ...(n(vw.width) ? { view: { width: n(vw.width), height: n(vw.height) } } : {}),
    scroll: { y: n(sc.y), max: n(sc.max) },
    ...(a.routine && typeof a.routine === "object" ? { routine: routineOf(a.routine as Record<string, unknown>) } : {}),
    at: new Date().toISOString(),
  };
}

/** A routine as the page says it is, bounded: what it said stays the program's own words (JSON). */
function routineOf(r: Record<string, unknown>): NonNullable<WebPageSeen["routine"]> {
  const said = r.said === undefined ? undefined : (JSON.stringify(r.said) ?? "");
  return { on: r.on === true, ms: Math.max(0, Math.round(Number(r.ms) || 0)), frames: Math.max(0, Math.round(Number(r.frames) || 0)), ...(said !== undefined ? { said: said.length > 6000 ? str(said, 6000) : r.said } : {}), ...(r.ended ? { ended: str(r.ended, 300) } : {}), ...(typeof r.in === "string" ? { in: str(r.in, 40) } : {}) };
}

/** A picked element, bounded. `pane`: the pane's address, when the page's own is not an http(s) one. */
export function pickOf(p: unknown, pane: string): WebPick | null {
  if (!p || typeof p !== "object") return null;
  const o = p as Record<string, unknown>;
  const own = str(o.url, 2000);
  const url = /^https?:\/\//i.test(own) ? own : pane;
  return { url, ref: str(o.ref, 48), tag: str(o.tag, 32), label: str(o.label, 80), text: str(o.text, 300), html: str(o.html, 400) };
}

/** What the agent asks for, one step (box:workspace webPage: a do of its own, or one of `steps`). */
export type WebStep =
  | ({ do: "click" | "doubleClick" | "rightClick" | "hover" } & Spot)
  | ({ do: "drag"; to: Spot } & Spot)
  | ({ do: "type"; value: string; enter?: boolean } & Spot)
  /** Typed key by key at the caret, at a person's pace (speed: characters a second); a spot is clicked first. */
  | ({ do: "write"; value: string; speed: number } & Spot)
  | { do: "press"; key: string; times: number }
  /** Keys down together for ms; wait false: the next step runs meanwhile. */
  | { do: "hold"; keys: string[]; ms: number; wait: boolean }
  /** A program of the agent's in the page's frame (op routine); ref: the frame it runs in. */
  | { do: "routine"; code: string; ms: number; goal?: unknown; ref?: string }
  | { do: "tell"; goal: unknown }
  | { do: "stop" }
  | { do: "scroll"; ref?: string; by?: number | "top" | "bottom" }
  /** ms, or until the page shows text (ms: how long at most). */
  | { do: "wait"; ms: number; text?: string };
export type WebStepDo = WebStep["do"];
export const WEB_STEP_DO: readonly WebStepDo[] = ["click", "doubleClick", "rightClick", "hover", "drag", "type", "write", "press", "hold", "scroll", "wait", "routine", "tell", "stop"];
/** A run's bounds: how many steps, and how long it may take (the box waits this long for the answer). */
export const RUN_MAX = { steps: 60, ms: 90_000 } as const;
const WRITE_SPEED = 20;
/** A routine's code, and how long after the agent's last word it may go on. */
export const ROUTINE_MAX = { code: 40_000, goal: 20_000, ms: 180_000 } as const;
/** A ref, in a frame ("e5.e12") or not. */
export const REF = /^e\d{1,6}(\.e\d{1,6}){0,5}$/;

const KEY_NAMES: Record<string, string> = { ctrl: "Control", control: "Control", shift: "Shift", alt: "Alt", option: "Alt", cmd: "Meta", meta: "Meta", command: "Meta", esc: "Escape", escape: "Escape", enter: "Enter", return: "Enter", space: " ", tab: "Tab", backspace: "Backspace", delete: "Delete", del: "Delete", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft", arrowright: "ArrowRight", home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown", insert: "Insert" };
/** "ctrl+enter" as the page script reads it ("Control+Enter"), or null: not a key. */
export function keyName(raw: string): string | null {
  const parts = raw === "+" || raw === " " ? [raw] : raw.trim().split(/\+(?!$)/);
  const named = parts.map((p) => KEY_NAMES[p.trim().toLowerCase()] ?? (p === " " || p.trim().length === 1 ? p : /^f([1-9]|1[0-2])$/i.test(p.trim()) ? p.trim().toUpperCase() : null));
  const mods = named.slice(0, -1);
  const last = named[named.length - 1];
  if (!last || /^(Control|Shift|Alt|Meta)$/.test(last) || mods.some((m) => !m || !/^(Control|Shift|Alt|Meta)$/.test(m))) return null;
  return named.join("+");
}

/** One key alone, a modifier too, as the page names it. */
function oneKey(raw: string): string | null {
  const m = KEY_NAMES[raw.trim().toLowerCase()];
  return m ?? (raw.includes("+") && raw.length > 1 ? null : keyName(raw));
}

/** Where, from a step's arguments: undefined when none is given, a string when it is not one. */
function spotOf(a: Record<string, unknown>, what: string): Spot | undefined | string {
  if (a.ref !== undefined && !(typeof a.ref === "string" && REF.test(a.ref))) return 'ref is one the page read gave, like "e12"';
  if (a.ref !== undefined) return { ref: a.ref as string };
  if (typeof a.text === "string" && a.text.trim()) return { text: a.text.trim().slice(0, 200) };
  if (a.text !== undefined) return `${what}'s text is what the element reads`;
  if (a.x === undefined && a.y === undefined) return undefined;
  if (typeof a.x !== "number" || typeof a.y !== "number" || !Number.isFinite(a.x) || !Number.isFinite(a.y)) return `${what}'s x and y are CSS pixels in the page's view (page.view), both`;
  return { x: a.x, y: a.y };
}

/** A step's arguments checked before anything reaches the page (the box, the agent's and the UI's alike). */
export function webStepOf(raw: unknown): WebStep | string {
  const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const what = a.do as WebStepDo;
  if (!WEB_STEP_DO.includes(what)) return `a step's do is ${WEB_STEP_DO.join(", ")}, not "${String(a.do)}"`;
  if (what === "press") {
    const key = typeof a.key === "string" ? keyName(a.key) : null;
    if (!key) return 'press needs key: "Enter", "ArrowDown", "a", or a combination like "Control+Enter"';
    const times = a.times === undefined ? 1 : a.times;
    if (typeof times !== "number" || !Number.isInteger(times) || times < 1 || times > 50) return "press's times is 1 to 50";
    return { do: what, key, times };
  }
  if (what === "hold") {
    const keys = Array.isArray(a.keys) && a.keys.length && a.keys.length <= 6 ? a.keys.map((k) => (typeof k === "string" ? oneKey(k) : null)) : [];
    if (!keys.length || keys.some((k) => !k)) return 'hold needs keys: 1 to 6 of them, each alone: ["ArrowUp", "Shift"]';
    if (!(typeof a.ms === "number" && a.ms >= 10 && a.ms <= 20_000)) return "hold needs ms, 10 to 20000";
    return { do: what, keys: [...new Set(keys as string[])], ms: Math.round(a.ms), wait: a.wait !== false };
  }
  if (what === "routine") {
    const { code } = a;
    if (typeof code !== "string" || !code.trim() || code.length > ROUTINE_MAX.code) return `routine needs code: the body of a function of io that returns the function to call each frame (at most ${ROUTINE_MAX.code} characters)`;
    const ms = a.ms ?? 60_000;
    if (!(typeof ms === "number" && ms >= 1000 && ms <= ROUTINE_MAX.ms)) return `routine's ms (how long it goes on after your last word) is 1000 to ${ROUTINE_MAX.ms}`;
    if (a.ref !== undefined && !(typeof a.ref === "string" && REF.test(a.ref))) return "routine's ref is the frame it runs in, as the page read gave it";
    if (a.goal !== undefined && JSON.stringify(a.goal).length > ROUTINE_MAX.goal) return "routine's goal is too long";
    return { do: what, code, ms, ...(a.goal !== undefined ? { goal: a.goal } : {}), ...(a.ref ? { ref: a.ref as string } : {}) };
  }
  if (what === "tell") return a.goal === undefined || JSON.stringify(a.goal).length > ROUTINE_MAX.goal ? "tell needs goal: what the routine reads as io.goal" : { do: what, goal: a.goal };
  if (what === "stop") return { do: what };
  if (what === "wait") {
    if (a.text !== undefined && (typeof a.text !== "string" || !a.text.trim())) return "wait's text is what the page should show";
    if (a.ms !== undefined && !(typeof a.ms === "number" && a.ms >= 0 && a.ms <= 30_000)) return "wait's ms is 0 to 30000";
    if (a.ms === undefined && a.text === undefined) return "wait needs ms, or text the page should show";
    return { do: what, ms: (a.ms as number | undefined) ?? 5000, ...(a.text !== undefined ? { text: a.text as string } : {}) };
  }
  if (what === "scroll") {
    if (a.ref !== undefined && !(typeof a.ref === "string" && REF.test(a.ref))) return 'ref is one the page read gave, like "e12"';
    const by = a.by === "top" || a.by === "bottom" ? a.by : typeof a.by === "number" && Number.isFinite(a.by) ? Math.round(a.by) : undefined;
    if (a.by !== undefined && by === undefined) return 'scroll\'s by is pixels (down; negative: up), "top" or "bottom"';
    return { do: what, ...(a.ref ? { ref: a.ref as string } : {}), ...(by !== undefined ? { by } : {}) };
  }
  const at = spotOf(a, what);
  if (typeof at === "string") return at;
  if (what === "write" || what === "type") {
    if (typeof a.value !== "string") return `${what} needs value (the text to put in)`;
    if (what === "write") {
      if (a.speed !== undefined && !(typeof a.speed === "number" && a.speed >= 1 && a.speed <= 200)) return "write's speed is characters a second, 1 to 200";
      return { do: what, ...at, value: a.value.slice(0, 5000) + (a.enter === true ? "\n" : ""), speed: (a.speed as number | undefined) ?? WRITE_SPEED };
    }
    if (!at || at.x !== undefined) return "type needs ref (from the page's elements) or text (the field's label)";
    return { do: what, ...at, value: a.value.slice(0, 5000), ...(a.enter === true ? { enter: true } : {}) };
  }
  if (!at) return `${what} needs ref (from the page's elements), text (what it reads), or x and y`;
  if (what === "drag") {
    const to = a.to && typeof a.to === "object" ? spotOf(a.to as Record<string, unknown>, "drag's to") : undefined;
    if (typeof to === "string") return to;
    if (!to) return "drag needs to: {ref}, {text} or {x, y}";
    return { do: what, ...at, to };
  }
  return { do: what, ...at };
}

/** The steps of a run checked, all before the first one runs: a string says which is wrong. */
export function webStepsOf(raw: unknown): WebStep[] | string {
  if (!Array.isArray(raw) || !raw.length) return "steps is a list of {do, ...its args}";
  if (raw.length > RUN_MAX.steps) return `at most ${RUN_MAX.steps} steps in a run`;
  const out: WebStep[] = [];
  for (const [i, r] of raw.entries()) {
    const s = webStepOf(r);
    if (typeof s === "string") return `step ${i + 1}: ${s}`;
    out.push(s);
  }
  const ms = stepsMs(out);
  return ms > RUN_MAX.ms ? `this run would take about ${Math.round(ms / 1000)} s, over the ${RUN_MAX.ms / 1000} s one may take: split it, or write faster (speed)` : out;
}
/** About how long steps take. */
export function stepsMs(steps: WebStep[]): number {
  return steps.reduce((n, s) => n + (s.do === "wait" ? s.ms : s.do === "write" ? 700 + (s.value.length * 1150) / s.speed : s.do === "press" ? s.times * 80 : s.do === "hold" ? (s.wait ? s.ms : 0) : 900), 0);
}
/** A step in a few words, for the run's report. */
export function stepText(s: WebStep): string {
  const at = (x: Spot) => (x.ref ?? (x.text !== undefined ? `"${x.text}"` : x.x !== undefined ? `${Math.round(x.x)}, ${Math.round(x.y!)}` : ""));
  if (s.do === "press") return `press ${s.key.trim() || "Space"}${s.times > 1 ? ` x${s.times}` : ""}`;
  if (s.do === "hold") return `hold ${s.keys.map((k) => k.trim() || "Space").join(" + ")} ${s.ms} ms`;
  if (s.do === "routine" || s.do === "tell" || s.do === "stop") return s.do;
  if (s.do === "wait") return s.text !== undefined ? `wait for "${s.text}"` : `wait ${s.ms} ms`;
  if (s.do === "scroll") return `scroll ${s.ref ?? s.by ?? ""}`.trim();
  return `${s.do} ${at(s)}${s.do === "drag" ? ` to ${at(s.to)}` : ""}`.trim();
}

/** What a pick says to the agent when Carl sends the message (the chip's content). */
export function pickContext(picks: WebPick[]): string {
  if (!picks.length) return "";
  return [
    "Carl selected these elements on web pages in his viewer (Select). The ref works with box:workspace webPage {do: click | type | scroll | select, ref} on that page while it stays loaded:",
    ...picks.map((p) => `- ${p.url} ${p.ref} <${p.tag}> "${p.label}"${p.text && p.text !== p.label ? `\n  text: ${p.text}` : ""}\n  html: ${p.html}`),
  ].join("\n");
}

// Carl's input in a public page (src/pageInput.ts, the recorder every page gets): the pane puts the recorder in once a
// page has loaded, and collects its record about once a second (only when there is a new one): the native view gives
// the page no channel to the app, so the app asks.

/** Puts the recorder in the page (once per document): its records wait on window.__vcIn for inputPollScript. */
export function inputInstallScript(): string {
  return `(function(){if(window.__vcIn)return "ok";var s={seq:0,rec:null};window.__vcIn=s;s.r=${inputRecorderJs("function(rec){s.rec=rec;s.seq++;}")};return "ok"})()`;
}

/** The page's newest record when it is newer than `seq`: "same", "none" (no recorder: a new document), or its JSON. */
export function inputPollScript(seq: number): string {
  return `(function(){var s=window.__vcIn;if(!s)return "none";if(s.seq===${Math.trunc(seq) || 0})return "same";return JSON.stringify({seq:s.seq,rec:s.rec})})()`;
}
