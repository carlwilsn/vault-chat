// What every vault page in the viewer gets at the top of its <head>: the app's theme, the page's window.vc
// (src/liveBridge.ts), the sandbox shims (src/pageCompat.ts) and the viewer's bridges (links, marquee, scroll, snap).
// One builder, no React and no Tauri: the app's viewer (src/HtmlView.tsx) and the box's headless check of a vault page
// (server/recordUI.ts) both call it, so a page is checked in the frame it is shown in.
import { voiceMarkJs } from "./voiceMark";
import { PAGE_SNAP_BRIDGE } from "./pageSnap";
import { PAGE_DRIVE_BRIDGE } from "./webDrive";
import { liveScript } from "./liveBridge";
import { pageThemeHead, type PageTheme } from "./pageTheme";
import { PAGE_COMPAT } from "./pageCompat";
import { PAGE_USE_SCRIPT } from "./pageHold";
import { pageLineMark } from "./pageReport";

const LINK_INTERCEPT = `<script>(function(){
  function isExternal(href){ return /^(https?:|mailto:)/i.test(href); }
  function handle(e){
    var btn = e.button || 0;
    if (btn !== 0 && btn !== 1) return;
    var el = e.target;
    while (el && el.tagName !== 'A') el = el.parentElement;
    if (!el) return;
    var href = el.getAttribute('href');
    if (!href) return;
    // The page has no address of its own (srcdoc): an in-page "#x" link would
    // resolve against the app's address and load vault-chat in this frame.
    if (href.charAt(0) === '#') {
      e.preventDefault();
      var id = decodeURIComponent(href.slice(1));
      var t = id ? (document.getElementById(id) || document.querySelector('[name="' + id.replace(/"/g, '') + '"]')) : null;
      if (t) t.scrollIntoView({ block: 'start' });
      else if (!id) window.scrollTo(0, 0);
      // A hash-routed page ("#/02-lecture"): its own router moves (the fragment of this frame's own address).
      else { try { location.hash = href; } catch(_) {} }
      return;
    }
    if (/^javascript:/i.test(href)) return;
    e.preventDefault();
    e.stopPropagation();
    if (isExternal(href)) {
      try { parent.postMessage({ __vc_open_url: href }, '*'); } catch(_) {}
    } else {
      // Another file in the vault: vault-chat opens it in its own viewer.
      try { parent.postMessage({ __vc_open_path: href }, '*'); } catch(_) {}
    }
  }
  document.addEventListener('click', handle, true);
  document.addEventListener('auxclick', handle, true);
})();</script>`;

// Injected into the iframe so the parent can request text inside a
// rectangle (in iframe-local client coords). The script walks text
// nodes, collects any whose range intersects the rect in reading order,
// and posts the result back. We also return a rough "before" and "after"
// slice of the full body text around the captured span so the ask has
// the same kind of context the PDF marquee provides.
const MARQUEE_BRIDGE = `<script>(function(){
  function collectText(root, rect){
    var hits = [];
    function walk(node){
      if (node.nodeType === 3) {
        var txt = node.nodeValue;
        if (!txt || !txt.trim()) return;
        var r = document.createRange();
        r.selectNodeContents(node);
        var br = r.getBoundingClientRect();
        if (br.width === 0 && br.height === 0) return;
        if (br.left < rect.right && br.right > rect.left && br.top < rect.bottom && br.bottom > rect.top) {
          hits.push({ text: txt.replace(/\\s+/g, ' ').trim(), top: br.top, bottom: br.bottom });
        }
        return;
      }
      if (node.nodeType !== 1) return;
      var tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return;
      for (var c = node.firstChild; c; c = c.nextSibling) walk(c);
    }
    walk(root);
    hits.sort(function(a,b){ return a.top - b.top; });
    var out = '';
    var prevBottom = null;
    for (var i = 0; i < hits.length; i++) {
      var h = hits[i];
      if (!h.text) continue;
      if (prevBottom !== null && h.top > prevBottom + 4) out += '\\n';
      else if (out && !out.endsWith(' ') && !out.endsWith('\\n')) out += ' ';
      out += h.text;
      prevBottom = h.bottom;
    }
    return out.trim();
  }
  window.addEventListener('message', function(e){
    var data = e.data;
    if (!data) return;
    if (data.__vc_marquee_capture) {
      try {
        var captured = collectText(document.body, data.__vc_marquee_capture);
        var full = (document.body.innerText || '').replace(/\\s+\\n/g, '\\n');
        var before = '';
        var after = '';
        if (captured) {
          var idx = full.indexOf(captured.slice(0, Math.min(80, captured.length)));
          if (idx >= 0) {
            before = full.slice(Math.max(0, idx - 3000), idx);
            after = full.slice(idx + captured.length, Math.min(full.length, idx + captured.length + 3000));
          } else {
            before = full.slice(-3000);
          }
        } else {
          before = full.slice(-3000);
        }
        parent.postMessage({ __vc_marquee_result: { text: captured, before: before, after: after } }, '*');
      } catch(_) {
        parent.postMessage({ __vc_marquee_result: { text: '', before: '', after: '' } }, '*');
      }
    }
    if (data.__vc_look) {
      // LookAtScreen (src/screenLook.ts): the page as it is on screen — the
      // text in view, each image and canvas in view drawn as shown, the scroll.
      var W = innerWidth, H = innerHeight;
      var out = { id: data.__vc_look, text: '', images: [], failed: [], above: false, below: false, region: 'the whole page' };
      try { out.text = collectText(document.body, { left: 0, top: 0, right: W, bottom: H }); } catch(_) {}
      var els = document.querySelectorAll('img, canvas');
      for (var i = 0; i < els.length && out.images.length < 5; i++) {
        var el = els[i], b = el.getBoundingClientRect();
        if (b.width < 32 || b.height < 32 || b.right <= 0 || b.bottom <= 0 || b.left >= W || b.top >= H) continue;
        var label = el.tagName === 'CANVAS' ? ('drawing ' + (i + 1)) : ((el.getAttribute('alt') || (el.getAttribute('src') || '').split('/').pop() || ('image ' + (i + 1))).slice(0, 80));
        try {
          var url;
          if (el.tagName === 'CANVAS') url = el.toDataURL('image/png');
          else {
            var c = document.createElement('canvas');
            var s = Math.min(1, 2048 / Math.max(el.naturalWidth || 1, el.naturalHeight || 1));
            c.width = Math.max(1, Math.round((el.naturalWidth || b.width) * s));
            c.height = Math.max(1, Math.round((el.naturalHeight || b.height) * s));
            c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
            url = c.toDataURL('image/png');
          }
          out.images.push({ label: label, dataUrl: url, partial: b.left < 0 || b.top < 0 || b.right > W || b.bottom > H });
        } catch (err) {
          out.failed.push(label + ': the page may not read it (' + (err && err.name || 'error') + ')');
        }
      }
      var sh = document.documentElement.scrollHeight, y = scrollY;
      if (sh > H + 2) {
        out.above = y > 2; out.below = y + H < sh - 2;
        out.region = 'about ' + Math.round(y / sh * 100) + '%–' + Math.round((y + H) / sh * 100) + '% of the page';
      }
      parent.postMessage({ __vc_look_result: out }, '*');
    }
  });
})();</script>`;

// ScrollTo (src/scrollTarget.ts): the page's sections for the parent to match,
// then the move — to an id, a section, or the first place a phrase appears.
// A link section (a hash-routed page's nav) is followed like a click.
const SCROLL_BRIDGE = `<script>(function(){
  var found = [];
  function clean(s){ return (s || '').replace(/\\s+/g, ' ').trim(); }
  function list(){
    found = [];
    var out = [];
    var els = document.querySelectorAll('h1,h2,h3,h4,h5,h6,a[href^="#"]');
    for (var i = 0; i < els.length && out.length < 400; i++) {
      var el = els[i], text = clean(el.innerText || el.textContent);
      if (!text) continue;
      if (el.tagName === 'A') {
        var h = el.getAttribute('href') || '';
        if (h === '#' || h === '#top') continue;
        found.push(el); out.push({ id: h.slice(1), text: text.slice(0, 200), link: true });
      } else {
        var idEl = el.id ? el : (el.querySelector('[id]') || (el.parentElement && /^(SECTION|ARTICLE)$/.test(el.parentElement.tagName) && el.parentElement.firstElementChild === el && el.parentElement.id ? el.parentElement : null));
        found.push(el); out.push({ id: idEl ? idEl.id : undefined, text: text.slice(0, 200) });
      }
    }
    return out;
  }
  function norm(s){ return clean(s).toLowerCase(); }
  function byText(q){
    var want = norm(q);
    if (!want) return null;
    var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    for (var n = w.nextNode(); n; n = w.nextNode()) {
      var p = n.parentElement;
      if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName)) continue;
      if (norm(n.nodeValue).indexOf(want) >= 0) return p;
    }
    // Across inline markup ("the <em>Bellman</em> equation"): the deepest block that holds it.
    var blocks = document.body.querySelectorAll('p,li,td,th,dt,dd,blockquote,pre,figcaption,caption,summary,h1,h2,h3,h4,h5,h6');
    for (var i = 0; i < blocks.length; i++) if (norm(blocks[i].textContent).indexOf(want) >= 0) return blocks[i];
    return null;
  }
  function visible(el){ var b = el.getBoundingClientRect(); return b.width > 0 || b.height > 0; }
  function go(el){ el.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
  var voice = ${voiceMarkJs()}, heard = 0;
  window.addEventListener('message', function(e){
    var d = e.data;
    if (!d) return;
    if (d.__vc_voice && d.__vc_voice.req !== heard) {
      var v = d.__vc_voice; heard = v.req;
      voice(v.t).then(function(why){ parent.postMessage({ __vc_voice_done: { req: v.req, why: why } }, '*'); });
    }
    if (d.__vc_scroll_list) {
      var q = String(d.__vc_scroll_list.q || '').replace(/^#/, '');
      var byId = q ? (document.getElementById(q) || document.getElementById(decodeURIComponent(q))) : null;
      parent.postMessage({ __vc_scroll_list_result: { req: d.__vc_scroll_list.req, sections: list(), byId: !!(byId && visible(byId)) } }, '*');
    }
    if (d.__vc_scroll_go) {
      var g = d.__vc_scroll_go, r = { req: g.req, ok: false, where: '', error: '' };
      try {
        if (g.id) {
          var t = document.getElementById(g.id) || document.getElementById(decodeURIComponent(g.id));
          if (t) { go(t); r.ok = true; r.where = '#' + g.id; }
        } else if (typeof g.i === 'number' && found[g.i]) {
          var el = found[g.i];
          if (el.tagName === 'A') { el.click(); r.ok = true; r.where = 'the link "' + clean(el.textContent).slice(0, 80) + '"'; r.link = true; }
          else { go(el); r.ok = true; r.where = '"' + clean(el.textContent).slice(0, 80) + '"'; }
        } else if (g.text) {
          var at = byText(g.text);
          if (at) { go(at); r.ok = true; r.where = 'the text "' + clean(g.text).slice(0, 80) + '"'; }
        }
      } catch (err) { r.error = String(err && err.message || err); }
      parent.postMessage({ __vc_scroll_done: r }, '*');
    }
  });
})();</script>`;

const SCROLLBAR_INJECT = `<style id="__vc_scrollbar_base">
  ::-webkit-scrollbar { width: 5px; height: 5px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(128,128,128,0.3); border-radius: 9999px; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(128,128,128,0.5); }
  html { scrollbar-width: thin; scrollbar-color: rgba(128,128,128,0.3) transparent; }
</style>
<script>(function(){
  function apply(){
    var bg = getComputedStyle(document.body).backgroundColor;
    var m = bg && bg.match(/\\d+(?:\\.\\d+)?/g);
    if (!m || m.length < 3) return;
    document.documentElement.style.background = bg;
    var lum = (+m[0]*0.299 + +m[1]*0.587 + +m[2]*0.114);
    var dark = lum < 128;
    var thumb = dark ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.22)';
    var hover = dark ? 'rgba(255,255,255,0.32)' : 'rgba(0,0,0,0.38)';
    var s = document.getElementById('__vc_scrollbar_tint') || document.createElement('style');
    s.id = '__vc_scrollbar_tint';
    s.textContent = '::-webkit-scrollbar{background:'+bg+'}'
      + '::-webkit-scrollbar-track{background:'+bg+'}'
      + '::-webkit-scrollbar-thumb{background:'+thumb+'}'
      + '::-webkit-scrollbar-thumb:hover{background:'+hover+'}'
      + 'html{scrollbar-color:'+thumb+' '+bg+'}';
    document.head.appendChild(s);
  }
  function run(){ apply(); setTimeout(apply, 100); setTimeout(apply, 500); }
  // The app's theme changed (src/pageTheme.ts): the page's own colours moved with it.
  addEventListener('vc-theme', function(){ apply(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
})();</script>`;

// Reports the page's scroll to the parent, and (on a reload of the same page
// with new content: an agent's edit shown live) puts it back where it was.
const scrollKeeper = (y: number) => `<script>(function(){
  var y = ${Math.max(0, Math.round(y))};
  if (y) addEventListener('load', function(){ scrollTo(0, y); setTimeout(function(){ scrollTo(0, y); }, 50); });
  var t = 0;
  addEventListener('scroll', function(){
    clearTimeout(t);
    t = setTimeout(function(){ try { parent.postMessage({ __vc_scroll: scrollY }, '*'); } catch(_) {} }, 80);
  }, { passive: true });
})();</script>`;

export function injectHeadScripts(html: string, theme: PageTheme, scrollY = 0, live = false): string {
  const payload = pageThemeHead(theme) + PAGE_COMPAT + PAGE_USE_SCRIPT + (live ? liveScript() : "") + SCROLLBAR_INJECT + LINK_INTERCEPT + MARQUEE_BRIDGE + SCROLL_BRIDGE + PAGE_SNAP_BRIDGE + PAGE_DRIVE_BRIDGE + scrollKeeper(scrollY);
  const head = /<head[^>]*>/i.exec(html);
  // Last: the mark that says how many lines went in above the page's own (src/pageReport.ts).
  if (head) return html.slice(0, head.index + head[0].length) + payload + pageLineMark(html.slice(0, head.index)) + html.slice(head.index + head[0].length);
  return payload + pageLineMark("") + html;
}
