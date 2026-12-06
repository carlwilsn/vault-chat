// The note editor, full screen: Cancel / Save, the title, a new note's photos (camera or gallery) and Send to (a chat:
// the agent there takes the note up, photos and all), the body as live markdown (boot.ts draws its lines), and for a
// saved note its photos, Resolve (or Reopen) and Delete.
import { Camera } from "./icons";

export function Editor() {
  return (
    <div className="ed" id="ed">
      <div className="ed-hd">
        <button id="edCancel">Cancel</button>
        <span id="edHd">New note</span>
        <button id="edSave" className="ed-save">
          Save
        </button>
      </div>
      <input id="edT" placeholder="Title" autoComplete="off" enterKeyHint="next" />
      <div className="ed-tools" id="edTools">
        <button id="edPhoto" className="ed-photo" aria-label="Add photo">
          <Camera />
          <span>Photo</span>
        </button>
        <label className="ed-to">
          <span>Send to</span>
          <select id="edTo"></select>
        </label>
        <input id="edFile" type="file" accept="image/*" multiple hidden />
      </div>
      <div className="ed-ph" id="edPh"></div>
      <div id="edB" className="lm"></div>
      <div className="ed-ft" id="edFt">
        <button id="edRes">Resolve</button>
        <button id="edDel" className="danger">
          Delete
        </button>
      </div>
    </div>
  );
}
