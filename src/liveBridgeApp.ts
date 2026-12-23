// The laptop app's side of live pages (src/liveBridge.ts): a JSON POST to the box, a page's files (vc.media), and the
// chat a page follows as the app shows it (vc.chat, src/pageChat.ts).
import { installLiveBridge, type LiveHost } from "./liveBridge";
import { invoke } from "@tauri-apps/api/core";
import { boxLinkFor, vaultPath } from "./boxChat";
import { useStore } from "./store";
import { noteChanged, onFileChanged } from "./changedFiles";
import { ONE_RETRY_MS, withRetry } from "./boxRetry";
import { installPageTheme } from "./pageTheme";
import { chatFollower, type ChatSnapshot } from "./pageChat";

/** A chat as the app shows it now (null: not in this app's list). */
function chatNow(conv: string | null): ChatSnapshot | null {
  const s = useStore.getState();
  const id = conv ?? s.activeConversationId;
  if (!id) return null;
  const c = s.conversations.find((x) => x.id === id);
  const voice = { call: !!c?.voiceCall, ...(c?.voiceCue ? { cue: c.voiceCue } : {}) };
  if (id === s.activeConversationId) return { messages: s.messages, live: s.streamingSaid ?? s.streamingText ?? "", running: !!s.busy, ...voice };
  if (!c) return null;
  return { messages: c.messages ?? [], live: s.convRuntime[id]?.streamingSaid ?? s.convRuntime[id]?.streamingText ?? "", running: c.status === "running", ...voice };
}

export const appLiveHost: LiveHost = {
  async post(path, body) {
    const link = await boxLinkFor(useStore.getState().vaultPath);
    if (!link) throw new Error("Live pages need the box: it is not connected.");
    const text = JSON.stringify(body);
    const r = await withRetry(() => invoke<{ status: number; body: string }>("box_post_json", { url: `${link.url}${vaultPath(link, path)}`, body: text, token: link.token }), ONE_RETRY_MS);
    let json: any = {};
    try {
      json = JSON.parse(r.body || "{}");
    } catch {
      /* not JSON */
    }
    return { status: r.status, json };
  },
  async readFile(path) {
    const vault = useStore.getState().vaultPath;
    if (!vault) return null;
    // The laptop's copy of the vault first; the box's for a file not synced here yet.
    try {
      return new Uint8Array(await invoke<number[]>("read_binary_file", { path: `${vault.replace(/[\\/]+$/, "")}/${path}` }));
    } catch {
      const { fetchBoxFile } = await import("./boxChat");
      const link = await boxLinkFor(vault);
      return link ? fetchBoxFile(link, path).catch(() => null) : null;
    }
  },
  async writeFile(path, text) {
    const at = `${(useStore.getState().vaultPath ?? "").replace(/[\\/]+$/, "")}/${path}`;
    await invoke("write_text_file", { path: at, contents: text });
    noteChanged(at);
  },
  onFile(path, fn) {
    return onFileChanged(`${(useStore.getState().vaultPath ?? "").replace(/[\\/]+$/, "")}/${path}`, fn);
  },
  spoken(conv) {
    const id = conv ?? useStore.getState().activeConversationId;
    if (!id) return;
    void appLiveHost.post("/api/v1/brain/spoken", { convId: id, on: true }).catch(() => undefined);
  },
  said(conv, b) {
    const id = conv ?? useStore.getState().activeConversationId;
    if (!id) return;
    void appLiveHost.post("/api/v1/brain/said", { convId: id, ...b }).catch(() => undefined);
  },
  chat(conv, fn) {
    // The viewer's page follows whichever chat is open: a switch starts it over on that chat.
    let on = useStore.getState().activeConversationId;
    let f = chatFollower(fn);
    let last: ChatSnapshot | null = null;
    const tick = () => {
      const id = conv ?? useStore.getState().activeConversationId;
      if (id !== (conv ?? on)) {
        on = id;
        f = chatFollower(fn);
        last = null;
      }
      const snap = chatNow(conv);
      // Most store changes are not this chat's: only a new list, live text or run state is read.
      if (!snap || (snap.messages === last?.messages && snap.live === last.live && snap.running === last.running && snap.call === last.call && snap.cue === last.cue)) return;
      last = snap;
      f.update(snap);
    };
    tick();
    return useStore.subscribe(tick);
  },
};

let installed = false;
/** Once per app window. */
export function installAppLiveBridge(): void {
  if (installed) return;
  installed = true;
  installLiveBridge(appLiveHost);
  installPageTheme();
}
