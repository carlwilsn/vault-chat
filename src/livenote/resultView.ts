// What a ```python run block shows: its control (Run, how it went, whether it is out of date) and what it gave.
// Plain DOM, drawn the same by the editor (a CodeMirror widget) and the view. Text output is set as text, a
// table as cells; HTML a block made runs in a frame with no access to the app, the vault or the network.
import type { Output, Result } from "./blocks";
import type { Row, NoteSession } from "./session";
import { guessesOf } from "./trust";

const el = (tag: string, cls = "", text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const plain = (s: string) => s.replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1B\][^\x07]*\x07/g, "");
/** Progress bars rewrite their line with \r: only what would be on screen. */
const screen = (s: string) => plain(s).replace(/\r\n/g, "\n").split("\n").map((l) => l.slice(l.lastIndexOf("\r") + 1)).join("\n");
const time = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

/** How tall a result will be, before it is drawn (the editor's scrollbar and jumps are right from the start). */
export function resultHeight(r: Result | null, width = 720): number {
  let h = 0;
  for (const o of r?.out ?? []) {
    if (o.type === "image") h += (o.h && o.w ? Math.min(1, width / o.w) * o.h : 300) + 12;
    else if (o.type === "text") h += Math.min(380, o.text.split("\n").length * 19) + 12;
    else if (o.type === "table") h += Math.min(400, (o.rows.length + 1) * 29) + 12;
    else if (o.type === "html") h += 300;
    else h += 70 + o.lines.length * 20;
  }
  return h;
}

export type ResultView = { destroy(): void };

/** The block's one control, in its panel's corner: how its last run went, and Run (Stop while it runs). */
export function mountControls(host: HTMLElement, session: NoteSession, index: () => number, pressed: () => void = () => {}): ResultView {
  host.classList.add("ln-controls");
  const run = el("button", "ln-run") as HTMLButtonElement;
  run.type = "button";
  run.dataset.offer = "box:python.run";
  const say = el("span", "ln-say");
  host.replaceChildren(say, run);
  let rev = "?", tick: ReturnType<typeof setInterval> | undefined, soon: ReturnType<typeof setTimeout> | undefined, waited = false;
  run.addEventListener("mousedown", (e) => (e.preventDefault(), e.stopPropagation())); // the cursor stays where he types
  run.addEventListener("click", (e) => { // data-offer="box:python.run"
    e.preventDefault();
    e.stopPropagation();
    const i = index();
    if (i < 0) return;
    pressed();
    if (session.rows[i]?.live) void session.stop();
    else void session.run([i]);
  });
  const draw = () => {
    const row = session.rows[index()];
    if (!row || row.rev === rev) return;
    // A run over in a blink only shows its new time: Stop and "running" come once there is something to wait for.
    if (!row.live) (clearTimeout(soon), (soon = undefined), (waited = false));
    else if (!waited) return void (soon ??= setTimeout(() => ((waited = true), draw()), 200));
    rev = row.rev;
    host.dataset.state = row.live ? row.live.status : row.why ? "stale" : row.result ? (row.result.ok ? "ok" : "failed") : "new";
    run.textContent = row.live ? "Stop" : "Run";
    run.title = row.live ? "Stop this run" : "Run this block (Shift+Enter in it)";
    clearInterval(tick);
    const line = () => (say.textContent = words(row));
    line();
    if (row.live?.status === "running") tick = setInterval(line, 500);
  };
  const off = session.subscribe(draw);
  draw();
  return { destroy: () => (off(), clearInterval(tick), clearTimeout(soon)) };
}

/** Draw what block `index()` of the session gave into `host`, and keep it current. `resized`: its height may have changed.
 *  `change`: does what it is given, which will change the height (the editor keeps his place meanwhile). */
export function mountResult(host: HTMLElement, session: NoteSession, index: () => number, resized: () => void = () => {}, change: (f: () => void) => void = (f) => f()): ResultView {
  host.classList.add("ln-result");
  host.dataset.el = "ln-result";
  const outs = el("div", "ln-outs");
  host.replaceChildren(outs);
  let rev = "?", at = "", drawn: Output[] = [], nodes: Drawn[] = [], said: HTMLElement | null = null, on: HTMLElement | null = null;
  const drop = (from = 0) => {
    for (const n of nodes.splice(from)) (n.off?.(), n.node.remove());
    drawn = drawn.slice(0, from);
  };

  function draw(): void {
    const i = index();
    const row = session.rows[i];
    if (!row || row.rev === rev) return;
    rev = row.rev;
    host.dataset.state = row.live ? row.live.status : row.why ? "stale" : row.result ? (row.result.ok ? "ok" : "failed") : "new";
    said?.remove();
    said = null;
    if (session.error?.index === i) host.prepend((said = el("div", "ln-note", session.error.text)));
    // While it runs, what the last run gave stays (dimmed) until the new run gives its own in that place, and the whole
    // keeps its height: the page changes once, not down and up again.
    const fresh = row.live?.out ?? [], last = row.result?.out ?? [];
    const out = row.live ? [...fresh, ...last.slice(fresh.length)] : last;
    const when = fresh.length ? "live" : row.result?.at ?? "";
    if (!row.live) outs.style.minHeight = "";
    else if (fresh.length && at !== "live" && drawn.length) outs.style.minHeight = `${outs.offsetHeight}px`;
    host.classList.toggle("ln-empty", !out.length && !said);
    let same = 0;
    while (same < out.length && same < drawn.length && sameOut(drawn[same]!, out[same]!, when === at)) same++;
    // The last text still growing: its words are appended, not redrawn.
    const g = drawn[same], n = out[same];
    if (g?.type === "text" && n?.type === "text" && g.name === n.name && n.text.startsWith(g.text) && same === drawn.length - 1) {
      const pre = nodes[same]!.node.querySelector("pre") ?? nodes[same]!.node;
      const down = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
      pre.textContent = screen(n.text);
      if (down) pre.scrollTop = pre.scrollHeight;
      drawn[same] = { ...n };
      same++;
    }
    // The same kind of thing in the same place (a chart drawn again): it changes where it stands, when the new one is ready.
    for (; same < out.length && same < drawn.length && drawn[same]!.type === out[same]!.type && nodes[same]!.next?.(out[same]!, when); same++) drawn[same] = { ...out[same]! };
    drop(same);
    for (const o of out.slice(same)) {
      const d = one(o, session, when, resized, change);
      nodes.push(d);
      drawn.push({ ...o });
      outs.append(d.node);
    }
    at = when;
    on?.remove();
    const g2 = out.length ? guessesOf(session.codes.slice(0, i + 1))[i]! : [];
    if (g2.length) host.append((on = el("div", "ln-note ln-guesses", `Stands on ${g2.length === 1 ? "a guess" : `${g2.length} guesses`}: ${g2.map((x) => x.replace(/_/g, " ")).join(", ")}`)));
    nodes.forEach((d, i) => d.node.classList.toggle("ln-old", row.live ? i >= fresh.length : !!row.why));
    resized();
  }
  const off = session.subscribe(() => session.rows[index()]?.rev !== rev && change(draw));
  draw();
  return { destroy: () => (off(), drop()) };
}
type Drawn = { node: HTMLElement; off?: () => void; /** Shows `o` instead, in the same element; false: it cannot. */ next?: (o: Output, at: string) => boolean };
/** A finished run's output is the live one it was: the same chart is not drawn twice. */
const sameOut = (a: Output, b: Output, sameRun: boolean) =>
  a === b || (a.type === b.type && (a.type === "image" && b.type === "image" ? (sameRun && !!a.file && a.file === b.file && a.narrow?.file === b.narrow?.file) || (!!a.data && !!b.data && a.data === b.data) : JSON.stringify(a) === JSON.stringify(b)));

function words(row: Row): string {
  const { live, result: r } = row;
  if (live?.status === "running" && !live.say && live.since && Date.now() - live.since > 300_000) return `still running after ${time(Math.round((Date.now() - live.since) / 1000) * 1000)}. Stop it if you did not expect that`;
  if (live) return live.say ?? (live.status === "waiting" ? "waiting" : `running${live.since && Date.now() - live.since > 1500 ? `, ${time(Math.round((Date.now() - live.since) / 1000) * 1000)}` : ""}`);
  if (!r) return "not run yet";
  if (row.why === "edited") return "changed since it ran";
  if (row.why === "above") return "out of date: code above it changed";
  if (row.why) return `out of date: ${row.why} changed`;
  return r.ok ? time(r.ms) : "";
}

function one(o: Output, session: NoteSession, at: string, resized: () => void, change: (f: () => void) => void): Drawn {
  if (o.type === "text") {
    const pre = el("pre", `ln-text${o.name === "stderr" ? " ln-err" : ""}`, screen(o.text));
    return { node: pre };
  }
  if (o.type === "image") {
    const box = el("div", "ln-image");
    const img = el("img") as HTMLImageElement;
    img.alt = "Chart from this block";
    box.append(img);
    // A small place gets the drawing made for it: the same chart, its words still readable.
    let now: object | null = null, wide = 0, of: Output = o;
    const pick = () => {
      wide = box.clientWidth || wide;
      const small = o.type === "image" && o.narrow && wide > 0 && wide < (o.narrow.w + (o.w ?? 0)) / 2 ? o.narrow : null;
      const p = small ? { ...small, mime: (o as Extract<Output, { type: "image" }>).mime } : (o as Extract<Output, { type: "image" }>);
      if (now === (small ?? o)) return;
      const first = !now, mine = (now = small ?? o);
      const size = () => {
        if (!p.w || !p.h) return;
        img.width = p.w;
        img.style.aspectRatio = `${p.w} / ${p.h}`; // its place is held before it loads
      };
      const seen = first && session.pictureSeen(p, at);
      if (first) size();
      else if (of === o) change(size); // (only the room changed: the drawing for it takes its place now, and fills it in a moment)
      of = o;
      if (seen) return void (img.src = seen);
      session.picture(p, at).then(
        async (u) => {
          if (u === img.src) return size();
          // The old drawing stays until the new one can be shown at once.
          const ready = new Image();
          ready.src = u;
          await ready.decode().catch(() => {});
          if (mine === now) first ? (img.src = u) : change(() => (size(), (img.src = u)));
        },
        () => mine === now && box.replaceChildren(el("span", "ln-note", `The picture ${p.file ?? ""} is not here. Run the block again.`)),
      );
    };
    img.onload = resized;
    if (o.w && o.h) (img.width = o.w), (img.style.aspectRatio = `${o.w} / ${o.h}`); // (its room is there from the first moment)
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(pick);
    if (ro) ro.observe(box);
    else pick();
    return { node: box, off: () => ro?.disconnect(), next: (n, when) => img.isConnected && ((o = n), (at = when), pick(), true) };
  }
  if (o.type === "table") return { node: tableNode(o) };
  if (o.type === "html") return htmlFrame(o.html, resized, change);
  const box = el("div", "ln-error");
  box.append(el("div", "ln-error-head", `${o.name}${o.message ? `: ${plain(o.message)}` : ""}`));
  if (o.hint) box.append(el("div", "ln-note", o.hint));
  for (const l of o.lines) {
    const line = el("div", "ln-error-line");
    line.append(el("span", "ln-error-n", l.block ? `block ${l.block}, line ${l.line}` : `line ${l.line}`), el("code", "", l.text));
    box.append(line);
  }
  if (o.trace) {
    const d = el("details");
    d.append(el("summary", "", "Details"), el("pre", "ln-text", plain(o.trace)));
    d.addEventListener("toggle", resized);
    box.append(d);
  }
  return { node: box };
}

export function tableNode(o: Extract<Output, { type: "table" }>): HTMLElement {
  const wrap = el("div", "ln-table-wrap");
  const t = el("table", "ln-table");
  const head = el("tr");
  if (o.index) head.append(el("th"));
  o.columns.forEach((c, i) => head.append(el("th", o.num[i] ? "ln-num" : "", c)));
  const th = el("thead"), tb = el("tbody");
  th.append(head);
  o.rows.forEach((r, k) => {
    const tr = el("tr");
    if (o.index) tr.append(el("th", "", o.index[k]));
    r.forEach((v, i) => tr.append(el("td", o.num[i] ? "ln-num" : "", v)));
    tb.append(tr);
  });
  t.append(th, tb);
  const scroll = el("div", "ln-table-scroll");
  scroll.append(t);
  wrap.append(scroll);
  if (o.shape[0] > o.rows.length || o.shape[1] > o.columns.length) wrap.append(el("div", "ln-note", `Showing ${o.rows.length} of ${o.shape[0].toLocaleString("en-US")} rows${o.shape[1] > o.columns.length ? ` and ${o.columns.length} of ${o.shape[1]} columns` : ""}`));
  return wrap;
}

/** HTML a block made (a plotly chart, a styled table): scripts may run in it, but its origin is opaque (no app, no vault,
 *  no storage) and its policy lets nothing in or out over the network. */
const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:";
function htmlFrame(html: string, resized: () => void, change: (f: () => void) => void): Drawn {
  const f = el("iframe", "ln-frame") as HTMLIFrameElement;
  f.setAttribute("sandbox", "allow-scripts");
  f.title = "Output of this block";
  const css = getComputedStyle(document.body);
  f.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><style>body{margin:0;font:13px Inter,system-ui,sans-serif;color:${css.color};background:transparent}table{border-collapse:collapse}td,th{padding:4px 10px;border-bottom:1px solid #8884}</style><body>${html}<script>new ResizeObserver(()=>parent.postMessage({lnHeight:Math.ceil(document.documentElement.getBoundingClientRect().height)},"*")).observe(document.documentElement)</script>`;
  const hear = (e: MessageEvent) => {
    const h = e.source === f.contentWindow && Number((e.data as { lnHeight?: unknown } | null)?.lnHeight);
    if (h && Number.isFinite(h)) {
      const px = `${Math.min(1200, Math.max(24, h))}px`;
      if (f.style.height !== px) change(() => (f.style.height = px)), resized();
    }
  };
  addEventListener("message", hear);
  return { node: f, off: () => removeEventListener("message", hear) };
}
