// What the agent can read, change and watch of Speak out loud (src/speakAloud.ts): the button's own action.
import { aloud, pressAloud, speakAloud, watchAloud } from "../../speakAloud";
import { chatOnScreen } from "../../chatOnScreen";
import { useStore } from "../../store";

export function speakOffers() {
  return {
    watch: watchAloud,
    state: {
      aloud: {
        description: "Speak out loud: chat (the one chat whose replies are said aloud, 'main' or a chat's id; null: off), connecting, speaking (it is audible now), error (why it could not be turned on).",
        read: () => aloud(),
      },
    },
    actions: {
      speak: {
        description: "Speak out loud in a chat. on: true: its replies are read aloud as they are written (it leaves the chat that had it); false: off, at once. on left out: the button's press: on, or off. A chat speaks only while it is open on screen; closing it turns it off. chat: left out, the open one. It opens no microphone.",
        args: { type: "object", properties: { chat: { type: "string", description: "The chat's id (box:chats), or 'main'." }, on: { type: "boolean" } }, additionalProperties: false },
        run: (a: Record<string, unknown>) => {
          const chat = String(a.chat ?? useStore.getState().activeConversationId ?? "").trim();
          if (!chat) throw new Error("which chat");
          if (!useStore.getState().vaultPath) throw new Error("no vault is open");
          if (a.on !== false && aloud().chat !== chat && chatOnScreen(chat) === false) throw new Error("that chat is not open on his screen: a chat speaks only while it is");
          if (typeof a.on === "boolean") speakAloud(chat, a.on, "agent");
          else pressAloud(chat, "agent");
          return aloud();
        },
      },
    },
    events: {
      started: { description: "Turned on, or moved to another chat: chat." },
      ended: { description: "Turned off." },
      speaking: { description: "It began (on true) or stopped (false) being audible: on." },
      failed: { description: "It could not be turned on: error." },
    },
  };
}
