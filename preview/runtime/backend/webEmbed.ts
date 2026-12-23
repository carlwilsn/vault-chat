// [mock] The desktop shell's native web views (src-tauri/src/web_embed.rs) in the preview: the real chat code
// (src/InlineWebPage.tsx) asks for a view and moves it as it scrolls; here the "native view" is a fixed box drawn
// over the page at exactly the bounds the chat sends (outlined, labelled), showing a local stand-in page (the
// preview's network wall loads no real site). It reports load/title events the way web_embed.rs does, so the title
// bar, Back/Forward/Reload, Full window, Close and the hide-when-covered rule run for real.
import { emitFromBackend } from "../ipc";
import { report } from "../overlay";

type View = { box: HTMLDivElement; frame: HTMLIFrameElement; history: string[]; at: number; /** Where its top is while the row is away. */ y?: number; /** A real site is in the frame: its words, as the box read them, for the page script. */ words?: HTMLIFrameElement };
// A mockup over the disk bridge with --web shows real sites: in the frame where the site allows that, else a page that says
// so with a button to open it in his own browser. Everywhere else: the stand-in below.
type Look = { url: string; frames: boolean; why?: string; title: string; text: string };
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
async function realPage(url: string): Promise<Look | null> {
  if (new URLSearchParams(location.search).get("scenario") !== "disk" || !/^https:/.test(url)) return null;
  try { const r = await fetch(`${import.meta.env.BASE_URL}__realbox/web?url=${encodeURIComponent(url)}`); return r.ok ? ((await r.json()) as Look) : r.status === 404 ? null : { url, frames: false, why: "it did not answer", title: "", text: "" }; } catch { return null; }
}
/** The paragraphs that read as sentences (a page of tiles and counters comes out as one run of joined words). */
const prose = (t: string) => t.split(/\n+/).map((p) => p.trim()).filter((p) => p.length > 40 && (p.match(/[a-z.\d][A-Z]/g) ?? []).length * 80 < p.length).slice(0, 60);
const refused = (l: Look) => { const h = new URL(l.url).host.replace(/^www\./, ""); return `<!doctype html><title>${esc(l.title || h)}</title><style>body{font:15px/1.55 system-ui,sans-serif;margin:0;color:#222;background:#fafafa}main{max-width:560px;margin:0 auto;padding:36px 24px}h1{font-size:19px;margin:0 0 6px}p{margin:0 0 14px;color:#555}h2{font-size:14px;margin:30px 0 8px}a{display:inline-block;border:1px solid #bbb;border-radius:6px;padding:6px 14px;color:#222;text-decoration:none}</style><main><h1>${esc(h)} cannot show here in the mockup</h1><p>${esc((l.why ?? "").replace(/^./, (c) => c.toUpperCase()))}. In the Windows app this tile is a real browser, where it opens like any other site.</p><a target="_blank" rel="noopener noreferrer" href="${esc(l.url)}">Open it in your browser</a>${prose(l.text).length ? `<h2>Its words, as the box read them</h2>${prose(l.text).map((p) => `<p>${esc(p.trim())}</p>`).join("")}` : ""}</main>`; };
const views = new Map<string, View>();
// A native view is not part of the page's DOM, so the chat's "is something lying over it" probe
// (document.elementFromPoint) sees through it to the placeholder; the stand-in box must be see-through to that probe too.
const nativeFromPoint = document.elementFromPoint.bind(document);
document.elementFromPoint = (x: number, y: number) => {
  const boxes = [...views.values()].map((v) => v.box);
  for (const b of boxes) b.style.pointerEvents = "none";
  try { return nativeFromPoint(x, y); } finally { for (const b of boxes) b.style.pointerEvents = ""; }
};
export const webEmbedCalls: { cmd: string; args: Record<string, unknown> }[] = [];
// The real shell answers on its main thread, and making a WebView2 takes a few hundred ms: the stand-in takes as long,
// so a pane that moves while its view is being made (a split settling) is seen here as on the laptop.
const OPEN_MS = 250, CLOSE_MS = 40;
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** ?form=1: a sign-in form, a checkbox and a button, for driving the page (src/webDrive.ts): what was typed and clicked
 *  shows on the page, a password never. */
const FORM = `<form id="f" onsubmit="event.preventDefault();document.getElementById('out').textContent='Signed in as '+this.user.value+(this.keep.checked?' (kept)':'')"><p><label for="u">Email</label> <input id="u" name="user" placeholder="you@example.com"></p><p><label for="pw">Password</label> <input id="pw" name="pw" type="password"></p><p><label><input type="checkbox" name="keep"> Keep me signed in</label></p><p><button type="submit">Sign in</button> <button type="button" onclick="document.getElementById('out').textContent='Counted '+(++window.n||(window.n=1))">Count</button></p></form><p id="out">Not signed in</p>`;

function pageFor(url: string): string {
  const u = new URL(url);
  // "Next video": the page changes its address without loading (as YouTube's pushState does): __vcPushState is the
  // stand-in's own history.pushState (the real view's Source follows; no load fires, only a title change).
  const next = `${u.origin}${u.pathname}?form=1&v=${Number(u.searchParams.get("v") ?? "1") + 1}`;
  if (u.searchParams.get("form")) return `<!doctype html><html><head><title>Sign in · ${u.host}</title><style>body{font:15px/1.6 system-ui,sans-serif;max-width:560px;margin:24px auto;padding:0 16px;color:#222;background:#fff}</style></head><body><h1>Sign in to ${u.host}</h1>${FORM}<p><button type="button" onclick="__vcPushState('${next}', 'Video ${Number(u.searchParams.get("v") ?? "1") + 1}')">Next video</button></p>${Array.from({ length: 30 }, (_, i) => `<p>Line ${i + 1} below the form.</p>`).join("")}</body></html>`;
  const n = Number(u.searchParams.get("p") ?? "1");
  const links = [1, 2, 3].filter((k) => k !== n).map((k) => `<p><a href="${u.origin}${u.pathname}?p=${k}">Read part ${k}</a></p>`).join("");
  const paras = Array.from({ length: 14 }, (_, i) => `<p>Paragraph ${i + 1} of part ${n}. A stand-in for ${u.host}: the real app shows the live site in a native browser view at these bounds.</p>`).join("");
  return `<!doctype html><html><head><title>Part ${n} · ${u.host}</title><style>body{font:15px/1.6 Georgia,serif;max-width:640px;margin:24px auto;padding:0 16px;color:#222;background:#fffdf8}h1{font-size:24px}a{color:#0b5fff}</style></head><body><h1>${u.host} — part ${n}</h1>${links}${paras}${links}</body></html>`;
}

function load(id: string, v: View, url: string, push: boolean) {
  if (push) { v.history = v.history.slice(0, v.at + 1); v.history.push(url); v.at = v.history.length - 1; }
  emitFromBackend("web-embed", { id, kind: "load", url, loading: true });
  void realPage(url).then((l) => (l ? showReal(id, v, url, l) : standIn(id, v, url)));
}
function showReal(id: string, v: View, url: string, l: Look) {
  if (v.history[v.at] !== url) return;
  v.box.style.outline = "none";
  (v.box.lastElementChild as HTMLElement).style.display = "none";
  v.words?.remove();
  v.words = document.createElement("iframe"); // (another site's frame cannot be read from here)
  Object.assign(v.words.style, { position: "absolute", width: "800px", height: "600px", left: "-9999px" });
  v.words.srcdoc = `<!doctype html><title>${esc(l.title)}</title><h1>${esc(l.title)}</h1>${l.text.split(/\n+/).map((p) => `<p>${esc(p.trim())}</p>`).join("")}`;
  v.box.prepend(v.words);
  v.frame.onload = () => {
    emitFromBackend("web-embed", { id, kind: "load", url, loading: false });
    emitFromBackend("web-embed", { id, kind: "title", title: l.title || new URL(url).host });
  };
  if (l.frames) (v.frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups"), v.frame.removeAttribute("srcdoc"), (v.frame.src = `${import.meta.env.BASE_URL}__web?url=${encodeURIComponent(l.url)}`));
  else (v.frame.setAttribute("sandbox", "allow-popups allow-popups-to-escape-sandbox"), v.frame.removeAttribute("src"), (v.frame.srcdoc = refused(l)));
}
function standIn(id: string, v: View, url: string) {
  v.frame.srcdoc = pageFor(url);
  v.frame.onload = () => {
    const doc = v.frame.contentDocument;
    (v.frame.contentWindow as unknown as { __vcPushState: (to: string, title: string) => void }).__vcPushState = (to, title) => {
      v.history = v.history.slice(0, v.at + 1);
      v.history.push(to);
      v.at = v.history.length - 1;
      if (doc) doc.title = title;
      emitFromBackend("web-embed", { id, kind: "title", title });
    };
    emitFromBackend("web-embed", { id, kind: "load", url, loading: false });
    emitFromBackend("web-embed", { id, kind: "title", title: doc?.title ?? "" });
    // Links navigate inside the view, as a real browser view does.
    doc?.addEventListener("click", (e) => {
      const a = (e.target as Element | null)?.closest?.("a");
      if (!a) return;
      e.preventDefault();
      load(id, v, (a as HTMLAnchorElement).href, true);
    });
  };
}

function place(v: View, a: Record<string, any>) {
  // The tile's row slid in (src/SlideHead.tsx): the page stays where it is and only its top is cut off, as the shell can do
  // with a window region; moved down, all of it would jump.
  const row = a.visible && [...document.querySelectorAll('[data-el="tile-head-zone"][data-peek="true"]')].map((z) => z.getBoundingClientRect()).find((r) => Math.abs(r.bottom - a.y) < 2 && Math.abs(r.left - a.x) < 2);
  if (!row) v.y = a.y;
  const cut = row && v.y !== undefined ? Math.max(0, a.y - v.y) : 0;
  v.box.style.clipPath = cut ? `inset(${cut}px 0 0 0)` : "";
  a = { ...a, y: a.y - cut, height: a.height + cut };
  Object.assign(v.box.style, { left: `${a.x}px`, top: `${a.y}px`, width: `${a.width}px`, height: `${a.height}px`, display: a.visible ? "block" : "none" });
}

export const webEmbedCommands: Record<string, (a: Record<string, any>) => unknown> = {
  web_embed_open: async (a) => {
    webEmbedCalls.push({ cmd: "web_embed_open", args: a });
    await later(OPEN_MS);
    const old = views.get(a.id);
    if (old) { place(old, a); return null; }
    const box = document.createElement("div");
    box.dataset.el = "mock-native-view";
    // Above everything, like a native child window; pointer events reach it, as clicks reach the real view.
    Object.assign(box.style, { position: "fixed", zIndex: "2147483647", outline: "2px dashed #e5484d", background: "#fff", overflow: "hidden" });
    const tag = document.createElement("div");
    tag.textContent = "native view (preview stand-in)";
    Object.assign(tag.style, { position: "absolute", right: "4px", bottom: "4px", font: "10px system-ui", background: "#e5484d", color: "#fff", padding: "1px 4px", borderRadius: "3px", pointerEvents: "none" });
    const frame = document.createElement("iframe");
    Object.assign(frame.style, { width: "100%", height: "100%", border: "0", display: "block" });
    box.append(frame, tag);
    document.body.append(box);
    const v: View = { box, frame, history: [], at: -1 };
    views.set(a.id, v);
    place(v, a);
    load(a.id, v, String(a.url), true);
    return null;
  },
  web_embed_place: (a) => {
    webEmbedCalls.push({ cmd: "web_embed_place", args: a });
    const v = views.get(a.id);
    if (v) place(v, a);
    return null;
  },
  web_embed_go: ({ id, action, url }) => {
    webEmbedCalls.push({ cmd: "web_embed_go", args: { id, action } });
    const v = views.get(id);
    if (!v) throw "no such inline page";
    if (action === "back" && v.at > 0) { v.at--; load(id, v, v.history[v.at]!, false); }
    else if (action === "forward" && v.at < v.history.length - 1) { v.at++; load(id, v, v.history[v.at]!, false); }
    else if (action === "reload") load(id, v, v.history[v.at]!, false);
    else if (action === "load" && url) load(id, v, url, true);
    return null;
  },
  // The page script (src/webDrive.ts) runs in the stand-in page, as WebView2's ExecuteScript runs it in the real one, and
  // its value comes back as JSON text the way WebView2 serializes it ("null" when it threw).
  web_embed_eval: ({ id, js }) => {
    webEmbedCalls.push({ cmd: "web_embed_eval", args: { id } });
    const v = views.get(id);
    if (!v) throw "no such inline page";
    const win = (v.words ?? v.frame).contentWindow as (Window & { eval(s: string): unknown }) | null;
    try {
      return JSON.stringify(win ? win.eval(String(js)) ?? null : null);
    } catch {
      return "null";
    }
  },
  web_embed_url: ({ id }) => {
    const v = views.get(id);
    if (!v) throw "no such inline page";
    return v.history[v.at];
  },
  web_embed_close: async ({ id }) => {
    webEmbedCalls.push({ cmd: "web_embed_close", args: { id } });
    await later(CLOSE_MS);
    for (const [k, v] of views) {
      if (id && k !== id) continue;
      v.box.remove();
      views.delete(k);
      emitFromBackend("web-embed", { id: k, kind: "gone" });
    }
    if (!id) report("info", "web_embed_close: every native view in this window closed (the chat started over)");
    return null;
  },
};
