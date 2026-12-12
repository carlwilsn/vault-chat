// A vault page runs in a sandboxed frame with no address of its own (srcdoc, an opaque origin). A few everyday calls
// throw there that work when the same file is opened in a browser: history.replaceState / pushState with a URL
// (2026-12-12: a deck's go() called replaceState(null, "", "#3"); the first call threw at load, every script after it
// never ran, and the page was blank on the laptop while a headless check of the file drew it), localStorage /
// sessionStorage and document.cookie. Each is made harmless here, first in the head of every page on every surface
// (the viewer: src/pageHead.ts; inline in a chat, the phone, a page link: src/inlineHtml.ts):
//   history: a refused call keeps its state; when the URL only changes the fragment the frame's own fragment moves
//            (location.hash reads back), with no hashchange, as the real call fires none;
//   storage: kept in memory for the life of the page (what must last goes in vc.state);
//   cookie:  an in-memory jar.
// Plain ES5, no imports. Anything else a page throws is reported, not hidden (src/pageReport.ts).
export const PAGE_COMPAT_JS = String.raw`(function(){
var skip=0;
addEventListener("hashchange",function(e){if(skip>0){skip--;e.stopImmediatePropagation();}},true);
function wrap(name){
  var orig=history[name];if(typeof orig!=="function")return;
  history[name]=function(state,title,url){
    try{return orig.apply(history,arguments);}catch(e){
      if(!e||e.name!=="SecurityError")throw e;
      var u=url==null?"":String(url);
      if(u.charAt(0)==="#"&&u.slice(1)!==location.hash.replace(/^#/,"")){
        try{skip++;location.hash=u;if(location.hash.replace(/^#/,"")!==u.slice(1))skip--;}catch(x){skip--;}
      }
      try{orig.call(history,state,"");}catch(x){}
    }
  };
}
try{wrap("replaceState");wrap("pushState");}catch(e){}
function store(){
  var d={},s={
    getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null;},
    setItem:function(k,v){d[String(k)]=String(v);},
    removeItem:function(k){delete d[String(k)];},
    clear:function(){d={};},
    key:function(i){var k=Object.keys(d);return i<k.length?k[i]:null;}
  };
  Object.defineProperty(s,"length",{get:function(){return Object.keys(d).length;}});
  return s;
}
function storage(name){
  try{if(window[name])return;}catch(e){}
  try{var s=store();Object.defineProperty(window,name,{configurable:true,get:function(){return s;}});}catch(e){}
}
storage("localStorage");storage("sessionStorage");
try{document.cookie;}catch(e){
  try{var jar={};Object.defineProperty(document,"cookie",{configurable:true,
    get:function(){return Object.keys(jar).map(function(k){return k+"="+jar[k];}).join("; ");},
    set:function(v){var p=String(v).split(";")[0],i=p.indexOf("=");if(i<0)return;var k=p.slice(0,i).trim(),val=p.slice(i+1).trim();if(/max-age\s*=\s*(0|-)/i.test(String(v)))delete jar[k];else jar[k]=val;}});}catch(x){}
}
})();`;

/** The shims, as the first script of a page's head. */
export const PAGE_COMPAT = `<script data-vc-compat>${PAGE_COMPAT_JS}</script>`;
