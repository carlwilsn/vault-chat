// The Ctrl+K box as a plugin (Track 1; src/appPlugins.ts ASK_PLUGIN_ID, app/ask). Two parts:
//  - `mount`: mounted once in the main window's overlays (src/App.tsx); it draws nothing and declares what the box
//    offers the agent (api.offer, src/pluginOffers.ts);
//  - `prompt`: the box itself (./Prompt.tsx), mounted by every viewer that opens one through src/InlineEditPrompt.tsx,
//    with its request, the editor's surface and onCancel as props (api.props, src/pluginProps.ts). Its own React root, so
//    a keystroke in it redraws only the box.
// Turned off, the box is still drawn (in the app's tree) and the agent cannot reach it; failing, a plain box says so
// with Reload and Close. ./view.ts holds the open boxes.
//
// Offers: state open (each box on screen: its file, selection, what is typed, the question asked and the answer so
// far, the edit showing in the text), actions type, submit, goTo, flip, accept, close, sendToChat, focus (each on the box named,
// else the newest; the same as Carl's keys and clicks), events opened, closed, asked, answered, accepted, rejected,
// sentToChat.
import { useCallback } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { PluginApi } from "../../mountHost";
import type { Offers } from "../../pluginOffers";
import { useProps, type PluginProps } from "../../pluginProps";
import { AskPrompt, type AskPromptProps } from "./Prompt";
import { askBox, askBoxes, askOpenerOf, onAskChanged, onAskEvent } from "./view";
import { useStore } from "../../store";
import { editorOf } from "../../editorState";

/** The open file an action names (path or pane), else the active one: its absolute path. */
function openFileFor(a: Record<string, unknown>): string {
  const s = useStore.getState();
  const v = (s.vaultPath ?? "").replace(/\\/g, "/");
  if (typeof a.path === "string" && a.path) {
    const r = a.path.replace(/\\/g, "/").replace(/^\.?\//, "");
    return r.startsWith(v + "/") ? r : `${v}/${r}`;
  }
  if (s.panes.length >= 2) {
    const p = a.pane === "left" ? s.panes[0] : a.pane === "right" ? s.panes[1] : s.panes.find((x) => x.id === s.activePaneId);
    if (p) return p.file;
  }
  if (!s.currentFile) throw new Error("no file is open in the viewer");
  return s.currentFile;
}

const BOX = { id: { type: "string", description: "The box's id (open: id); left out: the newest box." } };
const ONLY_BOX = { type: "object", properties: BOX, additionalProperties: false };

/** The plugin's offers (exported for tests). */
const more = (id: unknown, name: string, a: Record<string, unknown> = {}) => {
  const [bid, b] = askBox(id);
  const f = b.more?.[name];
  if (!f) throw new Error(`box ${bid} can't ${name} (an older box)`);
  f(a);
  void bid;
  return b.read();
};

export function askOffers(): Offers {
  return {
    watch: (fn) => {
      const offs = [onAskChanged(fn), onAskEvent(() => fn())];
      return () => offs.forEach((f) => f());
    },
    state: {
      open: {
        description:
          "The Ctrl+K boxes open now (usually one): id, file (vault-relative), editable (Ctrl+K in an editor: it may propose an edit), selection, where (a page or line), prompt (typed, not sent), waiting (sent while it was answering: goes next), asked (the question it last sent), answer (so far; a follow-up answered in words leaves the draft as it is), streaming, doing (while it works: what, in the words he sees), moved (how many exchanges are in the chat), error, tell (what the agent says he must know about the edit, or empty), changes (the draft as it shows in the text, change by change: before, after, showing: which of the two shows, the same for all; Accept takes them all), change (the index of the one he is on, or null), turns, images, references (@-mentioned files), captured (the pictures on it, for the next question: captured, pasted (no source) or attached), capturing, position (moved, left, top, answerHeight).",
        read: () => askBoxes().map(([, b]) => b.read()),
      },
    },
    actions: {
      open: {
        description: "Open a box on an open file, as Ctrl+K does (an editor: at its caret or selection, and it may propose an edit; a rendered note: at what is selected on screen; a PDF, page, image or notebook: a box with no selection). path or pane: which open file (the active one when left out). Select first (app/viewer select) to ask about a passage. Right after Accept, or again where a box was just closed, an editor's box goes on from the last one: same thread, same passage.",
        args: { type: "object", properties: { path: { type: "string" }, pane: { type: "string", enum: ["main", "left", "right"] } }, additionalProperties: false },
        run: async (a) => {
          const file = openFileFor(a);
          const ed = editorOf(file);
          if (ed?.ask) ed.ask();
          else {
            const open = askOpenerOf(file);
            if (!open) throw new Error(`${file} takes no Ctrl+K box here (is it the active pane?)`);
            open();
          }
          await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));
          const all = askBoxes();
          return all.length ? all[all.length - 1]![1].read() : { opened: false };
        },
      },
      mention: {
        description: "@-mention a vault file in a box, as its @ menu's pick: the @name goes in the text and the file goes with the question.",
        args: { type: "object", properties: { ...BOX, path: { type: "string", description: "vault-relative" } }, required: ["path"], additionalProperties: false },
        run: (a) => more(a.id, "mention", { path: a.path }),
      },
      capture: {
        description: "A box's Capture (its camera button, in every box): it hides while Carl drags a region anywhere in the window (Esc: none), and comes back with the picture, which goes with the next question. More than one is fine; not while it is answering.",
        args: ONLY_BOX,
        run: (a) => more(a.id, "capture"),
      },
      openIt: {
        description: "The note he asked to change is not open (open: notOpen): open it in a free spot, as his click on Open does; the box then goes on with what he asked.",
        args: ONLY_BOX,
        run: (a) => more(a.id, "openIt"),
      },
      makeWay: {
        description: "The viewer is full (open: makeWay lists its tiles): the tile Carl picks goes and the file he asked for takes its place. His pick, never yours.",
        args: { type: "object", properties: { ...BOX, tile: { type: "string", description: "Its id in makeWay." } }, required: ["tile"], additionalProperties: false },
        run: (a) => more(a.id, "makeWay", { tile: a.tile }),
      },
      attach: {
        description: "Put a vault image on a box, as Carl pasting a picture does: it goes with the next question.",
        args: { type: "object", properties: { ...BOX, path: { type: "string", description: "vault-relative" } }, required: ["path"], additionalProperties: false },
        run: async (a) => {
          const [bid, b] = askBox(a.id);
          if (!b.more?.attach) throw new Error(`box ${bid} can't attach (an older box)`);
          await b.more.attach({ path: a.path });
          return b.read();
        },
      },
      removeImage: {
        description: "Take a picture off a box (its ×): index in captured.",
        args: { type: "object", properties: { ...BOX, index: { type: "integer", minimum: 0 } }, required: ["index"], additionalProperties: false },
        run: (a) => more(a.id, "removeImage", { index: a.index }),
      },
      move: {
        description: "Move a box on screen by dx, dy pixels, as dragging it does.",
        args: { type: "object", properties: { ...BOX, dx: { type: "number" }, dy: { type: "number" } }, additionalProperties: false },
        run: (a) => more(a.id, "move", { dx: a.dx ?? 0, dy: a.dy ?? 0 }),
      },
      resize: {
        description: "Set the height of a box's answer area in pixels, as dragging its bottom edge does (capped by the answer's length and the window).",
        args: { type: "object", properties: { ...BOX, height: { type: "number", minimum: 60 } }, required: ["height"], additionalProperties: false },
        run: (a) => more(a.id, "resize", { height: a.height }),
      },
      type: {
        description: "Put text in a box's input (replaces what is typed; nothing is sent).",
        args: { type: "object", properties: { ...BOX, text: { type: "string" } }, required: ["text"], additionalProperties: false },
        run: (a) => {
          const [id, b] = askBox(a.id);
          b.type(String(a.text ?? ""));
          return { id, prompt: b.read().prompt };
        },
      },
      submit: {
        description: "Send what is typed in a box (or `text`), as Enter: the agent answers or proposes an edit in the box. While it is answering, the words wait their turn. Returns at once; read open for the answer.",
        args: { type: "object", properties: { ...BOX, text: { type: "string", description: "Type this first." } }, additionalProperties: false },
        run: (a) => {
          const [id, b] = askBox(a.id);
          void b.submit(typeof a.text === "string" ? a.text : undefined);
          return { id, asked: b.read().prompt || b.read().asked };
        },
      },
      goTo: {
        description: "Go to a change of the edit showing in the text (as the arrows, or a click on it): it scrolls into view with the box under it.",
        args: { type: "object", properties: { ...BOX, change: { type: "integer", minimum: 0, description: "Its index in open's changes." } }, required: ["change"], additionalProperties: false },
        run: (a) => {
          const [, b] = askBox(a.id);
          b.goTo(Number(a.change));
          return b.read();
        },
      },
      flip: {
        description: "Show the text as it was, or the draft again (as its Before / After button): only a look, Accept takes the draft either way.",
        args: ONLY_BOX,
        run: (a) => {
          const [, b] = askBox(a.id);
          b.flip();
          return b.read();
        },
      },
      accept: {
        description: "Accept the draft showing in the text (as its Accept): the file takes all of it, as one undo step, and the box closes. Only when Carl asks.",
        args: ONLY_BOX,
        run: (a) => {
          const [id, b] = askBox(a.id);
          if (!b.accept()) throw new Error(`box ${id} has no proposed edit to accept`);
          return { accepted: id };
        },
      },
      close: {
        description: "Close a box (as Esc): a running answer stops, the draft is dropped and the file stays as it is.",
        args: ONLY_BOX,
        run: (a) => {
          const [id, b] = askBox(a.id);
          b.close();
          return { closed: id };
        },
      },
      sendToChat: {
        description: "Move a box's thread to the chat (as Continue in chat): its turns, the selection and the draft become the open chat's. With no draft the box closes; a draft stays in the text with its Accept and X.",
        args: ONLY_BOX,
        run: async (a) => {
          const [id, b] = askBox(a.id);
          await b.sendToChat();
          return { sent: id };
        },
      },
      focus: {
        description: "Put the cursor in a box's input.",
        args: ONLY_BOX,
        run: (a) => {
          const [id, b] = askBox(a.id);
          b.focus();
          return { focused: id };
        },
      },
    },
    events: {
      opened: { description: "A box opened: id." },
      closed: { description: "A box closed: id." },
      asked: { description: "A box sent a question: id, prompt." },
      answered: { description: "A box's answer finished: id, proposal (an edit was proposed)." },
      accepted: { description: "A proposed edit was accepted: id." },
      rejected: { description: "A box with a proposed edit was closed without accepting it: id." },
      sentToChat: { description: "A box's conversation went to the chat: id." },
    },
  };
}

/** Offers only (src/App.tsx's overlays): the box itself is the `prompt` part. */
export function mount(_el: HTMLElement, api: PluginApi): void {
  const offers = api.offer(askOffers());
  api.effect(onAskEvent((name, data) => offers.emit(name, data)));
}

function Bound({ props }: { props: PluginProps<AskPromptProps> }) {
  // Cancel always reaches the viewer's newest handler (a new function alone does not redraw the box).
  const onCancel = useCallback(() => props.get().onCancel(), [props]);
  return <AskPrompt {...useProps(props)} onCancel={onCancel} />;
}

/** The box, where a viewer opens it (src/InlineEditPrompt.tsx hands it its props). */
export const prompt = {
  mount(el: HTMLElement, api: PluginApi): () => void {
    const props = api.props as PluginProps<AskPromptProps> | undefined;
    if (!props) throw new Error("the Ctrl+K box needs its request (props)");
    let alive = true;
    // A render error the box does not catch is the plugin's failure (src/InlineEditPrompt.tsx then shows its fallback).
    const root = createRoot(el, { onUncaughtError: (e) => api.error(e) });
    // Drawn right after the app's commit, before the browser paints.
    queueMicrotask(() => alive && flushSync(() => root.render(<Bound props={props} />)));
    return () => {
      alive = false;
      queueMicrotask(() => root.unmount());
    };
  },
};
