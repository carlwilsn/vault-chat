// The last words of a dictation whose editor went (closed, or it shows another file) before they were cleaned: they go into
// the file itself, at the same place in the text as it was.
import { around } from "./around";
import { spaced } from "./target";

export function leftText(file: string | null, doc: string, pos: number) {
  return {
    around: () => around(doc, pos, file),
    put(text: string, exact?: boolean) {
      if (!file) return;
      const said = exact ? text : spaced(text, doc.slice(Math.max(0, pos - 1), pos), doc.slice(pos, pos + 1));
      const was = doc;
      doc = doc.slice(0, pos) + said + doc.slice(pos);
      pos += said.length;
      const next = doc;
      void import("./closedNote").then((m) => m.saveClosed(file, was, next));
    },
  };
}
