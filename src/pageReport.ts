// What a vault page did when it ran where Carl sees it, reported by the page itself with no code of its own: the
// errors it threw (uncaught errors with their line in the page's file, unhandled promise rejections, images / scripts /
// styles that did not load) and what it drew (how much text is visible, how many elements are on screen, which
// elements with an id are shown but empty, the frame's size, the engine). The page script (src/liveBridge.ts
// PAGE_SCRIPT) saves it as the page's `_page` state, beside `_input`: PluginRead {plugin: <page>} reads it, so the agent
// knows a page is broken or blank on the laptop without a screenshot and without asking (2026-12-12: a page blank on
// the laptop and fine in a headless check of its file; the agent doubted its own Screen and asked Carl for a photo).
//
// Measured after the page loads, after an error, and after Carl's clicks, keys and picks (what is drawn now: a deck's
// current screen), and saved only when it changed.

/** Under this state key a vault page keeps it. */
export const PAGE_REPORT_KEY = "_page";
export const PAGE_REPORT_LIMITS = { errors: 8, message: 300, empty: 8, elements: 3000 } as const;

/** A one-line script, put last in what the host adds to a page's head: the lines the host added above the page's own
 *  (so an error's line is the line in the page's file). `headLine`: the 1-based line of the page's <head> tag. */
export function pageLineMark(htmlBeforeHead: string): string {
  const headLine = htmlBeforeHead.split("\n").length;
  return `<script data-vc-line>(function(){var m=/:(\\d+):\\d+\\)?\\s*$/.exec(String(new Error().stack||"").split("\\n").pop()||"");window.__vcLineShift=m?m[1]-${headLine}:0;})();</script>`;
}

/**
 * The reporter, as a plain ES5 expression that starts it and evaluates to {flush}. `save`: an expression for a function
 * given each report; `ready`: one saying whether saving may happen now (flush() saves a waiting report then).
 */
export function pageReportJs(save: string, ready = "function(){return true;}"): string {
  return String.raw`(function(save,ready){
var L=${JSON.stringify(PAGE_REPORT_LIMITS)},errors=[],count=0,timer=0,due=0,last="",dirty=false;
function txt(v,n){v=String(v==null?"":v).replace(/\s+/g," ").trim();return v.length>n?v.slice(0,n)+"\u2026":v;}
function add(e){count++;e.at=new Date().toISOString();if(errors.length>=L.errors)errors.splice(1,1);errors.push(e);soon(300*Math.pow(2,Math.min(count-1,7)));}
addEventListener("error",function(e){
  var t=e.target;
  if(t&&t!==window&&t.nodeType===1){var u=t.getAttribute("src")||t.getAttribute("href")||"";add({what:"did not load",el:t.tagName.toLowerCase(),src:/^data:/i.test(u)?"data: URI":txt(u,160)});return;}
  var r={what:"error",message:txt(e.message||(e.error&&e.error.message)||"Script error",L.message)},shift=window.__vcLineShift||0;
  if(e.lineno){r.line=e.lineno>shift?e.lineno-shift:e.lineno;if(e.colno)r.col=e.colno;}
  add(r);
},true);
addEventListener("unhandledrejection",function(e){var x=e.reason;add({what:"unhandled rejection",message:txt(x&&x.message?(x.name?x.name+": ":"")+x.message:x,L.message)});});
function runtime(){
  var u=navigator.userAgent||"",m=/(Edg)\/(\d+)/.exec(u)||/(CriOS|Chrome|Firefox)\/(\d+)/.exec(u)||/(Version)\/(\d+).*Safari/.exec(u);
  var os=/Windows/.test(u)?"Windows":/iPhone|iPad/.test(u)?"iOS":/Android/.test(u)?"Android":/Mac OS X/.test(u)?"macOS":/Linux/.test(u)?"Linux":"";
  var n=m?(m[1]==="Edg"?"WebView2 / Edge":m[1]==="Version"?"Safari":m[1])+" "+m[2]:"unknown";
  return /Headless/.test(u)?n+" headless"+(os?" on "+os:""):n+(os?" on "+os:"");
}
function measure(){
  var b=document.body,W=innerWidth,H=innerHeight,vis=0,empty=[];
  var text=b?String(b.innerText||"").replace(/\s+/g," ").trim().length:0;
  var els=b?b.querySelectorAll("*"):[];
  for(var i=0;i<els.length&&i<L.elements;i++){
    var el=els[i],tag=el.tagName.toUpperCase();if(tag==="SCRIPT"||tag==="STYLE"||tag==="TEMPLATE")continue;
    var r=el.getBoundingClientRect();
    if(r.width>0&&r.height>0&&r.bottom>0&&r.right>0&&r.top<H&&r.left<W)vis++;
    // Shown (not display:none) with an id and nothing in it: where a script was to put content.
    if(el.id&&empty.length<L.empty&&!el.firstChild&&/^(H[1-6]|P|DIV|SPAN|SECTION|MAIN|ARTICLE|UL|OL|TABLE|TBODY|SVG|G|PRE)$/.test(tag)&&el.getClientRects().length)empty.push(el.id);
  }
  var rec={errors:errors.slice(),errorCount:count,text:text,elements:vis,viewport:[W,H],runtime:runtime()};
  if(empty.length)rec.empty=empty;
  return rec;
}
function flush(){
  if(!dirty||!ready())return;
  dirty=false;
  var rec;try{rec=measure();}catch(e){return;}
  var key=JSON.stringify(rec);if(key===last)return;last=key;
  rec.at=new Date().toISOString();
  try{save(rec);}catch(e){}
}
// The earliest look asked for wins (a page throwing on every frame is reported at once, then ever more rarely).
function soon(ms){dirty=true;var at=Date.now()+ms;if(timer&&due<=at)return;clearTimeout(timer);due=at;timer=setTimeout(function(){timer=0;flush();},ms);}
addEventListener("load",function(){soon(600);});
if(document.readyState==="complete")soon(600);
["click","keyup","change"].forEach(function(t){addEventListener(t,function(e){if(e.isTrusted)soon(500);},true);});
addEventListener("resize",function(){soon(800);});
return {flush:flush};
})(${save},${ready})`;
}
