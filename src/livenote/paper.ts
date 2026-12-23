// The page as the view shows it, on paper: its words, results, math and look in one file with everything inside it, sent
// to the box to print (server/livenote/print.ts). The code is left out, and so is anything that only works alive: a video
// or a live page is named, not drawn.
import { boxLinkFor, boxPost } from "../boxChat";
import { useStore } from "../store";

const dataUrl = async (url: string): Promise<string> => {
  const b = await (await fetch(url)).blob();
  return new Promise((r, no) => {
    const f = new FileReader();
    f.onload = () => r(String(f.result));
    f.onerror = no;
    f.readAsDataURL(b);
  });
};
/** The app's rules with the fonts this page really uses inside them. */
async function sheets(): Promise<string> {
  const used = new Set([...document.fonts].filter((f) => f.status === "loaded").map((f) => `${f.family.replace(/["']/g, "")}|${f.style}|${f.weight}`));
  const out: string[] = [];
  for (const s of [...document.styleSheets]) {
    let rules: CSSRule[];
    try { rules = [...s.cssRules]; } catch { continue; }
    for (const r of rules) {
      if (!(r instanceof CSSFontFaceRule)) { out.push(r.cssText); continue; }
      const st = r.style, fam = st.getPropertyValue("font-family").replace(/["']/g, "");
      if (![...used].some((u) => u.startsWith(`${fam}|`))) continue;
      const src = /url\(["']?([^"')]+\.woff2[^"')]*)/.exec(st.getPropertyValue("src"))?.[1];
      const data = src && (await dataUrl(new URL(src, s.href ?? location.href).href).catch(() => null));
      if (data) out.push(`@font-face{font-family:${JSON.stringify(fam)};font-style:${st.getPropertyValue("font-style") || "normal"};font-weight:${st.getPropertyValue("font-weight") || "400"};${st.getPropertyValue("unicode-range") ? `unicode-range:${st.getPropertyValue("unicode-range")};` : ""}src:url(${data}) format("woff2")}`);
    }
  }
  return out.join("\n");
}
const PAPER = `
@page{size:letter;margin:1in}
html,body{height:auto!important;overflow:visible!important;background:none!important;margin:0;print-color-adjust:exact;-webkit-print-color-adjust:exact}
.paper,.paper [data-look-scroll]{display:block!important;position:static!important;height:auto!important;overflow:visible!important;padding:0!important;margin:0!important;background:none!important}
.paper .prose-md:not(.ln-note-embed){max-width:none!important;margin:0!important;padding:0!important;min-height:0!important}
.paper h1,.paper h2,.paper h3,.paper h4{break-after:avoid}
.paper .ln-image,.paper table,.paper tr,.paper pre,.paper blockquote,.paper .katex-display,.paper figure{break-inside:avoid}
.paper p{orphans:3;widows:3}
.paper .ln-table-scroll,.paper .tablewrap,.paper .ln-note-embed,.paper pre.ln-text{max-height:none!important;overflow:visible!important}
.paper .ln-old{opacity:1!important}
`;
export async function savePdf(file: string): Promise<string> {
  const page = [...document.querySelectorAll<HTMLElement>("[data-ln-page]")].find((e) => e.querySelector("[data-look-scroll] .prose-md"));
  const scroll = page?.querySelector<HTMLElement>("[data-look-scroll]");
  if (!page || !scroll) throw new Error("Open the note in view mode first.");
  if (page.querySelector('.ln-result[data-state="stale"], .ln-result[data-state="failed"]')) throw new Error("Some results are out of date: Run all first.");
  const old = page.querySelector(".ln-unsaid");
  if (old) {
    const says = old.parentElement?.cloneNode(true) as HTMLElement | undefined;
    says?.querySelectorAll(".ln-mark, .ln-old, .ln-unsaid").forEach((e) => e.remove()); // the sentence, without its marks
    throw new Error(`Some words are out of date: "${(says?.textContent ?? "").trim().slice(0, 60)}…"`);
  }
  // Pictures wait until they come near the screen: a printed page has them all.
  const at = scroll.scrollTop;
  for (let y = 0; y < scroll.scrollHeight; y += scroll.clientHeight) (scroll.scrollTop = y), await new Promise((r) => setTimeout(r, 40));
  scroll.scrollTop = at;
  const copy = page.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(".ln-code, .ln-controls, .ln-placer, button, audio").forEach((e) => e.remove());
  const live = [...page.querySelectorAll("img")];
  await Promise.all([...copy.querySelectorAll("img")].map(async (img, i) => {
    const src = live[i]?.currentSrc || live[i]?.src;
    if (src && !src.startsWith("data:")) img.src = await dataUrl(src).catch(() => "");
    img.removeAttribute("loading");
  }));
  copy.querySelectorAll<HTMLElement>("iframe, video").forEach((e) => {
    const host = e.closest<HTMLElement>("[data-el=note-html-embed], .ln-embed") ?? e, p = document.createElement("p");
    p.textContent = `[${host.querySelector("[data-title]")?.getAttribute("data-title") || e.getAttribute("title") || "A video"}: in the note]`;
    p.style.color = "#777";
    host.replaceWith(p);
  });
  const root = document.documentElement;
  // Paper is white: the light theme's colours, whatever the app wears.
  const html = `<!doctype html><html class="${root.className}" data-theme="light"><head><meta charset="utf-8"><title></title><style>${(await sheets()).replace(/<\/style/gi, "<\\/style")}</style><style>${PAPER}</style></head><body class="${document.body.className}"><div class="paper">${copy.outerHTML}</div></body></html>`;
  const vault = (useStore.getState().vaultPath ?? "").replace(/\\/g, "/"), link = await boxLinkFor(useStore.getState().vaultPath);
  if (!link) throw new Error("The box prints it, and this app is not connected to it.");
  const r = await boxPost(link, "/api/v1/python/pdf", { note: file.replace(/\\/g, "/").replace(`${vault}/`, ""), html });
  if (!r.ok || !r.data) throw new Error(r.error ?? "The box could not print it.");
  return `Saved ${r.data.pdf}, ${r.data.pages} ${r.data.pages === 1 ? "page" : "pages"}`;
}
