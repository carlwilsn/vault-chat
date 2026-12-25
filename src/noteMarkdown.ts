// The live editor's markdown: what the viewer's pipeline reads (mdPipeline.ts), as a Lezer parser. No keys of its own:
// src/liveLists.ts, codeBlocks.ts and liveKeys.ts have them.
import { markdown } from "@codemirror/lang-markdown";
import { Autolink, Strikethrough, Table, type BlockContext, type MarkdownConfig } from "@lezer/markdown";
// `$$ … $$` / `\[ … \]` as a block, so TeX lines are never setext / list / rule markup.
import { DisplayMath } from "./mdMathBlock";
import { splitFrontmatter } from "./mdPipeline";

/** A leading `---` … `---` of YAML, as the viewer splits it off: not a rule and a heading. */
const FrontMatter: MarkdownConfig = {
  defineNodes: [{ name: "FrontMatter", block: true }],
  parseBlock: [
    {
      name: "FrontMatter",
      before: "HorizontalRule",
      parse(cx: BlockContext, line) {
        if (cx.lineStart !== 0 || !/^---[ \t]*$/.test(line.text)) return false;
        const input = (cx as unknown as { input?: { length: number; read(from: number, to: number): string } }).input;
        const { frontmatter, body } = splitFrontmatter(input?.read(0, Math.min(input.length, 20_000)) ?? "");
        if (frontmatter === null || !input) return false;
        const end = Math.min(input.length, 20_000) - body.length;
        while (cx.nextLine() && cx.lineStart < end);
        cx.addElement(cx.elt("FrontMatter", 0, cx.prevLineEnd()));
        return true;
      },
    },
  ],
};

export const noteMarkdown = () => markdown({ extensions: [Table, Strikethrough, Autolink, DisplayMath, FrontMatter], addKeymap: false });
