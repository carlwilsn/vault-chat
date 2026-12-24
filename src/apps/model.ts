// Apps: small worlds in the vault. An app is one folder, .apps/<Name>/: its page (app.html) and what it keeps, side by
// side. The folder is the app: its name is the folder's, copying the folder (to another vault too) copies the app, and
// nothing in it names a vault or a path outside it. The page says, in one place, what the app is:
//
//   <script type="application/json" id="app">{"name":"To do","about":"…","state":"todo.json"}</script>
//   <script id="actions">actions({ fresh(){…}, check(s){…}, do:{add:{about,args,run(s,a,ctx){…}}}, read:{list:{…}} })</script>
//
//   STATE    what lasts: a data file of Carl's (`state`: its name, beside the page), or something the box knows
//            ("box:workers", "box:apps"), or a process the box runs (`process`). It outlives the page.
//   ACTIONS  the named things that can be done to it (`do`) and asked of it (`read`). `run(s, a, ctx)` changes `s`
//            and returns what to tell the caller. The same code runs in the page (at once, to show it) and on the box
//            (server/apps/host.ts, in a sandbox: that run is the one that counts).
//   VIEWS    any number: the page in a tile, or in two. They show the state and call actions, nothing else.
//
// The simplest app is an address (`url`): a web tile and nothing else, no page of its own.
//
// Whoever acts goes the same way: Carl's click (vc.app.do), the agent, another app (ctx.use / vc.app.of), the clock.
// This file is the part every side shares. KERNEL is plain script text: the page (src/apps/base.ts) and the box's
// sandboxed worker (server/apps/worker.ts) both run it, so an action means the same in both.

export type Clock = { every: string; do: string; about?: string; args?: Record<string, unknown> };
export type Follow = { app: string; do: string; about?: string };
/** A program: a shell command, started when a window shows the app and ended when none does. It serves HTTP on
 *  127.0.0.1:$PORT; `path` is the page to show. It runs with no network but its own, reads the system's programs, the
 *  app's folder and the folders in `reads`, and writes only the app's `data` folder ($DATA: in the vault, so kept in its history and synced), a
 *  folder on the box for what can be made again ($CACHE: kept between runs, gone with the app) and a /tmp of its own.
 *  `versions`: a git repository whose worktrees are the versions Carl can pick from; the one picked is $TREE. `version`:
 *  the branch it starts with until he picks one; that branch gone, main. */
export type Program = { command: string; path: string; reads: string[]; versions?: string; version?: string; memoryMB: number };
export type AppManifest = {
  name: string;
  about: string;
  /** A file name beside the page, or "box:<source>". Absent: the app keeps nothing (its page is all there is). */
  state?: string;
  /** An address app: opening it opens this http(s) address in a web tile, once (again: that tile is focused, wherever it
   *  has gone since). The rest of the page is not used. */
  url?: string;
  /** With `url`: the tile's address bar is shown, the cursor in it. Absent: hidden, as every web tile's. */
  bar?: boolean;
  /** Other apps it may call or read, by name; no others. */
  uses: string[];
  /** What it does while closed: on a clock, or when another app's state changes. Nothing until Carl switches it on. */
  background: { clock: Clock[]; follow: Follow[] };
  /** A program the box runs for it (server/apps/process.ts). */
  process?: Program;
  /** Its icon: the path of a 24 by 24 line drawing. Absent: a plain window. */
  icon?: string;
  /** Files beside the page it may read as bytes (vc.file(name).bytes()). */
  files: string[];
  /** It shows and opens web pages in tiles (app.web): it sees which are open and their words, and opens one on a click. */
  web?: boolean;
};

/** Where a vault's apps are, and one app's page. */
export const APPS_DIR = ".apps";
export const pageOf = (name: string) => `${APPS_DIR}/${name}/app.html`;
/** ".apps/To do/app.html" (or a full path ending so) → "To do"; null: not an app's page. */
export const appName = (path: string | null | undefined): string | null => /(?:^|[\\/])\.apps[\\/]([^\\/]+)[\\/]app\.html$/.exec(path ?? "")?.[1] ?? null;
/** A name an app may have: one folder name, on any system. */
export const goodName = (s: string) => /^[^\\/:*?"<>|.\x00-\x1f][^\\/:*?"<>|\x00-\x1f]{0,59}$/.test(s) && !/[ .]$/.test(s);

const tag = (html: string, id: string, max = html.length): string | null => {
  const m = new RegExp(`<script\\b[^>]*\\bid=["']${id}["'][^>]*>([\\s\\S]*?)</script>`, "i").exec(html.slice(0, max));
  return m ? m[1]! : null;
};
/** The page's app declaration; null: an ordinary page. Throws, in words, when it is there and cannot be read. */
export function appOf(html: string): AppManifest | null {
  const text = tag(html, "app", 65536);
  if (text === null) return null;
  let j: Record<string, any>;
  try {
    j = JSON.parse(text);
  } catch (e) {
    throw new Error(`its declaration (<script id="app">) is not valid JSON: ${(e as Error).message}`);
  }
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x).slice(0, 20) : []);
  if (j.url !== undefined && !isAddress(j.url)) throw new Error("its “url” is not a web address (http or https, with no name or password in it)");
  const bg = j.background && typeof j.background === "object" ? j.background : {};
  return {
    name: String(j.name ?? "").trim().slice(0, 60),
    about: String(j.about ?? "").trim().slice(0, 300),
    ...(typeof j.state === "string" && j.state ? { state: j.state } : {}),
    ...(j.url ? { url: String(j.url).trim(), ...(j.bar === true ? { bar: true } : {}) } : {}),
    uses: strs(j.uses),
    files: strs(j.files),
    ...(j.web === true ? { web: true } : {}),
    ...(typeof j.icon === "string" && /^[MmLlHhVvCcSsQqTtAaZz0-9 ,.\-]{1,1200}$/.test(j.icon) ? { icon: j.icon } : {}),
    background: {
      clock: (Array.isArray(bg.clock) ? bg.clock : []).filter((c: any) => c && everyMs(c.every) && typeof c.do === "string").slice(0, 5),
      follow: (Array.isArray(bg.follow) ? bg.follow : []).filter((c: any) => c && typeof c.app === "string" && typeof c.do === "string").slice(0, 5),
    },
    ...(j.process && typeof j.process === "object" && typeof j.process.command === "string" ? { process: { command: j.process.command, path: typeof j.process.path === "string" && j.process.path.startsWith("/") ? j.process.path : "/", reads: strs(j.process.reads), ...(typeof j.process.versions === "string" ? { versions: j.process.versions } : {}), ...(typeof j.process.version === "string" ? { version: j.process.version } : {}), memoryMB: Math.min(3000, Math.max(64, Number(j.process.memoryMB) || 512)) } } : {}),
  };
}
function isAddress(v: unknown): boolean {
  try { const u = new URL(String(v).trim()); return typeof v === "string" && /^https?:$/.test(u.protocol) && !!u.hostname && !u.username && !u.password; } catch { return false; }
}
export const actionsOf = (html: string): string => tag(html, "actions") ?? "";

/** "30s", "5m", "1h", "1d" → ms; at least 10 s; 0: not a time. */
export function everyMs(s: unknown): number {
  const m = /^\s*(\d+)\s*(s|m|h|d)\s*$/.exec(String(s ?? ""));
  return m ? Math.max(10_000, Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s"]) : 0;
}

export type StateKind = "json" | "text" | "bytes";
const TEXT = /\.(csv|tsv|txt|svg|xml|yaml|yml|toml|vcf|srt|bib|tex|log|geojsonl|jsonl)$/i;
export const kindOf = (file: string): StateKind => (/\.(json|geojson)$/i.test(file) ? "json" : TEXT.test(file) ? "text" : "bytes");
/** Files no app may keep its state in: a page (it would be running code), a note (Carl's words), hidden ones. */
export const mayHold = (file: string): boolean => !/\.(html?|md|markdown|js|mjs|ts|sh|py)$/i.test(file) && !file.split("/").some((s) => s === "" || s === ".." || s.startsWith("."));

export type ActionInfo = { name: string; about: string; args: Record<string, string>; changes: boolean };

/** `vcAppKernel()`: {define, describe, run, parse}. Plain script, no imports: see above. */
export const KERNEL = String.raw`
// Days and times, for actions and views alike (local ones: Carl's).
function midnight(ms){var d=new Date(ms==null?Date.now():ms);return new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime();}
function addDays(ms,n){var d=new Date(ms);return new Date(d.getFullYear(),d.getMonth(),d.getDate()+n,d.getHours(),d.getMinutes(),d.getSeconds()).getTime();}
function day(ms){var d=new Date(ms==null?Date.now():ms),p=function(n){return (n<10?"0":"")+n;};return d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate());}
function when(ms){var d=new Date(ms==null?Date.now():ms),p=function(n){return (n<10?"0":"")+n;};return day(ms)+"T"+p(d.getHours())+":"+p(d.getMinutes());}
function fmtDay(ms){var d=new Date(ms);return ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][d.getDay()]+", "+["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()]+" "+d.getDate();}
function fmtTime(ms){var d=new Date(ms),m=d.getMinutes();return (d.getHours()%12||12)+":"+(m<10?"0":"")+m+(d.getHours()<12?" am":" pm");}
function vcAppKernel(){
"use strict";
var spec={do:{},read:{}};
function own(o,k){return o&&Object.prototype.hasOwnProperty.call(o,k)?o[k]:null;}
function kinds(d){var m=/^\s*([a-z\/]+)(\?)?\s*(?::\s*([\s\S]*))?$/i.exec(String(d));return m?{type:m[1].toLowerCase(),opt:!!m[2],about:m[3]||""}:{type:"any",opt:true,about:String(d)};}
function time(v){
  if(typeof v==="number"&&isFinite(v))return v;
  var s=String(v).trim(),m=/^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d))?)?$/.exec(s);
  if(m)return new Date(+m[1],+m[2]-1,+m[3],+(m[4]||0),+(m[5]||0),+(m[6]||0)).getTime();
  var t=Date.parse(s);return isNaN(t)?null:t;
}
function fit(name,want,a){
  a=a==null?{}:a;if(typeof a!=="object"||Array.isArray(a))throw new Error(name+": its values must be named, like {title: …}");
  var out={},names=Object.keys(want||{});
  Object.keys(a).forEach(function(k){if(names.indexOf(k)<0)throw new Error(name+" has no “"+k+"”. It takes "+(names.join(", ")||"nothing"));});
  names.forEach(function(k){
    var d=kinds(want[k]),v=a[k];
    if(v===undefined||v===null&&d.opt){if(v===null)out[k]=null;else if(!d.opt)throw new Error(name+" needs “"+k+"”"+(d.about?" ("+d.about+")":""));return;}
    if(d.type==="number"){v=typeof v==="string"&&v.trim()?+v:v;if(typeof v!=="number"||!isFinite(v))throw new Error(name+": “"+k+"” must be a number");}
    else if(d.type==="text"){if(typeof v==="object")throw new Error(name+": “"+k+"” must be text");v=String(v);}
    else if(d.type==="time"){var t=time(v);if(t===null)throw new Error(name+": “"+k+"” must be a time, like 2026-12-23T14:00");v=t;}
    else if(d.type==="yes/no")v=v===true||v==="true"||v==="yes"||v===1;
    else if(d.type==="list"&&!Array.isArray(v))throw new Error(name+": “"+k+"” must be a list");
    out[k]=v;
  });
  return out;
}
/** The file's text → what run() gets. json: the value; text: {text}; bytes: {base64}. A missing file: fresh(). */
function parse(kind,text){
  var s;
  if(text==null){s=spec.fresh?spec.fresh():kind==="json"?{}:"";return kind==="json"?s:kind==="text"?{text:String(s)}:{base64:String(s)};}
  if(kind==="json"){try{s=JSON.parse(text);}catch(e){throw new Error(where(text,e));}}
  else s=kind==="text"?{text:text}:{base64:text};
  if(spec.check){var bad=spec.check(s);if(bad)throw new Error(String(bad));}
  return s;
}
function where(text,e){var m=/position (\d+)/.exec(e.message),l=/line (\d+)/.exec(e.message);var n=l?+l[1]:m?text.slice(0,+m[1]).split("\n").length:0;return "it is not valid JSON"+(n?" (line "+n+")":"");}
function print(kind,s){return kind==="json"?JSON.stringify(s,null,1)+"\n":kind==="text"?s.text:s.base64;}
function rng(seed){var a=(seed>>>0)||1;return function(){a|=0;a=a+0x6D2B79F5|0;var t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};}
/** ctx: {now, seed, who, use?(app, action, args)}: the same now and seed give the same result in the page and on the box. */
function context(c){
  var r=rng(c.seed),n=0;
  return {now:c.now,who:c.who||"",since:c.since||null,random:r,id:function(){n++;var s="";while(s.length<10)s+=Math.floor(r()*36).toString(36);return s;},
    use:function(app){return {do:function(name,args){return c.use(app,name,args||{},true);},read:function(name,args){return c.use(app,name,args||{},false);}};}};
}
return {
  define:function(o){spec={do:o.do||{},read:o.read||{},fresh:o.fresh,check:o.check};},
  describe:function(){var out=[];["do","read"].forEach(function(w){Object.keys(spec[w]).forEach(function(k){var x=spec[w][k];out.push({name:k,about:String(x.about||""),args:x.args||{},changes:w==="do"});});});return out;},
  has:function(name){return !!(own(spec.do,name)||own(spec.read,name));},
  changes:function(name){return !!own(spec.do,name);},
  parse:parse,print:print,
  /** → {text?: the new file (only when changed), result}. May be a promise (an action that asks another app). */
  run:function(name,args,kind,text,c){
    var act=own(spec.do,name),x=act||own(spec.read,name);
    if(!x||typeof x.run!=="function")throw new Error("there is no action “"+name+"”. It has "+Object.keys(spec.do).concat(Object.keys(spec.read)).join(", "));
    var a=fit(name,x.args,args),s=kind?parse(kind,text):null;
    var born=act&&kind&&text==null?print(kind,s):undefined; // (what an undo of the first change goes back to)
    var end=function(r){var o={result:r===undefined?null:r};if(born!==undefined)o.from=born;if(act&&kind){var t=print(kind,s);if(t!==text)o.text=t;}return o;};
    var r=x.run(s,a,context(c));
    return r&&typeof r.then==="function"?r.then(end):end(r);
  }
};
}`;
