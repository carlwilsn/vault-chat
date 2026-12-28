// A page read aloud (src/readPage.ts), as the script in the page does it (part of src/webDrive.ts PAGE_JS): what there is
// to read, sentence by sentence in the page's order; the sentence the voice is at, marked and in view, its page turned to;
// and a sentence marked for good. Marks are drawn over the text (the CSS Custom Highlight API): the page's own elements stay
// as they are. Plain ES2017 in a string, as PAGE_JS.
export const PAGE_READ_JS = String.raw`
var SKIP_READ = "script,style,noscript,template,nav,button,select,textarea,input,svg,canvas,video,audio,iframe,object,[aria-hidden=true]:not(.katex-html),[role=navigation],[role=menu],[role=dialog],[role=toolbar]";
function blockOf(n) { for (var e = n.parentElement; e && e !== d.body; e = e.parentElement) if (/^(P|LI|H[1-6]|BLOCKQUOTE|TD|TH|DT|DD|FIGCAPTION|PRE|DIV|SECTION|ARTICLE|MAIN|SUMMARY)$/.test(e.tagName) || !/^(inline|contents|ruby)/.test(getComputedStyle(e).display) && getComputedStyle(e).display !== "none") return e; return d.body; }
// The outermost element around it that is not shown; null: it is.
function hiddenIn(el) { var h = null; for (var e = el; e && e !== d.body; e = e.parentElement) { var c = getComputedStyle(e); if (c.display === "none" || c.visibility === "hidden") h = e; } return h; }
// A hidden page of a book: beside it stands one like it that is shown (or all wait for their turn).
function isPage(h) { return Array.from(h.parentElement ? h.parentElement.children : []).some(function (x) { return x !== h && x.tagName === h.tagName && (!h.classList.length || Array.from(h.classList).some(function (c) { return x.classList.contains(c); })) && !hiddenIn(x); }); }
function readLines() {
  var blocks = [], cur = null, seen = new Map(), walk = d.createTreeWalker(d.body, 5, { acceptNode: function (n) {
    if (n.nodeType === 3) return n.data.trim() ? 1 : 3;
    if (n.matches(SKIP_READ)) return 2;
    if (n.tagName === "A" && (n.matches("[rel~=next],[rel~=prev]") || /^\W*(next|prev(ious)?|back|contents|home|top)\b.{0,40}$/i.test(sq(n.textContent, 80)))) return 2;
    if (n.classList.contains("katex-mathml") || n.classList.contains("katex-html")) return 2;
    if (n.classList.contains("katex")) return 1;
    var c = getComputedStyle(n);
    if (c.display === "none" || c.visibility === "hidden") { if (!seen.has(n)) seen.set(n, isPage(hiddenIn(n) || n)); if (!seen.get(n)) return 2; }
    return 3;
  } }), n;
  while ((n = walk.nextNode())) {
    var b = blockOf(n);
    if (!cur || cur.el !== b) blocks.push((cur = { el: b, text: "", at: [] }));
    var t = n.nodeType === 3 ? n.data : (n.querySelector("annotation") || {}).textContent;
    if (n.nodeType === 1) { if (!t) continue; t = "$" + t.trim() + "$"; }
    cur.at.push({ from: cur.text.length, n: n, len: t.length });
    cur.text += t;
  }
  var lines = [];
  blocks.forEach(function (b) {
    // Between sentences: a stop, white space, and then a new one's first letter; not after a short form or an initial.
    var re = /[.!?][\"'\u2019\u201d)\]]*\s+(?=[A-Z0-9\"'\u2018\u201c($\\])/g, from = 0, m;
    function cut(to) { var s = b.text.slice(from, to); if (/[\p{L}\p{N}$]/u.test(s)) { var lead = s.length - s.trimStart().length; lines.push({ el: b.el, text: s.replace(/\s+/g, " ").trim(), from: from + lead, to: from + s.trimEnd().length, at: b.at }); } from = to; }
    while ((m = re.exec(b.text))) { var w0 = /(\S+)$/.exec(b.text.slice(0, m.index + 1)); if (w0 && /^\(?(?:[A-Z]|Dr|Mr|Mrs|Ms|Prof|St|vs|etc|e\.g|i\.e|cf|Fig|Eq|No|Ch|pp?)\.$/.test(w0[1])) continue; cut(m.index + m[0].length); }
    cut(b.text.length);
  });
  st.lines = lines;
  return lines;
}
function rangeOf(l) {
  function end(x, last) { for (var i = 0; i < l.at.length; i++) { var a = l.at[i]; if (x < a.from + a.len || (last && x === a.from + a.len)) return a.n.nodeType === 3 ? [a.n, Math.max(0, x - a.from)] : [a.n.parentNode, Array.prototype.indexOf.call(a.n.parentNode.childNodes, a.n) + (last ? 1 : 0)]; } var z = l.at[l.at.length - 1]; return [z.n.parentNode, z.n.parentNode.childNodes.length]; }
  var r = d.createRange(), s = end(l.from), e = end(l.to, true); r.setStart(s[0], s[1]); r.setEnd(e[0], e[1]); return r;
}
function lineAt(i, text) {
  var ls = st.lines && st.lines.length && st.lines[0].el.isConnected ? st.lines : readLines(), l = ls[i];
  if (l && l.el.isConnected && l.text === text) return l;
  ls = readLines(); return (l = ls[i]) && l.text === text ? l : ls.find(function (x) { return x.text === text; });
}
function drawn(name, r, css) {
  if (!w.CSS || !CSS.highlights || !w.Highlight) return;
  if (!d.getElementById("vc-read-look")) { var s = d.createElement("style"); s.id = "vc-read-look"; s.textContent = "::highlight(vc-read){background-color:rgba(120,150,255,.22)}::highlight(vc-mark){background-color:rgba(255,214,64,.6)}"; d.documentElement.appendChild(s); }
  if (!r) return void CSS.highlights.delete(name);
  if (name === "vc-mark" && CSS.highlights.get(name)) return void CSS.highlights.get(name).add(r);
  CSS.highlights.set(name, new Highlight(r));
}
function nextControl() {
  var c = d.querySelector("[rel~=next],[data-next]"); if (c && shown(c)) return c;
  return controls().find(function (e) { var t = sq((e.getAttribute("aria-label") || e.innerText || e.getAttribute("title") || ""), 60); return !e.disabled && (/^(next|next page|turn page|continue|forward)\b/i.test(t) || /^[\u2192\u203a\u00bb>]$/.test(t) || /\bnext\s*[\u2192\u203a\u00bb>]?$/i.test(t)); });
}
function nextLink() { return d.querySelector("a[rel~=next][href]") || Array.from(d.querySelectorAll("a[href]")).find(function (a) { return /^(next\b|next (page|chapter)|.{0,40}[\u2192\u00bb]$)/i.test(sq(a.textContent, 60)); }) || null; }
function nextFile() { var c = nextLink(), h = c && c.getAttribute("href"); return h && !/^(#|[a-z]+:)/i.test(h) ? h.split("#")[0] : undefined; }
async function reading(o) {
  if (o.i == null) { drawn("vc-read", null); return { ok: true }; }
  var l = lineAt(o.i, o.text), turned = 0; if (!l) return { error: "that sentence is not on the page" };
  for (var k = 0; k < 60 && hiddenIn(l.el); k++) {
    var c = nextControl(); if (!c) break;
    var was = w.__vcAgentStep; w.__vcAgentStep = 1; try { c.click(); } finally { w.__vcAgentStep = was || 0; }
    turned++;
    await new Promise(function (r) { setTimeout(r, k < 3 ? 60 : 15); });
    l = lineAt(o.i, o.text) || l;
  }
  // No way to turn to it by a control: its page is shown, the one that was goes.
  var h = hiddenIn(l.el);
  var r = rangeOf(l), box = r.getBoundingClientRect();
  if (!h && (box.top < innerHeight * 0.08 || box.bottom > innerHeight * 0.8 || box.left < 0 || box.right > innerWidth + 2)) {
    var e = l.el.getBoundingClientRect().height > innerHeight * 0.6 ? null : l.el;
    if (e) e.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" }); else scrollBy({ top: box.top - innerHeight * 0.3, behavior: "smooth" });
  }
  drawn("vc-read", r);
  return { ok: true, turned: turned, shown: !h };
}
function markText(o) {
  var q = sq(o.text, 2000).toLowerCase(), ls = readLines(), l = ls.find(function (x) { return x.text.toLowerCase() === q; }) || ls.find(function (x) { return x.text.toLowerCase().indexOf(q) >= 0; });
  if (!l) return { error: "no sentence on the page reads so" };
  var at = l.text.toLowerCase().indexOf(q), r = rangeOf(l);
  drawn("vc-mark", r);
  return { marked: at >= 0 && q.length < l.text.length ? l.text : l.text, shown: !hiddenIn(l.el) };
}
`;
