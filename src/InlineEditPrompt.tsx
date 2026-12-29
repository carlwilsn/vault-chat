// Where a viewer opens the Ctrl+K box. The box is a plugin (src/plugins/ask, app/ask; part `prompt`), mounted
// through the plugin host and the supervisor's records (src/PluginMount.tsx AppPluginMount) with the viewer's request,
// surface and onCancel as its props (src/pluginProps.ts). Carl's question never just disappears:
//  - while the records are not known yet, or app/ask is turned off, the same box is drawn here in the app's own tree
//    (nothing looks different; off, the agent cannot reach it);
//  - failing to mount or render (the built-in copy too), a plain box says so, with Reload and Close.
import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ASK_PLUGIN } from "./appPlugins";
import { PlaceMount, type PluginFallbackInfo } from "./PluginMount";
import { placeModule } from "./places";
import { openAsks } from "./openAsks";
import * as askPlugin from "./plugins/ask";
import { AskPrompt, type AskPromptProps } from "./plugins/ask/Prompt";
import { focusAskBox } from "./plugins/ask/view";
import { hit, shortcutHint } from "./shortcuts";

// The built-in module(s) of the places below (src/places.ts).
placeModule(ASK_PLUGIN, () => askPlugin.prompt, "prompt");

export type { InlineEditAnchor, InlineEditRequest, PdfContext } from "./plugins/ask/view";

/** A box per request: asked again on something else (Ctrl+K or a marquee over an open one), it is a new one there too, as
 *  in the editors, and not the old answer beside words it knows nothing of. */
const asked = new WeakMap<object, number>();
let seq = 0;
const boxOf = (request: object): number => asked.get(request) ?? (asked.set(request, ++seq), seq);

export function InlineEditPrompt(props: AskPromptProps) {
  return (
    <PlaceMount
      place="ask.prompt"
      props={props}
      key={boxOf(props.request)}
      fallback={(f) => (f.error === null ? <AskPrompt {...props} /> : <AskFallback info={f} props={props} />)}
    />
  );
}

/** Ctrl+K where nothing on screen took it (the chat, an empty tile, the file tree): the box with no file in it. */
function askAnywhere(e: KeyboardEvent): void {
  if (!hit(e, "edit.inline") || e.defaultPrevented) return;
  e.preventDefault();
  if (focusAskBox()) return;
  const at = { left: window.innerWidth / 2 - 190, top: window.innerHeight * 0.3, bottom: window.innerHeight * 0.3 + 20 };
  openAsks.open(ANYWHERE, { anchor: at, selection: "", before: "", after: "", anywhere: true });
}
/** That box's place among the files' (src/openAsks.ts). */
const ANYWHERE = "\0anywhere";

/** The boxes the editors have open (src/openAsks.ts), drawn by the app: a tile can go and its box stay. */
export function OpenAskBoxes() {
  useEffect(() => {
    // Last of all who listen for it: added as the key comes down, after every other.
    const down = (e: KeyboardEvent) => void (hit(e, "edit.inline") && window.addEventListener("keydown", askAnywhere, { once: true }));
    window.addEventListener("keydown", down, true);
    return () => window.removeEventListener("keydown", down, true);
  }, []);
  const list = useSyncExternalStore(openAsks.on, openAsks.all, openAsks.all);
  return (
    <>
      {list.map((a) => (
        <InlineEditPrompt key={a.id} request={a.request} file={a.request.anywhere ? null : (a.file ?? null)} surface={a.surface} onCancel={() => openAsks.close(a.id)} />
      ))}
    </>
  );
}

/** The plain box: why the Ctrl+K box is not there, Reload and Close. */
export function AskFallback({ info, props }: { info: PluginFallbackInfo; props: AskPromptProps }) {
  const a = props.request.anchor;
  return createPortal(
    <div
      data-el="ask-fallback"
      data-over-web
      className="fixed z-50 w-[360px] rounded-lg border border-border bg-popover px-3 py-2 shadow-xl text-[12.5px] flex items-center gap-2"
      style={{ left: Math.max(8, Math.min(a.left, window.innerWidth - 368)), top: Math.max(8, Math.min(a.bottom + 6, window.innerHeight - 60)) }}
    >
      <span className="flex-1 min-w-0 truncate text-muted-foreground" title={info.error ?? ""}>The {shortcutHint("edit.inline")} box stopped.</span>
      <button data-offer="app/titlebar.reloadPart" type="button" data-el="plugin-reload" onClick={info.retry} className="shrink-0 rounded-md border border-border/60 px-2 py-0.5 text-[11.5px] hover:text-foreground">
        Reload
      </button>
      <button data-offer="app/ask.close" type="button" data-el="ask-fallback-close" onClick={props.onCancel} className="shrink-0 rounded-md border border-border/60 px-2 py-0.5 text-[11.5px] hover:text-foreground">
        Close
      </button>
    </div>,
    document.body,
  );
}
