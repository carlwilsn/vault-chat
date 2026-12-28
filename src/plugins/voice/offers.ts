// What the agent can read, change and watch of Speak out loud (src/speakAloud.ts): the button's own action.
import { aloud, pressAloud, speakAloud, watchAloud } from "../../speakAloud";
import { chatOnScreen } from "../../chatOnScreen";
import { markInPage, readPage } from "../../readPage";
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
      read: {
        description: "Read a page that is open in the viewer (a vault .html file: a book, notes) aloud to him, in the chat whose voice is on: every sentence in order, the page following and turning by itself, on to the book's next file, to the end. from: the sentence to begin with (its words); left out, the start. Read a page this way, never by writing its text yourself. It begins once what you have written is said; write nothing after it.",
        args: { type: "object", properties: { path: { type: "string", description: "Its vault path; left out: the page he has open." }, from: { type: "string" } }, additionalProperties: false },
        run: (a: Record<string, unknown>) => readPage(a as never),
      },
      mark: {
        description: "Highlight a sentence in a page that is open in the viewer, on his screen, at once (pointing: the file is not changed; a worker keeps it there by wrapping the sentence in <mark>). text: its words; left out: the sentence the voice is at, or was when he cut in.",
        args: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } }, additionalProperties: false },
        run: (a: Record<string, unknown>) => markInPage(a as never),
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
