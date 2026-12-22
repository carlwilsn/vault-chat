// A note's own style, kept to the note. The agent writes ordinary CSS against ordinary elements (h1, p, blockquote, pre,
// table, img, `page` for the sheet itself); this puts every rule under the note's container, says it again
// for the live editor's class for that element, and drops what a page's style has no business doing: loading anything from
// the network, or laying itself over the app.
const EDITOR: Record<string, string> = {
  h1: ".cm-h1", h2: ".cm-h2", h3: ".cm-h3", h4: ".cm-h4", h5: ".cm-h5", h6: ".cm-h6", blockquote: ".cm-quote", strong: ".cm-strong", em: ".cm-em", a: ".cm-link",
  p: ".cm-line:not(.cm-h):not(.cm-quote):not(.cm-fenced-line)", hr: ".cm-hr-widget", pre: ".cm-code-block pre",
};
const SHEET = /(^|[\s>+~,(])(?:page|body|html|:root)(?![\w-])/g;
/** A selector for the view, and the same one for the live editor. `page` (or body, html, :root): the sheet itself. */
const forView = (sel: string) => sel.replace(SHEET, "$1.prose-md");
const forEditor = (sel: string) =>
  sel.replace(SHEET, "$1.cm-content").replace(/(^|[\s>+~,(])(h[1-6]|blockquote|strong|em|a|p|hr|pre)(?![\w-])/g, (_, b: string, t: string) => `${b}${EDITOR[t]}`);
const OVER = /^(fixed|sticky)$/i;
/** `line`: for a line of the editor, whose own height the editor measures: space above and below is padding there. */
function clean(style: CSSStyleDeclaration, line = false): string {
  const out: string[] = [];
  for (let i = 0; i < style.length; i++) {
    const k = style[i]!, v = style.getPropertyValue(k);
    if (/url\(|image-set\(|expression\(/i.test(v) && !/^url\(["']?data:(image|font)\//i.test(v.trim())) continue;
    if (k === "position" && OVER.test(v.trim())) continue;
    if (line && /^margin-/.test(k)) {
      if (k === "margin-top" || k === "margin-bottom") out.push(`${k.replace("margin", "padding")}:${v}`);
      continue;
    }
    out.push(`${k}:${v}${style.getPropertyPriority(k) ? " !important" : ""}`);
  }
  return out.join(";");
}
function rules(list: CSSRuleList, scope: string): string {
  let out = "";
  for (const r of Array.from(list)) {
    if (r instanceof CSSStyleRule) {
      const each = r.selectorText.split(/,(?![^(]*\))/).map((s) => s.trim());
      const view = each.map((s) => `${scope} ${forView(s)}`).join(",");
      out += `${view}{${clean(r.style)}}\n`;
      for (const s of each) {
        const e = forEditor(s);
        if (e !== s) out += `${scope} ${e}{${clean(r.style, !/\.cm-content$/.test(e) && !/ pre$/.test(e))}}\n`;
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
    console.warn("[vc] style.css was not read:", e);
    return "";
  }
}
