// The pages; `body.page-*` (set by setPage) picks the visible one. Alerts: one card per alert. Notes: the
// Open / Resolved switch, the cards, and the "New note" bar that opens the editor. Send: photos (the camera or the
// gallery), the chat they go to and a message, sent as Carl's own message in that chat.
import { ArrowUp, Camera, Plus } from "./icons";

export function Pages() {
  return (
    <div className="pages">
      <section className="page" id="pAlerts">
        <div className="scroll" id="alScroll"></div>
      </section>
      <section className="page" id="pNotes">
        <div className="seg" id="seg">
          <button className="on" data-f="open" data-offer="box:links.setPhone">
            Open
          </button>
          <button data-f="resolved" data-offer="box:links.setPhone">Resolved</button>
        </div>
        <div className="scroll" id="nScroll"></div>
        <button className="newbar" id="newBtn" data-offer="box:links.setPhone">
          <Plus />
          New note
        </button>
      </section>
      <section className="page" id="pSend">
        <div className="scroll" id="sdScroll">
          <button className="sd-pick" id="sdPick" data-offer="box:chats.post">
            <Camera />
            <span>Take or choose a photo</span>
          </button>
          <div className="sd-grid" id="sdGrid"></div>
        </div>
        <div className="sd-form" id="sdForm">
          <label className="sd-to">
            <span>To</span>
            <select id="sdTo" data-offer="box:links.setPhone"></select>
          </label>
          <div className="sd-row">
            <textarea id="sdText" data-offer="box:links.setPhone" rows={1} placeholder="Add a message" enterKeyHint="send"></textarea>
            <button className="sd-send" id="sdSend" aria-label="Send" data-offer="box:chats.post">
              <ArrowUp />
            </button>
          </div>
        </div>
        <input id="sdFile" data-offer="box:chats.post" type="file" accept="image/*" multiple hidden />
      </section>
    </div>
  );
}
