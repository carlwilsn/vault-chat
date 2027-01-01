// Dictation (src/dictation), as a part of the app: its keys (Alt+Space and Space, src/dictation/keys.ts) and what the
// agent reads, runs and watches (app/dictation). It draws nothing of its own: the words appear at the cursor, and the
// voice's bars show whether he is heard (src/plugins/voice/Controls.tsx).
import type { PluginApi } from "../../mountHost";
import { altSpaceState, watchAltSpace } from "../../dictation/altSpace";
import { startDictationKeys } from "../../dictation/keys";
import { startOldKeys } from "../../dictation/oldKeys";
import { watchMic } from "../../dictation/mic";
import { dictationState, onDictation, startDictation, stopDictation, watchDictation } from "../../dictation/session";
import { handsFree, keepTalkReady, setHandsFree, setTalk, talkLevel, talkOn, talkState, watchTalk } from "../../dictation/talk";

const talk = () => ({ on: talkOn(), state: talkState(), handsFree: handsFree(), level: talkLevel(), key: altSpaceState() });
const ON = { type: "object", properties: { on: { type: "boolean" } }, additionalProperties: false };

/** The plugin's offers (exported for tests). */
export function dictationOffers() {
  return {
    watch: (fn: () => void) => {
      const offs = [watchDictation(fn), watchMic(fn), watchTalk(fn), watchAltSpace(fn)];
      return () => offs.forEach((off) => off());
    },
    state: {
      holdToTalk: {
        description: "Hold to talk (Alt+Space turns it on or off; while on, Space held dictates at the cursor, Space tapped twice listens hands-free until the next tap; sending a message turns it off): on; state (off | muted: waiting for Space | opening: the microphone gives no sound yet | quiet: it does, and he is silent | hearing: his voice); handsFree; level (how loud he is, 0 to 1); key (Alt+Space itself: ready, or why it can't be had).",
        read: talk,
      },
      dictation: {
        description: "Dictation (Space held, or hands-free, while holdToTalk is on): on (the mic is listening), hears (what comes in: voice | quiet; null: nothing yet), phase (listening | finishing: the last words are being cleaned), kind and where: note (a note being edited: its path), file (a code or text file in the editor: its path), composer (its chat; null: the chat panel's), ask (the Ctrl+K box: the file it was opened on), notes (the Notes panel: the note being edited; null: a new one); error (why the last one failed); mic (off | ready: open while holdToTalk is on and vault-chat is the window he is in, so that the first word is heard, its sound sent and kept nowhere | listening). The words themselves are in the text once cleaned; in code, or inside a formula, they are written as code or LaTeX.",
        read: dictationState,
      },
    },
    actions: {
      holdToTalk: {
        description: "Turn hold to talk on or off, as Alt+Space (on left out: the other). On opens his microphone, muted until he holds Space: only when he asks. Off also ends a dictation, its words kept.",
        args: ON,
        run: (a: Record<string, unknown> = {}) => {
          setTalk(typeof a.on === "boolean" ? a.on : undefined);
          return talk();
        },
      },
      handsFree: {
        description: "Listen hands-free where his cursor is, as two taps of Space (turns hold to talk on too), or on: false: stop that, as one more tap. Only when he asks.",
        args: ON,
        run: (a: Record<string, unknown> = {}) => {
          setHandsFree(a.on !== false);
          return talk();
        },
      },
      start: {
        description: "Start dictating where Carl's cursor is, as holding Space (a note being edited, a code or text file open in the editor, a chat's composer, the Ctrl+K box, or a note in the Notes panel). It turns his microphone on: only when he asks.",
        run: () => startDictation(),
      },
      stop: {
        description: "Stop dictating, as letting go: the last words are cleaned and stay.",
        run: async () => {
          await stopDictation();
          return dictationState();
        },
      },
    },
    events: {
      holdToTalk: { description: "Hold to talk, or hands-free, was turned on or off: on, handsFree." },
      started: { description: "Dictation started: kind (note | file | composer | ask | notes), where." },
      ended: { description: "Dictation ended, its words in the text: kind, where." },
      failed: { description: "The mic or the transcriber failed: error, kind, where." },
    },
  };
}

export function mount(_el: HTMLElement, api: PluginApi): () => void {
  const offers = api.offer(dictationOffers());
  api.effect(onDictation(({ type, ...data }) => offers.emit(type, data)));
  let was = `${talkOn()} ${handsFree()}`;
  api.effect(
    watchTalk(() => {
      if (was === (was = `${talkOn()} ${handsFree()}`)) return;
      offers.emit("holdToTalk", { on: talkOn(), handsFree: handsFree() });
    }),
  );
  api.effect(startDictationKeys());
  api.effect(startOldKeys());
  api.effect(keepTalkReady());
  return () => void stopDictation();
}
