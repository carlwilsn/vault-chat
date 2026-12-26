// Carl's settings on the laptop (record shapes in src/settingsRecords.ts; the truth is the box's records,
// server/settings.ts). The app reads them from the box when its chat connects (GET /api/v2/settings), follows every
// change on the feed it already polls (a `setting` signal: src/boxChat.ts), and writes Carl's picks back as records
// (POST /api/v2/settings). A change the agent or the phone makes shows here at once.
//
// What the app needs before the box answers (the theme at first paint) it reads from a copy in localStorage, under
// the keys those settings used to live in. That copy is written only from the records (and by Carl's own pick, which
// becomes a record): it is a cache, never a second truth. Startup never waits on the box.
//
// Moving the laptop's own old values: once, when the box has no record for a setting this laptop kept itself
// (the theme, the fullscreen chat's sidebar), the laptop sends its value (POST {migrate}: set only where no record is).

import { isLook, isTheme, keepLook, keepTheme } from "./firstTheme";
import { useEffect, useState } from "react";
import { useStore } from "./store";
import { isSecondWindow } from "./windowKind";
import { boxGet, boxLinkFor, boxPost, type Link } from "./boxChat";
import {
  SETTINGS,
  SETTING_KEYS,
  emptySettings,
  isSettingKey,
  legacyValue,
  settingProblem,
  type SettingDef,
  type SettingKey,
  type SettingValue,
} from "./settingsRecords";

const MIGRATED = "vc_settings_moved";
/** The seq of the newest record applied here (a snapshot older than a signal already applied is not applied). */
let seq = 0;
let values: Record<SettingKey, SettingValue> = (() => {
  const v = emptySettings().values;
  for (const k of SETTING_KEYS) {
    const d = SETTINGS[k] as SettingDef;
    if (d.legacy?.where !== "laptop" && k !== "voice") continue;
    try {
      const raw = localStorage.getItem(k === "voice" ? "vault_chat_elevenlabs_voice" : d.legacy!.key);
      const x = legacyValue(k, raw);
      if (x !== undefined) v[k] = x;
    } catch {
      /* no localStorage: the defaults */
    }
  }
  return v;
})();
const subs = new Set<() => void>();
/** What the screen shows for `key`: the records'. */
const shown = (key: SettingKey): SettingValue => values[key];

/** A setting as this app shows it now. */
export function setting<K extends SettingKey>(key: K): SettingValue {
  return shown(key);
}

/** The local copy (what first paint reads) for the settings that have one. */
function cache(key: SettingKey, v: SettingValue): void {
  try {
    if (key === "theme") keepTheme(isTheme(v) ? v : "graphite");
    else if (key === "look") keepLook(isLook(v) ? v : "classic");
    else if (key === "chatSidebar") localStorage.setItem("vc_chat_sidebar", v ? "1" : "0");
    else if (key === "titleBarAutoHide") localStorage.setItem("vc_titlebar_autohide", v ? "1" : "0");
    else if (key === "voice") localStorage.setItem("vault_chat_elevenlabs_voice", String(v));
  } catch {
    /* the records are the truth */
  }
}

/** Apply one setting here: the store (the screen follows), the local copy, and what follows from it. */
function apply(key: SettingKey, v: SettingValue): void {
  const before = shown(key);
  values = { ...values, [key]: v };
  cache(key, v);
  show(key, before);
}

/** The screen follows what it shows for `key` now (`was`: what it showed before). */
function show(key: SettingKey, was: SettingValue): void {
  const v = shown(key);
  const st = useStore.getState();
  if (key === "theme" && isTheme(v) && st.theme !== v) st.applyTheme(v);
  if (key === "look" && isLook(v) && st.look !== v) st.applyLook(v);
  // A New window's Chats is its own (src/newWindow.ts): the setting is the main window's.
  if (key === "chatSidebar" && !isSecondWindow && typeof v === "boolean" && st.chatSidebarOpen !== v) useStore.setState({ chatSidebarOpen: v });
  if ((key === "model" || key === "effort") && was !== v && st.vaultPath) void import("./chatModels").then((m) => m.refreshChatModels(st.vaultPath!)).catch(() => {});
  if (was !== v) for (const f of [...subs]) f();
}

/** A `setting` record from the feed (src/boxChat.ts). */
export function settingSignal(e: Record<string, unknown>, recSeq?: number): void {
  if (!isSettingKey(e.key)) return;
  const v = e.value === undefined ? null : (e.value as SettingValue);
  if (settingProblem(e.key, v) !== null) return;
  if (typeof recSeq === "number") seq = Math.max(seq, recSeq);
  apply(e.key, v === null ? SETTINGS[e.key].default : v);
}

/** Every setting as the box has them, applied here; a laptop's own old values moved once. Never throws. */
export async function loadBoxSettings(link: Link): Promise<void> {
  try {
    let r = (await boxGet(link, "/api/v2/settings", 10_000)) as { seq?: number; values?: Record<string, unknown>; set?: Record<string, unknown> };
    let moved = false;
    try {
      moved = localStorage.getItem(MIGRATED) === "1";
    } catch {
      moved = true;
    }
    if (!moved) {
      const migrate: Record<string, SettingValue> = {};
      for (const k of SETTING_KEYS) {
        const d = SETTINGS[k] as SettingDef;
        if (d.legacy?.where !== "laptop" || r.set?.[k]) continue;
        const v = legacyValue(k, localStorage.getItem(d.legacy.key));
        if (v !== undefined && v !== d.default) migrate[k] = v;
      }
      if (Object.keys(migrate).length) {
        const m = await boxPost(link, "/api/v2/settings", { migrate });
        if (!m.ok) return; // tried again on the next connect
        r = m.data as typeof r;
      }
      localStorage.setItem(MIGRATED, "1");
    }
    const at = Number(r.seq ?? 0);
    if (at < seq || !r.values) return;
    seq = at;
    for (const k of SETTING_KEYS) if (k in r.values && settingProblem(k, r.values[k]) === null) apply(k, r.values[k] as SettingValue);
  } catch {
    /* an older box without settings, or offline: the local copy stands */
  }
}

/** Carl's pick: the same set as the agent's (box:settings, POST /api/v2/settings). It shows here only once the box took
 *  it, as the box's value: a value this core knows and the box does not (a core newer than its server) is refused
 *  with the box's words, never applied here alone. Returns the refusal, or null. */
export async function saveSetting(key: SettingKey, value: SettingValue): Promise<string | null> {
  const bad = settingProblem(key, value);
  if (bad) return bad;
  const link = await boxLinkFor(useStore.getState().vaultPath).catch(() => null);
  if (!link) return "no box is connected";
  const r = await boxPost(link, "/api/v2/settings", { key, value });
  if (!r.ok) return r.error ?? "the box refused";
  const took = (r.data as { value?: unknown } | undefined)?.value;
  const v = took === undefined ? value : (took as SettingValue);
  apply(key, v === null ? SETTINGS[key].default : v);
  return null;
}

/** Hear any setting change here (a record from anywhere, or Carl's pick); returns the undo. */
export function onSettingsChanged(fn: () => void): () => void {
  subs.add(fn);
  return () => void subs.delete(fn);
}

/** A setting, kept current (a record from anywhere re-renders the component). */
export function useSetting(key: SettingKey): SettingValue {
  const [v, setV] = useState(shown(key));
  useEffect(() => {
    const f = () => setV(shown(key));
    subs.add(f);
    f();
    return () => void subs.delete(f);
  }, [key]);
  return v;
}

/** Tests: forget what was applied. */
export function _resetSettings(): void {
  seq = 0;
  values = emptySettings().values;
}
