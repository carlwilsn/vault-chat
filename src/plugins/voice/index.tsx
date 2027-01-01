// The voice plugin (Track 1; src/appPlugins.ts VOICE_PLUGIN_ID): the voice controls (./Controls.tsx: the title bar's mic
// and waves, the composer's Mute, fullscreen chat's waves; registered with src/voiceParts.tsx, which the title bar and
// the composer draw in their places) and the box to type to the voice agent (./TextPanel.tsx, drawn in its own root),
// mounted through the plugin host under the supervisor's records. src/VoiceSlot.tsx mounts it in the main window (voice
// runs there). The call itself is core (src/voiceCall.ts): turned off or failing, plain controls stand in (a mic, Mute)
// and voice still works; while the records are unknown the built-in controls are drawn.
//
// Since 2026-12-28 the app reaches only Speak out loud (each chat's switch: Controls.tsx SpeakSwitch, ./offers.ts,
// src/speakAloud.ts). The conversation below (voiceOffers, the other controls) has no way in and goes once Carl has tried it.
//
// It declared what it offers (api.offer, src/pluginOffers.ts): the call (on, connecting, listening, speaking, thinking,
// muted, the tool it runs, its error, where voice went, the chat it speaks) and the text box as state; start, end, move
// to a chat, mute / unmute, open or close the text box and say a line in text as actions; the call starting, ending,
// moving, muting and failing as events.
import { createRoot } from "react-dom/client";
import type { PluginApi } from "../../mountHost";
import { useStore } from "../../store";
import { callWords } from "../../dictation/call";
import { onVoicePanelChanged, voicePanel } from "./panel";
import { endVoiceCall, isVoiceCallPending, isVoiceSessionActive, moveVoiceTo, sendVoiceUserText, toggleVoiceMute, toggleVoice } from "../../voiceCall";
import { registerVoiceParts } from "../../voiceParts";
import { InlineVoiceWaves, VoiceCockpit, VoiceMicGroup, VoiceMuteButton, SpeakSwitch, TalkElsewhere } from "./Controls";
import { speakOffers } from "./offers";
export { speakOffers };
import { aloud, watchAloud } from "../../speakAloud";
import { VoiceTextPanel } from "./TextPanel";

type S = ReturnType<typeof useStore.getState>;
const callOf = (s: S) => ({
  on: s.voiceMode,
  connecting: s.voiceConnecting,
  listening: s.voiceListening,
  speaking: s.voiceSpeaking,
  thinking: s.voiceThinking,
  muted: s.voiceMicMuted,
  tool: s.voiceCurrentTool,
  error: s.voiceError ?? s.voiceMicDead,
  notice: s.voiceNotice,
  chat: s.voiceMode ? s.voiceChatId : null,
  words: callWords(),
});

/** The conversation's offers (not mounted; tests). */
export function voiceOffers() {
  const S = () => useStore.getState();
  const needCall = () => {
    if (!isVoiceSessionActive()) throw new Error(S().voiceConnecting ? "the call is still connecting" : "no voice call is live (start one first)");
  };
  return {
    watch: (fn: () => void) => {
      const offs = [useStore.subscribe(fn), onVoicePanelChanged(fn)];
      return () => offs.forEach((f) => f());
    },
    state: {
      call: {
        description: "The voice call: on, connecting, listening, speaking, thinking, muted (the mic: nothing is sent), tool (what the voice agent runs now), error (why it failed), notice (voice moved to another device), chat (the one conversation voice is in: 'main', the title bar's own, or a chat's; only that place's bars move), words (while he sends his words himself, setting voiceSend: the chat whose text box they go into, and whether it is on screen; null: a call that sends them at each pause).",
        read: () => callOf(S()),
      },
      textPanel: {
        description: "The box to type to the voice agent: open, and while drawn its text, its captured picture (source, anchor) and whether it was moved.",
        read: () => ({ open: S().voiceTextPanelOpen, ...(voicePanel()?.state() ?? {}) }),
      },
    },
    actions: {
      start: {
        description: "Start a voice call in the title bar's own conversation, Main, whichever chat is open (as its button or Ctrl+D; move starts one in a chat). Only when Carl asks.",
        run: () => {
          const s = S();
          if (!s.vaultPath) throw new Error("no vault is open");
          if (s.voiceMode) return { ...callOf(S()), note: "already on" };
          toggleVoice("agent");
          return callOf(S());
        },
      },
      end: {
        description: "End the voice call.",
        run: async () => {
          if (!S().voiceMode && !isVoiceSessionActive()) return { ...callOf(S()), note: "no call" };
          await endVoiceCall("agent");
          return callOf(S());
        },
      },
      move: {
        description: "Voice into this conversation (as a press on its bars; 'main': the title bar's): a live call moves there with no new connection; one still connecting moves when it is live; with no call, one starts there (only when Carl asks).",
        args: { type: "object", properties: { chat: { type: "string", description: "The chat's id (box:chats)." } }, required: ["chat"], additionalProperties: false },
        run: async (a: Record<string, unknown>) => {
          const chat = String(a.chat ?? "").trim();
          if (!chat) throw new Error("which chat");
          if (!S().vaultPath) throw new Error("no vault is open");
          const kept = isVoiceCallPending() && S().voiceChatId !== chat;
          await moveVoiceTo(chat, "agent");
          return { ...callOf(S()), ...(kept ? { note: "moves there when the call is live" } : {}) };
        },
      },
      mute: {
        description: "Mute (true) or unmute (false) the mic of the call (as Mute, Ctrl+Shift+M); left out: toggle. While it connects, applied when it connects.",
        args: { type: "object", properties: { muted: { type: "boolean" } }, additionalProperties: false },
        run: (a: Record<string, unknown>) => {
          if (!isVoiceCallPending()) needCall();
          // The Mute button's and Ctrl+Shift+M's own toggle (src/voiceCall.ts toggleVoiceMute): one path.
          if (typeof a.muted !== "boolean" || a.muted !== S().voiceMicMuted) toggleVoiceMute();
          return { muted: S().voiceMicMuted };
        },
      },
      openTextPanel: {
        description: "Open (or close) the box to type to the voice agent; only while voice is on. Left out: toggle.",
        args: { type: "object", properties: { open: { type: "boolean" } }, additionalProperties: false },
        run: (a: Record<string, unknown>) => {
          const s = S();
          const open = typeof a.open === "boolean" ? a.open : !s.voiceTextPanelOpen;
          if (open && !s.voiceMode) throw new Error("voice is off (the text box is for a live call)");
          s.setVoiceTextPanelOpen(open);
          return { open: S().voiceTextPanelOpen };
        },
      },
      removeImage: {
        description: "Take the captured picture off the voice text box (its ×).",
        run: () => {
          const p = voicePanel();
          if (!p) throw new Error("the voice text box is not open");
          p.removeImage();
          return p.state();
        },
      },
      say: {
        description: "Send a typed line to the live call, as Carl typing it in the text box (a turn of the conversation; the voice says the reply). Only when Carl asks.",
        args: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
        run: (a: Record<string, unknown>) => {
          needCall();
          const text = String(a.text ?? "").trim();
          if (!text) throw new Error("say what");
          if (!sendVoiceUserText(text)) throw new Error("the call did not take it");
          return { sent: true };
        },
      },
    },
    events: {
      started: { description: "A call started (connected)." },
      ended: { description: "The call ended." },
      muted: { description: "The mic was muted or unmuted: muted." },
      moved: { description: "Voice moved to another chat: chat." },
      failed: { description: "Voice failed: error." },
    },
  };
}

export function mount(el: HTMLElement, api: PluginApi): () => void {
  let alive = true;
  const offers = api.offer(speakOffers());
  let was = aloud();
  api.effect(
    watchAloud(() => {
      const now = aloud();
      if (now.chat && now.chat !== was.chat) offers.emit("started", { chat: now.chat });
      if (!now.chat && was.chat) offers.emit("ended");
      if (now.speaking !== was.speaking) offers.emit("speaking", { on: now.speaking });
      if (now.error && now.error !== was.error) offers.emit("failed", { error: now.error });
      was = now;
    }),
  );
  // The box moved the call (he asked the agent for a project, or deleted the one it was in: server/voiceBrain.ts
  // followCall): when a chat newly says the call speaks it, voice is shown there. Only the box says so: opening,
  // switching or making a chat here moves nothing.
  let speaking = new Set(useStore.getState().conversations.filter((c) => c.voiceCall === true).map((c) => c.id));
  api.effect(
    useStore.subscribe((s) => {
      const now = new Set(s.conversations.filter((c) => c.voiceCall === true).map((c) => c.id));
      const fresh = [...now].filter((id) => !speaking.has(id));
      speaking = now;
      if (s.voiceMode && s.voiceChatId && fresh.length === 1 && fresh[0] !== s.voiceChatId) useStore.setState({ voiceChatId: fresh[0]! });
    }),
  );
  // The controls the title bar and the composer draw (a throw in one is this plugin's failure).
  api.effect(registerVoiceParts({ cockpit: VoiceCockpit, mic: VoiceMicGroup, mute: VoiceMuteButton, inlineWaves: InlineVoiceWaves, chatVoice: SpeakSwitch, talk: TalkElsewhere }, (e) => api.error(e)));
  const root = createRoot(el, { onUncaughtError: (e) => api.error(e) });
  queueMicrotask(() => alive && root.render(<VoiceTextPanel />));
  return () => {
    alive = false;
    queueMicrotask(() => root.unmount());
  };
}
