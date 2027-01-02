// The Windows check of the REAL app (.github/workflows/windows-check.yml): the built vault-chat.exe, in WebView2, on
// Windows, before Carl runs it. Two parts:
//  1. Self-tests (src-tauri/src/self_test.rs): the app drives itself with a steps file from test/selftest/ and exits
//     0 or 1. Run: smoke in a fresh temp vault, smoke in a vault path with spaces and non-ASCII letters, status, and
//     the tour (file tree, editor, PDF) in a copy of test/selftest/tour-vault.
//  2. The window, as Windows moves it (report 35: 22 of 68 walls were Windows/native bugs, e.g. split screen and snap):
//     the app is held open by a long self-test wait, its WebView2 answers CDP on 9333 (the CI build adds the port to
//     the main window's browser arguments, windows-check.yml),
//     and the window is snapped left and right, put in a quarter, made small, maximized, minimized and restored with
//     Win32 calls. After each, the page must fill the window, not overflow it, and throw nothing.
//     Then a web page in its own view (src-tauri/src/web_embed.rs): one that lays itself out by script must read its
//     view's true size and hear of every change of it (made, moved while it loads, resized, hidden, zoomed, reloaded).
//     And the frames inside a page, another site's (windows-frames.mjs).
//  3. "Install & restart" (src/restartScreen.ts): the prompt pressed in the real app, its process ended where the
//     installer ends it, and the app started again: the window and the screen are as they were.
//
//   node preview/tools/windows-app.mjs --exe src-tauri/target/debug/vault-chat.exe --out <dir>
// Writes <out>/summary.md (a table, also the job summary) and <out>/results.json; exits 1 when anything failed.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync, appendFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { webFrameChecks } from "./windows-frames.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const EXE = resolve(opt("exe", join(ROOT, "src-tauri/target/debug/vault-chat.exe")));
const OUT = resolve(opt("out", join(tmpdir(), "vc-windows-check")));
const only = opt("only", "")?.split(",").filter(Boolean);
mkdirSync(OUT, { recursive: true });
const rows = [];
const row = (part, name, ok, detail) => {
  rows.push({ part, name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${part} ${name}${detail ? `: ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The app's own data, so every launch starts as a fresh install (WebView2's localStorage keeps the last vault).
// WebView2's processes outlive the app for a moment and hold their files: they are ended first, then it is retried.
async function freshAppData() {
  // A WebView2 browser process left from the last launch would be reused by the next (same data folder), with its
  // old arguments: none may outlive a run.
  try {
    execFileSync("taskkill", ["/IM", "msedgewebview2.exe", "/F", "/T"], { stdio: "ignore" });
  } catch {
    /* none running */
  }
  await sleep(1000);
  for (const base of [process.env.LOCALAPPDATA, process.env.APPDATA]) {
    if (!base) continue;
    const dir = join(base, "com.vault-chat.app");
    for (let i = 0; ; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (e) {
        if (i >= 10) {
          console.log(`(could not clear ${dir}: ${e.code ?? e}; the next launch keeps its data)`);
          break;
        }
        try {
          execFileSync("taskkill", ["/IM", "msedgewebview2.exe", "/F"], { stdio: "ignore" });
        } catch {
          /* none left */
        }
        await sleep(1000);
      }
    }
  }
}

/** One launch of the app with these extra env vars; resolves with its exit code (null: killed at `limitMs`). */
function launch(env, logName, limitMs) {
  const log = join(OUT, `${logName}.app.log`);
  const child = spawn(EXE, [], { env: { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
  child.stdout.on("data", (d) => appendFileSync(log, d));
  child.stderr.on("data", (d) => appendFileSync(log, d));
  const done = new Promise((res) => {
    const guard = setTimeout(() => {
      kill(child.pid);
      res(null);
    }, limitMs);
    child.on("exit", (code) => {
      clearTimeout(guard);
      res(code);
    });
  });
  return { child, done };
}

function kill(pid) {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    /* already gone */
  }
}

// ── 1. Self-tests ────────────────────────────────────────────────────────────
// The model for the tour's chat, Ctrl+K ask and edit: test/selftest/fake-anthropic.mjs behind the real Claude
// Code CLI the app runs (no account, no key, no spend), as the Mac check did.
const CLI = join(ROOT, "node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe");
let fake = null;
function fakeModel() {
  if (fake) return 18765;
  fake = spawn(process.execPath, [join(ROOT, "test/selftest/fake-anthropic.mjs"), "18765", join(OUT, "fake-api.log")], { stdio: "ignore" });
  return 18765;
}
const MODEL_ENV = () => ({
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${fakeModel()}`,
  ANTHROPIC_API_KEY: "sk-ant-not-a-real-key",
  ...(existsSync(CLI) ? { VC_CLAUDE_BIN: CLI } : {}),
  VC_TITLE_MODEL: "off",
  VC_AUTO_TITLE: "off",
});

async function selftest(name, stepsFile, vault, env = {}) {
  if (only?.length && !only.includes(name)) return;
  await freshAppData();
  const steps = JSON.parse(readFileSync(join(ROOT, "test/selftest", stepsFile), "utf8"));
  const plan = Array.isArray(steps) ? { steps } : steps;
  if (vault) plan.vault = vault;
  delete plan.pace; // no recording here: full speed
  const stepsPath = join(OUT, `${name}.steps.json`);
  const resPath = join(OUT, `${name}.result.json`);
  writeFileSync(stepsPath, JSON.stringify(plan, null, 2));
  const t0 = Date.now();
  const { done } = launch({ VC_SELFTEST: stepsPath, VC_SELFTEST_OUT: resPath, VC_SELFTEST_TIMEOUT: "420", ...env }, name, 480_000);
  const code = await done;
  const took = `${Math.round((Date.now() - t0) / 1000)} s`;
  if (!existsSync(resPath)) return row("selftest", name, false, `no results file (exit ${code}, ${took}); see ${name}.app.log`);
  const res = JSON.parse(readFileSync(resPath, "utf8"));
  const bad = (res.steps ?? []).find((s) => !s.ok);
  const why = bad ? `step ${bad.i} ${bad.action}: ${bad.error ?? ""}` : res.error ?? "";
  const passed = (res.steps ?? []).filter((s) => s.ok).length;
  row("selftest", name, res.ok === true && code === 0, `${passed}/${plan.steps.length} steps, ${took}${res.ok && code === 0 ? "" : `, exit ${code}: ${why}`.slice(0, 300)}`);
}

// ── 2. The window ────────────────────────────────────────────────────────────
// Win32 through PowerShell: the app's top-level window by its process, moved, shown and measured.
const PS_PRELUDE = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public struct RECT { public int L, T, R, B; }
}
"@
Add-Type -AssemblyName System.Windows.Forms
`;
function ps(script) {
  return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", PS_PRELUDE + script], { encoding: "utf8", timeout: 60_000 }).trim();
}
function hwndOf(pid) {
  const h = ps(`(Get-Process -Id ${pid}).MainWindowHandle`);
  return /^\d+$/.test(h) && h !== "0" ? h : null;
}
function workArea() {
  const [x, y, w, h] = ps(`$a=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; "$($a.X) $($a.Y) $($a.Width) $($a.Height)"`).split(" ").map(Number);
  return { x, y, w, h };
}
function rect(h) {
  const [l, t, r, b, icon, zoom] = ps(`$r=New-Object W+RECT; [W]::GetWindowRect([IntPtr]${h}, [ref]$r) | Out-Null; "$($r.L) $($r.T) $($r.R) $($r.B) $([int][W]::IsIconic([IntPtr]${h})) $([int][W]::IsZoomed([IntPtr]${h}))"`).split(" ").map(Number);
  return { x: l, y: t, w: r - l, h: b - t, minimized: icon === 1, maximized: zoom === 1 };
}
const SW = { MAXIMIZE: 3, MINIMIZE: 6, RESTORE: 9 };
const show = (h, c) => ps(`[W]::ShowWindow([IntPtr]${h}, ${c}) | Out-Null; [W]::SetForegroundWindow([IntPtr]${h}) | Out-Null`);
const place = (h, r) => ps(`[W]::ShowWindow([IntPtr]${h}, ${SW.RESTORE}) | Out-Null; [W]::SetWindowPos([IntPtr]${h}, [IntPtr]0, ${r.x}, ${r.y}, ${r.w}, ${r.h}, 0x0044) | Out-Null`);

/** A public page's native view, driven by the shell's own commands, with a script in the page that lays it out as a site
 *  does: once, and on every resize. */
async function webViewChecks(page, hwnd) {
  const call = (cmd, a) => page.evaluate(([c, x]) => window.__TAURI_INTERNALS__.invoke(c, x), [cmd, a]);
  const url = "https://example.com/";
  const run = async (id, js) => JSON.parse(await call("web_embed_eval", { id, js }));
  const box = (width, height, visible = true) => ({ x: 20, y: 60, width, height, visible });
  const LAY = `(window.__laid = [0, 0], window.__lay = function () { __laid = [innerWidth, innerHeight]; }, addEventListener("resize", __lay), __lay(), 1)`;
  const scale = await call("plugin:window|scale_factor", { label: "main" });
  /** The page's layout is its view's size over the zoom, within 3 px, in 3 s. */
  const check = async (name, id, w, h, z = 1) => {
    let s = null, ok = false;
    for (let i = 0; i < 30 && !ok; i++) {
      await sleep(100);
      s = await run(id, "({ laid: window.__laid, view: [innerWidth, innerHeight], dpr: devicePixelRatio })").catch(() => null);
      ok = !!s?.laid && [w, h].every((n, k) => Math.abs(s.laid[k] - n / z) <= 3) && Math.abs(s.dpr - scale * z) < 0.02;
    }
    row("web page", name, ok, `view ${w}x${h} at ${z}: laid out for ${s?.laid?.join("x")}, viewport ${s?.view?.join("x")} @${s?.dpr}`);
  };
  const loaded = async (id) => {
    for (let i = 0; i < 100; i++) {
      if ((await run(id, "document.readyState === 'complete' && location.href !== 'about:blank'").catch(() => false)) === true) return;
      await sleep(100);
    }
  };
  show(hwnd, SW.MAXIMIZE);
  await sleep(1000);
  await call("web_embed_open", { id: "wcheck", url, ...box(300, 240) });
  await call("web_embed_place", { id: "wcheck", ...box(640, 480) }); // while it loads
  await loaded("wcheck");
  await run("wcheck", LAY);
  await check("made small, moved while it loads", "wcheck", 640, 480);
  await call("web_embed_place", { id: "wcheck", ...box(420, 380) });
  await check("made smaller", "wcheck", 420, 380);
  await call("web_embed_place", { id: "wcheck", ...box(420, 380, false) });
  await sleep(500);
  await call("web_embed_place", { id: "wcheck", ...box(700, 500) });
  await check("hidden, then shown at another size", "wcheck", 700, 500);
  show(hwnd, SW.MINIMIZE);
  await sleep(1000);
  await call("web_embed_place", { id: "wcheck", ...box(560, 440) });
  show(hwnd, SW.RESTORE);
  await check("resized while the window is minimized", "wcheck", 560, 440);
  await call("web_embed_open", { id: "wcheck2", url, ...box(400, 300) });
  await loaded("wcheck2");
  await run("wcheck2", LAY);
  for (const z of [0.75, 1.5]) {
    await call("web_embed_zoom", { id: "wcheck", factor: z });
    await check(`zoomed to ${z}`, "wcheck", 560, 440, z);
  }
  await check("another page of that site keeps its own zoom", "wcheck2", 400, 300);
  await call("web_embed_place", { id: "wcheck", ...box(660, 520) });
  await check("resized while zoomed", "wcheck", 660, 520, 1.5);
  await run("wcheck", "(window.__laid = null, 1)");
  await call("web_embed_go", { id: "wcheck", action: "reload" });
  await sleep(1500);
  await loaded("wcheck");
  await run("wcheck", LAY);
  await check("reloaded: the zoom stays", "wcheck", 660, 520, 1.5);
  await call("web_embed_zoom", { id: "wcheck", factor: 1 });
  await check("zoom reset", "wcheck", 660, 520);
  // What zooming the root element does (every tile before 12-26): the page is not told, and keeps its old layout.
  await run("wcheck", `(document.documentElement.style.zoom = "0.75", 1)`);
  await sleep(500);
  const css = await run("wcheck", "({ laid: window.__laid, view: [innerWidth, innerHeight] })");
  console.log(`(root element at 0.75, view 660x520: laid out for ${css.laid.join("x")}, viewport ${css.view.join("x")})`);
  for (const id of ["wcheck", "wcheck2"]) await call("web_embed_close", { id });
}

/** A pinch reaches the page and never zooms the app (src-tauri/src/pinch.rs, index.html): the browser's own pinch gesture,
 *  and Windows' real wheel with Ctrl held. (No runner has a touchpad: what its driver sends is only seen on a laptop.) */
async function pinchChecks(page, hwnd) {
  const log = readFileSync(join(OUT, "window.app.log"), "utf8").match(/\[pinch\] main: .*/)?.[0] ?? "no [pinch] line";
  row("pinch", "on in WebView2, its zoom keys off", /pinch true, zoom keys false/.test(log), log);
  show(hwnd, SW.RESTORE);
  ps(`[W]::SetForegroundWindow([IntPtr]${hwnd}) | Out-Null`);
  await page.evaluate(() => {
    window.__wheels = [];
    addEventListener("wheel", (e) => __wheels.push([e.ctrlKey, Math.round(e.deltaY * 10) / 10, e]), { capture: true, passive: true });
  });
  const seen = () => page.evaluate(() => {
    const w = __wheels.splice(0);
    return { n: w.length, ctrl: w.filter((x) => x[0]).length, kept: w.filter((x) => x[2].defaultPrevented).length, first: w.slice(0, 3).map((x) => x[1]), scale: visualViewport.scale, dpr: devicePixelRatio, width: innerWidth };
  });
  const was = await seen();
  const same = (s) => s.scale === 1 && s.dpr === was.dpr && s.width === was.width;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.synthesizePinchGesture", { x: 200, y: 200, scaleFactor: 2, relativeSpeed: 400, gestureSourceType: "mouse" });
  await sleep(500);
  const a = await seen();
  row("pinch", "the browser's pinch gesture reaches the page, the app keeps its size", a.ctrl > 3 && a.kept === a.n && same(a), JSON.stringify(a));
  const r = rect(hwnd);
  ps(`Add-Type -Name M -Namespace V -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, int d, IntPtr e); [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, IntPtr e);'
[V.M]::SetCursorPos(${r.x + Math.round(r.w / 2)}, ${r.y + Math.round(r.h / 2)}) | Out-Null; Start-Sleep -m 200
[V.M]::keybd_event(0x11,0x1D,0,[IntPtr]::Zero); Start-Sleep -m 100
1..3 | % { [V.M]::mouse_event(0x800,0,0,120,[IntPtr]::Zero); Start-Sleep -m 100 }
[V.M]::keybd_event(0x11,0x1D,2,[IntPtr]::Zero)`);
  await sleep(800);
  const b = await seen();
  row("pinch", "Windows' wheel with Ctrl reaches the page, the app keeps its size", b.ctrl >= 1 && b.kept === b.n && same(b), JSON.stringify(b));
}

async function windowChecks() {
  if (only?.length && !only.includes("window")) return;
  await freshAppData();
  const port = 9333;
  const stepsPath = join(OUT, "window.steps.json");
  // Held open: the window paints, its server answers, then a long wait while the checks below move it.
  writeFileSync(stepsPath, JSON.stringify({ steps: [{ waitFor: "#root > *", timeout: 30000 }, { expect: { health: "server", timeout: 120000 } }, ...Array(17).fill({ wait: 10000 })] }));
  const { child, done } = launch(
    { VC_SELFTEST: stepsPath, VC_SELFTEST_OUT: join(OUT, "window.result.json"), VC_SELFTEST_TIMEOUT: "240" },
    "window",
    260_000,
  );
  let browser;
  try {
    let hwnd = null;
    for (let i = 0; i < 60 && !hwnd; i++) {
      await sleep(1000);
      hwnd = hwndOf(child.pid);
    }
    if (!hwnd) return row("window", "opens", false, "no main window in 60 s");
    // WebView2 answers CDP once it is up.
    for (let i = 0; i < 60 && !browser; i++) {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 }).catch(() => null);
      if (!browser) await sleep(1000);
    }
    if (!browser) {
      let procs = "";
      try {
        procs = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"name='msedgewebview2.exe'\" | Select-Object -First 1 -ExpandProperty CommandLine"], { encoding: "utf8", timeout: 30000 }).trim();
      } catch {
        /* nothing to say */
      }
      writeFileSync(join(OUT, "webview2-processes.txt"), procs);
      return row("window", "opens", false, `WebView2 never answered CDP on ${port} (its browser process: ${procs.slice(0, 200) || "none"})`);
    }
    const pages = browser.contexts().flatMap((c) => c.pages());
    const page = pages.find((p) => /tauri\.localhost|^tauri:/.test(p.url())) ?? pages[0];
    if (!page) return row("window", "opens", false, `no page among ${pages.length} targets`);
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e?.message ?? e).split("\n")[0]));
    page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text().split("\n")[0].slice(0, 200)}`));
    await page.waitForSelector("#root > *", { timeout: 60000 });
    await sleep(3000);
    row("window", "opens", true, `${page.url()}`);
    const wa = workArea();
    const half = Math.floor(wa.w / 2);
    const layouts = [
      ["snap left half", () => place(hwnd, { x: wa.x, y: wa.y, w: half, h: wa.h })],
      ["snap right half", () => place(hwnd, { x: wa.x + half, y: wa.y, w: wa.w - half, h: wa.h })],
      ["top-right quarter", () => place(hwnd, { x: wa.x + half, y: wa.y, w: wa.w - half, h: Math.floor(wa.h / 2) })],
      ["small (520x440)", () => place(hwnd, { x: wa.x + 40, y: wa.y + 40, w: 520, h: 440 })],
      ["maximized", () => show(hwnd, SW.MAXIMIZE)],
      ["minimized, then restored", async () => {
        show(hwnd, SW.MINIMIZE);
        await sleep(1500);
        show(hwnd, SW.RESTORE);
      }],
    ];
    for (const [name, act] of layouts) {
      const before = errors.length;
      await act();
      await sleep(1500);
      const r = rect(hwnd);
      const m = await page.evaluate(() => {
        const root = document.getElementById("root")?.getBoundingClientRect();
        return {
          iw: innerWidth,
          ih: innerHeight,
          sw: document.documentElement.scrollWidth,
          sh: document.documentElement.scrollHeight,
          rw: root ? Math.round(root.width) : 0,
          rh: root ? Math.round(root.height) : 0,
          dpr: devicePixelRatio,
          painted: !!document.querySelector("#root > *"),
        };
      });
      const problems = [];
      if (r.minimized) problems.push("still minimized");
      // A frameless window: the page is the whole window (a few px of resize border at most), at this DPI.
      const cssW = r.w / m.dpr, cssH = r.h / m.dpr;
      if (Math.abs(m.iw - cssW) > 20 || Math.abs(m.ih - cssH) > 20) problems.push(`page ${m.iw}x${m.ih} does not follow the window ${Math.round(cssW)}x${Math.round(cssH)}`);
      if (m.sw > m.iw + 1) problems.push(`overflows sideways (${m.sw} > ${m.iw})`);
      if (m.sh > m.ih + 1) problems.push(`overflows down (${m.sh} > ${m.ih})`);
      if (!m.painted || m.rw < m.iw - 2 || m.rh < m.ih - 2) problems.push(`the app does not fill the page (root ${m.rw}x${m.rh})`);
      if (errors.length > before) problems.push(...errors.slice(before));
      await page.screenshot({ path: join(OUT, `window-${name.replace(/\W+/g, "-")}.png`) }).catch(() => {});
      row("window", name, problems.length === 0, problems.length ? problems.join("; ") : `window ${r.w}x${r.h}${r.maximized ? " maximized" : ""}, page ${m.iw}x${m.ih} @${m.dpr}x`);
    }
    await webViewChecks(page, hwnd).catch((e) => row("web page", "checks", false, String(e?.message ?? e).split("\n")[0]));
    await pinchChecks(page, hwnd).catch((e) => row("pinch", "checks", false, String(e?.message ?? e).split("\n")[0]));
    await webFrameChecks(page, row, ROOT).catch((e) => row("frames", "checks", false, String(e?.message ?? e).split("\n")[0]));
  } catch (e) {
    row("window", "checks", false, String(e?.message ?? e).split("\n")[0]);
  } finally {
    await browser?.close().catch(() => {});
    kill(child.pid);
    await done;
  }
}

// ── 3. Install & restart ─────────────────────────────────────────────────────
/** The app started as Carl starts it (no self-test), its page over CDP. */
async function startApp(log) {
  const { child, done } = launch({}, log, 240_000);
  let browser = null, hwnd = null;
  for (let i = 0; i < 60 && !(browser && hwnd); i++) {
    await sleep(1000);
    hwnd ??= hwndOf(child.pid);
    browser ??= await chromium.connectOverCDP("http://127.0.0.1:9333", { timeout: 5000 }).catch(() => null);
  }
  const page = browser?.contexts().flatMap((c) => c.pages()).find((p) => /tauri\.localhost|^tauri:/.test(p.url()));
  if (!page || !hwnd) throw new Error(`${log}: no ${page ? "window" : "page"} in 60 s`);
  return { child, done, browser, page, hwnd };
}
/** What Carl would see changed: the window, the columns' widths, the file and whether it is being edited. */
const screenOf = async ({ page, hwnd }) => {
  const r = rect(hwnd);
  const p = await page.evaluate(() => {
    const views = [...(document.querySelector(".split-view-horizontal, .split-view")?.querySelectorAll(":scope > .split-view-container > .split-view-view") ?? [])];
    return { widths: views.map((v) => Math.round(v.getBoundingClientRect().width)), file: !!document.querySelector("[data-file$='/Welcome.md']"), editing: !!document.querySelector(".cm-content") };
  });
  return { maximized: r.maximized, window: [r.w, r.h], left: p.widths[0], chat: p.widths.at(-1), file: p.file, editing: p.editing };
};

async function restartChecks() {
  if (only?.length && !only.includes("restart")) return;
  await freshAppData();
  const vault = join(tmpdir(), "Restart Vault");
  cpSync(join(ROOT, "test/selftest/tour-vault"), vault, { recursive: true });
  // A first launch opens the vault, which the app then keeps.
  const steps = join(OUT, "restart-vault.steps.json");
  writeFileSync(steps, JSON.stringify({ vault, steps: [{ expect: { health: "server", timeout: 120000 } }, { waitFor: "[data-tree-path$='/Welcome.md']", timeout: 30000 }, { wait: 7000 }] }));
  const opened = await launch({ VC_SELFTEST: steps, VC_SELFTEST_OUT: join(OUT, "restart-vault.result.json"), VC_SELFTEST_TIMEOUT: "200" }, "restart-vault", 230_000).done;
  if (opened !== 0) return row("restart", "the vault opens", false, `exit ${opened}`);

  let app = await startApp("restart-before");
  try {
    const { page, hwnd, child, done } = app;
    // The updater's answers, given by the page's own transport: a version is offered and downloads; its installer "runs"
    // (said to this script, which ends the process as the installer does, and never answered).
    await page.addInitScript(() => {
      const real = window.fetch;
      const answer = (v) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json", "Tauri-Response": "ok" } });
      window.fetch = (u, o) => {
        const cmd = /plugin%3Aupdater%7C(\w+)|plugin:updater\|(\w+)/.exec(String(u));
        const what = cmd?.[1] ?? cmd?.[2];
        if (what === "check") return Promise.resolve(answer({ rid: 1, version: "99.0.0", currentVersion: "0.0.1", body: "", rawJson: {} }));
        if (what === "download") return Promise.resolve(answer(2));
        if (what === "install") return (window.__installing = true), new Promise(() => {});
        return real(u, o);
      };
    });
    await page.reload();
    await page.getByText("Install & restart").first().waitFor({ timeout: 60_000 });
    show(hwnd, SW.MAXIMIZE);
    await page.locator("[data-tree-path$='/Welcome.md']").first().click();
    await page.waitForSelector("[data-file$='/Welcome.md']", { timeout: 20_000 });
    await sleep(1500);
    if (!(await page.locator(".cm-content").count())) await page.keyboard.press("Control+e");
    await page.waitForSelector(".cm-content", { timeout: 20_000 });
    await page.locator('[data-offer="box:workspace.openLeftPanel"]').first().click();
    if (!(await screenOf(app)).chat) await page.locator('[data-offer="box:workspace.openRightPanel"]').first().click();
    await sleep(1000);
    const chatWas = (await screenOf(app)).chat;
    // The line between the file and the chat, dragged 120 px to the left.
    const s = await page.evaluate(() => [...document.querySelectorAll(".sash")].map((e) => e.getBoundingClientRect()).filter((r) => r.height > 200).map((r) => [r.left + r.width / 2, r.top + r.height / 2]).sort((a, b) => b[0] - a[0])[0]);
    if (s) {
      await page.mouse.move(s[0], s[1]);
      await page.mouse.down();
      await page.mouse.move(s[0] - 120, s[1], { steps: 8 });
      await page.mouse.up();
    }
    await sleep(1500);
    const was = await screenOf(app);
    await page.screenshot({ path: join(OUT, "restart-1-before.png") }).catch(() => {});
    row("restart", "set up: maximized, the file list closed, a wider chat, a file in edit", was.maximized && was.left === 0 && was.chat > chatWas + 50 && chatWas > 0 && was.file && was.editing, `${JSON.stringify(was)}, the chat first ${chatWas}`);
    await page.getByText("Install & restart").first().click();
    await page.waitForFunction(() => window.__installing === true, null, { timeout: 20_000 });
    // The installer's end of the app: its own process, at once. WebView2's go by themselves.
    execFileSync("taskkill", ["/PID", String(child.pid), "/F"], { stdio: "ignore" });
    await app.browser.close().catch(() => {});
    await done;
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      if (!/msedgewebview2/i.test(execFileSync("tasklist", ["/FI", "IMAGENAME eq msedgewebview2.exe"], { encoding: "utf8" }))) break;
    }
    app = null;
    app = await startApp("restart-after");
    // As it first shows: the window already maximized, never the default size first.
    const first = rect(app.hwnd);
    await app.page.waitForFunction(() => !document.getElementById("vault-splash"), null, { timeout: 30_000 });
    await sleep(500);
    const now = await screenOf(app);
    await app.page.screenshot({ path: join(OUT, "restart-2-after.png") }).catch(() => {});
    const same = now.maximized === was.maximized && now.left === was.left && Math.abs(now.chat - was.chat) <= 3 && now.file === was.file && now.editing === was.editing;
    row("restart", "after the install the window and the screen are as they were", same, `${JSON.stringify(now)}; first seen ${first.w}x${first.h}${first.maximized ? " maximized" : ""}`);
  } finally {
    await app?.browser.close().catch(() => {});
    if (app) kill(app.child.pid);
    await app?.done;
  }
}

if (!existsSync(EXE)) {
  console.error(`no app at ${EXE}`);
  process.exit(2);
}
const unicode = join(tmpdir(), "My Vault ü日本", "Notes Ä é");
const tourVault = join(tmpdir(), "Tour Vault");
rmSync(tourVault, { recursive: true, force: true });
cpSync(join(ROOT, "test/selftest/tour-vault"), tourVault, { recursive: true });
// One check's own crash is its failure, never the end of the others.
const guard = async (part, name, fn) => {
  try {
    await fn();
  } catch (e) {
    row(part, name, false, `crashed: ${String(e?.message ?? e).split("\n")[0]}`);
  }
};
await guard("selftest", "smoke", () => selftest("smoke", "smoke.json"));
await guard("selftest", "smoke-unicode-path", () => selftest("smoke-unicode-path", "smoke.json", unicode));
await guard("selftest", "status", () => selftest("status", "status.json"));
await guard("selftest", "tour", () => selftest("tour", "tour.json", tourVault, MODEL_ENV()));
await guard("window", "checks", windowChecks);
await guard("restart", "checks", restartChecks);

fake?.kill();
const failed = rows.filter((r) => !r.ok);
const md = [
  `## Windows: the real app (${failed.length ? `${failed.length} FAILED` : "all passed"})`,
  "",
  "| part | check | result | detail |",
  "|---|---|---|---|",
  ...rows.map((r) => `| ${r.part} | ${r.name} | ${r.ok ? "pass" : "**FAIL**"} | ${String(r.detail ?? "").replace(/\|/g, "/").replace(/\n/g, " ")} |`),
  "",
].join("\n");
writeFileSync(join(OUT, "summary.md"), md);
writeFileSync(join(OUT, "results.json"), JSON.stringify({ ok: failed.length === 0, rows }, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
console.log(`\n${rows.length - failed.length}/${rows.length} passed`);
process.exit(failed.length ? 1 : 0);
