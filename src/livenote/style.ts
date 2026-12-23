// A note's own style, kept to the note. The agent writes ordinary CSS against ordinary elements (h1, p, blockquote, pre,
// table, img, `page` for the sheet itself, `#heading-slug` for a section: that heading and all under it); this puts every
// rule under the note's container, says it again for the live editor's class for that element, and drops what a page's style has no business doing: loading anything from
// the network, or laying itself over the app.
const EDITOR: Record<string, string> = {
  h1: ".cm-h1", h2: ".cm-h2", h3: ".cm-h3", h4: ".cm-h4", h5: ".cm-h5", h6: ".cm-h6", blockquote: ".cm-quote", strong: ".cm-strong", em: ".cm-em", a: ".cm-link",
  p: ".cm-line:not(.cm-h):not(.cm-quote):not(.cm-cb):not(.cm-cb-fence)", hr: ".cm-hr-widget", pre: ".cm-cb-panel::before", img: ":is(.cm-image-widget, .ln-embed-image) img", table: ".cm-table",
};
const SHEET = /(^|[\s>+~,(])(?:page|body|html|:root)(?![\w-])/g;
/** A selector for the view, and the same one for the live editor. `page` (or body, html, :root): the sheet itself. */
const SECTION = /#([\w-]+)/g;
const part = (sel: string) => sel.replace(SECTION, '[data-ln-section="$1"]');
const forView = (sel: string) => part(sel).replace(SHEET, "$1[data-look-scroll]");
const forEditor = (sel: string) =>
  part(sel).replace(SHEET, "$1.cm-editor").replace(/(^|[\s>+~,(])(h[1-6]|blockquote|strong|em|a|p|hr|pre|img|table)(?![\w-])/g, (_, b: string, t: string) => `${b}${EDITOR[t]}`);
const OVER = /^(fixed|sticky)$/i;
/** Properties that take a list (`background: a, b`): said by their longhands, the browser fills the gaps with a word that
 *  is not allowed there. These are said whole. */
const LISTS = /^(background|mask|transition|animation)-/;
/** `line`: for a line of the editor, whose own height the editor measures: space above and below is padding there. */
function clean(style: CSSStyleDeclaration, line = false, section = false, heading = false): string[] {
  const out: string[] = [], said = new Set<string>();
  for (let i = 0; i < style.length; i++) {
    let k = style[i]!, v = style.getPropertyValue(k);
    const list = LISTS.exec(k)?.[1], whole = list && /,/.test(v) ? style.getPropertyValue(list) : "";
    if (list && said.has(list)) continue;
    if (whole && !/url\(|image-set\(/i.test(whole)) said.add((k = list!)), (v = whole);
    if (/url\(|image-set\(|expression\(/i.test(v) && !/^url\(["']?data:(image|font)\//i.test(v.trim())) continue;
    if (k === "position" && OVER.test(v.trim())) continue;
    if (section && /^margin-(top|bottom)$/.test(k)) continue; // (the editor cannot measure it)
    const priority = style.getPropertyPriority(k) ? " !important" : "";
    if (heading && k === "font-size") v = fits(v);
    if (line && /^margin-/.test(k)) {
      if (k === "margin-top" || k === "margin-bottom") out.push(`${k.replace("margin", "padding")}:${v}`);
      continue;
    }
    out.push(`${k}:${v}${priority}`);
  }
  return out;
}
/** Display type in a heading (over 40 px) is never so big that the note's longest heading word does not fit on a line of
 *  the tile: it gets smaller instead of breaking inside the word. */
let longest = 0;
function fits(size: string): string {
  const m = /^([\d.]+)(px|rem)$/.exec(size.trim()), px = m ? Number(m[1]) * (m[2] === "rem" ? 16 : 1) : 0;
  return px > 40 && longest ? `min(${px}px, max(24px, ${(100 / (0.78 * longest)).toFixed(1)}cqi))` : size;
}
/** The letters of the longest word in the note's headings. */
export const longestWord = (text: string): number => Math.max(0, ...(text.match(/^#{1,6} .+$/gm) ?? []).flatMap((h) => h.replace(/^#+ /, "").split(/[\s-]+/).map((w) => w.length)));
const PAGE = /^(?:page|body|html|:root)$/;
/** Text that can be read on this colour, for a page that names a background and no text colour. */
function ink(bg: string): string {
  const c = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(resolved(bg));
  if (!c) return "";
  return 0.299 * Number(c[1]) + 0.587 * Number(c[2]) + 0.114 * Number(c[3]) > 140 ? "#1f1f1f" : "#ececec";
}
function resolved(color: string): string {
  const e = document.createElement("i");
  e.style.color = color;
  document.body.append(e);
  const v = getComputedStyle(e).color;
  e.remove();
  return v;
}
function rules(list: CSSRuleList, scope: string): string {
  let out = "";
  for (const r of Array.from(list)) {
    if (r instanceof CSSStyleRule) {
      const paper = r.style.getPropertyValue("background-color");
      for (const s of r.selectorText.split(/,(?![^(]*\))/).map((x) => x.trim())) {
        if (PAGE.test(s)) {
          // The sheet: its background fills the pane, the rest (type, colour, width, space) is the column of words.
          const all = clean(r.style), back = all.filter((d) => d.startsWith("background"));
          const words = all.filter((d) => !d.startsWith("background"));
          if (paper && !r.style.color) words.push(`color:${ink(paper)}`);
          if (back.length) out += `${scope} :is([data-look-scroll], .cm-editor){${back.join(";")}${paper ? `;--ln-paper:${paper}` : ""}}\n`;
          if (words.length) out += `${scope} :is(.prose-md:not(.ln-note-embed), .cm-content){${words.join(";")}}\n`;
          continue;
        }
        const section = /^#[\w-]+$/.test(s), big = /(^|[\s>+~])h[1-6]$/.test(s), more = section && paper ? `;--ln-paper:${paper}` : "";
        out += `${scope} ${forView(s)}{${clean(r.style, false, section, big).join(";")}${more}}\n`;
        const e = forEditor(s);
        if (!section && e !== s) out += `${scope} ${e}{${clean(r.style, /\.cm-(line|h\d|quote|strong|em|link)[^ ]*$/.test(e), false, big).join(";")}}\n`;
      }
    } else if (r instanceof CSSMediaRule) out += `@media ${r.conditionText}{${rules(r.cssRules, scope)}}\n`;
    else if (typeof CSSFontFaceRule !== "undefined" && r instanceof CSSFontFaceRule) {
      const s = clean(r.style).join(";");
      if (/src:/.test(s)) out += `@font-face{${s}}\n`;
    }
    // @import, @keyframes and the rest: left out.
  }
  return out;
}
/** `css` as rules that reach only inside `scope`. The browser's own parser reads it first, so nothing in the text can
 *  close the scope early. `word`: longestWord of the note. */
export function scopeCss(css: string, scope: string, word = 0): string {
  longest = word;
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(css);
    const out = rules(sheet.cssRules, scope);
    return out.includes("cqi))") ? `${scope} :is(.prose-md:not(.ln-note-embed), .cm-content){container-type:inline-size}\n${out}` : out;
  } catch (e) {
    console.warn("[note] the page's style was not read:", e);
    return "";
  }
}
/** The heading slugs a style speaks of (`#results`). */
export const sectionsIn = (css: string): string[] => [...new Set([...css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\{[^}]*\}/g, " ").matchAll(/#([\w-]+)/g)].map((m) => m[1]!))];
