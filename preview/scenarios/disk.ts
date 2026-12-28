// The real desktop frontend over a REAL folder (preview/disk-bridge.ts, reached through the dev server's /__realbox
// proxy): file commands act on disk, and a change made by anyone but this page arrives as the box sends it
// (/poll file_changed, then the box's copy of the file). ?file=<vault path> opens one; &mode=edit in the editor.
import { EditorView } from "@codemirror/view";
import type { Scenario } from "./types";
import { fakeBoxLog, hostCommands } from "../runtime/backend/host";
import { miscCommands } from "../runtime/backend/misc";

const VIA = `${import.meta.env.BASE_URL}__realbox`;
const BOX = { box: "https://thinkbox.tail0a1b2.ts.net", vault: "notes" };
const DISK = ["read_text_file", "write_text_file", "read_binary_file", "delete_file", "edit_text_file", "glob_files", "grep_files", "list_dir", "list_markdown_files", "path_exists", "create_dir", "rename_path", "write_binary_file_unique"];

async function disk(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  if (cmd === "list_dir" && /^[A-Z]:/.test(String(args.path))) return []; // (the made-up laptop's profile is not on this disk)
  const r = await fetch(`${VIA}/disk`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cmd, args }) });
  const j = (await r.json()) as { ok?: unknown; error?: string };
  if (j.error) throw j.error;
  return j.ok;
}
/** The box's routes the bridge really serves; every other one is the preview's fake box. */
const REAL = /^(?:\/vaults\/[^/]+)?(\/api\/(?:v2\/live\/(?:manifest|token)|v2\/apps\/|v1\/(?:side|show\/|vault\/file)).*)$/;
const boxCall = (cmd: "box_get_json" | "box_post_json", method: string) => async (a: Record<string, any>) => {
  const u = new URL(String(a.url));
  const m = REAL.exec(u.pathname + u.search);
  if (!m || (await caps()).every((c) => !m[1]!.startsWith(c))) return hostCommands[cmd]!(a);
  const r = await fetch(VIA + m[1], { method, headers: { "Content-Type": "application/json" }, body: method === "GET" ? undefined : String(a.body ?? "{}") });
  return { status: r.status, body: await r.text() };
};
let capsP: Promise<string[]> | null = null;
const caps = () => (capsP ??= fetch(`${VIA}/caps`).then((r) => (r.ok ? r.json() : ["/api/v1/vault/file"])));

/** What the box asks of the laptop (Show, the screen's layout), on its feed as the real one sends it. */
const signal = (ev: Record<string, unknown>) => (fakeBoxLog() as any).emit(null, { type: "signal", signal: ev });

async function follow(): Promise<void> {
  let n = ((await (await fetch(`${VIA}/watch`)).json()) as { n: number }).n;
  for (;;) {
    try {
      const j = (await (await fetch(`${VIA}/watch?after=${n}`)).json()) as { n: number; paths: string[]; signals?: Record<string, any>[] };
      n = j.n;
      for (const ev of j.signals ?? []) {
        if (ev.type === "preview_chat") handOff(String(ev.text), ev.project);
        else signal(ev);
      }
      if (j.paths.length) (window as any).__preview.boxPlay({ events: j.paths.map((path) => ({ vault: BOX.vault, type: "file_changed", path, paths: [path] })) });
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Ctrl+K handed something to a new chat: it is in the list with his words, and nothing opens it. */
function handOff(text: string, project?: string): void {
  const id = `chat-${Date.now().toString(36)}`;
  fakeBoxLog().import(id, { title: text.split("\n")[0]!.slice(0, 60), source: "phone", kind: "separate", ...(project ? { project } : {}) } as never, [{ role: "user", content: text }] as never);
  void answer(id, text);
}

/** His message in the chat, answered by the bridge's real Claude (/chat: one JSON line per piece), written as the box writes a turn. */
async function answer(conv: string, text: string): Promise<void> {
  const box = fakeBoxLog();
  if (!box.turnOf(conv)) box.startTurn(conv);
  let part: { kind: string; at: ReturnType<typeof box.open> } | null = null;
  const end = () => (part?.at.end(), (part = null));
  const tools = new Set<string>();
  const one = (m: any) => {
    if (m.type === "text" || m.type === "thinking") {
      const kind = m.type === "text" ? "assistant" : "thinking";
      if (part?.kind !== kind) (end(), (part = { kind, at: box.open(conv, kind as "assistant") }));
      part!.at.delta(m.text);
    } else if (m.type === "block") end();
    else if (m.type === "tool") (end(), tools.add(m.id), box.tool(conv, m.id, m.name, m.input));
    else if (m.type === "result" && tools.has(m.id)) box.toolDone(conv, m.id, m.text);
    else if (m.type === "error") (end(), box.say(conv, m.text));
  };
  try {
    const brought = box.brought.get(conv);
    box.brought.delete(conv);
    const r = await fetch(`${VIA}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ conv, text, brought }) });
    const rd = r.body!.pipeThrough(new TextDecoderStream()).getReader();
    for (let buf = ""; ; ) {
      const { done, value } = await rd.read();
      buf += value ?? "";
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const l of lines) if (l) one(JSON.parse(l));
      if (done) break;
    }
  } catch (e) {
    one({ type: "error", text: String((e as Error)?.message ?? e) });
  }
  end();
  box.endTurn(conv);
}

// A new version may load the page again: the note he had open, and its mode, come back. Read as this file loads, before
// the preview clears what a page kept (runtime/boot.ts seedLocalStorage).
const KEPT = "vc-disk-open";
const kept: { file?: string; mode?: string } = JSON.parse(globalThis.sessionStorage?.getItem(KEPT) ?? "{}");

export const diskScenarios: Scenario[] = [
  {
    id: "disk",
    title: "The app over a real folder (disk-bridge)",
    group: "Files · live",
    notes: "Needs preview/disk-bridge.ts running and VC_REALBOX pointing at it, base=disk.",
    clock: new Date().toISOString(),
    theme: (new URLSearchParams(globalThis.location?.search ?? "").get("theme") as "light") ?? "light",
    surfaces: [],
    host: () => ({ sync: { box: BOX, boxChat: { convs: {}, live: true } } }),
    overrides: {
      ...Object.fromEntries(DISK.map((c) => [c, (a: Record<string, unknown>) => disk(c, a)])),
      app_ready: miscCommands.app_ready,
      box_get_json: boxCall("box_get_json", "GET"),
      box_post_json: boxCall("box_post_json", "POST"),
    },
    open: [
      {
        run: async (api) => {
          (window as any).__VCP_TAURI_INTERNALS__.convertFileSrc = (p: string) => `${VIA}/raw?path=${encodeURIComponent(p)}`;
          void follow();
          fakeBoxLog().onSend = (conv, i) => void answer(conv, String(i.text ?? ""));
          const q = new URLSearchParams(location.search);
          const { useStore } = await import(/* @vite-ignore */ "/src/store.ts" as string);
          (window as any).__store = useStore;
          (window as any).__signal = signal;
          (window as any).__cm = () => { const e = document.querySelector<HTMLElement>(".cm-editor"); return e && EditorView.findFromDOM(e); };
          if ((q.get("chat") !== "0") === useStore.getState().rightCollapsed) useStore.getState().toggleRight();
          if (q.get("tree") === "0" && !useStore.getState().leftCollapsed) useStore.getState().toggleLeft?.();
          const was = kept.file && (await disk("path_exists", { path: `${api.vault}/${kept.file}` })) ? kept : {};
          useStore.subscribe((s: { currentFile: string | null; mode: string }) => {
            if (s.currentFile?.startsWith(`${api.vault}/`)) sessionStorage.setItem(KEPT, JSON.stringify({ file: s.currentFile.slice(api.vault.length + 1), mode: s.mode }));
          });
          const f = was.file ?? q.get("file");
          if (!f) return;
          const path = `${api.vault}/${f}`;
          const open = (window as any).__openFile;
          if (open) await open(path);
          else useStore.getState().setCurrentFile(path, /\.(pdf|png|mp4)$/.test(f) ? "" : ((await disk("read_text_file", { path })) as string));
          useStore.getState().setMode((was.mode ?? q.get("mode")) === "edit" ? "edit" : "view");
        },
      },
    ],
  },
];
