// Dictation (src/dictation), as a part of the app: its key (Win+Alt, src/dictation/keys.ts) and what the agent reads, runs
// and watches (app/dictation). It draws nothing of its own: the words appear at the cursor.
import type { PluginApi } from "../../mountHost";
import { startDictationKeys } from "../../dictation/keys";
import { dictationState, onDictation, startDictation, stopDictation, watchDictation } from "../../dictation/session";

/** The plugin's offers (exported for tests). */
export function dictationOffers() {
  return {
    watch: watchDictation,
    state: {
      dictation: {
        description: "Dictation (Win+Alt: hold, or tap on and off): on (the mic is listening), phase (listening | finishing: the last words are being cleaned), kind (note | composer) and where (the note's path, or the composer's chat; null: the chat panel's), error (why the last one failed). The words themselves are in the note or the draft once cleaned.",
        read: dictationState,
      },
    },
    actions: {
      start: {
        description: "Start dictating where Carl's cursor is, as a tap of Win+Alt (a note being edited, or a composer). It turns his microphone on: only when he asks.",
        run: () => startDictation(),
      },
      stop: {
        description: "Stop dictating, as the next tap: the last words are cleaned and stay.",
        run: async () => {
          await stopDictation();
          return dictationState();
        },
      },
    },
    events: {
      started: { description: "Dictation started: kind (note | composer), where." },
      ended: { description: "Dictation ended, its words in the text: kind, where." },
      failed: { description: "The mic or the transcriber failed: error, kind, where." },
    },
  };
}

export function mount(_el: HTMLElement, api: PluginApi): () => void {
  const offers = api.offer(dictationOffers());
  api.effect(onDictation(({ type, ...data }) => offers.emit(type, data)));
  api.effect(startDictationKeys());
  return () => void stopDictation();
}
