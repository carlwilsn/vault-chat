// A file keeps its own line ends. The editor counts every line end as one character and would write them all as "\n"; this
// holds the file's text beside it and changes only the lines he changed. (A file with no "\r" is the editor's text as is.)
import type { ChangeSet, Text } from "@codemirror/state";

const END = /\r\n?|\n/g;
export class LineEnds {
  private ends: string[] | null = null;
  constructor(raw: string) {
    this.set(raw);
  }
  set(raw: string) {
    this.ends = raw.includes("\r") ? raw.match(END) : null;
  }
  /** `before`: the text the changes were made to. */
  update(changes: ChangeSet, before: Text) {
    if (!this.ends) return;
    const out: string[] = [], common = this.ends.filter((e) => e === "\r\n").length * 2 >= this.ends.length ? "\r\n" : "\n";
    let line = 0;
    changes.iterChanges((from, to, _a, _b, text) => {
      const a = before.lineAt(from).number - 1, b = before.lineAt(to).number - 1;
      for (; line < a; line++) out.push(this.ends![line]);
      for (let i = 1; i < text.lines; i++) out.push(this.ends![a + i - 1] ?? common);
      line = b;
    });
    for (; line < this.ends.length; line++) out.push(this.ends[line]);
    this.ends = out;
  }
  raw(doc: Text): string {
    const s = doc.toString();
    if (!this.ends) return s;
    let i = 0;
    return s.replace(/\n/g, () => this.ends![i++] ?? "\n");
  }
}
