// A picture Ctrl+K is drawing for a note (server/engine/claude/side.ts SideState.drawing): what its file will show, by the
// path the draft links. The note's image reads it here until the file itself is there (src/livePreview.ts imageBlobUrl).
import { normChangedPath, noteChanged } from "./changedFiles";

const drawings = new Map<string, { svg: string; done: boolean }>();
export const drawingOf = (path: string) => drawings.get(normChangedPath(path));

/** As far as it is drawn; whatever shows the path shows this. */
export function setDrawing(path: string, svg: string): void {
  const k = normChangedPath(path);
  if (drawings.get(k)?.svg === svg) return;
  drawings.set(k, { svg, done: false });
  noteChanged(path);
}
/** It is drawn, and its file written: that is read from now on, this only while it is not there yet. */
export function endDrawing(path: string): void {
  const d = drawings.get(normChangedPath(path));
  if (!d || d.done) return;
  d.done = true;
  noteChanged(path);
}
