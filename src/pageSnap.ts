// A live page draws itself for the Screen tool. The viewer's HTML pages run in a sandboxed frame with an opaque origin
// (src/HtmlView.tsx: sandbox="allow-scripts", no same-origin), so the window's own drawing (src/screenCapture.ts)
// cannot read inside them and drew a grey labelled box instead. Now the page answers a request on the bridge it
// already has (PAGE_SNAP_BRIDGE, injected into every viewer page's head): it clones its own document as shown (form
// values, canvases, images as pixels, its scroll), draws it the same SVG-foreignObject way and posts back a PNG.
// screenCapture.ts asks each viewer frame on screen (snapFrame) and puts that picture where the frame is; a frame that
// does not answer in time stays a labelled box, and the note says how many.

import { SECRET_FIELD_JS } from "./pageInput";

/** A scrolled box in a copy: the copy scrolls too, from its own first layout (scroll-initial-target on a mark put where the
 *  view begins), so what is sticky, fixed, absolute or anchored to something in it is placed by the browser, as in the
 *  page. (Its content was moved up by a transform before: that moved such an element twice, or with content it does not
 *  move with.) An expression: (the element, its copy, a number of its own, x, y) => the css the copy needs, "" when it is
 *  not scrolled. The mark is a pseudo-element the page does not use, since one more child would change what its own
 *  :last-child and the like mean. */
export const KEEP_SCROLL_JS = String.raw`function(n, o, id, x, y){
  if (!x && !y) return '';
  function free(p){ var c = getComputedStyle(n, p).content; return c === 'none' || c === 'normal'; }
  var s = getComputedStyle(n), at = free('::before') ? '::before' : free('::after') ? '::after' : '', css = 'all:initial!important;scroll-initial-target:nearest!important;width:1px!important;height:1px!important;';
  if (s.position === 'static' && at === '::before' && /^(block|flow-root|list-item|inline-block|table-cell)$/.test(s.display)) {
    // Positioned in its flow (it takes no room): the box stays no containing block, as it is.
    css += 'content:""!important;float:left!important;position:relative!important;margin:0 -1px -1px 0!important;left:' + (x - parseFloat(s.paddingLeft)) + 'px!important;top:' + (y - parseFloat(s.paddingTop)) + 'px!important';
  } else {
    if (s.position === 'static') o.style.position = 'relative';
    css += 'content:""!important;position:absolute!important;left:' + x + 'px!important;top:' + y + 'px!important';
  }
  if (!at) { var i = document.createElement('i'); i.setAttribute('style', css); o.appendChild(i); return ''; }
  o.setAttribute('data-vc-scrolled', id);
  return '[data-vc-scrolled="' + id + '"]' + at + '{' + css + '}';
}`;

/** The page's side, injected into a viewer page's head (src/pageHead.ts injectHeadScripts). Plain ES5. A password, key
 *  or token field (SECRET_FIELD_JS) is drawn as dots. The page's loaded fonts go in as data (an SVG image loads nothing
 *  from outside): those it may fetch, within a second. */
export const PAGE_SNAP_BRIDGE = String.raw`<script>(function(){
  // A pinch over the page (a wheel with Ctrl) never zooms the whole app, as index.html says for the app itself.
  addEventListener('wheel', function(e){ if (e.ctrlKey) e.preventDefault(); }, { passive: false });
  var secret = ${SECRET_FIELD_JS};
  function dots(v){ return new Array(Math.min(String(v || '').length, 12) + 1).join('\u2022'); }
  function done(id, r){ r.id = id; try { parent.postMessage({ __vc_snap_result: r }, '*'); } catch(_) {} }
  // A frame in the page draws itself too, when it has this bridge; else it stays a grey box.
  var frames = [], small = 0, scrolls = '', nth = 0;
  var keepScroll = ${KEEP_SCROLL_JS};
  function frame(n){
    var b = document.createElement('div'), s = getComputedStyle(n), r = n.getBoundingClientRect(), to = n.contentWindow;
    if (n.getAttribute('class')) b.setAttribute('class', n.getAttribute('class'));
    b.setAttribute('style', (n.getAttribute('style') || '') + ';width:' + s.width + ';height:' + s.height + ';background:#888;overflow:hidden');
    if (!to || r.bottom <= 0 || r.top >= innerHeight || r.width < 1 || frames.length > 11) return b;
    frames.push(new Promise(function(ok){
      var id = 'n' + Math.random().toString(36).slice(2);
      function end(u){ clearTimeout(t); removeEventListener('message', on); if (u) { var im = document.createElement('img'); im.setAttribute('src', u); im.setAttribute('style', 'display:block;width:100%;height:100%'); b.style.background = 'none'; b.appendChild(im); } ok(); }
      function on(e){ var m = e.data && e.data.__vc_snap_result; if (m && m.id === id && e.source === to) end(typeof m.dataUrl === 'string' && m.dataUrl.indexOf('data:image/png;base64,') === 0 ? m.dataUrl : null); }
      var t = setTimeout(end, 1500);
      addEventListener('message', on);
      to.postMessage(small ? { __vc_snap: id, width: Math.max(1, Math.round(r.width * small)) } : { __vc_snap: id }, '*');
    }));
    return b;
  }
  function clone(n){
    if (n.nodeType === 3) return document.createTextNode(n.nodeValue || '');
    if (n.nodeType !== 1) return null;
    var t = n.tagName;
    if (t === 'SCRIPT' || t === 'STYLE' || t === 'LINK' || t === 'NOSCRIPT' || t === 'TEMPLATE' || t === 'META' || t === 'TITLE' || t === 'BASE') return null;
    if (t === 'CANVAS' || t === 'IMG') {
      var cs = getComputedStyle(n), im = document.createElement('img'), url = '';
      try {
        if (t === 'CANVAS') { var k = small && n.width ? n.getBoundingClientRect().width * small / n.width : 1; if (k < 1) { var q0 = document.createElement('canvas'); q0.width = Math.max(1, Math.round(n.width * k)); q0.height = Math.max(1, Math.round(n.height * k)); q0.getContext('2d').drawImage(n, 0, 0, q0.width, q0.height); url = q0.toDataURL('image/png'); } else url = n.toDataURL('image/png'); }
        else if (n.naturalWidth) { var c = document.createElement('canvas'); c.width = n.naturalWidth; c.height = n.naturalHeight; c.getContext('2d').drawImage(n, 0, 0); url = c.toDataURL('image/png'); }
      } catch(_) {}
      if (n.getAttribute('class')) im.setAttribute('class', n.getAttribute('class'));
      im.setAttribute('style', (n.getAttribute('style') || '') + ';width:' + cs.width + ';height:' + cs.height);
      if (url) im.setAttribute('src', url);
      return im;
    }
    if (t === 'IFRAME') return frame(n);
    if (t === 'VIDEO' || t === 'EMBED' || t === 'OBJECT') {
      var b = document.createElement('div'), s = getComputedStyle(n);
      b.setAttribute('style', 'width:' + s.width + ';height:' + s.height + ';background:#888');
      return b;
    }
    var o = n.cloneNode(false);
    if (t === 'INPUT') {
      if (n.type === 'checkbox' || n.type === 'radio') { if (n.checked) o.setAttribute('checked', ''); else o.removeAttribute('checked'); }
      else if (n.type !== 'file') o.setAttribute('value', secret(n) ? dots(n.value) : n.value);
    }
    if (t === 'TEXTAREA') { o.textContent = secret(n) ? dots(n.value) : n.value; return o; }
    if (n.isContentEditable && secret(n)) { o.textContent = dots(n.textContent); return o; }
    for (var k = n.firstChild; k; k = k.nextSibling) { var x = clone(k); if (x) o.appendChild(x); }
    if (t === 'SELECT') for (var q = 0; q < o.children.length; q++) { if (o.children[q].value === n.value) o.children[q].setAttribute('selected', ''); }
    // (The window's own scroll is the copy's <html>'s: draw.)
    if (n !== document.scrollingElement) scrolls += keepScroll(n, o, ++nth, n.scrollLeft, n.scrollTop);
    return o;
  }
  var files = {};
  function file(u){
    return files[u] || (files[u] = fetch(u).then(function(r){ return r.ok ? r.blob() : null; }).then(function(b){
      return b && new Promise(function(ok){ var f = new FileReader(); f.onload = function(){ ok(f.result); }; f.onerror = function(){ ok(null); }; f.readAsDataURL(b); });
    }).catch(function(){ return null; }));
  }
  function bare(s){ return s.replace(/["']/g, '').trim().toLowerCase(); }
  function face(r, base){
    var st = r.style, used = false;
    document.fonts.forEach(function(f){ if (f.status === 'loaded' && bare(f.family) === bare(st.getPropertyValue('font-family')) && (!st.getPropertyValue('unicode-range') || f.unicodeRange.replace(/\s/g, '') === st.getPropertyValue('unicode-range').replace(/\s/g, ''))) used = true; });
    var m = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(st.getPropertyValue('src'));
    if (!used || !m) return Promise.resolve('');
    if (m[1].indexOf('data:') === 0) return Promise.resolve(r.cssText);
    return file(new URL(m[1], base).href).then(function(d){
      if (!d) return '';
      var out = '';
      for (var i = 0; i < st.length; i++) if (st[i] !== 'src') out += st[i] + ':' + st.getPropertyValue(st[i]) + ';';
      return '@font-face{' + out + 'src:url("' + d + '")}\n';
    });
  }
  function styles(){
    var css = '', faces = [], out = [];
    [].slice.call(document.styleSheets).concat([].slice.call(document.adoptedStyleSheets || [])).forEach(function(s){
      try { var rs = s.cssRules; for (var j = 0; j < rs.length; j++) { if (rs[j].type === 5) faces.push(face(rs[j], s.href || document.baseURI)); else css += rs[j].cssText + '\n'; } } catch(_) {}
    });
    var all = Promise.all(faces.map(function(p, i){ return p.then(function(t){ out[i] = t; }, function(){}); }));
    return Promise.race([all, new Promise(function(ok){ setTimeout(ok, 1000); })]).then(function(){ return out.join('') + css; });
  }
  // width: a small picture, no wider (its canvases are carried over that small too, which is most of the work).
  function snap(id, width){ styles().then(function(css){ draw(id, css, width); }, function(){ draw(id, '', width); }); }
  function draw(id, css, width){
    var W = innerWidth, H = innerHeight, s = Math.min(2, Math.max(1, devicePixelRatio || 1));
    frames = [];
    scrolls = '';
    small = width > 0 && width < W * s ? s = width / W : 0;
    try {
      var html = document.documentElement.cloneNode(false);
      var st = document.createElement('style');
      html.appendChild(st);
      var body = document.body ? clone(document.body) : null;
      if (body) {
        // <html> stands for the window here: it scrolls, and what is absolute in the page is so in it.
        if (getComputedStyle(document.documentElement).overflow === 'visible') body.style.overflow = 'visible';
        html.style.position = 'relative';
        scrolls += keepScroll(document.documentElement, html, 0, scrollX, scrollY);
        html.appendChild(body);
      }
      st.textContent = css + scrolls;
      Promise.all(frames).then(function(){ paint(id, html, W, H, s); });
    } catch (err) { done(id, { error: String(err && err.message || err) }); }
  }
  function paint(id, html, W, H, s){
    try {
      html.style.width = W + 'px';
      html.style.height = H + 'px';
      html.style.overflow = 'hidden';
      var bg = getComputedStyle(document.documentElement).backgroundColor;
      if (!bg || bg === 'rgba(0, 0, 0, 0)') bg = document.body ? getComputedStyle(document.body).backgroundColor : '';
      if (!bg || bg === 'rgba(0, 0, 0, 0)') bg = '#ffffff';
      var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" style="font-size:' + getComputedStyle(document.documentElement).fontSize + '"><foreignObject x="0" y="0" width="100%" height="100%">' + new XMLSerializer().serializeToString(html) + '</foreignObject></svg>';
      var img = new Image();
      img.onload = function(){
        try {
          var c = document.createElement('canvas');
          c.width = Math.round(W * s); c.height = Math.round(H * s);
          var g = c.getContext('2d');
          g.fillStyle = bg; g.fillRect(0, 0, c.width, c.height);
          g.drawImage(img, 0, 0, c.width, c.height);
          done(id, { dataUrl: c.toDataURL('image/png'), width: W, height: H });
        } catch (err) { done(id, { error: 'the page could not read its own drawing back (' + (err && err.name || 'error') + ')' }); }
      };
      img.onerror = function(){ done(id, { error: 'the page could not draw itself as an image' }); };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    } catch (err) { done(id, { error: String(err && err.message || err) }); }
  }
  addEventListener('message', function(e){
    var d = e.data;
    if (d && d.__vc_snap && e.source === parent) snap(d.__vc_snap, d.width);
    if (d && d.__vc_text && e.source === parent) { try { parent.postMessage({ __vc_text_result: { id: d.__vc_text, text: (document.body && document.body.innerText) || '' } }, '*'); } catch(_) {} }
  });
})();</script>`;

/** The same in a page no frame of ours holds (a public page, src/viewPicture.ts): the app runs a script there and gets its
 *  value at once, so the drawing is started with one and collected with others. Its answer: "" while it draws, then the
 *  result as PAGE_SNAP_BRIDGE posts it, once. */
export const selfDrawStart = (id: string, width?: number): string =>
  `(function(){if(!window.__vcDrawn){window.__vcDrawn={};addEventListener("message",function(e){var r=e.source===window&&e.data&&e.data.__vc_snap_result;if(r)window.__vcDrawn[r.id]=r});${PAGE_SNAP_BRIDGE.replace(/^<script>/, "").replace(/<\/script>$/, "")}}window.postMessage(${JSON.stringify({ __vc_snap: id, ...(width ? { width } : {}) })},"*");return "1"})()`;
export const selfDrawTake = (id: string): string => `(function(){var a=window.__vcDrawn||{},r=a[${JSON.stringify(id)}];delete a[${JSON.stringify(id)}];return r?JSON.stringify(r):""})()`;

/** Pages in the shell's native views, by the id their placeholder carries (data-native-view): the window's drawing puts
 *  their picture there (src/plugins/viewer/WebPane.tsx registers them). A string: why there is none now. */
export const nativePictures = new Map<string, () => Promise<{ url: string; own: boolean } | string>>();

/** The frames the window's drawing asks to draw themselves: every page of ours in a frame (it carries PAGE_SNAP_BRIDGE:
 *  the viewer's HTML pages, apps, pages in a note or a chat, and the box's dev servers in a pane, server/devProxy.ts). */
export const SNAP_FRAME_SELECTOR = "iframe[data-look-frame], iframe[data-el=\"web-pane-frame\"], iframe[data-vc-live], iframe[data-vc-page]";

type FrameLike = { contentWindow: { postMessage: (m: unknown, origin: string) => void } | null };
type WinLike = { addEventListener: (t: "message", f: (e: MessageEvent) => void) => void; removeEventListener: (t: "message", f: (e: MessageEvent) => void) => void };

let seq = 0;

/**
 * Ask a page frame to draw itself (PAGE_SNAP_BRIDGE). Its PNG as a data URL, or null when it does not answer within
 * `ms`, answers with an error, or answers with something that is not a PNG. Only that frame's own answer counts.
 * width: a small picture, at most that wide.
 */
export function snapFrame(frame: FrameLike, ms = 3000, win: WinLike = window as unknown as WinLike, width?: number): Promise<string | null> {
  const target = frame.contentWindow;
  if (!target) return Promise.resolve(null);
  const id = `snap-${Date.now().toString(36)}-${++seq}`;
  return new Promise((resolve) => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const finish = (v: string | null) => {
      if (t) clearTimeout(t);
      win.removeEventListener("message", onMsg);
      resolve(v);
    };
    const onMsg = (e: MessageEvent) => {
      const r = (e.data as { __vc_snap_result?: { id?: string; dataUrl?: unknown } } | null)?.__vc_snap_result;
      if (!r || r.id !== id || e.source !== (target as unknown)) return;
      finish(typeof r.dataUrl === "string" && r.dataUrl.startsWith("data:image/png;base64,") && r.dataUrl.length < 12_000_000 ? r.dataUrl : null);
    };
    win.addEventListener("message", onMsg);
    t = setTimeout(() => finish(null), ms);
    try {
      target.postMessage(width ? { __vc_snap: id, width } : { __vc_snap: id }, "*");
    } catch {
      finish(null);
    }
  });
}

/** A step's picture (webPage look): the page alone, small, so it is cheap to draw and to read. scale: from its pixels to
 *  the page's own (page.view). */
export type Look = { data: string; mimeType: "image/png"; scale: number; /** what is not in it */ note?: string };
export const LOOK_WIDTH = 640;
export async function lookAt(frame: HTMLIFrameElement | null): Promise<Look | null> {
  // (No wider than the page's own view: its pixels are the page's, on a screen of more pixels too.)
  const width = frame ? Math.min(LOOK_WIDTH, frame.clientWidth) : 0;
  const url = frame && width ? await snapFrame(frame, 2000, undefined, width) : null;
  return url ? { data: url.slice(url.indexOf(",") + 1), mimeType: "image/png", scale: Math.round((frame!.clientWidth / width) * 100) / 100 } : null;
}

/** Ask a page frame for the text it shows (PAGE_SNAP_BRIDGE's __vc_text): app/viewer's pageText. Null: no answer. */
export function textOfFrame(frame: FrameLike, ms = 3000, win: WinLike = window as unknown as WinLike): Promise<string | null> {
  const target = frame.contentWindow;
  if (!target) return Promise.resolve(null);
  const id = `text-${Date.now().toString(36)}-${++seq}`;
  return new Promise((resolve) => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const finish = (v: string | null) => {
      if (t) clearTimeout(t);
      win.removeEventListener("message", onMsg);
      resolve(v);
    };
    const onMsg = (e: MessageEvent) => {
      const r = (e.data as { __vc_text_result?: { id?: string; text?: unknown } } | null)?.__vc_text_result;
      if (!r || r.id !== id || e.source !== (target as unknown)) return;
      finish(typeof r.text === "string" ? r.text.slice(0, 200_000) : null);
    };
    win.addEventListener("message", onMsg);
    t = setTimeout(() => finish(null), ms);
    try {
      target.postMessage({ __vc_text: id }, "*");
    } catch {
      finish(null);
    }
  });
}
