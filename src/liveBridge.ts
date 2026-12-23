// Live pages: a vault .html page (viewer, inline in a chat, phone) is a sandboxed iframe (scripts, no same-origin,
// no network) that can still be an app. It DECLARES what it needs, Carl grants it once, and it then talks to the box
// through the host app by postMessage, with a short-lived scoped token the box checks on every call.
//
//   page:  <meta name="vc-capabilities" content="ask, mic">       (also: tool:<name or glob>, step 2)
//          vc.fetch(path, init)   → Promise<Response>   the box's own routes, through the host; the box allows only
//                                   what the granted capabilities cover (token scope), nothing else
//          vc.ask(prompt, {system?}) → { [Symbol.asyncIterator] (text deltas), text(), cancel() }
//                                   sugar over vc.fetch + the box's /api/v1/side protocol: an EPHEMERAL read-only
//                                   side session (like Ctrl+L): no chat, no conversation, no writes
//          vc.tool(name, {query?, json?, body?, headers?}) → Promise<Response>   (cap: tool:<name or glob>) a registered box tool,
//                                   e.g. vc.tool("voice-lab.tts", {json:{engine,text}}) → audio; voice-lab.{engines,tts,stt,voices}
//          vc.mic({mimeType?})    → Promise<{ stop(): Promise<Blob>, cancel(), ondata, mimeType }>   (cap: mic)
//          vc.play(blobOrUrl), vc.caps (granted), vc.theme {mode, vars}, vc.size {w,h}, vc.ready, vc.path
//          vc.services [{name, description}] (granted, and those every page has), vc.refused [names no registry knows],
//          vc.service(name) → that service's vc function (ask → vc.ask, mic → vc.mic, voice-lab → vc.tool, theme →
//                                   vc.onTheme, state → vc.state, log → vc.log, converse → vc.converse, catalog → vc.catalog), null when it is not granted. Services: src/liveServices.ts
//          vc.state.get(key?) → Promise<value | {key: value}>, vc.state.set(key, value) → Promise<seq> (null removes),
//          vc.state.subscribe(fn(state, seq)) → unsubscribe   (cap: state) the page's own state, records in the box's one
//                                   log: every view of the page (viewer, chat, phone) shows the same; fn runs at once, then on each change
//          vc.log(record) (= vc.log.append) → Promise<seq>   (cap: log) a record of what the page did, in the same log
//          vc.converse.start(text) (= vc.converse(text)) → Promise<{ok, convId}>   (cap: converse) a new chat in Carl's chat
//                                   list, `text` its first message (marked as the page's); vc.converse.send(convId, text)
//                                   → Promise<{ok, convId}> into a chat that exists; vc.converse.list() → Promise<rows>
//                                   (the chat list); vc.converse.read(convId, {after?}) → Promise<{events, next}> (its
//                                   records after `after`, the box's log). src/pluginConverse.ts
//          vc.catalog() → Promise<{services, plugins}>   (cap: catalog) every registered service {name, description,
//                                   supplier, grantable, always, call} and the vault's plugins {id, name, mount, needs,
//                                   refused} (pages with a vc-capabilities / vc-mount manifest). src/pluginCatalog.ts
//          vc.speak(text) → Promise<{stopped}> (.started → {at, words})   (every page) said aloud in Carl's voice
//                                   (server/voiceBrain.ts speakText), in call order, played by the app (no click);
//                                   vc.speak.stop() stops it and drops the rest; vc.speak.busy()
//          vc.media(name) → Promise<blob: URL>   (every page) a file from the page's folder, whenever the script asks
//          vc.chat.subscribe(fn) → unsubscribe   (every page) the chat it is shown with, as it streams (src/pageChat.ts)
//          vc.offer({name?, state: {n: {description, read}}, actions: {n: {description, args, run}}, events: {n: {description}}})
//                                   → {emit(event, payload)}   (every live page, no grant) what the page offers the agent:
//                                   the same contract as a plugin's api.offer (src/pluginOffers.ts). The host registers it
//                                   under the page's vault path while the frame is open, so PluginRead / PluginAct read and
//                                   run it and its events show up live; reads and actions run in the page (postMessage).
//   host:  installLiveBridge(host) once; an iframe takes part by `data-vc-live="<vault path>"`. The host asks the box for
//          the page's manifest + content hash, asks Carl once (remembered per path + hash; a changed page asks again),
//          has the box mint the token, and answers only that iframe's window (event.source, origin "null").

import { PAGE_INPUT_KEY, PAGE_INPUT_LIMITS, inputRecorderJs } from "./pageInput";
import { PAGE_REPORT_KEY, pageReportJs } from "./pageReport";
import { noteFollowing, noteMic, notePlayed, notePrompt, noteRequests, noteSpeaking } from "./livePagesState";
import { dropDrawnSoon, setDrawn } from "./voiceGate";
import type { PageChatEvent } from "./pageChat";
import { pageFunctions, readNeed, serviceNamed, serviceOfCap, servicesFor, toolAllowed } from "./liveServices";
import { pluginIdOf } from "./pluginSupervisor";
import { OFFER_TIMEOUT_MS, declareOffers, markPageMounted, type Offers, type OffersHandle } from "./pluginOffers";

/** Every message either way carries this marker. */
export const LIVE = "vc-live";
export const LIVE_ATTR = "data-vc-live";
/** The box plugins' drafts this app's windows try ({"box/<name>": version}); src/changeReady.ts provides it. */
let boxTriesOf: () => Record<string, string> = () => ({});
export function provideBoxTries(fn: () => Record<string, string>): void {
  boxTriesOf = fn;
}

export const LIVE_LIMITS = {
  asksPerMinute: 20,
  concurrentFetch: 6,
  promptChars: 20_000,
  systemChars: 8_000,
  /** The most reply text one ask streams to the page. */
  replyChars: 100_000,
  requestBytes: 8 * 1024 * 1024,
  responseBytes: 32 * 1024 * 1024,
  micSeconds: 120,
  micChunkBytes: 1024 * 1024,
  tokenSeconds: 900,
} as const;

/** Carl's input in a page, recorded by the page script itself (no code in the page needed) under this state key: the
 *  page's form fields now and his last clicks, picks, typing, keys and drags (PluginRead {plugin: <page>} reads it,
 *  `wait` follows it). src/pageInput.ts, shared with the viewer's web pages. */
export { PAGE_INPUT_KEY, PAGE_INPUT_LIMITS };
/** What the page threw and drew where Carl sees it, reported by the page script itself (src/pageReport.ts). */
export { PAGE_REPORT_KEY };

/** The CSS variables the app defines (src/App.css): a page's `vc.theme.vars` (HSL triples) and `--name` on its root. */
export const LIVE_THEME_VARS = [
  "background", "foreground", "card", "card-foreground", "popover", "popover-foreground", "primary", "primary-foreground",
  "secondary", "secondary-foreground", "muted", "muted-foreground", "accent", "accent-foreground", "destructive",
  "destructive-foreground", "border", "input", "ring", "radius",
] as const;

/** The most grant entries (and, separately, refused names) one manifest yields. */
const MANIFEST_MAX = 20;

/**
 * What a page declares (`<meta name="vc-capabilities" content="ask, mic">`), read against the service registry
 * (src/liveServices.ts): `caps`, the grant entries of registered services (normalised, deduped, sorted; ask, mic,
 * persist, tool:<name or glob> exactly as before, plus the registered names such as `voice-lab`), and `refused`, the
 * service names no registry entry knows (dropped from the grant; the page sees them as vc.refused).
 */
export function parseLiveNeeds(html: string): { caps: string[]; refused: string[] } {
  const out = new Set<string>();
  const refused = new Set<string>();
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\bname\s*=\s*["']?vc-capabilities["']?(?=[\s>/"'])/i.test(tag)) continue;
    const c = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    for (const raw of (c?.[1] ?? c?.[2] ?? "").split(/[\s,]+/)) {
      const need = readNeed(raw.trim().toLowerCase());
      if (need && "cap" in need) out.add(need.cap);
      else if (need && "refused" in need && refused.size < MANIFEST_MAX) refused.add(need.refused);
      if (out.size >= MANIFEST_MAX) break;
    }
  }
  return { caps: [...out].sort(), refused: [...refused].sort() };
}

/** The grant entries a page declares (parseLiveNeeds' caps); none = not a live page. */
export function parseLiveManifest(html: string): string[] {
  return parseLiveNeeds(html).caps;
}

/** Whether a page declares services at all (granted or refused). Every vault page gets window.vc whether or not it
 *  does (pageIsLive): this only tells a page with a manifest (a plugin, src/pluginCatalog.ts) from one without. */
export function declaresServices(html: string): boolean {
  const n = parseLiveNeeds(html);
  return n.caps.length > 0 || n.refused.length > 0;
}

/** Whether a page in a frame gets window.vc (a global `vc` too) and so its state, log and the record of Carl's input:
 *  every page inside the vault, the viewer's and a chat's inline copy alike, declared or not. */
export function pageIsLive(path: string | null | undefined, vault: string | null | undefined): boolean {
  return insideVault(path, vault);
}

export { toolAllowed };

/**
 * Where a page's code runs (`<meta name="vc-mount" content="in-process">`): "iframe", the default and every page
 * written so far (a sandboxed frame, window.vc through the bridge above); "in-process", the page's module is loaded
 * into the app itself and its `mount(el, api)` called (src/mountHost.ts), inside an error boundary. A word no host
 * knows is the default.
 */
export const LIVE_MOUNTS = ["iframe", "in-process"] as const;
export type LiveMount = (typeof LIVE_MOUNTS)[number];
export function parseLiveMount(html: string): LiveMount {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\bname\s*=\s*["']?vc-mount["']?(?=[\s>/"'])/i.test(tag)) continue;
    const c = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    const word = (c?.[1] ?? c?.[2] ?? c?.[3] ?? "").trim().toLowerCase();
    return (LIVE_MOUNTS as readonly string[]).includes(word) ? (word as LiveMount) : "iframe";
  }
  return "iframe";
}

/** One line per grant entry, for the grant prompt: the registered service's description. */
export function describeCap(cap: string): string {
  return (serviceOfCap(cap) ?? serviceNamed(cap))?.description ?? `Use ${cap.startsWith("tool:") ? `the tool ${cap.slice(5)}` : cap}`;
}

export const LIVE_REQUEST_HEADERS = ["content-type", "accept"];

/** Whether a viewer file is inside the vault (a relative path, or an absolute one under it, no `..`): only those pages get window.vc. */
export function insideVault(path: string | null | undefined, vault: string | null | undefined): boolean {
  if (!path) return false;
  const p = path.replace(/\\/g, "/");
  if (p.split("/").includes("..")) return false;
  if (!/^([a-zA-Z]:)?\//.test(p)) return true;
  const v = (vault ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  return !!v && p.toLowerCase().startsWith(v.toLowerCase() + "/");
}

/** A viewer path as the box names it: relative to the vault (an absolute path under it loses the vault's prefix). */
export function vaultRelative(path: string, vault: string | null | undefined): string {
  const p = path.replace(/\\/g, "/");
  const v = (vault ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  return v && p.toLowerCase().startsWith(v.toLowerCase() + "/") ? p.slice(v.length + 1) : p;
}

/** The text a page's ask becomes on the box: who is asking (the page), what it wants of the reply, then the prompt. */
export function liveAskText(page: string, system: string, prompt: string): string {
  return (
    `<live-page path=${JSON.stringify(page)}>An interactive page in Carl's vault asks you something through its own UI; your reply goes to that page, not to Carl's chat. ` +
    `You can read but not change anything. Answer the prompt directly.${system.trim() ? `\nThe page's instructions: ${system.trim()}` : ""}</live-page>\n\n${prompt}`
  );
}

/** The host app's only need: a JSON POST to the box (authenticated as the app). */
export type LiveHost = {
  post(path: string, body: unknown): Promise<{ status: number; json: any }>;
  /** Writes a page's own data file (vault-relative path) and tells whoever else shows it; follows its changes (vc.file). */
  writeFile?(path: string, text: string): Promise<void>;
  onFile?(path: string, fn: () => void): () => void;
  /** A vault file's bytes (vault-relative path): vc.media. Absent: a host with no files for pages. */
  readFile?(path: string): Promise<Uint8Array | null>;
  /** Follow a chat as it is shown (null: the one active now): vc.chat.subscribe (src/pageChat.ts). Returns the undo. */
  chat?(conv: string | null, fn: (e: PageChatEvent) => void): () => void;
  /** A page reads that chat aloud (null: the active one): the box answers it without thinking first, for a while. */
  spoken?(conv: string | null): void;
  /** A page reading that chat aloud says a piece now ({add, ms}) or the reply ended ({end, text}): the chat's captions
   *  and the reply's heard-only record (server/engine said()). */
  said?(conv: string | null, b: { add?: string; ms?: number; end?: "done" | "cut"; text?: string }): void;
};

/** The frame's attribute naming the chat it is shown in (an inline page); none: the active chat (the viewer). */
export const LIVE_CONV_ATTR = "data-vc-conv";
/** The most bytes one vc.media file brings (as a handed-off video, src/inlineHtml.ts MEDIA_HANDOFF_MAX). */
export const MEDIA_MAX_BYTES = 50 * 1024 * 1024;
const MEDIA_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", avif: "image/avif",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", m4a: "audio/mp4",
  json: "application/json", txt: "text/plain", csv: "text/csv", md: "text/markdown",
};
/** The most text a page writes to its file at once. */
const FILE_MAX = 5_000_000;
/** The files a page was given: what the note names, then what its own meta names. */
export const FILE_ATTR = "data-vc-file";
export function ownFiles(f: { getAttribute(k: string): string | null; srcdoc?: string }): string[] {
  const given = f.getAttribute(FILE_ATTR), meta = /<meta\s+name=["']vc-file["']\s+content=["']([^"']+)["']/i.exec(f.srcdoc ?? "")?.[1];
  return [...new Set([given, ...(meta ?? "").split(",").map((x) => x.trim())].filter((x): x is string => !!x))];
}
/** A page's file by its name relative to the page (its folder or below; never climbing out), as a vault path; else null. */
export function pageFilePath(page: string, ref: string): string | null {
  const r = ref.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!r || r.length > 500 || r.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(r) || r.split("/").some((seg) => seg === ".." || seg === "")) return null;
  const dir = page.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
  return dir ? `${dir}/${r}` : r;
}

// ---------------------------------------------------------------------------------------------------------------
// The page side: window.vc. Plain script (no build step), injected first in <head> of a page that declares capabilities.

const PAGE_SCRIPT = String.raw`(function(){
if(window.vc)return;
var M=${JSON.stringify(LIVE)},FNS=${JSON.stringify(pageFunctions())},seq=0,wait={},themeFns=[],sizeFns=[],readyFn,helloTimer,tries=0;
var ready=new Promise(function(r){readyFn=r;}),flushInput=function(){},KEY=${JSON.stringify(PAGE_INPUT_KEY)};
var vc={path:"",caps:[],services:[],refused:[],theme:{mode:"dark",vars:{}},size:{w:innerWidth,h:innerHeight},ready:ready,live:false};
function post(m,tr){m[M]=1;parent.postMessage(m,"*",tr||[]);}
function call(m,tr,on){var id=++seq;m.id=id;wait[id]=on;post(m,tr);return id;}
function apply(m){
  vc.live=true;vc.path=m.path||vc.path;vc.caps=m.caps||[];vc.services=m.services||[];vc.refused=m.refused||[];
  if(m.mode){vc.theme.mode=m.mode;}
  if(m.vars){vc.theme.vars=m.vars;var s=document.documentElement.style;for(var k in m.vars)s.setProperty("--"+k,m.vars[k]);}
  if(m.w){vc.size.w=m.w;vc.size.h=m.h;}
  clearInterval(helloTimer);readyFn(vc);flushInput();
  for(var i=0;i<themeFns.length;i++)try{themeFns[i](vc.theme);}catch(e){}
  for(var j=0;j<sizeFns.length;j++)try{sizeFns[j](vc.size);}catch(e){}
}
addEventListener("message",function(e){
  var m=e.data;if(e.source!==parent||!m||m[M]!==1)return;
  if(m.ev==="env"){apply(m);return;}
  if(m.ev==="offer-call"){runOffer(m);return;}
  var f=wait[m.id];if(f)f(m);
});
var offerFns=null,offerSeq=0;
function plainOut(v){try{return v===undefined?null:JSON.parse(JSON.stringify(v));}catch(x){return String(v);}}
function runOffer(m){
  var own=function(o,k){return o&&Object.prototype.hasOwnProperty.call(o,k)?o[k]:null;};
  var e=offerFns?(m.kind==="state"?own(offerFns.state,m.name):own(offerFns.actions,m.name)):null;
  var f=e&&(m.kind==="state"?e.read:e.run);
  Promise.resolve().then(function(){if(typeof f!=="function")throw new Error("the page offers no "+m.kind+" "+m.name);return m.kind==="state"?f():f(m.args||{});})
  .then(function(v){post({op:"offer-result",call:m.call,ok:true,value:plainOut(v)});},function(err){post({op:"offer-result",call:m.call,ok:false,error:String((err&&err.message)||err)});});
}
function hello(){post({op:"hello"});if(++tries>40)clearInterval(helloTimer);}
helloTimer=setInterval(hello,500);hello();
vc.onTheme=function(f){themeFns.push(f);if(vc.live)f(vc.theme);};
vc.onResize=function(f){sizeFns.push(f);};
vc.fetch=async function(path,init){
  init=init||{};var body=init.body,tr=[],bytes=null;
  if(body!=null){
    if(typeof body==="string")bytes=new TextEncoder().encode(body).buffer;
    else if(body instanceof Blob)bytes=await body.arrayBuffer();
    else if(body instanceof URLSearchParams)bytes=new TextEncoder().encode(body.toString()).buffer;
    else if(ArrayBuffer.isView(body))bytes=body.buffer.slice(body.byteOffset,body.byteOffset+body.byteLength);
    else if(body instanceof ArrayBuffer)bytes=body.slice(0);
    else throw new TypeError("vc.fetch: body must be a string, Blob, ArrayBuffer, typed array or URLSearchParams");
    tr=[bytes];
  }
  var h={};if(init.headers){new Headers(init.headers).forEach(function(v,k){h[k]=v;});}
  await ready;
  return new Promise(function(res,rej){
    var id=call({op:"fetch",path:String(path),method:String(init.method||"GET").toUpperCase(),headers:h,body:bytes},tr,function(m){
      delete wait[id];
      if(m.ev==="error")rej(new Error(m.error||"vc.fetch failed"));
      else{var nb=m.status===204||m.status===205||m.status===304;res(new Response(nb?null:m.body,{status:m.status,headers:m.headers}));}
    });
  });
};
vc.tool=function(name,o){
  o=o||{};var m=/^voice-lab\.([a-z]{1,12})$/.exec(String(name));
  if(!m)return Promise.reject(new Error("vc.tool: unknown tool "+name));
  var q=o.query?new URLSearchParams(o.query).toString():"",h=o.headers||{},body=o.body;
  if(o.json!==undefined){body=JSON.stringify(o.json);h=Object.assign({"content-type":"application/json"},h);}
  return vc.fetch("/api/v2/lab/"+m[1]+(q?"?"+q:""),{method:o.method||(body!=null?"POST":"GET"),headers:h,body:body});
};
vc.ask=function(prompt,o){
  o=o||{};var cancelled=false,sid=null,full="";
  var json={"content-type":"application/json"};
  async function* run(){
    var r=await vc.fetch("/api/v1/side",{method:"POST",headers:json,body:JSON.stringify({text:String(prompt),system:o.system==null?"":String(o.system),persist:!!o.persist})});
    var j=await r.json().catch(function(){return {};});
    if(!r.ok||!j.id)throw new Error(j.error||("ask failed ("+r.status+")"));
    sid=j.id;var v=Number(j.v||0),last="";
    while(!cancelled){
      var g=await vc.fetch("/api/v1/side/"+encodeURIComponent(sid)+"?after="+v+"&wait=20000");
      var s=await g.json().catch(function(){return {};});
      if(!g.ok)throw new Error(s.error||("ask failed ("+g.status+")"));
      v=Number(s.v==null?v:s.v);var t=String(s.text||"");
      if(t!==last){yield (t.indexOf(last)===0?t.slice(last.length):t);last=t;full=t;}
      if(s.done){if(s.error)throw new Error(String(s.error));return;}
    }
  }
  var gen=run();
  function cancel(){if(cancelled)return;cancelled=true;if(sid)vc.fetch("/api/v1/side/"+encodeURIComponent(sid)+"/stop",{method:"POST",headers:json,body:"{}"}).catch(function(){});}
  var out={cancel:cancel,text:async function(){for await(var c of out);return full;}};
  out[Symbol.asyncIterator]=function(){return {next:function(){return gen.next();},return:function(){cancel();return Promise.resolve({value:undefined,done:true});}};};
  return out;
};
vc.mic=async function(o){
  o=o||{};await ready;
  return new Promise(function(res,rej){
    var chunks=[],stopFn=null,rec,id;
    id=call({op:"mic-start",mimeType:o.mimeType?String(o.mimeType):""},[],function(m){
      if(m.ev==="error"){delete wait[id];if(stopFn)stopFn.rej(new Error(m.error));else rej(new Error(m.error||"microphone unavailable"));}
      else if(m.ev==="started"){
        rec={mimeType:m.mimeType,ondata:null,
          stop:function(){return new Promise(function(r2,j2){stopFn={res:r2,rej:j2};post({op:"mic-stop",id:id});});},
          cancel:function(){post({op:"mic-stop",id:id});delete wait[id];}};
        res(rec);
      }
      else if(m.ev==="chunk"){var b=new Blob([m.data],{type:m.mimeType});chunks.push(b);if(rec&&rec.ondata)try{rec.ondata(b);}catch(e){}}
      else if(m.ev==="done"){delete wait[id];if(stopFn)stopFn.res(new Blob(chunks,{type:m.mimeType||(rec&&rec.mimeType)||""}));}
    });
  });
};
function jfetch(path,init){return vc.fetch(path,init).then(function(r){return r.json().catch(function(){return {};}).then(function(j){if(!r.ok){var e=new Error(j.error||("the box refused ("+r.status+")"));e.status=r.status;throw e;}return j;});});}
var JSONH={"content-type":"application/json"};
vc.state=function(key){return vc.state.get(key);};
vc.state.get=function(key){return jfetch("/api/v2/plugin/state").then(function(j){var s=j.state||{};return key==null?s:s[String(key)];});};
vc.state.set=function(key,value){return jfetch("/api/v2/plugin/state",{method:"POST",headers:JSONH,body:JSON.stringify({key:String(key),value:value===undefined?null:value})}).then(function(j){return j.seq;});};
vc.state.subscribe=function(fn){
  var on=true,after=-1;
  (async function(){
    while(on){
      try{var j=await jfetch("/api/v2/plugin/state?after="+after+"&wait=20000");if(!on)return;if(j.seq!==after){after=j.seq;try{fn(j.state||{},j.seq);}catch(e){}}}
      catch(e){if(!on||e.status===403)return;await new Promise(function(r){setTimeout(r,2000);});}
    }
  })();
  return function(){on=false;};
};
vc.log=function(record){return jfetch("/api/v2/plugin/log",{method:"POST",headers:JSONH,body:JSON.stringify(record===undefined?null:record)}).then(function(j){return j.seq;});};
vc.log.append=vc.log;
vc.converse=function(text){return vc.converse.start(text);};
vc.converse.start=function(text){return jfetch("/api/v2/intent",{method:"POST",headers:JSONH,body:JSON.stringify({type:"start",text:String(text)})});};
vc.converse.send=function(convId,text){return jfetch("/api/v2/intent",{method:"POST",headers:JSONH,body:JSON.stringify({type:"send",convId:String(convId),text:String(text)})});};
vc.converse.list=function(){return jfetch("/api/v2/conversations").then(function(j){return j.rows||[];});};
vc.converse.read=function(convId,o){var a=Math.max(0,Math.trunc(Number(o&&o.after)||0));return jfetch("/api/v2/conversations/"+encodeURIComponent(String(convId))+"/events?after="+a);};
vc.catalog=function(){return jfetch("/api/v2/plugin/catalog");};
vc.offer=function(decl){
  decl=decl||{};var st=decl.state||{},ac=decl.actions||{},ev=decl.events||{},d={state:{},actions:{},events:{}},k;
  for(k in st)d.state[k]={description:String((st[k]&&st[k].description)||"")};
  for(k in ac){d.actions[k]={description:String((ac[k]&&ac[k].description)||"")};if(ac[k]&&ac[k].args)d.actions[k].args=plainOut(ac[k].args);}
  for(k in ev)d.events[k]={description:String((ev[k]&&ev[k].description)||"")};
  offerFns={state:st,actions:ac};var mine=++offerSeq;
  ready.then(function(){if(mine===offerSeq)post({op:"offer",decl:d,name:String(decl.name||document.title||"")});});
  return {emit:function(e,p){if(mine!==offerSeq)return;var pl=plainOut(p);ready.then(function(){post({op:"offer-emit",event:String(e),payload:pl});});}};
};
vc.service=function(name){
  var n=String(name).toLowerCase(),f=FNS[n];
  for(var i=0;i<vc.services.length;i++)if(vc.services[i].name===n)return f&&typeof vc[f]==="function"?vc[f]:null;
  return null;
};
vc.play=function(src){
  return new Promise(function(res,rej){
    var url=typeof src==="string"?src:URL.createObjectURL(src),a=new Audio(url);
    post({op:"played",what:typeof src==="string"?src.slice(0,200):"a recording ("+((src&&src.type)||"audio")+")"});
    a.onended=function(){if(typeof src!=="string")URL.revokeObjectURL(url);res();};
    a.onerror=function(){rej(new Error("audio could not play"));};
    a.play().catch(rej);
  });
};
// vc.speak(text): said aloud in Carl's voice, in call order (each one's audio is fetched at once, so the next is ready
// when the last ends). The app plays it (no click in the page). Returns a promise that settles when it has been said
// ({stopped}); .started settles when its sound starts ({at, words: each word's start in ms}). vc.speak.stop() stops
// what is playing and drops the rest. src/liveBridge.ts host "audio-play".
var sq=[],scur=null,sgen=0;
function b64buf(b){var bin=atob(b),u=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);return u.buffer;}
function sdone(it,v){if(it.over)return;it.over=1;it.res(v);}
function spump(){
  if(scur||!sq.length)return;var it=scur=sq.shift(),g=sgen;
  if(it.pause){setTimeout(function(){if(scur===it)scur=null;sdone(it,{});if(g===sgen)spump();},it.pause);return;}
  it.audio.then(function(j){
    if(g!==sgen||scur!==it)return;var buf=b64buf(j.audio);
    call({op:"audio-play",buf:buf,mime:j.mime||"audio/mpeg",text:it.text.slice(0,500),span:it.span},[buf],function(m){
      if(m.ev==="started"){var st={at:m.at,words:j.words||[],ms:j.ms};if(j.said)st.said=j.said;it.on(st);}
      else{delete wait[m.id];if(scur===it){scur=null;}if(m.ev==="error")it.rej(new Error(m.error||"could not play"));else sdone(it,{stopped:!!m.stopped});if(m.stopped)sstop();else spump();}
    });
  },function(e){if(scur===it)scur=null;it.over=1;it.rej(e);spump();});
}
function sstop(){sgen++;var all=sq.splice(0);for(var i=0;i<all.length;i++)sdone(all[i],{stopped:true});var c=scur;if(c){scur=null;sdone(c,{stopped:true});if(!c.pause)post({op:"audio-stop"});}}
vc.speak=function(text,o){
  var it={text:String(text==null?"":text),span:o&&o.span},p=new Promise(function(r,j){it.res=r;it.rej=j;});
  p.started=new Promise(function(r){it.on=r;});p.catch(function(){});
  it.audio=ready.then(function(){return jfetch("/api/v1/brain/speak",{method:"POST",headers:JSONH,body:JSON.stringify(o&&o.md?{text:it.text,md:true,prev:String(o.prev||"").slice(-300)}:{text:it.text})});});
  it.audio.catch(function(){});
  sq.push(it);spump();return p;
};
vc.speak.stop=function(){sstop();return Promise.resolve();};
// vc.speak.pause(ms): a silence in the queue (a gap he can come in at), after what is queued before it.
vc.speak.pause=function(ms){var it={pause:Math.max(0,Math.min(5000,+ms||0)),text:""},p=new Promise(function(r){it.res=r;});it.rej=function(){};sq.push(it);spump();return p;};
vc.speak.busy=function(){return !!scur||sq.length>0;};
vc.speak.warm=function(){return ready.then(function(){return jfetch("/api/v1/brain/speak",{method:"POST",headers:JSONH,body:'{"warm":true}'});}).catch(function(){});};
// vc.speak.follow({onBlock, onSay, onUser, onDone}): read this chat's replies aloud as they stream, the call's way: the
// text is cut into sentences (the first may end at a clause, so the voice starts early), each said in order (markdown
// and math read as words, on the box); a fenced block is never said: onBlock({lang, info, body}) runs the moment the
// voice reaches it (when the sentence after it starts; at the end when none follows). Carl's new message stops the
// voice and drops the blocks not reached (onUser(e)). The chat shows a block of the reply it reads no earlier than this
// (op chat-drawn: the blocks drawn so far; null when the voice was stopped: src/voiceGate.ts). Returns {stop(), off()}.
vc.speak.follow=function(h){
  h=h||{};var buf="",pos=0,first=true,blocks=[],last=null,idleT=null,gen=0,prev="",FIRST_WORDS=h.firstWords||2,callOn=false,nblock=0,gated=false,sentences=0,sinceWords=0;
  var F=/^ {0,3}(\x60{3,}|~{3,})([^\n]*)\n/;
  function fire(list,g){for(var i=0;i<list.length;i++){if(g!==gen)return;try{h.onBlock&&h.onBlock(list[i]);}catch(e){}drawn(list[i].k+1);}}
  function drawn(n){gated=n!==null;post({op:"chat-drawn",n:n});}
  function fences(t){var re=/^ {0,3}(\x60{3,}|~{3,})/,ls=t.split("\n"),k=0,open=null;for(var i=0;i<ls.length;i++){var m=re.exec(ls[i]);if(!m)continue;if(open===null){open=m[1];k++;}else if(m[1][0]===open[0]&&m[1].length>=open.length&&!/\S/.test(ls[i].replace(/^ {0,3}[\x60~]+/,"")))open=null;}return k;}
  function idle(){return !vc.speak.busy();}
  function flushBlocksSoon(){clearTimeout(idleT);if(!blocks.length||callOn)return;var g=gen;idleT=setTimeout(function(){if(g===gen&&blocks.length&&idle()){var b=blocks.splice(0);fire(b,g);}},600);}
  function say(t,from,to){
    // On a voice call the call is the voice: the page draws when it says (its cues), it does not speak too.
    // A line that only puts a page or a picture in the chat is not said (nor is it the reply's first words).
    t=t.replace(/^[ \t]*!\[[^\]\n]*\]\([^)\n]*\)[ \t]*$/gm,"");if(!t.trim())return false;
    if(callOn){try{h.onSay&&h.onSay(t);}catch(e){}return true;}
    var bl=blocks.splice(0),g=gen,p=vc.speak(t,{md:true,prev:prev,span:[from,to]});last=p;prev=t;
    // A gap he can come in at after every two sentences (never a lecture without one).
    sentences+=(t.match(/[.!?](?=["')\]]*(?:\s|$))/g)||[]).length;sinceWords+=t.split(/\s+/).filter(Boolean).length;if(sentences>=2&&sinceWords>=20){sentences=0;sinceWords=0;vc.speak.pause(1100);}
    try{h.onSay&&h.onSay(t);}catch(e){}
    // Its caption: the chat shows what is said as its sound starts, never before (and keeps only what was heard).
    p.started.then(function(st){fire(bl,g);if(g!==gen)return;var said=String(st&&st.said||"").trim();if(!said)return;
      var ws=st.words||[],n=said.split(/\s+/).length,ms=ws.length?ws[ws.length-1]+350:n*400;
      cur={text:said,at:Date.now(),ms:ms};heard.push(said);saying=true;post({op:"chat-said",add:said,ms:ms});});
    p.then(function(r){if(r&&r.stopped){if(g===gen&&gated)drawn(null);return;}if(g===gen)cur=null;flushBlocksSoon();},function(){fire(bl,g);flushBlocksSoon();});
    return true;
  }
  function cutAt(t,firstPiece){
    var math=false,words=0;
    for(var i=0;i<t.length;i++){
      var c=t[i];
      if(c==="\\"){i++;continue;}
      if(c==="$"){if(t[i+1]==="$")i++;math=!math;continue;}
      if(math)continue;
      if(c==="\n"&&t.slice(0,i).trim())return i+1;
      // The reply's first words go at once (the voice starts on them; the next piece follows on without a gap).
      if(firstPiece&&/\s/.test(c)&&i>0&&/[\w)\u00C0-\uFFFF]/.test(t[i-1])&&++words>=FIRST_WORDS&&!/^\s*[#>*\-+|]/.test(t))return i;
      var end=/[.!?]/.test(c)||(firstPiece&&i>=16&&/[,;:—]/.test(c));
      if(end&&i+1<t.length&&/\s/.test(t[i+1])){
        if(/(?:\be\.g|\bi\.e|\bvs|\bDr|\bMr|\bMs|\bSt|\bFig|\bEq|^\s*\d{1,3})\.$/i.test(t.slice(0,i+1)))continue;
        return i+1;
      }
    }
    return -1;
  }
  function pump(final){
    for(;;){
      var rest=buf.slice(pos);if(!rest)break;
      var bol=pos===0||buf[pos-1]==="\n";
      var m=bol?F.exec(rest):null;
      if(m){
        var tick=m[1][0],n=m[1].length,lines=rest.slice(m[0].length).split("\n"),body=[],k=0,closed=false,used=m[0].length;
        for(;k<lines.length;k++){if(new RegExp("^ {0,3}"+(tick==="~"?"~":"\\x60")+"{"+n+",}\\s*$").test(lines[k])&&(k<lines.length-1||final)){closed=true;used+=lines[k].length+(k<lines.length-1?1:0);break;}body.push(lines[k]);used+=lines[k].length+1;}
        if(!closed&&!final)break;
        var info=m[2].trim(),bd=body.join("\n");blocks.push({lang:info.split(/\s+/)[0]||"",info:info,body:bd,k:nblock++});
        pos+=Math.min(used,rest.length);
        if(idle())flushBlocksSoon();
        continue;
      }
      if(bol&&!final&&/^ {0,3}(\x60{1,3}|~{1,3})[^\n]*$/.test(rest))break;
      var f=/\n {0,3}(\x60{3,}|~{3,})/.exec(rest),prose=f?rest.slice(0,f.index+1):rest,complete=!!f||final;
      var at=cutAt(prose,first);
      if(at<0){if(!complete)break;at=prose.length;}
      var piece=prose.slice(0,at),from=pos;pos+=at;
      if(piece.trim()&&say(piece,from,pos))first=false;
    }
  }
  // What was heard of the reply now said: its pieces that started, the one playing only as far as it got.
  var heard=[],cur=null,saying=false;
  function heardText(){var out=heard.slice();if(cur&&out.length){var w=cur.text.split(/\s+/),k=Math.min(w.length,Math.floor(w.length*(Date.now()-cur.at)/Math.max(1,cur.ms)));out[out.length-1]=w.slice(0,k).join(" ");}return out.join(" ").replace(/\s+/g," ").trim();}
  function ended(how){if(!saying)return;saying=false;post({op:"chat-said",end:how,text:how==="cut"?heardText():undefined});heard=[];cur=null;}
  function reset(){if(saying&&(vc.speak.busy()||blocks.length))ended("cut");else ended("done");gen++;clearTimeout(idleT);blocks=[];buf="";pos=0;first=true;prev="";nblock=0;sentences=0;sinceWords=0;vc.speak.stop();if(gated)drawn(0);}
  // The box answers a chat read aloud without thinking first (the first word sooner); renewed while this runs.
  var spokenOn=true;ready.then(function(){if(spokenOn)post({op:"chat-spoken"});});
  var spokenT=setInterval(function(){if(spokenOn)post({op:"chat-spoken"});},60000);
  var off=vc.chat.subscribe(function(e){
    if(e.type==="call"){callOn=!!e.on;if(callOn)vc.speak.stop();return;}
    if(e.type==="cue"){if(!callOn)return;var due=[],keep=[];for(var i=0;i<blocks.length;i++)(blocks[i].k>=0&&blocks[i].k<=e.k||blocks[i].k<0&&due.length?due:keep).push(blocks[i]);blocks=keep;fire(due,gen);return;}
    if(e.type==="user"){reset();vc.speak.warm();try{h.onUser&&h.onUser(e);}catch(x){}return;}
    if(e.type==="reply"){
      // The same page shown again (its frame was drawn anew, as when the reply's turn ends): on from where it was.
      if(e.initial&&typeof e.resumeAt==="number"){buf=e.text;pos=Math.max(0,Math.min(e.resumeAt,buf.length));if(pos>0)first=false;nblock=fences(buf.slice(0,pos));drawn(nblock);pump(!!e.ended);return;}
      if(e.initial&&(e.ended||h.fromStart!==true&&!e.mine)){buf=e.text;pos=e.text.length;return;}
      if(!gated)drawn(nblock);
      if(e.reset||e.text.indexOf(buf)!==0){buf=e.text;pos=Math.min(pos,buf.length);}else buf=e.text;
      pump(false);return;
    }
    if(e.type==="done"){if(e.text&&e.text.indexOf(buf)===0)buf=e.text;pump(true);var g=gen;
      if(callOn){try{h.onDone&&h.onDone(e);}catch(x){}return;}
      var end=function(){if(g!==gen)return;var b=blocks.splice(0);fire(b,g);ended("done");try{h.onDone&&h.onDone(e);}catch(x){}};
      if(last&&!idle())last.then(end,end);else end();}
  });
  return {stop:function(){reset();},off:function(){spokenOn=false;clearInterval(spokenT);reset();off();}};
};
// vc.media(name) → a blob: URL of a file in the page's folder (or below it), whenever the script asks.
var mcache={};
vc.media=function(ref){
  ref=String(ref);if(mcache[ref])return mcache[ref];
  return mcache[ref]=ready.then(function(){return new Promise(function(res,rej){
    var id=call({op:"media",ref:ref},[],function(m){delete wait[id];if(m.ev==="error"){delete mcache[ref];rej(new Error(m.error||"no such file"));}else res(URL.createObjectURL(new Blob([m.buf],{type:m.mime||""})));});
  });});
};
// vc.file(name?): the page's own data file, beside it: read(), bytes(), write(text), watch(fn). The name defaults to the
// one it was opened on. write() is refused when the file changed since this page read it (an agent, another copy of the
// page): it answers with the text there now, and change(fn) runs fn(text) → text again on that until it is in.
vc.file=function(name){
  var last=null;
  function ask(m){return ready.then(function(){return new Promise(function(res,rej){var id=call(Object.assign({ref:name||""},m),[],function(r){delete wait[id];if(r.ev==="error")rej(new Error(r.error));else res(r);});});});}
  var f={
    read:function(){return ask({op:"file-read"}).then(function(r){return last=r.text;});},
    bytes:function(){return ask({op:"file-read",raw:true}).then(function(r){return r.buf;});},
    write:function(text){return ask({op:"file-write",text:String(text),base:last}).then(function(r){last=r.text;return {ok:r.ok,text:r.text};});},
    change:async function(fn){for(var i=0;i<8;i++){var t=last===null?await f.read():last,n=fn(t);if(n===t||n==null)return t;var r=await f.write(n);if(r.ok)return r.text;}throw new Error("the file keeps changing");},
    watch:function(fn){f.read().catch(function(){return last="";}).then(function(t){fn(t);});ready.then(function(){var id=call({op:"file-watch",ref:name||""},[],function(r){if(r.ev==="file"&&r.text!==last){last=r.text;fn(r.text);}});});return f;}
  };
  return f;
};
// vc.chat.subscribe(fn): the chat this page is shown with, as it streams (src/pageChat.ts): fn({type:"user",id,text}),
// fn({type:"reply",text,delta,reset?}), fn({type:"done",text}). Returns the unsubscribe.
vc.chat=function(fn){return vc.chat.subscribe(fn);};
vc.chat.subscribe=function(fn){
  var id=0,off=false;
  ready.then(function(){if(off)return;id=call({op:"chat-sub"},[],function(m){if(m.ev==="chat"){try{fn(m.event);}catch(e){}}else if(m.ev==="error"){delete wait[id];try{fn({type:"error",error:m.error});}catch(e){}}});});
  return function(){off=true;if(id){delete wait[id];post({op:"chat-unsub",sub:id});}};
};
// Carl's input, kept by itself (src/pageInput.ts, the one recorder every kind of page gets): the form fields and his
// last clicks, picks, typing, keys and drags, one state write after each burst, once the host has answered.
flushInput=${inputRecorderJs('function(rec){vc.state.set(KEY,rec).catch(function(){});}', "function(){return vc.live;}")}.flush;
// What it threw and what it drew, kept by itself too (src/pageReport.ts): saved once the host has answered.
var flushReport=${pageReportJs(`function(rec){vc.state.set(${JSON.stringify(PAGE_REPORT_KEY)},rec).catch(function(){});}`, "function(){return vc.live;}")}.flush;
ready.then(function(){flushReport();});
window.vc=vc;
})();`;

/** The <script> a live page gets first in its <head>. */
export function liveScript(): string {
  return `<script data-vc-live-script>${PAGE_SCRIPT}</script>`;
}

// ---------------------------------------------------------------------------------------------------------------
// The host side.

export function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
export function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Sliding one-minute window: false when `n` events already happened in it. */
export function allowRate(times: number[], n: number, now = Date.now()): boolean {
  while (times.length && now - times[0]! > 60_000) times.shift();
  if (times.length >= n) return false;
  times.push(now);
  return true;
}

// ---- grants: Carl's yes, remembered per page path + content hash (a changed page asks again) ----

const GRANTS_KEY = "vc-live-grants";
const grantKey = (path: string, hash: string) => `${path}|${hash}`;
function readGrants(): Record<string, string[]> {
  try {
    return JSON.parse(localStorage.getItem(GRANTS_KEY) ?? "{}") as Record<string, string[]>;
  } catch {
    return {};
  }
}
const grantedFor = (path: string, hash: string, caps: string[]): boolean => {
  const g = readGrants()[grantKey(path, hash)];
  return !!g && caps.every((c) => g.includes(c));
};
function saveGrant(path: string, hash: string, caps: string[]): void {
  try {
    const all = readGrants();
    all[grantKey(path, hash)] = caps;
    localStorage.setItem(GRANTS_KEY, JSON.stringify(all));
  } catch {
    /* no storage: asked again next time */
  }
}
/** Take back Carl's yes for a page (every version of it); the box also drops its tokens. */
export function forgetLiveGrant(path: string): void {
  try {
    const all = readGrants();
    for (const k of Object.keys(all)) if (k.startsWith(`${path}|`)) delete all[k];
    localStorage.setItem(GRANTS_KEY, JSON.stringify(all));
  } catch {
    /* nothing stored */
  }
}

/** caps: the grant entries; refused: what the page named that no service registry knows; token "": nothing granted (only refusals to report). */
type Grant = { caps: string[]; refused: string[]; token: string; exp: number } | null;
/** What each page last said in each chat (`page|conv`): the piece's place in the reply, and whether it finished. */
const heard = new Map<string, { span: [number, number]; done: boolean; at: number }>();
/** A page drawn again this soon after its voice goes on from there (a reply's turn ending redraws its row). */
const RESUME_MS = 8_000;

type PageState = {
  grant: Promise<Grant> | null;
  denied: boolean;
  askTimes: number[];
  active: number;
  mic: { id: number; stop: () => void } | null;
  ro: ResizeObserver | null;
  /** What the page offers the agent (vc.offer), registered under its vault path while the frame is open. */
  offer: { undo: () => void; handle: OffersHandle } | null;
  /** The page's answers the host waits for (a read or an action it runs). */
  calls: Map<number, (r: { ok?: unknown; value?: unknown; error?: unknown }) => void>;
  /** Undo the mark that the page is open here (PluginRead's list). */
  unmark: (() => void) | null;
  /** vc.speak's sound playing now, in the app (its request id, and how to stop it). */
  audio: { id: number; stop: (why: "stopped" | "gone") => void } | null;
  /** vc.chat subscriptions: sub id → undo. */
  subs: Map<number, () => void>;
};

/** What a page holds in the app beyond its offers (its speech, the chats it follows) goes with its frame. */
function dropLive(st: PageState): void {
  st.audio?.stop("gone");
  st.audio = null;
  for (const undo of st.subs.values()) undo();
  st.subs.clear();
}

const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** The one-time prompt, over the frame: what the page wants, Allow / Not now. Resolves true on Allow. */
function askCarl(doc: Document, framesOf: () => HTMLIFrameElement[], page: string, caps: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const shown = () => framesOf().find((f) => f.isConnected !== false && f.getBoundingClientRect().width > 0 && f.getBoundingClientRect().height > 0) ?? null;
    const r = (shown() ?? framesOf()[0]).getBoundingClientRect();
    const box = doc.createElement("div");
    box.setAttribute("data-el", "live-grant");
    const w = Math.min(340, Math.max(220, r.width - 16));
    box.style.cssText = `position:fixed;left:${Math.max(8, r.left + (r.width - w) / 2)}px;top:${Math.max(8, Math.min(r.top + 12, window.innerHeight - 260))}px;width:${w}px;z-index:2147483000;padding:12px 14px;border-radius:10px;background:hsl(var(--card,0 0% 13%));color:hsl(var(--foreground,0 0% 92%));border:1px solid hsl(var(--border,0 0% 30%));box-shadow:0 6px 24px #0008;font:12.5px/1.45 system-ui,sans-serif`;
    const title = doc.createElement("div");
    title.style.cssText = "font-weight:600;margin-bottom:6px";
    title.textContent = `${page.split("/").pop() ?? page} wants to:`;
    const list = doc.createElement("ul");
    list.style.cssText = "margin:0 0 10px;padding-left:18px";
    for (const c of caps) {
      const li = doc.createElement("li");
      li.textContent = describeCap(c);
      list.append(li);
    }
    const row = doc.createElement("div");
    row.style.cssText = "display:flex;gap:8px;justify-content:flex-end";
    // Its answer, from a button or from app/viewer's grant action (src/livePagesState.ts): the same one.
    let unnote = () => {};
    const answer = (ok: boolean) => {
      clearInterval(watch);
      box.remove();
      unnote();
      resolve(ok);
    };
    unnote = notePrompt(page, caps, answer);
    const mk = (label: string, primary: boolean, ok: boolean) => {
      const b = doc.createElement("button");
      b.textContent = label;
      b.setAttribute("data-el", ok ? "live-grant-allow" : "live-grant-deny");
      b.style.cssText = `border:1px solid hsl(var(--border,0 0% 30%));border-radius:8px;padding:4px 12px;font:inherit;cursor:pointer;background:${primary ? "hsl(var(--primary,0 0% 85%))" : "transparent"};color:${primary ? "hsl(var(--primary-foreground,0 0% 10%))" : "inherit"}`;
      b.onclick = () => answer(ok); // data-offer="app/viewer.grant"
      return b;
    };
    row.append(mk("Not now", false, false), mk("Allow", true, true));
    box.append(title, list, row);
    doc.body.append(box);
    // The prompt belongs to the page: hidden while no copy of it (viewer tab, inline chat copy) is on screen, back when one returns.
    const watch = setInterval(() => {
      const f = shown();
      box.style.display = f ? "" : "none";
      if (f) {
        const fr = f.getBoundingClientRect();
        box.style.left = `${Math.max(8, fr.left + (fr.width - w) / 2)}px`;
        box.style.top = `${Math.max(8, Math.min(fr.top + 12, window.innerHeight - 260))}px`;
      }
    }, 200);
    (watch as any).unref?.();
    const first = shown();
    if (!first) box.style.display = "none";
  });
}

/** The event a host's reconciler sends when it stops a plugin (src/pluginSupervisor.ts): detail {plugin}. */
export const PLUGIN_STOPPED_EVENT = "vc-plugin-stopped";

/** The page's offers and its open mark go (its frame left, it re-declared, or it was stopped). */
function dropOffers(st: PageState, unmark = true): void {
  st.offer?.undo();
  st.offer = null;
  for (const cb of st.calls.values()) cb({ ok: false, error: "the page closed" });
  st.calls.clear();
  if (unmark) {
    st.unmark?.();
    st.unmark = null;
  }
}
let offerCalls = 0;

export function installLiveBridge(host: LiveHost, doc: Document = document): () => void {
  const win = doc.defaultView!;
  const pages = new WeakMap<Window, PageState>();
  // The frames the bridge holds something for (an observer, a recording), so a stopped plugin's can be let go.
  const held = new Map<HTMLIFrameElement, PageState>();
  // One prompt per page path + content hash, however many frames/handshakes ask at once (viewer + chat copy, remounts).
  const asking = new Map<string, Promise<boolean>>();
  const declined = new Set<string>();

  /** One write to a page's file at a time: its look at what is there and the write are one step. */
  const writing = new Map<string, Promise<void>>();
  const frameOf = (w: MessageEventSource | null): HTMLIFrameElement | null => {
    if (!w) return null;
    for (const f of Array.from(doc.querySelectorAll<HTMLIFrameElement>(`iframe[${LIVE_ATTR}]`))) if (f.contentWindow === w) return f;
    return null;
  };
  const stateOf = (w: Window): PageState => {
    let s = pages.get(w);
    if (!s) pages.set(w, (s = { grant: null, denied: false, askTimes: [], active: 0, mic: null, ro: null, offer: null, calls: new Map(), unmark: null, audio: null, subs: new Map() }));
    return s;
  };
  const env = (f: HTMLIFrameElement, g: NonNullable<Grant>) => {
    const caps = g.caps;
    const cs = win.getComputedStyle(doc.documentElement);
    const vars: Record<string, string> = {};
    for (const n of LIVE_THEME_VARS) {
      const v = cs.getPropertyValue(`--${n}`).trim();
      if (v) vars[n] = v;
    }
    const r = f.getBoundingClientRect();
    return { ev: "env", caps, services: servicesFor(caps), refused: g.refused, mode: doc.documentElement.dataset.theme === "light" ? "light" : "dark", vars, w: Math.round(r.width), h: Math.round(r.height), path: f.getAttribute(LIVE_ATTR) ?? "" };
  };
  const reply = (f: HTMLIFrameElement, m: Record<string, unknown>, transfer: Transferable[] = []) => {
    try {
      f.contentWindow?.postMessage({ [LIVE]: 1, ...m }, "*", transfer);
    } catch {
      /* the frame is between documents */
    }
  };

  /** The box's current word on this page (capabilities + content hash), Carl's grant, then a token. null: not live / not granted. */
  const getGrant = async (f: HTMLIFrameElement, st: PageState, page: string, fresh = false): Promise<Grant> => {
    const m = await host.post("/api/v2/live/manifest", { path: page });
    const caps: string[] = Array.isArray(m.json?.caps) ? m.json.caps : [];
    const hash = String(m.json?.hash ?? "");
    const refused: string[] = Array.isArray(m.json?.refused) ? m.json.refused.map(String) : [];
    if (m.status !== 200 || !hash) return null;
    // Nothing to grant (no manifest, or only the services every page has: state, log, theme): no prompt, the token
    // reaches only those. Otherwise Carl's one-time yes for what it declares.
    if (caps.length && !grantedFor(page, hash, caps)) {
      const key = grantKey(page, hash);
      if ((st.denied || declined.has(key)) && !fresh) return null;
      if (fresh) declined.delete(key);
      let q = asking.get(key);
      if (!q) {
        const framesOf = () => Array.from(doc.querySelectorAll<HTMLIFrameElement>(`iframe[${LIVE_ATTR}]`)).filter((x) => x.getAttribute(LIVE_ATTR) === page);
        q = askCarl(doc, () => { const l = framesOf(); return l.length ? l : [f]; }, page, caps).then((ok) => {
          asking.delete(key);
          if (ok) saveGrant(page, hash, caps);
          else {
            // Not now holds for the session, until the page is closed everywhere and opened again.
            declined.add(key);
            const gone = setInterval(() => {
              if (framesOf().some((x) => x.isConnected !== false)) return;
              declined.delete(key);
              clearInterval(gone);
            }, 500);
            (gone as any).unref?.();
          }
          return ok;
        });
        asking.set(key, q);
      }
      if (!(await q)) {
        st.denied = true;
        return null;
      }
    }
    const t = await host.post("/api/v2/live/token", { path: page, hash, caps });
    if (t.status !== 200 || !t.json?.token) return null;
    return { caps, refused, token: String(t.json.token), exp: Number(t.json.exp) || Date.now() + LIVE_LIMITS.tokenSeconds * 1000 };
  };
  const grantOf = (f: HTMLIFrameElement, st: PageState, page: string, refresh = false): Promise<Grant> => {
    if (refresh || !st.grant) {
      const p = (st.grant = getGrant(f, st, page, refresh).catch(() => null));
      // A failure that is not Carl's "Not now" is tried again next time.
      void p.then((g) => {
        if (!g && !st.denied && st.grant === p) st.grant = null;
      });
    }
    return st.grant!.then((g) => (g && g.exp - Date.now() < 30_000 ? grantOf(f, st, page, true) : g));
  };

  const onMessage = (e: MessageEvent) => {
    const d = e.data as Record<string, unknown> | null;
    if (!d || typeof d !== "object" || d[LIVE] !== 1 || typeof d.op !== "string") return;
    // The page is a sandbox with an opaque origin: anything else is not a live page.
    if (e.origin !== "null") return;
    const f = frameOf(e.source);
    if (!f || !f.contentWindow) return;
    const page = f.getAttribute(LIVE_ATTR) ?? "";
    if (!page) return;
    const st = stateOf(f.contentWindow);
    held.set(f, st);
    for (const [x, xs] of [...held]) {
      if (x.isConnected !== false) continue;
      held.delete(x);
      dropOffers(xs);
      dropLive(xs);
    }
    const fail = (id: unknown, error: string) => isId(id) && reply(f, { id, ev: "error", error });

    switch (d.op) {
      case "hello": {
        if (st.grant) return void st.grant.then((g) => g && reply(f, env(f, g)));
        void grantOf(f, st, page).then((g) => {
          if (!g) return;
          reply(f, env(f, g));
          if (!st.unmark) {
            const w0 = f.contentWindow;
            st.unmark = markPageMounted(pluginIdOf(page), () => f.isConnected !== false && f.contentWindow === w0);
          }
          if (!st.ro && typeof ResizeObserver !== "undefined") {
            let t: ReturnType<typeof setTimeout> | null = null;
            st.ro = new ResizeObserver(() => {
              if (t) clearTimeout(t);
              t = setTimeout(() => reply(f, env(f, g)), 120);
            });
            st.ro.observe(f);
          }
        });
        return;
      }
      case "fetch": {
        if (!isId(d.id)) return;
        const id = d.id;
        const path = typeof d.path === "string" && d.path.startsWith("/") && !d.path.startsWith("//") && d.path.length <= 2000 ? d.path : null;
        if (!path) return void fail(id, "vc.fetch: a path on the box, like /api/v1/side");
        const method = d.method === "GET" || d.method === "POST" ? d.method : null;
        if (!method) return void fail(id, "vc.fetch: GET or POST only");
        let body: Uint8Array | null = null;
        if (d.body != null) {
          if (!(d.body instanceof ArrayBuffer)) return void fail(id, "vc.fetch: bad body");
          if (d.body.byteLength > LIVE_LIMITS.requestBytes) return void fail(id, `vc.fetch: request body over ${LIVE_LIMITS.requestBytes} bytes`);
          if (method === "GET" && d.body.byteLength) return void fail(id, "vc.fetch: a GET has no body");
          body = new Uint8Array(d.body);
        }
        const headers: Record<string, string> = {};
        if (d.headers && typeof d.headers === "object") {
          for (const [k, v] of Object.entries(d.headers as Record<string, unknown>)) {
            if (LIVE_REQUEST_HEADERS.includes(k.toLowerCase()) && typeof v === "string" && v.length < 300) headers[k.toLowerCase()] = v;
          }
        }
        if (st.active >= LIVE_LIMITS.concurrentFetch) return void fail(id, "vc.fetch: too many requests at once");
        // A new ask is the rate-limited thing (the box counts them too).
        if (method === "POST" && path === "/api/v1/side" && !allowRate(st.askTimes, LIVE_LIMITS.asksPerMinute)) return void fail(id, `vc.ask: at most ${LIVE_LIMITS.asksPerMinute} asks a minute`);
        st.active++;
        noteRequests(page, 1);
        void (async () => {
          try {
            let g = await grantOf(f, st, page);
            if (!g?.token) return fail(id, "this page has not been allowed to do that");
            // A box plugin's route while Carl tries its draft in this app (src/changeReady.ts): the box runs the draft
            // for this call only (server/boxPlugins.ts). Set by the host, never by the page.
            const tries = /^\/api\/v2\/box\//.test(path) ? boxTriesOf() : {};
            const go = (token: string) => host.post("/api/v2/live/fetch", { token, path, method, headers, bodyBase64: body && body.length ? bytesToBase64(body) : "", ...(Object.keys(tries).length ? { tries } : {}) });
            let r = await go(g.token);
            if (r.status === 401) {
              // Expired, revoked, or the page changed since: ask the box again (and Carl, when the page changed).
              st.denied = false;
              g = await grantOf(f, st, page, true);
              if (!g?.token) return fail(id, "this page has not been allowed to do that");
              r = await go(g.token);
            }
            if (r.status !== 200 || !r.json?.ok) return fail(id, String(r.json?.error ?? `the box refused (${r.status})`));
            const out = base64ToBytes(String(r.json.bodyBase64 ?? ""));
            if (out.byteLength > LIVE_LIMITS.responseBytes) return fail(id, `vc.fetch: response over ${LIVE_LIMITS.responseBytes} bytes`);
            const buf = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
            reply(f, { id, ev: "res", status: Number(r.json.status) || 502, headers: r.json.headers ?? {}, body: buf }, [buf]);
          } catch (err) {
            fail(id, String((err as Error)?.message ?? err));
          } finally {
            st.active--;
            noteRequests(page, -1);
          }
        })();
        return;
      }
      case "mic-start": {
        if (!isId(d.id)) return;
        const id = d.id;
        void grantOf(f, st, page).then((g) => {
          if (!g?.caps.includes("mic")) return fail(id, "this page has not been allowed to use the microphone");
          return startMic(f, st, id, typeof d.mimeType === "string" ? d.mimeType : "", page, reply, fail);
        });
        return;
      }
      case "played": {
        // vc.play inside the page (its own audio): said to the host, for app/viewer's pages state.
        notePlayed(page, typeof d.what === "string" ? d.what : "a sound");
        return;
      }
      case "audio-play": {
        // vc.speak: its sound played by the app (the app has Carl's activation; the page needs no click).
        if (!isId(d.id)) return;
        const span = Array.isArray(d.span) && d.span.length === 2 && d.span.every((n: unknown) => typeof n === "number") ? (d.span as [number, number]) : null;
        const heardKey = `${page}|${f.getAttribute(LIVE_CONV_ATTR) || "active"}`;
        const id = d.id;
        if (!(d.buf instanceof ArrayBuffer) || !d.buf.byteLength) return void fail(id, "vc.speak: no sound");
        st.audio?.stop("stopped");
        const mime = typeof d.mime === "string" && /^audio\/[\w.+-]{1,40}$/.test(d.mime) ? d.mime : "audio/mpeg";
        const url = URL.createObjectURL(new Blob([d.buf], { type: mime }));
        const el = new Audio(url);
        const text = typeof d.text === "string" ? d.text : "";
        let over = false;
        const watch = setInterval(() => {
          // Its frame went (closed, another chat): the sound goes with it.
          if (f.isConnected === false) mine.stop("gone");
        }, 400);
        const end = (m: Record<string, unknown> | null) => {
          if (over) return;
          over = true;
          clearInterval(watch);
          el.pause();
          URL.revokeObjectURL(url);
          if (st.audio === mine) {
            st.audio = null;
            noteSpeaking(page, null);
          }
          if (m) reply(f, { id, ...m });
        };
        const mine: NonNullable<PageState["audio"]> = { id, stop: (why) => end(why === "gone" ? null : { ev: "ended", stopped: true }) };
        st.audio = mine;
        el.onplaying = () => {
          if (over) return;
          if (span) heard.set(heardKey, { span, done: false, at: Date.now() });
          noteSpeaking(page, text, () => mine.stop("stopped"));
          reply(f, { id, ev: "started", at: Date.now() });
          el.onplaying = null;
        };
        el.onended = () => {
          const h = heard.get(heardKey);
          if (span && h && h.span === span) heard.set(heardKey, { span, done: true, at: Date.now() });
          end({ ev: "ended", stopped: false });
        };
        el.onerror = () => end({ ev: "error", error: "vc.speak: the sound could not play" });
        el.play().catch((e) => end({ ev: "error", error: `vc.speak: the app could not play it (${(e as Error)?.name ?? "error"})` }));
        return;
      }
      case "audio-stop": {
        heard.delete(`${page}|${f.getAttribute(LIVE_CONV_ATTR) || "active"}`);
        st.audio?.stop("stopped");
        return;
      }
      case "media": {
        // vc.media: a file from the page's folder, by script, whenever it asks.
        if (!isId(d.id)) return;
        const id = d.id;
        const at = typeof d.ref === "string" ? pageFilePath(page, d.ref) : null;
        if (!at) return void fail(id, "vc.media: a file in the page's folder, by its relative name");
        if (!host.readFile) return void fail(id, "vc.media: this app has no files for pages");
        void host.readFile(at).then(
          (b) => {
            if (!b) return fail(id, `vc.media: no file ${String(d.ref)}`);
            if (b.byteLength > MEDIA_MAX_BYTES) return fail(id, `vc.media: over ${MEDIA_MAX_BYTES} bytes`);
            const buf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
            reply(f, { id, ev: "media", buf, mime: MEDIA_TYPES[at.split(".").pop()!.toLowerCase()] ?? "" }, [buf]);
          },
          (e) => fail(id, `vc.media: ${String((e as Error)?.message ?? e)}`),
        );
        return;
      }
      case "file-read":
      case "file-write":
      case "file-watch": {
        // vc.file: the data file this page stands on, and only that: the one the note names ("file=week.ics") or the page's
        // own <meta name="vc-file">, read from what the app put in the frame, not from what the page says now.
        if (!isId(d.id)) return;
        const id = d.id, own = ownFiles(f), ref = String(d.ref || own[0] || "");
        const at = own.includes(ref) ? pageFilePath(page, ref) : null;
        if (!at || !host.readFile) return void fail(id, `vc.file: this page was not given ${ref ? `the file ${ref}` : "a file"}`);
        const read = async () => new TextDecoder().decode((await host.readFile!(at).catch(() => null)) ?? new Uint8Array());
        if (d.op === "file-read" && d.raw) return void host.readFile(at).then((b) => (b ? reply(f, { id, ev: "file", buf: b.slice().buffer }) : fail(id, `vc.file: no file ${ref}`)), (e) => fail(id, String(e)));
        if (d.op === "file-read") return void read().then((text) => reply(f, { id, ev: "file", text }));
        if (d.op === "file-watch") return void (host.onFile && st.subs.set(id, host.onFile(at, () => void read().then((text) => reply(f, { id, ev: "file", text })))));
        if (typeof d.text !== "string" || d.text.length > FILE_MAX || !host.writeFile || /\.(?:html?|md|markdown)$/i.test(at)) return void fail(id, "vc.file: a data file, up to 5 MB of text");
        const text = d.text, base = typeof d.base === "string" ? d.base : null;
        const turn = (writing.get(at) ?? Promise.resolve()).then(async () => {
          const now = await read();
          if (now !== (base ?? "")) return reply(f, { id, ev: "file", ok: false, text: now });
          await host.writeFile!(at, text);
          reply(f, { id, ev: "file", ok: true, text });
        }).catch((e) => fail(id, `vc.file: ${String((e as Error)?.message ?? e)}`));
        writing.set(at, turn as Promise<void>);
        return;
      }
      case "chat-sub": {
        // vc.chat.subscribe: the chat the frame is shown in (an inline page), else the active one (the viewer).
        if (!isId(d.id)) return;
        const id = d.id;
        if (!host.chat) return void fail(id, "vc.chat: this app shows no chat");
        st.subs.get(id)?.();
        const conv = f.getAttribute(LIVE_CONV_ATTR) || null;
        // A page the running reply has just put in the chat hears that reply from its start (its first words are
        // said, not skipped as said before it came): the reply so far shows this page.
        const name = page.split("/").pop() ?? "";
        // Drawn again within moments of its voice (the frame was made anew): it goes on from the piece it was saying.
        const was = heard.get(`${page}|${conv ?? "active"}`);
        const resumeAt = was && Date.now() - was.at < RESUME_MS ? (was.done ? was.span[1] : was.span[0]) : null;
        const undo = host.chat(conv, (event) => {
          if (event.type !== "reply" || !event.initial) return reply(f, { id, ev: "chat", event });
          reply(f, { id, ev: "chat", event: resumeAt !== null ? { ...event, resumeAt } : !event.ended && name && event.text.includes(name) ? { ...event, mine: true } : event });
        });
        noteFollowing(page, id, conv ?? "active");
        st.subs.set(id, () => {
          undo();
          noteFollowing(page, id, null);
          dropDrawnSoon(conv ?? "active");
        });
        return;
      }
      case "chat-drawn": {
        // vc.speak.follow: the blocks of the reply it reads that it has drawn (the chat shows no more: src/voiceGate.ts).
        setDrawn(f.getAttribute(LIVE_CONV_ATTR) || "active", typeof d.n === "number" && Number.isFinite(d.n) ? d.n : null);
        return;
      }
      case "chat-said": {
        // vc.speak.follow: a piece of the reply starts playing, or the reply ended (said whole, or cut).
        const b: { add?: string; ms?: number; end?: "done" | "cut"; text?: string } = {};
        if (typeof d.add === "string") b.add = d.add.slice(0, 4000);
        if (typeof d.ms === "number" && Number.isFinite(d.ms)) b.ms = d.ms;
        if (d.end === "done" || d.end === "cut") b.end = d.end;
        if (typeof d.text === "string") b.text = d.text.slice(0, 20_000);
        host.said?.(f.getAttribute(LIVE_CONV_ATTR) || null, b);
        return;
      }
      case "chat-spoken": {
        // vc.speak.follow: this frame's chat is read aloud (renewed each minute by the page).
        host.spoken?.(f.getAttribute(LIVE_CONV_ATTR) || null);
        return;
      }
      case "chat-unsub": {
        const undo = typeof d.sub === "number" ? st.subs.get(d.sub) : undefined;
        if (undo) {
          undo();
          st.subs.delete(d.sub as number);
        }
        return;
      }
      case "mic-stop": {
        if (st.mic && st.mic.id === d.id) st.mic.stop();
        return;
      }
      case "offer": {
        // vc.offer: the page's offers, registered under its vault path (src/pluginOffers.ts) for PluginRead / PluginAct.
        const decl = d.decl as Offers | null;
        const name = typeof d.name === "string" && d.name.trim() ? d.name.trim().slice(0, 120) : (page.split("/").pop() ?? page);
        void (st.grant ?? grantOf(f, st, page)).then((g) => {
          if (!g || !decl || typeof decl !== "object") return;
          dropOffers(st, false);
          const w0 = f.contentWindow;
          let mine: PageState["offer"] = null;
          const alive = () => f.isConnected !== false && f.contentWindow === w0 && !!mine && st.offer === mine;
          const ask = (kind: "state" | "action", n: string, args?: Record<string, unknown>) =>
            new Promise<unknown>((resolve, reject) => {
              const call = ++offerCalls;
              const t = setTimeout(() => {
                st.calls.delete(call);
                reject(new Error("the page did not answer"));
              }, OFFER_TIMEOUT_MS + 1000);
              st.calls.set(call, (r) => {
                clearTimeout(t);
                if (r.ok === true) resolve(r.value);
                else reject(new Error(String(r.error ?? "the page refused")));
              });
              reply(f, { ev: "offer-call", call, kind, name: n, ...(args ? { args } : {}) });
            });
          const offers: Offers = {
            state: Object.fromEntries(Object.entries(decl.state ?? {}).map(([n, v]) => [n, { description: String(v?.description ?? ""), read: () => ask("state", n) }])),
            actions: Object.fromEntries(Object.entries(decl.actions ?? {}).map(([n, v]) => [n, { description: String(v?.description ?? ""), ...(v?.args ? { args: v.args } : {}), run: (a: Record<string, unknown>) => ask("action", n, a) }])),
            events: Object.fromEntries(Object.entries(decl.events ?? {}).map(([n, v]) => [n, { description: String(v?.description ?? "") }])),
          };
          try {
            mine = declareOffers(pluginIdOf(page), name, offers, alive);
            st.offer = mine;
          } catch (err) {
            reply(f, { ev: "offer-refused", error: String((err as Error)?.message ?? err) });
          }
        });
        return;
      }
      case "offer-emit": {
        if (st.offer && typeof d.event === "string") st.offer.handle.emit(d.event, d.payload);
        return;
      }
      case "offer-result": {
        const cb = typeof d.call === "number" ? st.calls.get(d.call) : undefined;
        if (!cb) return;
        st.calls.delete(d.call as number);
        cb(d);
        return;
      }
    }
  };

  const onTheme = () => {
    for (const f of Array.from(doc.querySelectorAll<HTMLIFrameElement>(`iframe[${LIVE_ATTR}]`))) {
      const st = f.contentWindow ? pages.get(f.contentWindow) : null;
      if (st?.grant) void st.grant.then((g) => g && reply(f, env(f, g)));
    }
  };
  const mo = new win.MutationObserver(onTheme);
  mo.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
  // A plugin the supervisor stopped (change 1.6): whatever the bridge holds for its frames goes (its frames go too).
  const release = (st: PageState) => {
    st.ro?.disconnect();
    st.ro = null;
    st.mic?.stop();
    st.grant = null;
    dropOffers(st);
    dropLive(st);
  };
  const onStopped = (e: Event) => {
    const plugin = pluginIdOf(String((e as CustomEvent<{ plugin?: unknown }>).detail?.plugin ?? ""));
    for (const [f, st] of [...held]) {
      if (pluginIdOf(f.getAttribute(LIVE_ATTR) ?? "") !== plugin) continue;
      held.delete(f);
      release(st);
    }
  };
  win.addEventListener("message", onMessage);
  win.addEventListener(PLUGIN_STOPPED_EVENT, onStopped);
  return () => {
    win.removeEventListener("message", onMessage);
    win.removeEventListener(PLUGIN_STOPPED_EVENT, onStopped);
    mo.disconnect();
  };
}

/** Host-side microphone for a page: one recording per page, a visible badge with a Stop, a time cap. Chunks go to the page as audio blobs. */
async function startMic(
  f: HTMLIFrameElement,
  st: PageState,
  id: number,
  want: string,
  page: string,
  reply: (f: HTMLIFrameElement, m: Record<string, unknown>, t?: Transferable[]) => void,
  fail: (id: unknown, error: string) => unknown,
): Promise<void> {
  if (st.mic) return void fail(id, "vc.mic: already recording");
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return void fail(id, "vc.mic: this device cannot record");
  st.mic = { id, stop: () => {} };
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    st.mic = null;
    return void fail(id, `vc.mic: microphone refused (${(e as Error)?.name ?? "error"})`);
  }
  const mime = [want, "audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((m) => m && MediaRecorder.isTypeSupported(m)) ?? "";
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const type = rec.mimeType || mime || "audio/webm";
  const badge = document.createElement("div");
  badge.setAttribute("data-el", "live-mic-badge");
  badge.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483000;display:flex;gap:8px;align-items:center;padding:6px 10px;border-radius:999px;background:#b3261e;color:#fff;font:12px system-ui,sans-serif;box-shadow:0 2px 8px #0006";
  badge.textContent = `● ${page.split("/").pop() ?? "page"} is recording `;
  const stopBtn = document.createElement("button");
  stopBtn.textContent = "Stop";
  stopBtn.style.cssText = "border:0;border-radius:999px;padding:2px 8px;background:#fff;color:#b3261e;font:inherit;cursor:pointer";
  badge.append(stopBtn);
  document.body.append(badge);
  let ended = false;
  const timer = setTimeout(() => stop(), LIVE_LIMITS.micSeconds * 1000);
  const stop = () => {
    if (rec.state !== "inactive") rec.stop();
    else finish();
  };
  const finish = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    stream.getTracks().forEach((t) => t.stop());
    badge.remove();
    st.mic = null;
    noteMic(page, null);
    reply(f, { id, ev: "done", mimeType: type });
  };
  stopBtn.onclick = stop; // data-offer="app/viewer.stopMic"
  st.mic = { id, stop };
  noteMic(page, stop);
  // Chunks go out in order, and "done" only after the last one.
  let chain: Promise<void> = Promise.resolve();
  rec.ondataavailable = (ev) => {
    if (!ev.data.size) return;
    chain = chain.then(async () => {
      const buf = await ev.data.arrayBuffer();
      if (buf.byteLength <= LIVE_LIMITS.micChunkBytes) reply(f, { id, ev: "chunk", data: buf, mimeType: type }, [buf]);
    });
  };
  rec.onstop = () => void chain.then(finish);
  rec.onerror = () => stop();
  rec.start(250);
  reply(f, { id, ev: "started", mimeType: type });
}
