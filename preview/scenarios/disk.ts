// The real desktop frontend over a REAL folder (preview/disk-bridge.ts, reached through the dev server's /__realbox
// proxy): file commands act on disk, and a change made by anyone but this page arrives as the box sends it
// (/poll file_changed, then the box's copy of the file). ?file=<vault path> opens one; &mode=edit in the editor.
import { EditorView } from "@codemirror/view";
import type { Scenario } from "./types";
import { hostCommands } from "../runtime/backend/host";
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
const REAL = /^(?:\/vaults\/[^/]+)?(\/api\/(?:v2\/live\/(?:manifest|token)|v2\/apps\/|v1\/(?:python\/|side|vault\/file)).*)$/;
const boxCall = (cmd: "box_get_json" | "box_post_json", method: string) => async (a: Record<string, any>) => {
  const u = new URL(String(a.url));
  const m = REAL.exec(u.pathname + u.search);
  if (!m || (await caps()).every((c) => !m[1]!.startsWith(c))) return hostCommands[cmd]!(a);
  const r = await fetch(VIA + m[1], { method, headers: { "Content-Type": "application/json" }, body: method === "GET" ? undefined : String(a.body ?? "{}") });
  return { status: r.status, body: await r.text() };
};
let capsP: Promise<string[]> | null = null;
const caps = () => (capsP ??= fetch(`${VIA}/caps`).then((r) => (r.ok ? r.json() : ["/api/v1/vault/file"])));

async function follow(): Promise<void> {
  let n = ((await (await fetch(`${VIA}/watch`)).json()) as { n: number }).n;
  for (;;) {
    try {
      const j = (await (await fetch(`${VIA}/watch?after=${n}`)).json()) as { n: number; paths: string[] };
      n = j.n;
      if (j.paths.length) (window as any).__preview.boxPlay({ events: j.paths.map((path) => ({ vault: BOX.vault, type: "file_changed", path, paths: [path] })) });
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** The mockup's own switch, not the app's: where the app menu stands. */
async function menuSwitch(): Promise<void> {
  const m = await import(/* @vite-ignore */ "/src/apps/menuPlace.ts" as string);
  const box = document.createElement("div");
  box.dataset.el = "mockup-switch";
  box.style.cssText = "position:fixed;left:50%;top:4px;transform:translateX(-50%);z-index:75;display:flex;gap:6px;align-items:center;font:12px var(--font-sans,Inter,system-ui);color:hsl(var(--muted-foreground));background:hsl(var(--card));border:1px dashed hsl(var(--border));border-radius:7px;padding:3px 8px";
  const pick = document.createElement("select");
  pick.style.cssText = "font:inherit;color:hsl(var(--foreground));background:hsl(var(--card));border:0;outline:0";
  for (const [k, v] of Object.entries(m.MENU_PLACES as Record<string, string>)) pick.add(new Option(v, k, false, k === m.menuPlace()));
  pick.onchange = () => m.setMenuPlace(pick.value);
  box.append("Mockup: app menu", pick);
  document.body.append(box);
  // Whether code in notes may use the internet (off until he says so), and whether Ctrl+K is answered.
  type Now = { net: boolean; answers: "on" | "off" | "test" };
  const tick = document.createElement("input"), net = document.createElement("label"), says = document.createElement("span");
  tick.type = "checkbox";
  net.style.cssText = "display:flex;gap:4px;align-items:center";
  net.append(tick, "Internet for note code");
  const show = (s: Now) => { tick.checked = s.net; says.textContent = { on: "", off: "Ctrl+K answers: off", test: "Ctrl+K answers: test" }[s.answers]; };
  const get = async (b?: object) => { const r = await fetch(`${VIA}/mockup`, b ? { method: "POST", body: JSON.stringify(b) } : undefined); if (r.ok) (box.append(net, says), show((await r.json()) as Now)); };
  tick.onchange = () => void get({ net: tick.checked });
  void get();
  setInterval(() => document.hidden || void get().catch(() => {}), 5000);
}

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
          const q = new URLSearchParams(location.search);
          const { useStore } = await import(/* @vite-ignore */ "/src/store.ts" as string);
          (window as any).__store = useStore;
          (window as any).__cm = () => { const e = document.querySelector<HTMLElement>(".cm-editor"); return e && EditorView.findFromDOM(e); };
          if (q.get("chat") !== "1" && !useStore.getState().rightCollapsed) useStore.getState().toggleRight();
          if (q.get("tree") === "0" && !useStore.getState().leftCollapsed) useStore.getState().toggleLeft?.();
          if (q.get("bare") !== "1") await menuSwitch();
          const f = q.get("file");
          if (!f) return;
          const path = `${api.vault}/${f}`;
          const open = (window as any).__openFile;
          if (open) await open(path);
          else useStore.getState().setCurrentFile(path, /\.(pdf|png|mp4)$/.test(f) ? "" : ((await disk("read_text_file", { path })) as string));
          useStore.getState().setMode(q.get("mode") === "edit" ? "edit" : "view");
        },
      },
    ],
  },
];
