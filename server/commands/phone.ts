// Phone plumbing the app calls through invoke (lib.rs:6760-6840 →
// voice_server.rs). Push subscriptions live in one JSON file, the same file
// the desktop app's voice server used (voice_server.rs:1435 subs_path); a
// missing file is simply "no subscriptions yet".
import { readFileSync, mkdirSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "../atomic";
import { respondTo } from "../bus";
import { signal } from "../convlog/log";
import { loadConfig } from "../config";
import { legacyPushEnabled } from "../pushPreferences";
import type { CommandFn } from "./registry";

let vapidPub: string | null = null;
export function vapidPublicKey(): string | null {
  return vapidPub;
}

function subsPath(): string {
  return loadConfig().pushSubsPath;
}

/** voice_server.rs:1442 push_subs_list (raw JSON array string). */
export function pushSubsList(): string {
  try {
    return readFileSync(subsPath(), "utf8");
  } catch {
    return "[]";
  }
}

function readSubs(): any[] {
  try {
    const v = JSON.parse(pushSubsList());
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function writeSubs(list: any[]): void {
  const p = subsPath();
  mkdirSync(dirname(p), { recursive: true });
  writeAtomic(p, JSON.stringify(list, null, 2));
  alertsChanged();
}

const alertFns = new Set<() => void>();
/** Hear the alerts change (a line appended to a vault's notifications, a push subscription added or removed): box:alerts' watch. */
export function onAlertsChanged(fn: () => void): () => void {
  alertFns.add(fn);
  return () => void alertFns.delete(fn);
}
function alertsChanged(): void {
  for (const f of [...alertFns]) queueMicrotask(() => {
    try {
      f();
    } catch {
      /* a listener's own error */
    }
  });
}
/** The full endpoint of the one subscription whose endpoint is, or ends with, `tail` (null: none, or more than one). */
export function pushEndpointEnding(tail: string): string | null {
  if (!tail) return null;
  const hits = readSubs().map((s) => String(s?.endpoint ?? "")).filter((e) => e === tail || e.endsWith(tail));
  return hits.length === 1 ? hits[0]! : null;
}

/** The push subscriptions as the agent may see them: the push service's host and how often it refused, never the keys. */
export function pushSubsShown(): { service: string; endpoint: string; refusals: number }[] {
  return readSubs().map((s) => {
    const ep = String(s?.endpoint ?? "");
    let service = "";
    try {
      service = new URL(ep).host;
    } catch {
      service = "?";
    }
    return { service, endpoint: ep.slice(-16), refusals: Number(s?.refusals) || 0 };
  });
}

/** voice_server.rs:1447 push_subs_add — replace by endpoint. */
export function pushSubsAdd(sub: any): void {
  const ep = typeof sub?.endpoint === "string" ? sub.endpoint : "";
  if (!ep) return;
  const list = readSubs().filter((s) => s?.endpoint !== ep);
  list.push(sub);
  writeSubs(list);
}

/** A subscription the push service refused this many times in a row (not 404/410, which prune at once) is dead:
 * an iPhone's old subscription made under another VAPID key answers 400 on every push, forever. */
export const PUSH_MAX_REFUSALS = 3;

/** One delivery's outcome: a refusal counts, a delivery clears the count; the third refusal in a row removes it. True: removed. */
export function pushSubsResult(endpoint: string, ok: boolean): boolean {
  const list = readSubs();
  const i = list.findIndex((s) => s?.endpoint === endpoint);
  if (i < 0) return false;
  const sub = list[i];
  if (ok) {
    if (!sub.refusals) return false;
    delete sub.refusals;
    writeSubs(list);
    return false;
  }
  sub.refusals = (Number(sub.refusals) || 0) + 1;
  if (sub.refusals >= PUSH_MAX_REFUSALS) {
    list.splice(i, 1);
    writeSubs(list);
    return true;
  }
  writeSubs(list);
  return false;
}

/** voice_server.rs:1462 push_subs_remove. */
export function pushSubsRemove(endpoint: string): void {
  const list = readSubs();
  const next = list.filter((s) => s?.endpoint !== endpoint);
  if (next.length !== list.length) writeSubs(next);
}

/** voice_server.rs:1937 notification_append. */
export function notificationAppend(vault: string, line: string): void {
  const p = join(vault, ".vault-chat", "notifications.jsonl");
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, line.trim() + "\n");
  alertsChanged();
}

export const phoneCommands: Record<string, CommandFn> = {
  // lib.rs:6760
  voice_tool_respond: ({ reqId, result }) => {
    respondTo(String(reqId), String(result ?? ""));
    return null;
  },
  // lib.rs:6812
  // The headless app's events: a vault-level signal (the notification feed). Conversation events never
  // come from here — a conversation is its event log, written by the engine alone.
  phone_broadcast: ({ json }) => {
    let ev: Record<string, unknown> = {};
    try {
      ev = JSON.parse(String(json));
    } catch {
      return null;
    }
    if (["message", "status", "runtime", "title", "meta", "chat"].includes(String(ev.type))) return null;
    signal(loadConfig().vault, ev);
    return null;
  },
  // lib.rs:6819
  phone_set_vapid: ({ key }) => {
    vapidPub = String(key);
    return null;
  },
  // lib.rs:6825
  phone_push_subs: () => pushSubsList(),
  // lib.rs:6831
  phone_push_unsub: ({ endpoint }) => {
    pushSubsRemove(String(endpoint));
    return null;
  },
  phone_push_result: ({ endpoint, ok }) => pushSubsResult(String(endpoint), ok === true),
  // The old in-app helper has no explicit per-work intent. Consent is the same server
  // preference as PushGate; never infer it from a subscription or caller-supplied args.
  phone_push_legacy_enabled: () => legacyPushEnabled(),
  // lib.rs:6838
  notification_add: ({ vault, json }) => {
    notificationAppend(String(vault), String(json));
    return null;
  },
};
