// What stands under a ```python block of a `.vc` note: one quiet row (Run, how it went, whether it is out of date) and
// its output. Plain DOM, drawn the same by the editor (a CodeMirror widget) and the view. Text output is set as text, a
// table as cells; HTML a block made runs in a frame with no access to the app, the vault or the network.
import type { Output, Result } from "./blocks";
import type { Row, VcSession } from "./session";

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
  let h = 30;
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
/** Draw block `index()` of the session into `host`, and keep it current. `resized`: its height may have changed. */
export function mountResult(host: HTMLElement, session: VcSession, index: () => number, resized: () => void = () => {}): ResultView {
  host.classList.add("vc-result");
  host.dataset.el = "vc-result";
  const bar = el("div", "vc-bar");
  const run = el("button", "vc-run") as HTMLButtonElement;
  run.type = "button";
  run.dataset.offer = "box:vc.run";
  const say = el("span", "vc-say");
  bar.append(run, say);
  const outs = el("div", "vc-outs");
  host.replaceChildren(bar, outs);
  let rev = "?", at = "", drawn: Output[] = [], nodes: { node: HTMLElement; off?: () => void }[] = [], tick: ReturnType<typeof setInterval> | undefined;
  const drop = (from = 0) => {
    for (const n of nodes.splice(from)) (n.off?.(), n.node.remove());
    drawn = drawn.slice(0, from);
  };
  const press = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    const i = index();
    if (i < 0) return;
    if (session.rows[i]?.live) void session.stop();
    else void session.run([i]);
  };
  run.addEventListener("click", press);
  run.addEventListener("mousedown", (e) => e.preventDefault()); // the cursor stays where he types

  function draw(): void {
    const i = index();
    const row = session.rows[i];
    if (!row || row.rev === rev) return;
    rev = row.rev;
    host.dataset.state = row.live ? row.live.status : row.why ? "stale" : row.result ? (row.result.ok ? "ok" : "failed") : "new";
    run.textContent = row.live ? "Stop" : "Run";
    run.title = row.live ? "Stop this run" : "Run this block (Shift+Enter in it)";
    clearInterval(tick);
    const line = () => (say.textContent = words(row, session.error?.index === i ? session.error.text : null));
    line();
    if (row.live?.status === "running") tick = setInterval(line, 500);
    // While it runs with nothing out yet, the last output stays (dimmed): the page does not jump.
    const live = row.live && row.live.out.length > 0;
    const out = live ? row.live!.out : row.result?.out ?? [];
    const when = live ? "live" : row.result?.at ?? "";
    outs.classList.toggle("vc-old", !!row.why || (!!row.live && !live));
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
    drop(same);
    for (const o of out.slice(same)) {
      const d = one(o, session, when, resized);
      nodes.push(d);
      drawn.push({ ...o });
      outs.append(d.node);
    }
    at = when;
    resized();
  }
  const off = session.subscribe(draw);
  draw();
  return {
    destroy: () => {
      off();
      clearInterval(tick);
      drop();
    },
  };
}
/** A finished run's output is the live one it was: the same chart is not drawn twice. */
const sameOut = (a: Output, b: Output, sameRun: boolean) =>
  a === b || (a.type === b.type && (a.type === "image" && b.type === "image" ? (sameRun && !!a.file && a.file === b.file) || (!!a.data && !!b.data && a.data === b.data) : JSON.stringify(a) === JSON.stringify(b)));

function words(row: Row, error: string | null): string {
  if (error) return error;
  const { live, result: r } = row;
  if (live) return live.say ?? (live.status === "waiting" ? "Waiting" : `Running${live.since && Date.now() - live.since > 1500 ? `, ${time(Math.round((Date.now() - live.since) / 1000) * 1000)}` : ""}`);
  if (!r) return "";
  if (row.why === "edited") return "Changed since this ran";
  if (row.why === "above") return "Out of date: something above it changed";
  return r.ok ? time(r.ms) : "";
}

function one(o: Output, session: VcSession, at: string, resized: () => void): { node: HTMLElement; off?: () => void } {
  if (o.type === "text") {
    const pre = el("pre", `vc-text${o.name === "stderr" ? " vc-err" : ""}`, screen(o.text));
    return { node: pre };
  }
  if (o.type === "image") {
    const box = el("div", "vc-image");
    const img = el("img") as HTMLImageElement;
    img.alt = "Chart from this block";
    if (o.w && o.h) {
      img.width = o.w;
      img.style.aspectRatio = `${o.w} / ${o.h}`; // its place is held before it loads
    }
    img.onload = resized;
    box.append(img);
    session.picture(o, at).then((u) => (img.src = u), () => box.replaceChildren(el("span", "vc-note", `The picture ${o.file ?? ""} is not here. Run the block again.`)));
    return { node: box };
  }
  if (o.type === "table") return { node: tableNode(o) };
  if (o.type === "html") return htmlFrame(o.html, resized);
  const box = el("div", "vc-error");
  box.append(el("div", "vc-error-head", `${o.name}${o.message ? `: ${plain(o.message)}` : ""}`));
  if (o.hint) box.append(el("div", "vc-note", o.hint));
  for (const l of o.lines) {
    const line = el("div", "vc-error-line");
    line.append(el("span", "vc-error-n", l.block ? `block ${l.block}, line ${l.line}` : `line ${l.line}`), el("code", "", l.text));
    box.append(line);
  }
  if (o.trace) {
    const d = el("details");
    d.append(el("summary", "", "Details"), el("pre", "vc-text", plain(o.trace)));
    d.addEventListener("toggle", resized);
    box.append(d);
  }
  return { node: box };
}

export function tableNode(o: Extract<Output, { type: "table" }>): HTMLElement {
  const wrap = el("div", "vc-table-wrap");
  const t = el("table", "vc-table");
  const head = el("tr");
  if (o.index) head.append(el("th"));
  o.columns.forEach((c, i) => head.append(el("th", o.num[i] ? "vc-num" : "", c)));
  const th = el("thead"), tb = el("tbody");
  th.append(head);
  o.rows.forEach((r, k) => {
    const tr = el("tr");
    if (o.index) tr.append(el("th", "", o.index[k]));
    r.forEach((v, i) => tr.append(el("td", o.num[i] ? "vc-num" : "", v)));
    tb.append(tr);
  });
  t.append(th, tb);
  const scroll = el("div", "vc-table-scroll");
  scroll.append(t);
  wrap.append(scroll);
  if (o.shape[0] > o.rows.length || o.shape[1] > o.columns.length) wrap.append(el("div", "vc-note", `Showing ${o.rows.length} of ${o.shape[0].toLocaleString("en-US")} rows${o.shape[1] > o.columns.length ? ` and ${o.columns.length} of ${o.shape[1]} columns` : ""}`));
  return wrap;
}

/** HTML a block made (a plotly chart, a styled table): scripts may run in it, but its origin is opaque (no app, no vault,
 *  no storage) and its policy lets nothing in or out over the network. */
const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:";
function htmlFrame(html: string, resized: () => void): { node: HTMLElement; off: () => void } {
  const f = el("iframe", "vc-frame") as HTMLIFrameElement;
  f.setAttribute("sandbox", "allow-scripts");
  f.title = "Output of this block";
  const css = getComputedStyle(document.body);
  f.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><style>body{margin:0;font:13px Inter,system-ui,sans-serif;color:${css.color};background:transparent}table{border-collapse:collapse}td,th{padding:4px 10px;border-bottom:1px solid #8884}</style><body>${html}<script>new ResizeObserver(()=>parent.postMessage({vcHeight:Math.ceil(document.documentElement.getBoundingClientRect().height)},"*")).observe(document.documentElement)</script>`;
  const hear = (e: MessageEvent) => {
    const h = e.source === f.contentWindow && Number((e.data as { vcHeight?: unknown } | null)?.vcHeight);
    if (h && Number.isFinite(h)) {
      const px = `${Math.min(1200, Math.max(24, h))}px`;
      if (f.style.height !== px) (f.style.height = px), resized();
    }
  };
  addEventListener("message", hear);
  return { node: f, off: () => removeEventListener("message", hear) };
}
