// The base every app stands on, in its frame: an app's page writes only what is its own (its actions, its view, a few
// lines of style); everything here it gets. The page's source comes by message (src/apps/bridge.ts), never as the
// frame's document, so a change to the page is taken up in place: the state, what is typed, scrolled and open stay.
//
//   view((s, ui) => html`…`)     what shows for this state; the page is brought to it, nothing is drawn anew
//   <button do="add" with="${{ n: 2 }}">     a click, a form's submit or a field's change runs that action
//   <button set="${{ tab: "month" }}">       changes `ui`: this view's own (kept across reloads, not in the file)
//   <ul sort="move">  <div pop="#anchor" close="${{ edit: null }}">  drag to reorder; a small panel beside something
//   app.do(name, args)  app.read(name, args)  app.undo()  app.of("Calendar").do(…)  app.open(path)  app.state
//   on(event, selector, fn)  drag(selector, {start, move, end, click})  keys({t: fn})  every(ms, fn)  frame(fn)
//   after(fn)  say(text)  fmt.time/date/ago/span  day  midnight  addDays
//
// A version that throws (its script, or its view on the state there is) is not shown: the last good one stays, with a
// line that says what broke. A page with actions and no view gets a plain one made from them.
import { HTML_CSP, HTML_SIZE_MSG } from "../inlineHtml";
import { liveScript } from "../liveBridge";
import { PAGE_COMPAT } from "../pageCompat";
import { pageThemeHead, type PageTheme } from "../pageTheme";
import { KERNEL } from "./model";

/** Every message between an app's frame and the window that shows it carries this. */
export const APP_MSG = "vc-app";

export const BASE_CSS = `
:root{--bg:var(--vc-bg);--fg:var(--vc-fg);--soft:var(--vc-muted);--rule:color-mix(in srgb,var(--fg) 12%,transparent);--tint:color-mix(in srgb,var(--fg) 6%,transparent);--red:light-dark(#c23b34,#ef8078);--green:light-dark(#2f7d4f,#77c496);--blue:light-dark(#3068a8,#86b4e8);--amber:light-dark(#96690f,#dbb052)}
*{box-sizing:border-box}
html{height:100%}
body{margin:0;min-height:100%;font:14px/1.45 var(--vc-font);color:var(--fg);background:var(--bg);-webkit-font-smoothing:antialiased}
#app{padding:16px 18px}
#app.fill{padding:0;height:100vh;display:flex;flex-direction:column;overflow:hidden}
h1{font-size:19px;font-weight:600;letter-spacing:-.012em;line-height:1.25;margin:0 0 4px}
h2{font-size:14px;font-weight:600;margin:22px 0 6px}
p{margin:0 0 10px}
small,.soft{color:var(--soft)}
small{font-size:12.5px}
.big{font-size:34px;font-weight:600;letter-spacing:-.025em;line-height:1.15;font-variant-numeric:tabular-nums}
button,input,select,textarea{font:inherit;color:inherit;letter-spacing:inherit}
button{background:none;border:1px solid var(--rule);border-radius:6px;padding:4px 11px;cursor:pointer;white-space:nowrap}
button:hover{background:var(--tint)}
button.main{background:var(--fg);color:var(--bg);border-color:var(--fg)}
button.main:hover{background:color-mix(in srgb,var(--fg) 84%,var(--bg))}
button.bare{border-color:transparent;padding:4px 7px}
button[aria-pressed=true]{background:color-mix(in srgb,var(--fg) 9%,transparent);font-weight:600}
button:disabled{opacity:.45;cursor:default}
input,select,textarea{background:transparent;border:1px solid var(--rule);border-radius:6px;padding:4px 8px;min-width:0}
input[type=checkbox],input[type=radio],input[type=range]{accent-color:var(--fg);padding:0;border:0}
select option{background:var(--bg);color:var(--fg)}
:is(button,input,select,textarea,a,[tabindex]):focus-visible{outline:2px solid color-mix(in srgb,var(--fg) 50%,transparent);outline-offset:1px}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.row.tight{gap:4px}
.push{margin-left:auto}
.grow{flex:1;min-width:0}
.list{list-style:none;margin:0;padding:0}
.list>li{display:flex;align-items:center;gap:10px;padding:7px 0;border-top:1px solid var(--rule)}
.list>li:first-child{border-top:0}
.list>li.done{color:var(--soft);text-decoration:line-through}
.tabs{display:inline-flex;border:1px solid var(--rule);border-radius:7px}
.tabs button{border:0;border-radius:6px;padding:3px 10px;color:var(--soft)}
.tabs button[aria-pressed=true]{color:var(--fg)}
table{border-collapse:collapse;width:100%}
td,th{text-align:left;padding:5px 10px 5px 0;border-top:1px solid var(--rule);font-weight:400;vertical-align:top}
th{color:var(--soft);font-size:12.5px;border-top:0}
.num{text-align:right;font-variant-numeric:tabular-nums}
.none{color:var(--soft);padding:10px 0}
[pop]{position:fixed;z-index:50;width:296px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;background:var(--bg);border:1px solid color-mix(in srgb,var(--fg) 20%,transparent);border-radius:9px;box-shadow:0 10px 32px #0003;padding:12px 14px;scrollbar-width:thin}
[sort]>.lifted{opacity:.35}
[sort]>.gap{box-shadow:0 -2px 0 var(--fg)}
[sort]>.gapafter{box-shadow:0 2px 0 var(--fg)}
#vc-say{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:45;max-width:calc(100vw - 24px);background:var(--fg);color:var(--bg);border-radius:8px;padding:7px 13px;display:flex;gap:12px;font-size:13px}
#vc-say button{border:0;padding:0;color:inherit;font-weight:600;text-decoration:underline;text-underline-offset:2px}
#vc-say button:hover{background:none}
#vc-strip{position:sticky;top:0;z-index:80;padding:7px 14px;font-size:12.5px;background:color-mix(in srgb,var(--red) 11%,var(--bg));border-bottom:1px solid color-mix(in srgb,var(--red) 35%,transparent)}
#vc-strip.calm{background:var(--tint);border-color:var(--rule);color:var(--soft)}
#vc-ask{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:60;width:min(520px,calc(100vw - 24px));background:var(--bg);border:1px solid color-mix(in srgb,var(--fg) 24%,transparent);border-radius:9px;box-shadow:0 10px 32px #0003;padding:8px 12px}
#vc-ask input{width:100%;border:0;padding:3px 0;font-size:15px;outline:0}#vc-ask p{margin:5px 0 2px;color:var(--soft);max-height:40vh;overflow:auto;white-space:pre-wrap}#vc-ask[hidden]{display:none}
#vc-say[hidden],#vc-strip[hidden]{display:none}
.vc-stop{max-width:420px;margin:12vh auto;padding:0 24px;text-align:center}
.vc-stop b{display:block;font-size:15px;font-weight:600;margin-bottom:4px}
`;

const BASE_JS = String.raw`(function(){
"use strict";
var A=${JSON.stringify(APP_MSG)},K=vcAppKernel(),W=window,D=document,root,strip,toast;
var env=null,base=null,kind="json",state=null,bad=null,pending=[],spec={},cleanup=[],source=null,good=null,busyDrag=false,wantRender=false;
var tz=Intl.DateTimeFormat().resolvedOptions().timeZone;
function post(m){m[A]=1;parent.postMessage(m,"*");}
var seq=0,waits={};
function ask(op,m){return new Promise(function(ok,no){var id=++seq;waits[id]=[ok,no];post(Object.assign({op:op,id:id},m));});}
function text(e){return String(e&&e.message||e);}

// ---- html: a template whose values are escaped; lists are joined; an object in an attribute is written as JSON.
function Safe(s){this.s=s;}Safe.prototype.toString=function(){return this.s;};
var MAP={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"};
function out(v){return v==null||v===false||v===true?"":v instanceof Safe?v.s:Array.isArray(v)?v.map(out).join(""):String(typeof v==="object"?JSON.stringify(v):v).replace(/[&<>"']/g,function(c){return MAP[c];});}
W.html=function(t){var s=t[0];for(var i=1;i<t.length;i++)s+=out(arguments[i])+t[i];return new Safe(s);};
W.raw=function(s){return new Safe(String(s));};

// ---- bring the page to what the view says, touching only what differs
var NS=/^(svg|math)$/i;
function keyOf(n){return n.nodeType===1?n.id||n.getAttribute("key"):null;}
function patch(o,n){
  if(o.nodeType!==1){if(o.data!==n.data)o.data=n.data;return;}
  var i,a,as=n.attributes;
  for(i=0;i<as.length;i++){a=as[i];if(o.getAttribute(a.name)!==a.value)o.setAttribute(a.name,a.value);}
  for(i=o.attributes.length-1;i>=0;i--){a=o.attributes[i];if(!n.hasAttribute(a.name)&&!(a.name==="open"&&o.tagName==="DETAILS"))o.removeAttribute(a.name);}
  var tag=o.tagName;
  if(tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT"){
    if(o.type==="checkbox"||o.type==="radio"){o.checked=n.hasAttribute("checked");return;}
    // What he is typing is his: a field changes under him only when the view's value for it does.
    var v=tag==="TEXTAREA"?n.textContent:tag==="SELECT"?null:n.getAttribute("value");
    if(tag==="SELECT"){kids(o,n);var s=o.querySelector("option[selected]");if(s&&o.__v!==s.value){o.value=s.value;o.__v=s.value;}return;}
    if(v===null)return;
    if(o.__v!==v){o.__v=v;o.value=v;}
    else if(D.activeElement!==o&&o.value!==v&&!o.form)o.value=v;
    return;
  }
  if(!o.hasAttribute("keep"))kids(o,n);
}
function kids(o,n){
  var had=new Map(),c,k;for(c=o.firstChild;c;c=c.nextSibling)if(k=keyOf(c))had.set(k,c);
  var at=o.firstChild,next=n.firstChild;
  while(next){
    var x=next;next=x.nextSibling;k=keyOf(x);var m=null;
    if(k){m=had.get(k)||null;if(m&&m.nodeName!==x.nodeName)m=null;}
    else{for(c=at;c&&!m;c=c.nextSibling)if(!keyOf(c)&&c.nodeName===x.nodeName&&c.nodeType===x.nodeType){m=c;break;}else if(c.nodeType===1&&!keyOf(c)&&x.nodeType===1)break;}
    if(m){if(m===at)at=at.nextSibling;else o.insertBefore(m,at);patch(m,x);if(k)had.delete(k);}
    else{o.insertBefore(x,at);fresh(x);}
  }
  while(at){c=at.nextSibling;o.removeChild(at);at=c;}
}
function fresh(x){if(x.nodeType!==1)return;var l=[x].concat([].slice.call(x.querySelectorAll("input,textarea,select")));l.forEach(function(e){if(e.tagName==="INPUT"||e.tagName==="TEXTAREA")e.__v=e.tagName==="INPUT"?e.getAttribute("value"):e.textContent;});var f=x.matches("[autofocus]")?x:x.querySelector("[autofocus]");if(f)setTimeout(function(){var k=D.getElementById("vc-ask");if(k&&!k.hidden&&k.contains(D.activeElement))return;f.focus();if(f.select&&f.hasAttribute("selectall"))f.select();},0);}
function show(h){var t=D.createElement("template");t.innerHTML=h;kids(root,t.content);}

// ---- the state: the file as the box last said, and Carl's actions still on their way shown on top of it
function recompute(){
  if(!base)return;
  bad=null;
  try{
    var t=base.text;state=K.parse(kind,t);
    pending.forEach(function(p){
      try{var r=K.run(p.name,p.args,kind,t,Object.assign({use:function(a,n,x,change){if(!change)throw new Error("later");}},p.ctx));if(r&&typeof r.then==="function")r.then(null,function(){});else if(r.text!==undefined){t=r.text;state=K.parse(kind,t);}}catch(e){}
    });
  }catch(e){bad=text(e);}
}
function take(s){if(!s||base&&s.v<=base.v)return false;base=s;kind=s.kind;return true;}
var ui={};
var uiT=0;W.ui=ui;
function saveUi(){clearTimeout(uiT);uiT=setTimeout(function(){post({op:"ui",ui:JSON.stringify(ui).slice(0,60000)});},150);}
W.set=function(o){Object.assign(ui,o);for(var k in o)if(o[k]==null)delete ui[k];saveUi();render();};
var queued=0;
function soon(){if(!queued)queued=requestAnimationFrame(function(){queued=0;render();});}
W.refresh=soon;
function stop(title,why,more){root.className="";show('<div class="vc-stop"><b>'+out(title)+"</b><span class=soft>"+out(why)+"</span>"+(more||"")+"</div>");}
function draw(){ // may throw: whoever calls says what then
  if(!root)return;
  var m=spec.manifest||{};
  if(bad!==null){stop((env.file||"Its file")+" can’t be read",bad.charAt(0).toUpperCase()+bad.slice(1)+". Nothing has been changed; fix the file and this comes back by itself.",env.file?'<p style="margin-top:14px"><button open-file>Open the file</button></p>':"");return;}
  if(m.state&&!base)return;
  var h=spec.view?spec.view(state,ui):plain(state);
  root.className=spec.fill?"fill":"";
  show(h==null?"":h instanceof Safe?h.s:String(h));
  place();
  (spec.after||[]).forEach(function(f){f(state,ui);});
}
function render(){
  if(busyDrag){wantRender=true;return;}
  try{draw();if(strip.dataset.why==="run")hideStrip();}catch(e){say2("run","This view failed: "+text(e)+". What you see is from before.");report(e);}
}
function report(e){post({op:"bad",why:text(e)});try{W.dispatchEvent(new ErrorEvent("error",{message:text(e),error:e}));}catch(x){}}

// ---- the app's page: its source taken apart and put to work
function parts(src){
  var d=new DOMParser().parseFromString(src,"text/html"),m=d.querySelector("script#app"),code="",line=0,at=0;
  d.querySelectorAll("script").forEach(function(s){
    if(s.src||s.type&&!/javascript|module/.test(s.type))return;
    var t=s.textContent,i=src.indexOf(t,at);if(i>=0){at=i+t.length;var L=src.slice(0,i).split("\n").length-1;while(line<L){code+="\n";line++;}}
    code+=t;line+=t.split("\n").length-1;code+="\n;";line++;
  });
  var css=[].map.call(d.querySelectorAll("style"),function(s){return s.textContent;}).join("\n");
  d.querySelectorAll("script,style,title,meta,link").forEach(function(s){s.remove();});
  return {manifest:m?JSON.parse(m.textContent):{},code:code,css:css,body:d.body.innerHTML.trim()};
}
function run(p){
  cleanup.splice(0).forEach(function(f){try{f();}catch(e){}});
  var next={manifest:p.manifest,after:[],fill:!!p.manifest.fill,body:p.body},was=spec;spec=next;K.define({});
  var err=null,done=false,on=function(e){if(!done){err=(e.lineno?"line "+e.lineno+": ":"")+String(e.message||"").replace(/^Uncaught /,"");e.preventDefault&&0;}};
  W.addEventListener("error",on,true);
  W.__vcRan=function(){done=true;};
  var s=D.createElement("script");s.textContent="(function(){"+p.code+"\n__vcRan();})()";D.head.appendChild(s);s.remove();
  W.removeEventListener("error",on,true);
  if(!done)throw new Error(err||"its script did not run");
  if(!spec.view&&p.body)spec.view=function(){return raw(p.body);};
  D.getElementById("vc-app-css").textContent=p.css;
  D.title=p.manifest.name||"";
  recompute();draw();
}
var goodT=0;
function apply(src,o){
  o=o||{};var before=good,p;
  if(src===source&&!o.force)return;source=src;clearTimeout(goodT);
  try{p=parts(src);run(p);}
  catch(e){
    var why=text(e);
    if(before){try{run(parts(before));}catch(x){}say2("page","The last change to this app broke it ("+why+"). This is the version before it.");}
    else if(!o.old){ask("good",{}).then(function(r){if(r&&r.text&&r.text!==src&&source===src){good=null;apply(r.text,{old:true,force:true});source=src;say2("page","The last change to this app broke it ("+why+"). This is the version before it.");}else broken(why);},function(){broken(why);});}
    else broken(why);
    report(e);return;
  }
  good=src;if(strip.dataset.why!=="run"&&!o.old)hideStrip();
  if(!o.old)goodT=setTimeout(function(){if(good===src)post({op:"isgood",text:src});},1200);
  post({op:"drew",ms:Math.round(performance.now())});
}
function broken(why){K.define({});spec={manifest:{}};stop("This app does not run",why.charAt(0).toUpperCase()+why.slice(1)+". Its file is untouched.");}
function say2(k,t,calm){strip.dataset.why=k;strip.className=calm?"calm":"";strip.textContent=t;strip.hidden=false;}
function hideStrip(){strip.hidden=true;strip.dataset.why="";}

// ---- what an app calls
W.actions=function(o){K.define(o);};
W.view=function(f){spec.view=f;};
/** What another app's reading action says, for a view: undefined until it is there (or while Carl has not allowed it); the
 *  view is drawn again when it comes and whenever that app changes. */
var seen={};
W.see=function(of,action,args){
  var k=JSON.stringify([of,action,args||{}]),s=seen[k];
  if(!s){if(Object.keys(seen).length>40)seen={};s=seen[k]={of:of,action:action,args:args||{},value:undefined,n:0};post({op:"sees",of:of});look(s);}
  return s.value;
};
function look(s){var n=++s.n;ask("act",{of:s.of,action:s.action,args:s.args,tz:tz}).then(function(r){return r.result;},function(){return undefined;}).then(function(v){if(n!==s.n)return;var was=JSON.stringify(s.value);s.value=v;if(JSON.stringify(v)!==was)soon();});}
function used(of){for(var k in seen)if(!of||seen[k].of===of)look(seen[k]);}
W.after=function(f){(spec.after=spec.after||[]).push(f);};
function own(f){cleanup.push(f);}
W.every=function(ms,f){var t=setInterval(function(){if(!D.hidden)(f||soon)();},ms);own(function(){clearInterval(t);});};
/** f(ms since the last, now) for each drawn frame, only while the page can be seen. */
W.frame=function(f){
  var on=true,seen=true,last=0,id=0,io=new IntersectionObserver(function(es){seen=es[es.length-1].isIntersecting;if(seen&&on&&!id)go();});
  function step(t){id=0;if(!on||!seen||D.hidden)return;var d=last?Math.min(100,t-last):16;last=t;try{f(d,t);}catch(e){on=false;say2("run","This view failed: "+text(e)+".");report(e);return;}go();}
  function go(){if(!id)id=requestAnimationFrame(step);}
  function vis(){last=0;if(!D.hidden)go();}
  io.observe(root);D.addEventListener("visibilitychange",vis);go();
  own(function(){on=false;io.disconnect();cancelAnimationFrame(id);D.removeEventListener("visibilitychange",vis);});
};
W.on=function(ev,sel,f){
  if(typeof sel==="function"){W.addEventListener(ev,sel);own(function(){W.removeEventListener(ev,sel);});return;}
  var cap=/^(focus|blur|scroll|mouseenter|mouseleave|load)$/.test(ev),hit=null,h=function(e){if(cap)hit=e.target.closest&&e.target.closest(sel);if(hit&&root.contains(hit))f(hit,e);};
  // (what was pressed is settled before anything handles it: an action's render may turn a button into its neighbour)
  var see=function(e){hit=e.target.closest&&e.target.closest(sel);};
  if(!cap){D.addEventListener(ev,see,true);own(function(){D.removeEventListener(ev,see,true);});}
  D.addEventListener(ev,h,cap?true:ev==="wheel"||ev==="touchmove"?{passive:false}:false);own(function(){D.removeEventListener(ev,h,cap);});
};
var typing=function(){var a=D.activeElement;return !!a&&(/^(TEXTAREA|SELECT)$/.test(a.tagName)||a.tagName==="INPUT"&&!/^(checkbox|radio|range|button)$/.test(a.type)||a.isContentEditable);};
W.keys=function(m){var h=function(e){if(typing()||e.ctrlKey||e.metaKey||e.altKey)return;var f=m[e.key]||m[e.key.toLowerCase()];if(f){e.preventDefault();f(e);}};D.addEventListener("keydown",h);own(function(){D.removeEventListener("keydown",h);});};
/** Press, move, let go: h.start(d) (false: not this one), h.move(d), h.end(d), h.cancel(d); a press that does not move is h.click(el, e).
 *  d: {el, x, y, x0, y0, dx, dy, e, data, over(selector)}. Escape cancels. Nothing is redrawn under the pointer meanwhile. */
W.drag=function(sel,h){
  W.on("pointerdown",sel,function(el,e){
    if(e.button!==0||busyDrag||e.target.closest("input,select,textarea,[nodrag]"))return;
    var d={el:el,target:e.target,x:e.clientX,y:e.clientY,x0:e.clientX,y0:e.clientY,dx:0,dy:0,e:e,data:null,moved:false,over:function(s){return D.elementsFromPoint(d.x,d.y).map(function(x){return x.closest(s);}).find(Boolean)||null;}},live=false,box=null,timer=0;
    if(h.start&&h.start(d)===false)return;
    try{el.setPointerCapture&&e.target.setPointerCapture(e.pointerId);}catch(x){}
    for(box=el;box&&box!==D.body;box=box.parentElement)if(box.scrollHeight>box.clientHeight+4&&/auto|scroll/.test(getComputedStyle(box).overflowY))break;
    if(box===D.body)box=null;
    function mv(ev){d.x=ev.clientX;d.y=ev.clientY;d.dx=d.x-d.x0;d.dy=d.y-d.y0;d.e=ev;if(!live){if(Math.hypot(d.dx,d.dy)<4)return;live=true;d.moved=true;busyDrag=true;if(box)timer=setInterval(edge,30);if(h.lift)h.lift(d);}if(h.move)h.move(d);}
    function edge(){var r=box.getBoundingClientRect(),v=d.y<r.top+24?-1:d.y>r.bottom-24?1:0;if(v){var b=box.scrollTop;box.scrollTop+=v*9;if(box.scrollTop!==b){d.y0-=box.scrollTop-b;d.dy=d.y-d.y0;if(h.move)h.move(d);}}}
    function off(){D.removeEventListener("pointermove",mv,true);D.removeEventListener("pointerup",up,true);D.removeEventListener("pointercancel",no,true);D.removeEventListener("keydown",esc,true);clearInterval(timer);busyDrag=false;}
    function up(ev){off();if(live){if(h.end)h.end(d);}else if(h.click)h.click(el,ev,d);if(wantRender){wantRender=false;soon();}}
    function no(){off();if(live&&h.cancel)h.cancel(d);wantRender=false;soon();}
    function esc(ev){if(ev.key==="Escape"){ev.preventDefault();ev.stopPropagation();no();}}
    D.addEventListener("pointermove",mv,true);D.addEventListener("pointerup",up,true);D.addEventListener("pointercancel",no,true);D.addEventListener("keydown",esc,true);
  });
};
var sayT=0;
// data-offer="box:apps.undo"
W.say=function(t,o){o=o||{};toast.replaceChildren(D.createTextNode(t));if(o.undo){var b=D.createElement("button");b.textContent="Undo";b.onclick=function(){toast.hidden=true;app.undo(o.undo===true?null:o.undo);};toast.append(b);}toast.hidden=false;clearTimeout(sayT);sayT=setTimeout(function(){toast.hidden=true;},o.ms||(o.undo?7000:4500));};
var T=function(o){return new Intl.DateTimeFormat("en-US",o);},ft=T({hour:"numeric",minute:"2-digit"}),fd=T({weekday:"short",month:"short",day:"numeric"});
W.fmt={
  time:function(ms){return ft.format(ms);},date:function(ms){return fd.format(ms);},
  span:function(ms){var m=Math.round(ms/6e4);return m<1?Math.max(0,Math.round(ms/1e3))+" s":m<60?m+" min":m<1440?Math.floor(m/60)+" h"+(m%60?" "+m%60+" min":""):Math.round(m/1440)+" days";},
  ago:function(ms){var d=Date.now()-ms;return d<45e3?"just now":fmt.span(d)+" ago";},num:function(n){return Number(n).toLocaleString("en-US");}
};
var webOn=null;
W.app={
  get state(){return state;},get file(){return env&&env.file;},get page(){return env&&env.page;},get source(){return source;},get where(){return env&&env.where;},
  do:function(name,args){
    var p={name:name,args:args||{},ctx:{now:Date.now(),seed:1+Math.floor(Math.random()*2147483000),who:"carl",tz:tz}};
    if(K.changes(name)){pending.push(p);recompute();render();}
    return ask("act",{action:name,args:p.args,now:p.ctx.now,seed:p.ctx.seed,tz:tz}).then(function(r){
      pending=pending.filter(function(x){return x!==p;});take(r.state);recompute();render();app.last=r.id;return r.result;
    },function(e){pending=pending.filter(function(x){return x!==p;});recompute();render();throw e;});
  },
  /** Asked of the state on screen, at once (no trip to the box). */
  read:function(name,args){var r=K.run(name,args||{},kind,pending.length?K.print(kind,state):base?base.text:null,{now:Date.now(),seed:1,who:"carl",use:function(){throw new Error(name+" asks another app: use app.do");}});return r.result;},
  undo:function(id){return ask("undo",{undo:id||null}).then(function(r){take(r.state);recompute();render();say("Undone");return true;},function(e){say(text(e).replace(/^./,function(c){return c.toUpperCase();}));return false;});},
  of:function(name){return {do:function(a,x){return ask("act",{of:name,action:a,args:x||{},tz:tz}).then(function(r){return r.result;});},read:function(a,x){return this.do(a,x);}};},
  open:function(path,o){return ask("open",{path:path,opts:o||null});},
  ask:function(t){return ask("agent",{text:t,ui:JSON.stringify(ui).slice(0,2000)});},
  // Web pages in tiles (a declaration with "web": true): tabs [{id, url, title, seen}], on(fn) when they change.
  web:{tabs:[],open:function(u){return ask("web",{do:"open",url:u});},close:function(id){return ask("web",{do:"close",tile:id});},act:function(id,what){return ask("web",{do:what,tile:id});},on:function(f){webOn=f;if(app.web.tabs.length)f(app.web.tabs);}},
  bytes:function(name){return ask("bytes",{name:name}).then(function(r){return r.buf;});},
  describe:function(){return K.describe();},last:0
};
// Ctrl+K: ask the agent about this app, or tell it what to change here; it uses the same actions, so it can be undone.
function asking(){
  var f=D.getElementById("vc-ask");
  if(f&&!f.dataset.on){f.hidden=!f.hidden&&f.contains(D.activeElement);if(!f.hidden)f.elements[0].focus();return;}
  if(f)return;
  f=D.createElement("form");f.id="vc-ask";f.innerHTML='<input aria-label="Ask the agent" placeholder="Ask, or say what to change" maxlength="2000" autocomplete="off"><p hidden></p>';D.body.append(f);
  var i=f.elements[0],p=f.lastChild;i.focus();
  f.onkeydown=function(e){e.stopPropagation();if(e.key==="Escape"){f.hidden=true;return;}if(e.key!=="Enter"||f.dataset.on||!i.value.trim())return;e.preventDefault();
    f.dataset.on="1";p.hidden=false;p.textContent="Working on it…";
    var slow=setTimeout(function(){p.textContent="Still working on it. It stops by itself when no answer comes.";},75000);
    app.ask(i.value).then(function(t){i.value="";p.textContent=t||"Done.";},function(x){p.textContent=text(x);}).then(function(){clearTimeout(slow);delete f.dataset.on;});};
}
// A click, a submit, a change → an action
function values(el){
  var a={};try{var w=el.getAttribute("with");if(w)Object.assign(a,JSON.parse(w));}catch(e){}
  var one=function(f){if(!f.name||f.disabled)return;var v=f.type==="checkbox"?f.checked:f.type==="radio"?(f.checked?f.value:undefined):/^(number|range)$/.test(f.type)?(f.value===""?null:+f.value):f.value;if(v!==undefined)a[f.name]=v;};
  if(el.tagName==="FORM")[].forEach.call(el.elements,one);else if(/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName))one(el);
  return a;
}
function go(el){
  var s=el.getAttribute("set"),d=el.getAttribute("do");
  if(s){try{W.set(JSON.parse(s));}catch(e){}}
  if(!d)return;
  var a=values(el);Object.keys(a).forEach(function(k){if(a[k]===null||a[k]===""&&el.tagName==="FORM"&&!el.elements[k].hasAttribute("blank"))delete a[k];});
  W.app.do(d,a).then(function(r){
    if(el.tagName==="FORM"&&!el.hasAttribute("stay")){el.reset();}
    if(typeof r==="string"&&r)say(r,{undo:W.app.last});
  },function(e){say(text(e).replace(/^./,function(c){return c.toUpperCase();}));});
}
// data-offer="box:apps.do"
D.addEventListener("click",function(e){
  var el=e.target.closest&&e.target.closest("[do],[set],[open-file]");if(!el||!root.contains(el)||/^(FORM|INPUT|SELECT|TEXTAREA)$/.test(el.tagName))return;
  if(el.hasAttribute("open-file")){W.app.open(env.file,{as:"text"});return;}
  e.preventDefault();go(el);
});
// (The frame may not submit forms, so a form is sent here: its button, or Enter in a field.)
W.send=function(f){if(!f.reportValidity())return;if(f.hasAttribute("do")||f.hasAttribute("set"))go(f);f.dispatchEvent(new CustomEvent("sent",{bubbles:true}));};
// data-offer="box:apps.do"
D.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("button");if(b&&b.form&&b.type==="submit"&&!b.hasAttribute("do")&&!b.hasAttribute("set")){e.preventDefault();send(b.form);}});
D.addEventListener("change",function(e){var el=e.target;if(/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)&&el.hasAttribute("do"))go(el);});
D.addEventListener("keydown",function(e){
  if(e.key.toLowerCase()==="k"&&(e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey){e.preventDefault();asking();return;}
  if(e.key==="z"&&(e.ctrlKey||e.metaKey)&&!e.shiftKey&&!typing()){e.preventDefault();W.app.undo();}
  if(e.key==="Escape")shut();
  if(e.key==="Enter"&&!e.isComposing&&e.target.form&&(e.target.tagName==="TEXTAREA"?e.ctrlKey||e.metaKey:e.target.tagName==="INPUT")){e.preventDefault();send(e.target.form);}
});
// ---- a small panel beside something: <div pop="#x" close='{"edit":null}'>
function pop(){return root.querySelector("[pop]");}
function place(){
  var p=pop();if(!p)return;var a=null;try{a=root.querySelector(p.getAttribute("pop"));}catch(e){}
  var w=p.offsetWidth,h=p.offsetHeight,x=(innerWidth-w)/2,y=Math.max(8,(innerHeight-h)/3);
  if(a){var r=a.getBoundingClientRect();if(r.width||r.height){
    if(r.right+8+w<innerWidth)x=r.right+8;else if(r.left-8-w>0)x=r.left-8-w;else x=Math.min(Math.max(8,r.left),innerWidth-w-8);
    var side=x>=r.right||x+w<=r.left;y=side?Math.min(Math.max(8,r.top-6),innerHeight-h-8):r.bottom+6+h<innerHeight?r.bottom+6:Math.max(8,r.top-h-6);}}
  p.style.left=Math.max(8,Math.min(x,innerWidth-w-8))+"px";p.style.top=Math.max(8,Math.min(y,innerHeight-h-8))+"px";
}
function shut(){var p=pop();if(!p||!p.hasAttribute("close"))return false;var ev=new CustomEvent("shut",{cancelable:true,bubbles:true});if(!p.dispatchEvent(ev))return true;W.set(JSON.parse(p.getAttribute("close")));return true;}
D.addEventListener("pointerdown",function(e){var p=pop();if(p&&!p.contains(e.target)&&!toast.contains(e.target)&&shut()){e.stopPropagation();e.preventDefault();var no=function(x){x.stopPropagation();x.preventDefault();};document.addEventListener("click",no,true);setTimeout(function(){D.removeEventListener("click",no,true);},350);}},true);
addEventListener("resize",place);
// ---- a list put in order by hand: <ul sort="move"><li key="…">: runs move {id, to}
function sorting(){
  var keep=cleanup;cleanup=[];
  W.drag("[sort]>[key]",{lift:function(d){d.el.classList.add("lifted");},move:function(d){
    var l=d.el.parentElement,items=[].slice.call(l.children).filter(function(x){return x.hasAttribute("key");});items.forEach(function(x){x.classList.remove("gap","gapafter");});
    var to=items.findIndex(function(x){var r=x.getBoundingClientRect();return d.y<r.top+r.height/2;});if(to<0)to=items.length;d.data=to;
    if(to<items.length)items[to].classList.add("gap");else items[items.length-1].classList.add("gapafter");
  },end:function(d){clear(d);var l=d.el.parentElement,items=[].slice.call(l.children).filter(function(x){return x.hasAttribute("key");}),from=items.indexOf(d.el),to=d.data>from?d.data-1:d.data;if(d.data!=null&&to!==from)W.app.do(l.getAttribute("sort"),{id:d.el.getAttribute("key"),to:to}).catch(function(e){say(text(e));});},cancel:clear});
  function clear(d){[].forEach.call(d.el.parentElement.children,function(x){x.classList.remove("gap","gapafter","lifted");});}
  cleanup=keep;
}
// ---- an app with no view of its own: its state, and its actions as forms
function plain(s){
  var m=spec.manifest||{},acts=K.describe().filter(function(a){return a.changes;});
  var val=function(v,deep){
    if(v===null||v===undefined||typeof v!=="object")return out(v===true?"yes":v===false?"no":v);
    if(Array.isArray(v)){if(!v.length)return '<span class="soft">none</span>';
      if(v.every(function(x){return x&&typeof x==="object"&&!Array.isArray(x);})){var ks=[];v.forEach(function(x){Object.keys(x).forEach(function(k){if(k!=="id"&&ks.indexOf(k)<0)ks.push(k);});});ks=ks.slice(0,6);return "<table><tr>"+ks.map(function(k){return "<th>"+out(k)+"</th>";}).join("")+"</tr>"+v.slice(-50).map(function(x){return "<tr>"+ks.map(function(k){return "<td>"+val(x[k],1)+"</td>";}).join("")+"</tr>";}).join("")+"</table>";}
      return out(v.slice(-50).join(", "));}
    return deep?out(JSON.stringify(v).slice(0,120)):"<table>"+Object.keys(v).slice(0,60).map(function(k){return "<tr><td class=soft>"+out(k)+"</td><td>"+val(v[k],1)+"</td></tr>";}).join("")+"</table>";
  };
  var type=function(t){return /^number/.test(t)?"number":/^time/.test(t)?"datetime-local":/^yes/.test(t)?"checkbox":"text";};
  return raw("<h1>"+out(m.name||"")+"</h1>"+(m.about?"<p class=soft>"+out(m.about)+"</p>":"")+
    acts.map(function(a){var ks=Object.keys(a.args);return '<form do="'+out(a.name)+'" class="row" style="margin:6px 0">'+ks.map(function(k){return '<input name="'+out(k)+'" type="'+type(a.args[k])+'" placeholder="'+out(k)+'" title="'+out(a.args[k])+'"'+(/^\w[\w\/]*\?/.test(a.args[k])||type(a.args[k])==="checkbox"?"":" required")+">";}).join("")+'<button title="'+out(a.about)+'">'+out(a.name.replace(/([A-Z])/g," $1").replace(/^./,function(c){return c.toUpperCase();}))+"</button></form>";}).join("")+
    (s==null?"":"<h2>Now</h2>"+val(kind==="json"?s:kind==="text"?{text:s.text.slice(0,2000)}:{})));
}
// ---- the window that shows it
addEventListener("message",function(e){
  var m=e.data;if(e.source!==parent||!m||m[A]!==1)return;
  if(m.id&&waits[m.id]){var w=waits[m.id];delete waits[m.id];m.error!==undefined?w[1](new Error(m.error)):w[0](m.value);return;}
  if(m.ev==="env"){var first=!env;env=m;if(first&&m.ui){try{Object.assign(ui,JSON.parse(m.ui));}catch(x){}}if(m.state)take(m.state);if(m.source!=null)apply(m.source);}
  else if(m.ev==="state"){if(m.error!==undefined){say2("state",m.error.charAt(0).toUpperCase()+m.error.slice(1)+".");return;}if(strip.dataset.why==="state")hideStrip();if(take(m.state)){recompute();render();}}
  else if(m.ev==="web"){var was=app.web.tabs;app.web.tabs=m.tabs.map(function(t){t.seen=was.some(function(x){return x.url===t.url&&x.title===t.title;});return t;});if(webOn)webOn(app.web.tabs);render();}
  else if(m.ev==="used")used(m.app);
  else if(m.ev==="source"){if(m.draft)draft(m.source);else{drafting=false;if(strip.dataset.why==="draft")hideStrip();apply(m.source,{force:source!==m.source||spec.draft});}}
});
// A page still being written: as soon as its actions are whole it works, with the plain view; then with its own.
var drafting=false,lastDraft="";
function draft(src){
  drafting=true;var ends=(src.match(/<\/script>/g)||[]).length,k=ends+"|"+/<\/script>\s*$/.test(src);if(k===lastDraft||!ends)return;lastDraft=k;
  var cut=src.slice(0,src.lastIndexOf("<"+"/script>")+9);
  try{var p=parts(cut);if(!p.manifest.name)return;
    // (a new app has no file yet: it is drawn on the state it would begin with)
    if(!base&&p.manifest.state&&!/^box:/.test(p.manifest.state)){kind=/\.(geo)?json$/i.test(p.manifest.state)?"json":"text";base={v:-1,text:null,kind:kind,missing:true};}
    run(p);spec.draft=true;say2("draft","Being written…",true);post({op:"drew",draft:ends});}catch(e){}
}
function size(){var b=root.getBoundingClientRect(),h=Math.ceil(b.height+(strip.hidden?0:strip.offsetHeight));if(h)parent.postMessage({type:${JSON.stringify(HTML_SIZE_MSG)},h:h,fill:!!spec.fill,frame:spec.manifest&&spec.manifest.height?"height="+spec.manifest.height:""},"*");}
D.addEventListener("DOMContentLoaded",function(){
  D.body.innerHTML='<div id="vc-strip" hidden></div><div id="app"></div><div id="vc-say" role="status" hidden></div>';
  root=D.getElementById("app");strip=D.getElementById("vc-strip");toast=D.getElementById("vc-say");
  sorting();new ResizeObserver(size).observe(root);
  addEventListener("pointerdown",function(){W.focus();});
  var n=0,t=setInterval(function(){if(env||++n>60)clearInterval(t);else post({op:"hello"});},250);post({op:"hello"});
});
})();`;

/** The document of every app's frame: the same for all, so a change to an app never loads a new one. */
export function appShell(theme: PageTheme): string {
  const csp = `<meta http-equiv="Content-Security-Policy" content="${HTML_CSP}">`;
  return `<!doctype html><html><head><meta charset="utf-8">${csp}${pageThemeHead(theme)}${PAGE_COMPAT}<style>${BASE_CSS}</style><style id="vc-app-css"></style>${liveScript()}<script>${KERNEL}\n${BASE_JS}</script></head><body></body></html>`;
}
