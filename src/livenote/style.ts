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
/** `line`: for a line of the editor, whose own height the editor measures: space above and below is padding there. */
function clean(style: CSSStyleDeclaration, line = false, section = false): string {
  const out: string[] = [];
  for (let i = 0; i < style.length; i++) {
    const k = style[i]!, v = style.getPropertyValue(k);
    if (/url\(|image-set\(|expression\(/i.test(v) && !/^url\(["']?data:(image|font)\//i.test(v.trim())) continue;
    if (k === "position" && OVER.test(v.trim())) continue;
    if (section && /^margin-(top|bottom)$/.test(k)) continue; // (the editor cannot measure it)
    if (line && /^margin-/.test(k)) {
      if (k === "margin-top" || k === "margin-bottom") out.push(`${k.replace("margin", "padding")}:${v}`);
      continue;
    }
    out.push(`${k}:${v}${style.getPropertyPriority(k) ? " !important" : ""}`);
  }
  return out.join(";");
}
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
          const all = clean(r.style).split(";").filter(Boolean), back = all.filter((d) => d.startsWith("background"));
          const words = all.filter((d) => !d.startsWith("background"));
          if (paper && !r.style.color) words.push(`color:${ink(paper)}`);
          if (back.length) out += `${scope} :is([data-look-scroll], .cm-editor){${back.join(";")}${paper ? `;--ln-paper:${paper}` : ""}}\n`;
          if (words.length) out += `${scope} :is(.prose-md:not(.ln-note-embed), .cm-content){${words.join(";")}}\n`;
          continue;
        }
        const section = /^#[\w-]+$/.test(s), more = section && paper ? `;--ln-paper:${paper}` : "";
        out += `${scope} ${forView(s)}{${clean(r.style, false, section)}${more}}\n`;
        const e = forEditor(s);
        if (!section && e !== s) out += `${scope} ${e}{${clean(r.style, /\.cm-(line|h\d|quote|strong|em|link)[^ ]*$/.test(e))}}\n`;
      }
    } else if (r instanceof CSSMediaRule) out += `@media ${r.conditionText}{${rules(r.cssRules, scope)}}\n`;
    else if (typeof CSSFontFaceRule !== "undefined" && r instanceof CSSFontFaceRule) {
      const s = clean(r.style);
      if (/src:/.test(s)) out += `@font-face{${s}}\n`;
    }
    // @import, @keyframes and the rest: left out.
  }
  return out;
}
/** `css` as rules that reach only inside `scope`. The browser's own parser reads it first, so nothing in the text can
 *  close the scope early. */
export function scopeCss(css: string, scope: string): string {
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(css);
    return rules(sheet.cssRules, scope);
  } catch (e) {
    console.warn("[note] the page's style was not read:", e);
    return "";
  }
}
/** The heading slugs a style speaks of (`#results`). */
export const sectionsIn = (css: string): string[] => [...new Set([...css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\{[^}]*\}/g, " ").matchAll(/#([\w-]+)/g)].map((m) => m[1]!))];
