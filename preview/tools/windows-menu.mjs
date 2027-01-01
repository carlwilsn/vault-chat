// The Windows check of the window's own menu (src-tauri/src/key_menu.rs), in the REAL app with real keys: no key opens it
// or puts the window in menu mode, not even for a moment, in the main window, a New window or a web page's view, with
// Alt+Space claimed or held by another program. Alt+Space still turns hold to talk on and off, Space held right after it
// starts dictating, and the mouse and Alt+F4 still do what Windows does. What is watched while the keys go: the GUI
// thread's menu flags and any menu window on the screen (class #32768), every few microseconds.
//   node --experimental-websocket preview/tools/windows-menu.mjs --exe <vault-chat.exe> --out <dir>
// (Raw CDP: Playwright pretends the page always has focus.) Exits 1 when a check fails.
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const opt = (k) => process.argv[process.argv.indexOf(`--${k}`) + 1];
const EXE = resolve(opt("exe")), OUT = resolve(opt("out"));
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = [];
const row = (name, ok, detail) => (rows.push({ name, ok, detail }), console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`));

const PRE = `
Add-Type @"
using System; using System.Text; using System.Threading; using System.Runtime.InteropServices;
public class K {
  [StructLayout(LayoutKind.Sequential)] public struct KI { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit, Size=40)] public struct IN { [FieldOffset(0)] public uint type; [FieldOffset(8)] public KI ki; }
  [StructLayout(LayoutKind.Sequential)] public struct GTI { public int cb; public uint flags; public IntPtr a,f,c,m,s,ca; public int l,t,r,b; }
  public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] static extern uint SendInput(uint n, IN[] i, int s);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint t, ref GTI g);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string c, string t);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, uint x, uint y, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr h, int i, uint m, uint v);
  public static void Click(int x, int y, bool right) { SetCursorPos(x,y); Thread.Sleep(80); mouse_event(right?8u:2u,0,0,0,IntPtr.Zero); mouse_event(right?16u:4u,0,0,0,IntPtr.Zero); }
  static void Key(ushort vk, bool up) { var i=new IN[1]; i[0].type=1; i[0].ki.vk=vk; i[0].ki.scan=(ushort)(vk==0x5B?0x5B:vk==0xA4?0x38:vk==0x20?0x39:vk==0x73?0x3E:0); i[0].ki.flags=(uint)((up?2:0)|(vk==0x5B?1:0)); SendInput(1,i,40); }
  // "A+ S+ 60 S- A-": A Alt, S Space, W Win, E Esc, F F4, X x; a number waits (ms).
  static void Seq(string q) { foreach (var t in q.Split(' ')) { int ms; if (int.TryParse(t, out ms)) { Thread.Sleep(ms); continue; } Key((ushort)(t[0]=='A'?0xA4:t[0]=='S'?0x20:t[0]=='W'?0x5B:t[0]=='E'?0x1B:t[0]=='F'?0x73:0x58), t[1]=='-'); } }
  // The keys (or a right click at x,y), and what Windows showed of a menu from the first of them to 700 ms after the last.
  public static string Run(string q, int x, int y) {
    var h=GetForegroundWindow(); uint p; uint thread=GetWindowThreadProcessId(h, out p); bool stop=false; long menu=0, mode=0, looks=0; double first=-1;
    var clock=System.Diagnostics.Stopwatch.StartNew();
    var w=new Thread(() => { var g=new GTI(); g.cb=Marshal.SizeOf(typeof(GTI)); while(!Volatile.Read(ref stop)) { looks++; bool seen=false; if(GetGUIThreadInfo(thread, ref g) && (g.flags & 0x1c)!=0) { mode++; seen=true; } var m=FindWindow("#32768", null); if(m!=IntPtr.Zero && IsWindowVisible(m)) { menu++; seen=true; } if(seen && first<0) first=clock.Elapsed.TotalMilliseconds; } });
    w.Start(); Thread.Sleep(30);
    if(q!="") Seq(q); else Click(x, y, true);
    Thread.Sleep(700); Volatile.Write(ref stop, true); w.Join();
    string n="?"; try { n=System.Diagnostics.Process.GetProcessById((int)p).ProcessName; } catch {}
    return "{\\"front\\":\\""+n+"\\",\\"menu\\":"+menu+",\\"mode\\":"+mode+",\\"looks\\":"+looks+",\\"first\\":"+((int)first)+"}";
  }
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static IntPtr AppWindow() { return FindWindow("Tauri Window", null); }
  public static bool MenuOpen() { var m=FindWindow("#32768", null); return m!=IntPtr.Zero && IsWindowVisible(m); }
  public static void Cancel(IntPtr h) { PostMessage(h, 0x1F, IntPtr.Zero, IntPtr.Zero); Thread.Sleep(300); }
  public static void Esc() { Seq("A- S- W- F- E+ E- 60 E+ E-"); }
}
"@
`;
const ps = (s) => execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", PRE + s], { encoding: "utf8", timeout: 60_000 }).trim();

// The app opens a note of its own (the smoke test's first steps), then stays open.
const smoke = JSON.parse(readFileSync(join(ROOT, "test/selftest/smoke.json"), "utf8")).steps;
const NOTE = smoke.slice(0, 1 + smoke.findIndex((x) => x.waitFor === ".cm-content"));
const steps = join(OUT, "menu.steps.json");
writeFileSync(steps, JSON.stringify({ steps: [...NOTE, ...Array(60).fill({ wait: 10000 })] }));
const app = spawn(EXE, [], { env: { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:9", VC_SELFTEST: steps, VC_SELFTEST_OUT: join(OUT, "menu.result.json"), VC_SELFTEST_TIMEOUT: "900" }, stdio: ["ignore", "pipe", "pipe"] });
for (const s of [app.stdout, app.stderr]) s.on("data", (d) => appendFileSync(join(OUT, "menu.app.log"), d));
const kill = (pid) => { try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* gone */ } };

/** A page of the app over its own CDP socket. */
async function attach(match) {
  let t;
  for (let i = 0; i < 90 && !t; i++) {
    await sleep(1000);
    t = await fetch("http://127.0.0.1:9333/json").then((r) => r.json()).then((l) => l.find((x) => x.type === "page" && /tauri/.test(x.url) && match(x.url))).catch(() => null);
  }
  if (!t) return null;
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = no)));
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
  return async (expression) => {
    const n = ++id;
    const m = await new Promise((ok, no) => {
      waiting.set(n, ok);
      setTimeout(no, 130_000, new Error("the page did not answer in 130 s"));
      ws.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? "eval");
    return m.result?.result?.value;
  };
}
// The cursor at the end of a note (a place to dictate); with none to open, in a box of its own. Every state hold to talk
// goes through is kept (the title bar's bars).
const READY = (tries) => `(async () => {
  for (let i = 0; i < ${tries} && !document.querySelector(".cm-content"); i++) await new Promise((r) => setTimeout(r, 500));
  let b = document.querySelector(".cm-content");
  const note = !!b;
  if (!b) { b = document.createElement("textarea"); b.style.cssText = "position:fixed;left:100px;top:200px;width:300px;height:100px;z-index:2147483647"; document.body.append(b); }
  window.__box = b; window.__talk = [];
  const now = () => document.querySelector("[data-talk]")?.dataset.talk ?? "off"; window.__now = now;
  new MutationObserver(() => { const t = now(); if (t !== (window.__talk.at(-1) ?? "off")) window.__talk.push(t); }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-talk"] });
  window.__text = () => (note ? [...document.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\\n") : b.value);
  // A page with much to do: every Alt pressed finds it busy for this long.
  window.__busy = 0; addEventListener("keydown", (e) => { if (e.key === "Alt" && !e.repeat) { const t = performance.now(); while (performance.now() - t < window.__busy); } }, true);
  navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
  return (note ? "a note" : "a box of the check's own"); })()`;
const reset = (page) => page(`(() => { __talk.length = 0; const b = __box; b.focus(); if (b.value !== undefined) b.setSelectionRange(b.value.length, b.value.length); else { const s = getSelection(); s.selectAllChildren(b); s.collapseToEnd(); } window.__was = __text(); return b.contains(document.activeElement) && document.hasFocus(); })()`);
const said = (page) => page(`(() => { const t = __text(); return { now: __now(), talk: __talk.slice(), text: t.startsWith(__was) ? t.slice(__was.length) : "?" + t.slice(-20), focus: document.hasFocus() }; })()`);

/** Keys in the window in front; `want` of what the page says after. */
let window_ = 0;
async function keys(page, name, seq, want = () => true) {
  ps("[K]::Esc()");
  window_ = ps("[K]::GetForegroundWindow()");
  const focus = await reset(page);
  await sleep(150);
  const w = JSON.parse(ps(`[K]::Run("${seq}", 0, 0)`));
  ps(`[K]::Esc(); if([K]::MenuOpen()) { [K]::Cancel([IntPtr]${window_}) }`);
  const s = await said(page);
  ps("[K]::Esc()");
  const quiet = !w.menu && !w.mode;
  row(name, quiet && w.front === "vault-chat" && focus && want(s), `${seq} | ${quiet ? "no menu" : `MENU ${w.first} ms after the start (window ${w.menu}, menu mode ${w.mode} of ${w.looks} looks)`} | ${s.now} [${s.talk.join(" ")}] text ${JSON.stringify(s.text)}${focus && s.focus ? "" : " (page without focus)"}${w.front === "vault-chat" ? "" : ` in front: ${w.front}`}`);
}
const off = async (page) => { for (let i = 0; i < 2 && (await said(page)).now !== "off"; i++) { ps(`[K]::Run("A+ 40 S+ 40 S- 40 A-", 0, 0)`); ps("[K]::Esc()"); } };
const began = (s) => s.talk.some((t) => /opening|quiet|hearing/.test(t));

try {
  const page = await attach((u) => !/window=\d/.test(u));
  if (!page) throw new Error("the app's page never answered");
  await sleep(4000);
  const hwnd = ps("[K]::AppWindow()"); // (the process's own "main window" can be a hidden one)
  /** A click in the text: the page has the keyboard. */
  const click = async (page, h) => {
    const [x, y] = await page(`(() => { const r = (__box.querySelector?.(".cm-line") ?? __box).getBoundingClientRect(); return [(r.left + 20) * devicePixelRatio, (r.top + r.height / 2) * devicePixelRatio].map(Math.round); })()`);
    ps(`$r=New-Object K+RECT; [K]::GetWindowRect([IntPtr]${h}, [ref]$r) | Out-Null; [K]::Click($r.L+${x}, $r.T+${y}, $false); Start-Sleep -m 400`);
  };
  const front = (h = hwnd) => ps(`[K]::Esc(); [K]::ShowWindow([IntPtr]${h}, 5) | Out-Null; [K]::SetForegroundWindow([IntPtr]${h}) | Out-Null; Start-Sleep -m 900`);
  front();
  const place = await page(READY(240));
  row("a note to dictate into", place === "a note", place);
  await click(page, hwnd);
  /** `talks`: the cursor is where he can dictate, so a hold must do that (a New window has no note open). */
  const all = async (page, where, talks) => {
    const talked = (s) => !talks || (began(s) && !s.text);
    await keys(page, `${where}: Alt+Space, then Space held`, "A+ 60 S+ 60 S- 60 A- 120 S+ 900 S-", talked);
    await off(page);
    await keys(page, `${where}: the same, at once`, "A+ 20 S+ 20 S- 5 A- 5 S+ 900 S-", (s) => s.now !== "off");
    await off(page);
    await keys(page, `${where}: Alt let go before Space`, "A+ 60 S+ 60 A- 60 S- 120 S+ 900 S-", talked);
    await off(page);
    await page("window.__busy = 250");
    await keys(page, `${where}: the page busy, Alt+Space, then Space held`, "A+ 20 S+ 20 S- 20 A- 400 S+ 900 S-", talked);
    await off(page);
    await keys(page, `${where}: the page busy, Alt let go before Space`, "A+ 20 S+ 20 A- 20 S- 400 S+ 900 S-", talked);
    await off(page);
    await page("window.__busy = 0");
    await keys(page, `${where}: on, off, on, off`, Array(4).fill("A+ 30 S+ 30 S- 30 A- 120").join(" "), (s) => s.now === "off");
    await keys(page, `${where}: on and off with Alt held`, "A+ 40 S+ 40 S- 80 S+ 40 S- 40 A- 200 S+ 30 S-", (s) => s.now === "off");
    await keys(page, `${where}: Alt alone, then Space`, "A+ 40 A- 200 S+ 40 S- 200", (s) => s.text === " ");
  };
  await all(page, "main", true);

  // A web page's view has the keyboard.
  await page(`__TAURI_INTERNALS__.invoke("web_embed_open", { id: "menu", url: "https://example.com/", x: 300, y: 200, width: 500, height: 300, visible: true })`);
  await sleep(4000);
  ps(`$r=New-Object K+RECT; [K]::GetWindowRect([IntPtr]${hwnd}, [ref]$r) | Out-Null; [K]::Click($r.L+500, $r.T+380, $false); Start-Sleep -m 500`);
  for (const [name, seq] of [["Alt+Space, then Space", "A+ 60 S+ 60 S- 60 A- 150 S+ 60 S-"], ["Alt alone, then Space", "A+ 40 A- 200 S+ 40 S-"]]) {
    const w = JSON.parse(ps(`[K]::Run("${seq}", 0, 0); [K]::Esc()`));
    row(`in a web page's view: ${name}`, !w.menu && !w.mode && w.front === "vault-chat", `${seq} | ${w.menu || w.mode ? `MENU (window ${w.menu}, menu mode ${w.mode} of ${w.looks})` : "no menu"}`);
  }
  await page(`__TAURI_INTERNALS__.invoke("web_embed_close", { id: "menu" })`);
  front();
  await off(page);

  // Another program holds Alt+Space: the keys go to the window as they are, and Win+Alt dictates.
  const holder = spawn("powershell", ["-NoProfile", "-Command", `Add-Type -Namespace P -Name H -MemberDefinition '[DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr h,int i,uint m,uint v);'; Add-Type -AssemblyName System.Windows.Forms; $f=New-Object System.Windows.Forms.Form; $f.Show(); $f.Activate(); Start-Sleep 2; for($i=0;$i -lt 40 -and -not [P.H]::RegisterHotKey([IntPtr]::Zero,5,1,0x20);$i++){Start-Sleep -m 100}; $f.Close(); Start-Sleep 90`], { stdio: "ignore" });
  ps("Start-Sleep 1; [K]::ShowWindow([IntPtr]" + hwnd + ", 6) | Out-Null");
  await sleep(6000);
  ps(`[K]::ShowWindow([IntPtr]${hwnd}, 9) | Out-Null`);
  front();
  await click(page, hwnd);
  const taken = ps(`[K]::RegisterHotKey([IntPtr]::Zero, 5, 1, 0x20)`) === "False";
  await keys(page, `key held elsewhere (${taken}): Alt+Space, then Space`, "A+ 60 S+ 60 S- 60 A- 200 S+ 60 S-");
  await keys(page, "key held elsewhere: Win+Alt held dictates, then Space", "W+ 40 A+ 900 A- 40 W- 300 S+ 40 S-", began);
  kill(holder.pid);
  await sleep(1500);

  // A New window.
  await page(`__TAURI_INTERNALS__.invoke("app_window_open", { n: 2, focus: true })`);
  const two = await attach((u) => /window=2/.test(u));
  if (two) {
    await sleep(3000);
    await page(`__TAURI_INTERNALS__.invoke("app_window_open", { n: 2, focus: true })`);
    await sleep(900);
    console.log("New window, the cursor in:", await two(READY(60)));
    await click(two, ps("[K]::GetForegroundWindow()"));
    await all(two, "New window", false);
    await page(`__TAURI_INTERNALS__.invoke("app_window_close", { n: 2 })`).catch(() => {});
  } else row("New window", false, "its page never answered");

  // What must stay: the title bar's right click, and Alt+F4 (last: it closes the app).
  front();
  const right = JSON.parse(ps(`$r=New-Object K+RECT; [K]::GetWindowRect([IntPtr]${hwnd}, [ref]$r) | Out-Null; $o=[K]::Run("", [int](($r.L+$r.R)/2), $r.T+14); $o; [K]::Esc()`));
  console.log(`title bar, right click: ${JSON.stringify(right)}`);
  const sys = JSON.parse(ps(`Add-Type -Namespace P -Name M -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);'; [P.M]::PostMessage([IntPtr]${hwnd}, 0x313, [IntPtr]0, [IntPtr](300 -bor (300 -shl 16))) | Out-Null; $o=[K]::Run("200", 0, 0); $o; [K]::Esc()`));
  row("the menu asked for with the mouse (the taskbar's) opens", sys.menu > 0, JSON.stringify(sys));
  front();
  let gone = false;
  app.on("exit", () => (gone = true));
  ps(`[K]::Run("A+ 40 F+ 40 F- 40 A-", 0, 0)`);
  for (let i = 0; i < 20 && !gone; i++) await sleep(500);
  row("Alt+F4 closes the app", gone, gone ? "closed" : "still open after 10 s");
} catch (e) {
  row("checks", false, String(e?.message ?? e).split("\n")[0]);
} finally {
  kill(app.pid);
}
const bad = rows.filter((r) => !r.ok);
const md = [`## Windows: no key opens the window's menu (${bad.length ? `${bad.length} FAILED` : "all passed"})`, "", ...rows.map((r) => `- ${r.ok ? "pass" : "**FAIL**"} ${r.name}: ${r.detail}`), ""].join("\n");
writeFileSync(join(OUT, "menu.md"), md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
console.log(`\n${rows.length - bad.length}/${rows.length} passed`);
process.exit(bad.length ? 1 : 0);
