// What the mockup needs to know of a public web page to show it: may it be framed, its title, its words. Asked from the
// box through the server's own guard (server/engine/webTools.ts: public addresses only, checked at the socket).
import got from "got";
import { publicLookup, publicUrl, webFetch } from "../server/engine/webTools";

export type WebLook = { url: string; frames: boolean; why?: string; title: string; text: string };
/** Whether a site lets another page show it, by its own headers. */
export function mayFrame(h: Record<string, string | string[] | undefined>): string | null {
  const x = String(h["x-frame-options"] ?? "").trim();
  const csp = [h["content-security-policy"] ?? []].flat().join("; "), fa = /(?:^|;)\s*frame-ancestors([^;]*)/i.exec(csp)?.[1]?.trim();
  if (fa !== undefined) return /(^|\s)(\*|https?:)(\s|$)/i.test(fa) ? null : "it lets only its own pages show it";
  return x && !/^allowall$/i.test(x) ? "it does not let other pages show it" : null;
}
const kept = new Map<string, { at: number; look: Promise<WebLook> }>();
export function webLook(raw: string): Promise<WebLook> {
  const url = publicUrl(raw).href, had = kept.get(url);
  if (had && Date.now() - had.at < 300_000) return had.look;
  const look = (async () => {
    const page = webFetch({ url, maxChars: 12000 }).then((t) => { try { return JSON.parse(t.slice(t.indexOf("\n") + 1)) as { title: string; text: string }; } catch { return { title: "", text: "" }; } });
    const head = await new Promise<{ url: string; headers: Record<string, string | string[] | undefined> }>((ok, no) => {
      const s = got.stream(url, { timeout: { request: 12_000 }, retry: { limit: 0 }, throwHttpErrors: false, maxRedirects: 5, dnsLookup: publicLookup, enableUnixSockets: false, headers: { "user-agent": "Mozilla/5.0 (compatible; mockup)" }, hooks: { beforeRedirect: [(next) => void publicUrl(next.url!.href)] } });
      s.once("response", (r) => (ok({ url: r.url, headers: r.headers }), s.destroy()));
      s.once("error", no);
    });
    const why = mayFrame(head.headers), p = await page;
    return { url: head.url, frames: !why, ...(why ? { why } : {}), title: p.title, text: p.text };
  })();
  kept.set(url, { at: Date.now(), look });
  look.catch(() => kept.delete(url));
  return look;
}
