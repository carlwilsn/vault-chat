// The note editor, full screen: Cancel / Save, the title, the body as live markdown (boot.ts draws its lines), and
// for a saved note Resolve (or Reopen) and Delete.
export function Editor() {
  return (
    <div className="ed" id="ed">
      <div className="ed-hd">
        <button id="edCancel" data-offer="box:links.setPhone">Cancel</button>
        <span id="edHd">New note</span>
        <button id="edSave" className="ed-save" data-offer="box:notes.add">
          Save
        </button>
      </div>
      <input id="edT" data-offer="box:links.setPhone" placeholder="Title" autoComplete="off" enterKeyHint="next" />
      <div id="edB" className="lm"></div>
      <div className="ed-ft" id="edFt">
        <button id="edRes" data-offer="box:notes.resolve">Resolve</button>
        <button id="edDel" className="danger" data-offer="box:notes.delete">
          Delete
        </button>
      </div>
    </div>
  );
}
