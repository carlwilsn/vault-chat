import { invoke, isTauri } from "@tauri-apps/api/core";
import { afterVaultReady, hasBootMark } from "./bootTiming";
import { boxLinkFor, boxPost } from "./boxChat";
import { hit, isMod } from "./shortcuts";
import { useStore } from "./store";
import { VoiceLogShipper } from "./voiceShip";
import type { PerfBatch, PerfSample } from "./laptopPerfProtocol";

declare const __APP_REVISION__: string;
declare const __APP_VERSION__: string;
let installed = false;

/** This launch's launch-interactive measurement (the same sample the probe ships), for the build report (src/hostBuild.ts). */
let launch: { ms: number; method: string } | null = null;
const launchWaiters: ((l: { ms: number; method: string }) => void)[] = [];
function noteLaunch(ms: number, method: string): void {
  launch = { ms, method };
  while (launchWaiters.length) launchWaiters.shift()!(launch);
}
/** Resolves with this launch's launch-to-interactive time once measured, or null after `maxMs`. */
export function launchTiming(maxMs = 0): Promise<{ ms: number; method: string } | null> {
  if (launch || maxMs <= 0) return Promise.resolve(launch);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(launch), maxMs);
    launchWaiters.push((l) => (clearTimeout(t), resolve(l)));
  });
}

export function perfTarget(target: EventTarget | null): "composer-key" | "ctrl-k-key" | null {
  if (!(target instanceof Element)) return null;
  const kind = target.closest("[data-perf-target]")?.getAttribute("data-perf-target");
  return kind === "composer" ? "composer-key" : kind === "ctrl-k" ? "ctrl-k-key" : null;
}

/** Observational only: no React state, input values, key values, paths or conversation IDs. */
let noteSample: ((metric: PerfSample["metric"], ms: number) => void) | null = null;
/** A span measured by its own code, from Carl's press to the screen it led to shown (core-swap: OK on the Ready card
 *  to the restored screen, across the window's load, src/coreSwap.ts). Nothing when the probe is not installed. */
export function notePerf(metric: "core-swap", ms: number): void {
  noteSample?.(metric, ms);
}

export function installLaptopPerf({ popout = false }: { popout?: boolean } = {}): void {
  if (installed) return;
  installed = true;
  const native = isTauri();
  const ua = navigator.userAgent;
  const runtime: PerfBatch["runtime"] = !native ? "browser" : /Windows/.test(ua) ? "webview2" : /Linux/.test(ua) ? "webkitgtk" : /Macintosh/.test(ua) ? "wkwebview" : "unknown";
  const runtimeVersion = runtimeVersionFor(ua);
  // Observed positive clock step only, not a claim about physical resolution. May be unobservable.
  let previous = performance.now();
  let quantum = Infinity;
  for (let i = 0; i < 32; i++) {
    const now = performance.now();
    if (now > previous) quantum = Math.min(quantum, now - previous);
    previous = now;
  }
  const ship = new VoiceLogShipper({ device: "laptop-perf", only: /^perf$/, max: 32, everyMs: popout ? 3500 : 2000 });
  let eventTiming = false;
  let linkLookup: ReturnType<typeof boxLinkFor> | null = null;
  ship.post = async body => {
    // Native POST already has a 20 s whole-response deadline (box_sync::post_json).
    // Bound config lookup too: a sample cannot wait forever for startup vault discovery.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const link = await Promise.race([
      // Reuse a still-pending native lookup instead of accumulating IPC on a stuck startup.
      linkLookup ??= boxLinkFor(useStore.getState().vaultPath).finally(() => { linkLookup = null; }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5000); }),
    ]).finally(() => clearTimeout(timer));
    if (!link) throw new Error("no box");
    const batch: PerfBatch = {
      schema: 1, window: popout ? "popout" : "main", version: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "unknown",
      revision: typeof __APP_REVISION__ === "string" ? __APP_REVISION__ : "unknown", session: ship.session,
      surface: native ? import.meta.env.PROD ? "tauri-production" : "tauri-development" : "browser",
      runtime, runtimeVersion, eventTiming, clockQuantumMs: Number.isFinite(quantum) ? quantum : null,
      startupTemperature: "unknown",
      samples: body.events.map(e => ({ at: e.at, metric: e.metric, method: e.method, durationMs: e.durationMs, startPoint: e.startPoint, visibility: e.visibility, ...(e.fileOpenAgeMs !== undefined ? { fileOpenAgeMs: e.fileOpenAgeMs } : {}) })) as PerfSample[],
    };
    const r = await boxPost(link, "/api/v1/laptop-perf", batch);
    if (!r.ok) throw new Error("performance batch not sent");
  };
  // Native IPC uses the paired Rust HTTP client, not a renderer fetch to cancel on pagehide.
  ship.installPageHide();
  let fileOpenedAt = -Infinity;
  let lastTask = -Infinity;
  const add = (metric: PerfSample["metric"], method: PerfSample["method"], durationMs: number, startPoint: PerfSample["startPoint"], began = performance.now(), visibility = document.hidden ? "hidden" : "visible") => {
    // Date the observation at its native event/task clock, not after a blocked renderer resumes.
    if (Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= 600_000 && Number.isFinite(began)) ship.add("perf", { metric, method, durationMs, startPoint, visibility,
      // Offset is signed: a task may start before, but overlap, the file-open store action.
      ...(Number.isFinite(fileOpenedAt) && began + durationMs >= fileOpenedAt && began - fileOpenedAt <= 60_000 ? { fileOpenAgeMs: began - fileOpenedAt } : {}),
    }, new Date(performance.timeOrigin + began).toISOString());
  };
  noteSample = (metric, ms) => add(metric, "double-raf-estimate", ms, "event", performance.now() - ms);
  // Bounded, content-free evidence of main-thread blocking; not a count of ALL long tasks.
  // At most one task per second avoids flooding the 32-sample delivery queue.
  try {
    if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) {
          if (e.startTime - lastTask < 1000) continue;
          lastTask = e.startTime;
          add("main-thread-long-task", "long-task", e.duration, "task", e.startTime);
        }
      }).observe({ type: "longtask", buffered: true });
    }
  } catch { /* Unsupported runtimes provide no long-task data, never zero. */ }
  // Event Timing durations are browser event-to-next-presentation measurements (8 ms quantized).
  // The API omits fast events below its minimum 16 ms threshold; do not infer zero latency from absence.
  try {
    if (PerformanceObserver.supportedEntryTypes.includes("event")) {
      const observer = new PerformanceObserver(list => {
        for (const e of list.getEntries()) {
          const entry = e as PerformanceEntry & { target: EventTarget | null };
          if (entry.name !== "keydown") continue;
          const metric = perfTarget(entry.target);
          if (metric) add(metric, "event-timing", entry.duration, "event", entry.startTime);
        }
      });
      observer.observe({ type: "event", buffered: false, durationThreshold: 16 } as PerformanceObserverInit);
      eventTiming = true;
    }
  } catch { /* WebKit lacks Event Timing: only explicitly labelled estimates below. */ }
  // Two rAF callbacks straddle a rendering opportunity, not a physical/compositor paint guarantee.
  let pending = 0;
  const estimate = (metric: PerfSample["metric"], began: number, stillRelevant = () => true, startPoint: PerfSample["startPoint"] = "event") => {
    if (pending >= 16) return;
    pending++;
    const visibility = document.hidden ? "hidden" : "visible";
    let done = false;
    let frame = 0;
    const finish = (method: "double-raf-estimate" | "raf-timeout-observation") => {
      if (done) return;
      done = true;
      pending--;
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      add(metric, method, performance.now() - began, startPoint, began, visibility);
    };
    // A hidden/throttled webview must still report. Elapsed time at the 1 s fallback includes intentional waiting; NOT input latency or paint.
    const timer = setTimeout(() => finish("raf-timeout-observation"), 1000);
    frame = requestAnimationFrame(() => {
      const afterFrame = () => {
        if (done) return;
        if (stillRelevant()) finish("double-raf-estimate");
        else frame = requestAnimationFrame(afterFrame);
      };
      frame = requestAnimationFrame(afterFrame);
    });
  };
  let panelKeyAt = -Infinity;
  window.addEventListener("keydown", e => {
    if (!e.isTrusted) return;
    const eventAt = e.timeStamp >= performance.timeOrigin ? e.timeStamp - performance.timeOrigin : e.timeStamp;
    if (!e.repeat && isMod(e)) {
      if (hit(e, "view.chat")) panelKeyAt = eventAt;
      // Store shortcut actions run in this dispatch; do not reuse an old unrelated key.
      queueMicrotask(() => { panelKeyAt = -Infinity; });
    }
    const metric = perfTarget(e.target);
    if (metric) {
      // Normalize old epoch-based WebKit timestamps without retaining the event or its key.
      estimate(metric, eventAt);
    }
  }, true);
  // Existing store transitions cover shortcuts AND mouse opening. No extra UI/controller.
  useStore.subscribe((state, old) => {
    // Existing viewer action (setCurrentFile/split/link route), AFTER read: no path retained.
    // Popout mirrors main's file state; do not double-count it as another viewer opening.
    if (!popout && state.currentFile && state.currentFile !== old.currentFile) {
      fileOpenedAt = performance.now();
      lastTask = -Infinity;
      estimate("file-open", fileOpenedAt, () => true, "state-change");
    }
    if (!popout && state.chatFullscreen !== old.chatFullscreen) {
      const expected = state.chatFullscreen;
      estimate("fullscreen-transition", performance.now(), () => useStore.getState().chatFullscreen === expected && !!document.querySelector('[data-perf-view="fullscreen"]') === expected, "state-change");
    }
    maybeLaunch();
    if (!popout && old.rightCollapsed && !state.rightCollapsed && !state.popoutOpen) {
      const fromKey = Number.isFinite(panelKeyAt);
      estimate("chat-panel-open", fromKey ? panelKeyAt : performance.now(), () => !useStore.getState().rightCollapsed && !useStore.getState().popoutOpen && !!document.querySelector('[data-perf-target="composer"]')?.getClientRects().length, fromKey ? "event" : "state-change");
      panelKeyAt = -Infinity;
    }
  });
  // Reuse the actual tree+chats readiness marks, not an arbitrary React mount or timeout.
  let launchScheduled = false;
  function maybeLaunch() {
    const state = useStore.getState();
    if (popout || launchScheduled || !hasBootMark("vault ready") || !state.conversationsLoaded || !state.vaultPath || document.hidden) return;
    launchScheduled = true;
    requestAnimationFrame(() => requestAnimationFrame(async () => {
      const composer = document.querySelector<HTMLTextAreaElement>('[data-perf-target="composer"]');
      const root = document.getElementById("root");
      if (document.hidden || !root?.firstElementChild || (composer && composer.disabled)) { launchScheduled = false; return; }
      if (native) {
        try {
          // Existing Rust Instant begins at run() entry. Includes command dispatch/IPC until native read.
          const timing = await invoke<{ uptime_ms: number }>("boot_timing");
          const l = launchSampleFor(timing.uptime_ms, performance.now());
          add("launch-interactive", l.method, l.ms, l.startPoint);
          noteLaunch(l.ms, l.method);
        } catch { /* Never relabel renderer age as native launch. */ }
      } else {
        const ms = performance.now();
        add("launch-interactive", "navigation-ready-estimate", ms, "navigation");
        noteLaunch(ms, "navigation-ready-estimate");
      }
    }));
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) maybeLaunch(); });
  void afterVaultReady(90_000).then(maybeLaunch);
}

/**
 * This window's launch-interactive sample. A fresh app: native run() entry to ready (boot_timing's uptime). A window
 * the running app reloaded (a hot core swap or a core loader fallback, src-tauri/src/core_loader.rs reload_all): the
 * process has been up far longer than this renderer, so its uptime is no launch (and over the 10 min cap it was dropped
 * whole: no launch number after a swap). Then: this navigation to ready, labelled as such.
 */
export function launchSampleFor(uptimeMs: number, rendererMs: number): { ms: number; method: "native-entry-ready-ipc-upper-bound" | "navigation-ready-estimate"; startPoint: "native-entry" | "navigation" } {
  return Number.isFinite(rendererMs) && rendererMs >= 0 && uptimeMs - rendererMs > RELOADED_AFTER_MS
    ? { ms: rendererMs, method: "navigation-ready-estimate", startPoint: "navigation" }
    : { ms: uptimeMs, method: "native-entry-ready-ipc-upper-bound", startPoint: "native-entry" };
}
/** Process start to this renderer's navigation, beyond which the window was reloaded rather than launched. */
const RELOADED_AFTER_MS = 60_000;

/** Chromium UAs put AppleWebKit first; never mislabel its compatibility token as WebView2. */
export function runtimeVersionFor(ua: string): string {
  return /(?:Chrome|Chromium)\/([\d.]+)/.exec(ua)?.[1] ?? /AppleWebKit\/([\d.]+)/.exec(ua)?.[1] ?? "unknown";
}
