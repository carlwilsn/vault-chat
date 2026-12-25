// The last words of a dictation whose note was closed (or whose editor opened another file) before they were cleaned: put
// into the file itself, after its own autosave, merged with whatever else changed it.
import { readTextAt, writeTextAt } from "../boxFiles";
import { noteEditedFile } from "../commit-controller";
import { applyDiskContent, noteOwnWrite } from "../liveReload";
import { isBoxPath } from "../boxFiles";
import { merge3 } from "../merge3";
import { editorWrites } from "../saveBeforeSend";
import { useStore } from "../store";

let tail: Promise<void> = Promise.resolve();
/** `was` is the note's text without the words, `text` with them. */
export function saveClosed(path: string, was: string, text: string): Promise<void> {
  return (tail = tail.then(async () => {
    try {
      const vault = useStore.getState().vaultPath;
      if (vault) await editorWrites.flush(vault).catch(() => {});
      const disk = await readTextAt(path);
      // Both changed the same lines: the words go at the end, never lost.
      const next = merge3(was, text, disk) ?? `${disk.replace(/\n*$/, "\n\n")}${added(was, text)}\n`;
      noteOwnWrite(path, next);
      await writeTextAt(path, next);
      applyDiskContent(path, next);
      if (!isBoxPath(path)) noteEditedFile(path);
    } catch (e) {
      console.error("[dictation] could not save the last words into the closed note:", (e as Error)?.message ?? "error");
    }
  }));
}

function added(was: string, text: string): string {
  let a = 0;
  while (a < was.length && was[a] === text[a]) a++;
  return text.slice(a, text.length - (was.length - a)).trim();
}
