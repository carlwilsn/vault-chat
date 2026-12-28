// A picture Ctrl+K draws for the open note (ProposeEdit's image): an SVG in the vault's .vault-chat/visuals, always a new
// file. It is written as the edit is proposed, so the draft shows it; the note itself is written only on Accept.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { within } from "../apps/within";

const MAX = 400_000;

/** What is wrong with it as a picture an <img> draws, or null. */
export function svgFault(svg: string): string | null {
  if (!/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/.test(svg)) return "it must start with <svg";
  if (svg.length > MAX) return "it is too big";
  if (/<(script|foreignObject)\b/i.test(svg) || /\son[a-z]+\s*=/i.test(svg)) return "no scripts, handlers or foreignObject";
  if (/(?:href|src)\s*=\s*["'](?!#|data:image\/)/i.test(svg) || /url\(\s*["']?(?!#|["']?data:)/i.test(svg)) return "it cannot load anything from elsewhere";
  // One tag not closed and the whole picture shows as broken.
  const open: string[] = [];
  for (const m of svg.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/g, "").matchAll(/<(\/?)([\w:-]+)(?:"[^"]*"|'[^']*'|[^"'>])*?(\/?)>/g)) {
    if (m[1]) {
      if (open.pop() !== m[2]) return `</${m[2]}> closes a tag that is not open`;
    } else if (!m[3]) open.push(m[2]!);
  }
  return open.length ? `<${open.pop()}> is not closed` : null;
}

/** The part of a picture still being written that draws: up to its last whole tag, what is open closed. Null: nothing to see yet. */
export function drawnPart(svg: string): string | null {
  let end = 0;
  const open: string[] = [];
  let seen = false;
  for (const m of svg.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!--|<!\[CDATA\[|<(\/?)([\w:-]+)(?:"[^"]*"|'[^']*'|[^"'>])*?(\/?)>/g)) {
    if (m[0] === "<!--" || m[0] === "<![CDATA[") break;
    if (m[2]) {
      if (m[1]) {
        if (open.pop() !== m[2]) return null;
      } else {
        if (!m[3]) open.push(m[2]);
        seen ||= /^(path|rect|circle|ellipse|polygon|polyline|line|text|image|use)$/.test(m[2]) && !open.some((t) => /^(defs|clipPath|mask|pattern|symbol|marker)$/.test(t));
      }
    }
    end = m.index + m[0].length;
  }
  if (!seen) return null;
  const part = svg.slice(0, end) + open.reverse().map((t) => `</${t}>`).join("");
  return svgFault(part) ? null : whole(part);
}

/** With a size of its own: a note draws an SVG that has only a viewBox at no width at all. */
function sized(svg: string): string {
  const tag = /<svg(?:"[^"]*"|'[^']*'|[^"'>])*>/.exec(svg)![0];
  const has = (k: string) => new RegExp(`\\s${k}\\s*=\\s*["']\\s*[\\d.]+(px)?\\s*["']`).test(tag);
  if (has("width") && has("height")) return svg;
  const box = /\sviewBox\s*=\s*["']([^"']*)["']/.exec(tag)?.[1]?.trim().split(/[\s,]+/).map(Number);
  const [w, h] = box?.length === 4 && box[2]! > 0 && box[3]! > 0 ? [box[2]!, box[3]!] : [1, 1];
  const by = 480 / Math.max(w, h);
  const bare = tag.replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*')/g, "");
  return svg.replace(tag, () => bare.replace(/^<svg/, `<svg width="${Math.round(w * by)}" height="${Math.round(h * by)}"`));
}

const whole = (svg: string): string => sized(/<svg[^>]*\sxmlns\s*=/.test(svg) ? svg : svg.replace(/<svg/, '<svg xmlns="http://www.w3.org/2000/svg"'));

/** The picture the note `path` links as `link`, with exact-text `edits` made to it; or why not, said with its source. */
export function editedImage(root: string, path: string, link: string, edits: unknown): { svg: string } | { error: string } {
  let rel = link;
  try {
    rel = decodeURIComponent(link);
  } catch {
    /* a bare % in its name */
  }
  const file = resolve(dirname(path), rel);
  if (extname(file).toLowerCase() !== ".svg" || !within(root, file) || !existsSync(file)) return { error: `there is no drawing ${link} to change; give the whole svg.` };
  let svg = readFileSync(file, "utf8");
  const src = svg.length > MAX / 4 ? "" : ` Its source now:\n${svg}`;
  const list = (Array.isArray(edits) ? edits : []) as { old?: unknown; new?: unknown }[];
  if (!list.length) return { error: `no edits given.${src}` };
  for (const e of list) {
    const [was, now] = [String(e?.old ?? ""), String(e?.new ?? "")];
    const n = was ? svg.split(was).length - 1 : 0;
    if (n !== 1) return { error: `this old text is in it ${n} times, not once: ${JSON.stringify(was.slice(0, 200))}.${src}` };
    svg = svg.replace(was, () => now);
  }
  return { svg };
}

const place = (root: string, name: string, n: number): string => {
  const base = name.toLowerCase().replace(/\.svg$/, "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "picture";
  return join(root, ".vault-chat", "visuals", `${base}${n > 1 ? `-${n}` : ""}.svg`);
};
const linkTo = (path: string, file: string): string => relative(dirname(path), file).split(sep).map(encodeURIComponent).join("/");
/** The link a picture of this name would get now (saveImage). */
export function linkFor(root: string, path: string, name: string): string {
  let n = 1;
  while (n < 999 && existsSync(place(root, name, n))) n++;
  return linkTo(path, place(root, name, n));
}

/** Write it under a name nothing has yet, and give its path as the note `path` links it. */
export function saveImage(root: string, path: string, name: string, svg: string): { file: string; link: string } {
  const dir = join(root, ".vault-chat", "visuals");
  if (!within(root, dir)) throw new Error("the vault's visuals folder points out of the vault");
  mkdirSync(dir, { recursive: true });
  const text = whole(svg);
  for (let n = 1; ; n++) {
    const file = place(root, name, n);
    try {
      writeFileSync(file, text.trim() + "\n", { flag: "wx" });
      return { file, link: linkTo(path, file) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || n > 999) throw e;
    }
  }
}
